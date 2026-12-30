import axios, { AxiosError } from "axios";
import * as cheerio from "cheerio";
import https from "https";
import { rerankResults, detectIntent, isSocialOrPr, SOCIAL_PR_DOMAINS, decodeBingRedirect, resolveGoogleLinksInPlace, serpResultUrl } from "../utils/index.js";
import { SCRAPER_API_BASE, SCRAPER_DOWNLOAD_BASE, TIMEOUTS, toolCallDeadline } from "../config.js";
import { saveOutput } from "../utils/output.js";
import { telemetryHeaders } from "../utils/http.js";
import { novadaExtract } from "./extract.js";
import { classifyBusinessCode, makeNovadaError, NovadaError, NovadaErrorCode, sanitizeServerMsg, redactSecrets, serpCaptureFailedHint, throwIfOutOfCredits, toolFailure, isToolFailure, stripToolFailureMark } from "../_core/errors.js";
import { withSingleTransientRetry, submitRetryBudget } from "../_core/submit-retry.js";
import { raceEngineFallbacks } from "../_core/search-fallback.js";
import { wrapUntrusted } from "../utils/untrusted.js";
import { findIn } from "../utils/html.js";
// FIX-2: Max query length to prevent DoS via over-long queries that hang the upstream
const QUERY_MAX_LENGTH = 500;
/**
 * NOV-682: Bound an over-long query by truncating at a word boundary instead of
 * rejecting it. Google only ranks on the first ~32 words, so cutting at 500 chars
 * loses no relevance while keeping the upstream payload bounded (huge strings
 * caused 60s+ scraper hangs). Throwing wasted the calling agent's turn on a
 * recoverable condition. Returns the bounded query plus a `truncated` marker
 * (e.g. "query_truncated:812→497") for surfacing in the tool response, or null
 * when the query was already within bounds.
 */
export function boundQuery(query) {
    if (query.length <= QUERY_MAX_LENGTH) {
        return { query, truncated: null };
    }
    let cut = query.slice(0, QUERY_MAX_LENGTH);
    // slice() counts UTF-16 code units — don't leave a lone high surrogate at the
    // cut point (corrupts emoji / non-BMP CJK characters).
    const lastCode = cut.charCodeAt(cut.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff)
        cut = cut.slice(0, -1);
    const lastSpace = cut.lastIndexOf(" ");
    // Cut at a word boundary unless it would drop more than half the budget.
    const bounded = (lastSpace > QUERY_MAX_LENGTH / 2 ? cut.slice(0, lastSpace) : cut).trim();
    return { query: bounded, truncated: `query_truncated:${query.length}→${bounded.length}` };
}
const keepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 10 });
const _searchCache = new Map();
const SEARCH_CACHE_TTL = 60_000;
const SCRAPER_SEARCH_ENGINES = new Set(["google", "duckduckgo", "yandex"]);
const ENGINE_MAP = {
    google: { scraper_name: "google.com", scraper_id: "google_search", query_param: "q", supports_num: true },
    duckduckgo: { scraper_name: "duckduckgo.com", scraper_id: "duckduckgo", query_param: "q", supports_num: true },
    yandex: { scraper_name: "yandex.com", scraper_id: "yandex", query_param: "keyword", supports_num: false },
};
function scraperSleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}
// FIX B (2026-07-30): field feedback reported novada_search throwing one
// transient `API_DOWN: ... upstream SERP failure` (the no-task_id branch in
// submitSearchScrapeTask below, or its sibling body.code===500 branch) that
// self-healed on a manual retry — the agent shouldn't have to redo the tool's
// job by hand. Retry ONCE, after a short backoff, but ONLY the classified
// transient (API_DOWN) failure mode; auth/validation/quota errors
// (INVALID_API_KEY, INVALID_PARAMS, a plain non-NovadaError from a generic
// non-zero scraper code, etc.) are not retryable and must fail immediately —
// retrying those just wastes a call on something that cannot self-heal.
// Mirrors the retry idiom in src/_core/developer_api.ts (short fixed backoff,
// bounded attempt count, no retry outside the one known-transient class).
/**
 * Scrape-transient-2026-10-21: the canonical implementation moved to
 * `_core/submit-retry.ts` (`withSingleTransientRetry`) so novada_scrape's submit path
 * (scrape.ts's `submitScrapeTask`, shared by every `novada_scrape_<platform>`
 * tool) can reuse the SAME policy instead of a second, parallel one — the
 * exact "serp capture failed" / no-task_id / upstream-5xx failure modes this
 * retry absorbs are not specific to search. `withSingleSerpRetry` is kept as
 * a thin re-export so existing imports/tests (search-serp-retry.test.ts,
 * business-code-classification.test.ts) and the exported name are unchanged.
 */
export const withSingleSerpRetry = withSingleTransientRetry;
/** Parse Bing SERP HTML (returned in sync mode with is_auto_push=false) into search results. */
function parseBingHtml(html) {
    const $ = cheerio.load(html);
    const results = [];
    $("li.b_algo").each((_, el) => {
        // Round 8: findIn = .find(…).toArray() without cheerio's O(children²) context pass (html.ts).
        const titleEl = $(findIn($(el), "h2 a"));
        const title = titleEl.text().trim();
        const rawUrl = titleEl.attr("href") ?? "";
        const url = rawUrl.startsWith("http") ? rawUrl : "";
        const snippet = $(findIn($(el), ".b_caption p")).first().text().trim() ||
            $(findIn($(el), "p.b_para")).first().text().trim() ||
            $(findIn($(el), "p")).first().text().trim();
        if (title && url) {
            results.push({ title, url, link: url, snippet, description: snippet });
        }
    });
    return results;
}
/**
 * Submit a Bing search using is_auto_push=false.
 * Prefers the task_id path — download endpoint returns parsed organic_results,
 * which is more reliable than cheerio HTML parsing.
 * Retries up to 3 times because the API returns data.data.data=null ~20% of the time.
 */
async function submitBingSearch(apiKey, query) {
    for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0)
            await scraperSleep(2000);
        const form = new URLSearchParams();
        form.append("scraper_name", "bing.com");
        form.append("scraper_id", "bing_search");
        form.append("scraper_errors", "true");
        form.append("a_auto_push", "false"); // Bing-specific param (NOT is_auto_push) — confirmed from dashboard playground
        form.append("q", query);
        form.append("json", "1");
        form.append("no_cache", "false");
        form.append("safe", "off");
        const resp = await axios.post(`${SCRAPER_API_BASE}/request`, form, {
            headers: {
                "Authorization": `Bearer ${apiKey}`,
                "Content-Type": "application/x-www-form-urlencoded",
            },
            timeout: TIMEOUTS.SEARCH_TOTAL_CEILING,
            httpsAgent: keepAliveAgent,
        });
        const body = resp.data;
        if (body.code !== 0) {
            // H4: route through the classified envelope + sanitize the upstream msg so
            // raw upstream text (prompt-injection / secret echo) never reaches the agent.
            throw makeNovadaError(NovadaErrorCode.API_DOWN, `Bing search error (code ${body.code}): ${sanitizeServerMsg(body.msg ?? "unknown")}`);
        }
        const inner = body.data;
        const innerData = inner?.data;
        // Prefer task_id path — download endpoint returns parsed organic_results
        // task_id lives at data.data.data.task_id (not data.data.task_id)
        const taskId = (inner?.task_id ??
            innerData?.task_id);
        if (taskId) {
            const resultData = await pollSearchResult(apiKey, taskId);
            const results = parseScraperSearchResults(resultData);
            if (results.length > 0)
                return results;
        }
        // HTML fallback (task_id polling returned empty or task_id absent)
        const html = innerData?.html;
        if (html) {
            const results = parseBingHtml(html);
            if (results.length > 0)
                return results;
        }
        // Sync direct organic result
        if (inner?.organic_results || inner?.organic) {
            return parseScraperSearchResults(inner);
        }
        // data.data.data was null — retry
    }
    return [];
}
/** Format a Date as Google's `tbs=cdr:`/`cd_min:`/`cd_max:` date shape: M/D/YYYY
 *  (no leading zeros — verified live 2026-11-04 against both padded and
 *  unpadded forms; Google accepts unpadded). Returns null for an unparseable
 *  ISO string rather than silently sending a malformed date. */
function toGoogleTbsDate(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime()))
        return null;
    return `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()}`;
}
/**
 * search-goto-links-2026-11-04 item (ii): map the tool's engine-agnostic
 * time_range/start_date/end_date params to the field name+value shape each
 * upstream scraper_id ACTUALLY understands, instead of sending a literal
 * `time_range=week` form field no catalog op declares.
 *
 * Live-verified 2026-11-04 (same production scraper.novada.com this bug was
 * reproduced against): a query with `time_range=week` returned results dated
 * from 2025 and even a future-relative "12 мар. 2026" — proving the field was
 * silently ignored. The SAME query with `tbs=qdr:w` returned ONLY results
 * dated "2 days ago" / "6 days ago" / within the last week. `tbs=cdr:1,
 * cd_min:M/D/YYYY,cd_max:M/D/YYYY` was independently verified to constrain
 * results to an exact custom range (tested against a Jan-2024 window, a
 * trailing-7-day window, and a full-year window — every returned date fell
 * inside the requested range in all three).
 *
 *   google.com     -> tbs=qdr:{d|w|m|y}  (relative), or
 *                      tbs=cdr:1,cd_min:...,cd_max:... (custom range — wins
 *                      over time_range when either start_date/end_date is set,
 *                      matching novadaSearch's own window-override precedence)
 *   duckduckgo.com -> df={d|w|m|y}       (the catalog's OWN declared enum for
 *                      this op IS exactly first-letter day/week/month/year —
 *                      scraper_catalog.ts duckduckgo.com → df, opts ["d","w","m","y"])
 *   yandex.com     -> UNRESOLVED. The catalog declares `within` with opts
 *                      ["0","77","1","2"] — not a self-evident day/week/month/
 *                      year encoding, and no live verification confirmed a
 *                      mapping. Left as the PRE-EXISTING (already broken,
 *                      documented) `time_range=...` passthrough rather than
 *                      guess at a wrong code — see the fix report's "known
 *                      follow-up" section.
 */
const LATEST_UTC_OFFSET_MS = 14 * 60 * 60 * 1000;
function buildTimeFilterFields(scraperName, f) {
    if (scraperName === "google.com") {
        if (f.start_date || f.end_date) {
            const minDate = (f.start_date && toGoogleTbsDate(f.start_date)) ?? "1/1/2000";
            // Open-ended range: end at the latest calendar date anywhere (UTC+14), so
            // "today" is included for every caller — the plain UTC date is still
            // yesterday for anyone east of UTC late in the UTC day.
            const latestToday = new Date(Date.now() + LATEST_UTC_OFFSET_MS);
            const maxDate = (f.end_date && toGoogleTbsDate(f.end_date)) ??
                `${latestToday.getUTCMonth() + 1}/${latestToday.getUTCDate()}/${latestToday.getUTCFullYear()}`;
            return [["tbs", `cdr:1,cd_min:${minDate},cd_max:${maxDate}`]];
        }
        if (f.time_range) {
            const QDR = { day: "d", week: "w", month: "m", year: "y" };
            const code = QDR[f.time_range];
            if (code)
                return [["tbs", `qdr:${code}`]];
        }
        return [];
    }
    if (scraperName === "duckduckgo.com") {
        if (f.time_range) {
            const DF = { day: "d", week: "w", month: "m", year: "y" };
            const code = DF[f.time_range];
            if (code)
                return [["df", code]];
        }
        return [];
    }
    // yandex.com and any future engine: preserve the pre-existing (unverified,
    // likely no-op) passthrough — see doc comment above.
    const fields = [];
    if (f.time_range)
        fields.push(["time_range", f.time_range]);
    if (f.start_date)
        fields.push(["start_date", f.start_date]);
    if (f.end_date)
        fields.push(["end_date", f.end_date]);
    return fields;
}
/** Submit a search task via the Scraper API.
 *
 * Returns inline results when the API includes them synchronously in the submit
 * response (body.data.data.json[0].rest) — this is the common path for Google/DDG.
 * Falls back to returning a task_id for async download polling when inline results
 * are absent.
 */
export async function submitSearchScrapeTask(apiKey, scraperName, scraperId, query, num, queryParam = "q", supportsNum = true, filterParams = {}, 
// scrape-transient-2026-10-21: per-attempt axios timeout, overridable so the
// budget-aware retry (withSingleTransientRetry, _core/submit-retry.ts) can cap
// this call on hosted. Defaults to the ORIGINAL hardcoded value for the direct
// (non-retry-wrapped) callers of this function (verify.ts, research.ts,
// ai_monitor.ts, and the business-code-classification test) — their behavior
// is unchanged.
timeoutMs = TIMEOUTS.SUBMIT_TIMEOUT_LOCAL) {
    const form = new URLSearchParams();
    form.append("scraper_name", scraperName);
    form.append("scraper_id", scraperId);
    form.append("scraper_errors", "true");
    form.append("is_auto_push", "false");
    form.append(queryParam, query);
    if (supportsNum)
        form.append("num", String(num));
    form.append("json", "1");
    form.append("no_cache", "false");
    if (scraperName === "bing.com") {
        form.append("safe", "off");
    }
    for (const [key, value] of buildTimeFilterFields(scraperName, filterParams))
        form.append(key, value);
    if (filterParams.country)
        form.append("country", filterParams.country);
    if (filterParams.language)
        form.append("language", filterParams.language);
    const resp = await axios.post(`${SCRAPER_API_BASE}/request`, form, {
        headers: {
            "Authorization": `Bearer ${apiKey}`,
            "Content-Type": "application/x-www-form-urlencoded",
            ...telemetryHeaders("search"), // NOV-321: mark MCP-originated so the backend can log it (live submit path — search + research)
        },
        timeout: timeoutMs,
        httpsAgent: keepAliveAgent,
    });
    const body = resp.data;
    // Auth error codes returned as HTTP 200 with non-zero body code
    if (body.code === 10001) {
        throw makeNovadaError(NovadaErrorCode.INVALID_API_KEY, 'Invalid or missing API key (code 10001)');
    }
    if (body.code === 50001 || body.code === 50002 || body.code === 50003) {
        throw makeNovadaError(NovadaErrorCode.INVALID_API_KEY, `Scraper API auth error (code: ${body.code})`);
    }
    if (body.code === 500) {
        throw makeNovadaError(NovadaErrorCode.API_DOWN, `Scraper API server error`);
    }
    if (body.code !== 0) {
        // Round 3 item 3 (S1-connector, live-verified 2026-10-13): code 10000 ("serp
        // capture failed") reproduced 3/3 for engine="yandex" with yandex_domain=
        // "yandex.com" while yandex.ru/yandex.com.tr succeed in ~3s on the same
        // query. Same shared per-engine hint table as scrape.ts's submitScrapeTask
        // (SAME upstream code, SAME class of fix) — see serpCaptureFailedHint's doc
        // comment (_core/errors.ts). Checked before the generic classifyBusinessCode
        // fallback for the same reason as scrape.ts.
        if (body.code === 10000) {
            throw makeNovadaError(NovadaErrorCode.API_DOWN, `Scraper search submit error (code 10000): ${sanitizeServerMsg(body.msg ?? "unknown")} — ${serpCaptureFailedHint(scraperName)}.`, "code 10000", 10000);
        }
        // B1 (2026-09-21): classify the envelope code through the ONE shared
        // BUSINESS_CODE_MAP (errors.ts). 11004 ("Insufficient balance") previously
        // fell through here as a plain Error that downstream handling could
        // mislabel transient/retryable — now it throws the typed
        // INSUFFICIENT_BALANCE (permanent, no-retry, top-up instruction), which
        // withSingleSerpRetry will never retry (it retries API_DOWN only) and
        // novadaSearch's catch rethrows unchanged (instanceof NovadaError branch).
        // Unmapped codes keep the existing plain-Error path so the entitlement
        // regex in novadaSearch's catch still classifies upstream prose like
        // "no permission" for them.
        const mapped = classifyBusinessCode(body.code, body.msg);
        if (mapped !== NovadaErrorCode.UNKNOWN) {
            throw makeNovadaError(mapped, `Scraper search submit error (code ${body.code}): ${sanitizeServerMsg(body.msg ?? "unknown")}`, `code ${body.code}`, body.code);
        }
        throw new Error(`Scraper search submit error (code ${body.code}): ${sanitizeServerMsg(body.msg ?? "unknown")}`);
    }
    const inner = body.data;
    const innerData = inner?.data;
    // Fast path: API returned inline results synchronously in body.data.data.json[0].rest
    // This is the common response shape for Google and DuckDuckGo — avoids a download round-trip.
    const inlineJson = innerData?.json;
    if (Array.isArray(inlineJson) && inlineJson.length > 0) {
        const firstItem = inlineJson[0];
        const rest = firstItem?.rest;
        if (rest && (Array.isArray(rest.organic) || Array.isArray(rest.organic_results))) {
            return { inlineResults: rest };
        }
    }
    // Slow path: no inline results — extract task_id for async download polling
    const taskId = (inner?.task_id ??
        innerData?.task_id);
    if (!taskId) {
        // Do not embed raw upstream JSON in the error — it leaked internal API response shape
        // (e.g. yandex "serp returned failure"). Route through the classified NovadaError
        // envelope so the caller gets a clean, structured, retryable API_DOWN instead.
        throw makeNovadaError(NovadaErrorCode.API_DOWN, "Search provider returned no task_id (upstream SERP failure).");
    }
    return { taskId };
}
/**
 * Resolve a SubmitSearchResult to NovadaSearchResult[].
 * Uses inline results when available (fast path), falls back to polling the
 * download endpoint (slow path).
 */
export async function resolveSearchResults(apiKey, submitted) {
    // search-goto-links-2026-11-04: route through parseAndResolveScraperSearchResults
    // (not the raw parseScraperSearchResults) so research.ts's PRIMARY/FALLBACK engines
    // (searchWithFallback, research.ts) get the SAME Google-redirect resolution/drop
    // behavior novada_search gets — this is the one choke point both of research.ts's
    // call sites go through, so fixing it here fixes novada_research too.
    if (submitted.inlineResults) {
        const { results } = await parseAndResolveScraperSearchResults(submitted.inlineResults);
        return results;
    }
    if (submitted.taskId) {
        const data = await pollSearchResult(apiKey, submitted.taskId);
        const { results } = await parseAndResolveScraperSearchResults(data);
        return results;
    }
    return [];
}
/** Poll the download endpoint until the search task completes or times out. */
/**
 * @param ceilingMs How long THIS call may poll before giving up — defaults to
 * `TIMEOUTS.SEARCH_TOTAL_CEILING` (unchanged behavior for `resolveSearchResults`,
 * the one LIVE call site that omits it). `submitBingSearch` also omits it, but
 * that function is dead code — never called from anywhere in `src/`;
 * `novada_search`'s own `engine` enum only accepts google/duckduckgo/yandex,
 * and bing is served entirely by the separate `novada_scrape_bing` →
 * scrape.ts path — so it carries no live scope here (final-verify-2026-10-21
 * LOW #3: this comment previously cited it as a real call site).
 * `novadaSearch` instead passes `min(TIMEOUTS.SEARCH_TOTAL_CEILING,
 * remaining-of-the-shared-callDeadline)` (scrape-transient-review2-2026-10-21
 * MEDIUM #2) so the poll phase never gets a fresh allotment on top of
 * whatever the submit(+retry) phase already consumed of the SAME deadline.
 */
export async function pollSearchResult(apiKey, taskId, ceilingMs = TIMEOUTS.SEARCH_TOTAL_CEILING) {
    // review2 MEDIUM #2: `ceilingMs` can legitimately be 0 (or negative, clamped
    // to 0 by the caller) when the shared deadline was already exhausted by
    // submit — short-circuit before the first network round-trip rather than
    // relying on the `while` loop's own same-millisecond `Date.now() < deadline`
    // race. Throws the SAME structured, retryable NovadaError the natural
    // timeout fallthrough below throws — never an uncaught throw, never a bare
    // platform 504.
    if (ceilingMs <= 0) {
        throw makeNovadaError(NovadaErrorCode.API_DOWN, `Scraper search task ${taskId} ran out of time budget before polling could start (submit consumed the whole shared deadline).`);
    }
    const url = `${SCRAPER_DOWNLOAD_BASE}/scraper_download?task_id=${encodeURIComponent(taskId)}&file_type=json&apikey=${encodeURIComponent(apiKey)}`;
    const deadline = Date.now() + ceilingMs;
    let pollAttempt = 0;
    // No pre-wait: poll immediately. If the task is still pending we get 27202 and
    // enter the backoff loop (100ms first interval). Removing the 300ms fixed pre-wait
    // saves ~300ms on the slow path and has zero cost on the fast path.
    while (Date.now() < deadline) {
        const resp = await axios.get(url, { timeout: 30000, httpsAgent: keepAliveAgent, headers: telemetryHeaders("search") });
        const body = resp.data;
        // Pending: exponential backoff capped at 1000ms (was 2000ms).
        // Backend processing is typically 1–3s so a 1000ms cap gives good coverage
        // while cutting worst-case poll delay in half vs the old 2000ms cap.
        if (body !== null && typeof body === "object" && !Array.isArray(body) &&
            body.code === 27202) {
            await scraperSleep(Math.min(100 * Math.pow(2, pollAttempt), 1000));
            pollAttempt++;
            continue;
        }
        // Complete: array of result items — take first successful item
        if (Array.isArray(body) && body.length > 0) {
            const first = body[0];
            // Wrapped envelope format
            if ("rest" in first) {
                return first.rest;
            }
            // Flat format — look for organic_results at top level
            if ("organic_results" in first || "organic" in first) {
                return first;
            }
            return first;
        }
        if (body !== null && typeof body === "object" && !Array.isArray(body)) {
            const bObj = body;
            // Direct result object — flat format (organic_results / search_metadata at top level)
            if ("organic_results" in bObj || "organic" in bObj || "results" in bObj || "search_metadata" in bObj) {
                return bObj;
            }
            // Still pending
            if (bObj.code === 27202) {
                await scraperSleep(Math.min(100 * Math.pow(2, pollAttempt), 1000));
                pollAttempt++;
                continue;
            }
            // H4: sanitize the upstream body/msg before it escapes — a raw response body
            // can carry secret echoes or injection markers.
            const rawDetail = typeof bObj.msg === "string" ? bObj.msg : JSON.stringify(bObj).slice(0, 150);
            throw makeNovadaError(NovadaErrorCode.API_DOWN, `Scraper download error (code ${bObj.code ?? "?"}): ${sanitizeServerMsg(rawDetail)}`);
        }
        // H4: never embed the raw upstream body verbatim.
        throw makeNovadaError(NovadaErrorCode.API_DOWN, `Unexpected scraper download response: ${sanitizeServerMsg(JSON.stringify(body)).slice(0, 200)}`);
    }
    throw makeNovadaError(NovadaErrorCode.API_DOWN, 
    // review2 MEDIUM #2: report the ceiling THIS call actually used (which may
    // be less than TIMEOUTS.SEARCH_TOTAL_CEILING when novadaSearch clamped it
    // to the remaining shared deadline), not the nominal constant.
    `Scraper search task ${taskId} timed out after ${ceilingMs / 1000}s.`);
}
/** Parse scraper API result data into NovadaSearchResult[]. */
export function parseScraperSearchResults(data) {
    const organic = (data.organic_results ?? data.organic ?? data.results ?? data.items ?? []);
    if (!Array.isArray(organic))
        return [];
    return organic.map(item => ({
        ...(typeof item.redirect_link === "string" ? { redirect_link: item.redirect_link } : {}),
        title: item.title ?? "",
        url: serpResultUrl(item, "url") ?? "",
        link: serpResultUrl(item, "link") ?? "",
        snippet: item.snippet ?? item.description ?? "",
        description: item.description ?? item.snippet ?? "",
        published: item.published ?? item.date,
        date: item.date ?? item.published,
    }));
}
/**
 * search-goto-links-2026-11-04: parse AND resolve any Google click-tracking
 * "goto" wrapper links to their real destination (see utils/google_redirect.ts
 * for the full investigation + design). `parseScraperSearchResults` itself
 * stays synchronous (no network, simpler to unit-test) — this wrapper is the
 * ONE place both of novadaSearch's call sites and resolveSearchResults (used
 * by research.ts) route through, so the fix lands once for novada_search AND
 * novada_research.
 *
 * 2026-11-04 follow-up: a result whose link could NOT be resolved to a real
 * absolute URL (even after google_redirect.ts's /goto → /url-HTML → one-hop-
 * interstitial fallback chain) is no longer dropped from the result set —
 * it is RETAINED with `url`/`link` cleared to "" and `url_unavailable: true`
 * set (never surfaced as a relative "/goto?url=..." path either way), so the
 * agent still sees its title/snippet. `unresolvedGotoLinks` now counts "needed
 * the fallback chain and it still failed", not "removed from `results`" —
 * see resolveGoogleLinksInPlace's doc comment.
 */
export async function parseAndResolveScraperSearchResults(data, opts) {
    const parsed = parseScraperSearchResults(data);
    // The resolver also removes redirect_link (only carried here to feed its
    // /url replay), so no consumer can surface it.
    const { kept, dropped } = await resolveGoogleLinksInPlace(parsed, opts);
    // G3 (2026-12-07, I-02): ONE rule for a row without a usable url — keep it
    // and flag it (the established url_unavailable contract), whatever the
    // cause. The resolver flags unresolvable Google redirects; a row upstream
    // sent with no link at all gets the same flag plus reason "no_link", so no
    // renderer can skip it silently.
    const results = kept.map((r) => !r.url && !r.link && !r.url_unavailable
        ? { ...r, url_unavailable: true, url_unavailable_reason: "no_link" }
        : r);
    return { results, unresolvedGotoLinks: dropped };
}
// ---------------------------------------------------------------------------
const SERP_UNAVAILABLE = `## Search Unavailable

Search is not available on this API key.

**Why:** \`novada_search\` runs on the **Scraper API**, which is not activated on
this key (or the key lacks permission for it). There is no separate "SERP quota" —
activating the Scraper API enables search.

**Fix:**
- Activate the Scraper API at https://dashboard.novada.com/overview/scraper/
- Run \`novada_account(section="summary")\` to confirm which products are active

**Alternatives right now:**
- \`novada_extract\` — fetch and read any specific URL directly
- \`novada_research\` — multi-source research using extract-based discovery
- \`novada_map\` + \`novada_extract\` — discover and read pages from a known site`;
/** Counter incremented on each search call; used as a lightweight search_id seed. */
let _searchCounter = 0;
export async function novadaSearch(params, apiKey, options) {
    // scrape-transient-review2-2026-10-21 MEDIUM #2: ONE absolute deadline for
    // the WHOLE call (submit + retry + poll), established exactly once, here,
    // at tool entry — mirrors novadaScrape's identical fix (scrape.ts). Hosted:
    // `now + HOSTED_SAFE_CEILING_MS`; local: `Infinity` (see toolCallDeadline()'s
    // doc comment in config.ts).
    const callDeadline = toolCallDeadline();
    // Trim BEFORE the required check so a whitespace-only query ('   ') is rejected
    // with the same validation error as empty — no live call, no quota burn. The
    // trimmed value is reused for the rest of the request so we never send padding
    // upstream or key the cache on it.
    if (typeof params.query !== 'string') {
        throw new Error('query is required and must be a non-empty string');
    }
    const query = params.query.trim();
    if (!query) {
        throw new Error('query is required and must be a non-empty string');
    }
    const { query: boundedQuery, truncated: queryTruncated } = boundQuery(query);
    params = { ...params, query: boundedQuery };
    const engine = params.engine || "google";
    // num is a hard ceiling AND a best-effort floor. We over-fetch upstream so that
    // post-dedup + post-exclude_social still yields ~num, then slice to requestedNum
    // before rendering (see below). overFetchNum is the upstream ask; engines that
    // honour `num` will return more candidates to absorb dedup/filter shrinkage.
    const requestedNum = params.num || 10;
    const overFetchNum = Math.min(requestedNum + 10, 40);
    // Cache key must include every param that changes the result set, otherwise
    // two searches differing only by (e.g.) exclude_social collide and return
    // stale, semantically-wrong results.
    const cacheKey = [
        engine,
        params.query,
        params.num ?? 10,
        params.project ?? "",
        params.format ?? "markdown",
        params.source_type ?? "",
        params.exclude_social ? "1" : "",
        (params.include_domains ?? []).join(","),
        (params.exclude_domains ?? []).join(","),
        params.time_range ?? "",
        params.start_date ?? "",
        params.end_date ?? "",
        // NOV-676 #3: country/language change the upstream result set but were absent from
        // the key, so two searches differing only by locale collided within the 60s TTL and
        // returned the wrong region's cached results.
        params.country ?? "",
        params.language ?? "",
    ].join("|");
    const cached = _searchCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < SEARCH_CACHE_TTL) {
        // M2: don't replay a cache hit as `source: live` with the original search_id.
        // Rewrite provenance to cache and stamp a fresh search_id so an agent that
        // passes it to novada_search_feedback references a live, actionable id.
        // Handles both the markdown header (`source: live`) and the JSON field
        // (`"source": "live"`). The empty-results branch has no source line — the
        // replaces simply no-op there.
        const freshId = `search-${Date.now()}-${++_searchCounter}`;
        let replayed = cached.result
            .replace(/"source":\s*"live"/, '"source": "cache"')
            .replace(/(^|\n)(results:[^\n]*?)source: live/, `$1$2source: cache`);
        // Repoint any stored search_id (markdown `search_id:...`, JSON `"search_id": "..."`,
        // and the JSON agent_instruction prose form `search_id: search-...`).
        replayed = replayed
            .replace(/"search_id":\s*"[^"]*"/, `"search_id": "${freshId}"`)
            .replace(/search_id:search-[0-9]+-[0-9]+/g, `search_id:${freshId}`)
            .replace(/search_id: search-[0-9]+-[0-9]+/g, `search_id: ${freshId}`);
        return replayed;
    }
    let scraperResults = [];
    // C1 (#39, 2026-11-18): which engine ACTUALLY served the returned results —
    // defaults to the requested one, updated when a cross-engine fallback had
    // to serve instead. Disclosed in both the json and markdown responses so an
    // agent never silently gets duckduckgo's results labeled "google".
    let servedByEngine = engine;
    // Every engine actually attempted (requested first), for disclosure on the
    // genuinely-empty-everywhere path below.
    const enginesTried = [engine];
    // H3: an unrecognized engine value is USER INPUT, not an account defect.
    // Returning the entitlement message here falsely told the agent their key was
    // broken when they merely passed a bad enum. Emit a clear invalid-parameter
    // message listing valid engines.
    if (!SCRAPER_SEARCH_ENGINES.has(engine)) {
        const valid = [...SCRAPER_SEARCH_ENGINES].join(", ");
        return toolFailure([
            `## Invalid Parameter — engine`,
            ``,
            `engine="${engine}" is not a supported search engine.`,
            ``,
            `**Valid engines:** ${valid} (default: google).`,
            ``,
            `## Agent Instruction`,
            `error: invalid_params | param: engine | valid_values: ${valid} | action: retry with one of the valid engines`,
        ].join("\n"));
    }
    // Apply domain filters as query modifiers (site: syntax works on all engines)
    let effectiveQuery = params.query;
    if (params.include_domains?.length) {
        if (params.include_domains.length === 1) {
            effectiveQuery = `${params.query} site:${params.include_domains[0]}`;
        }
        else {
            const siteFilter = params.include_domains.slice(0, 10).map(d => `site:${d}`).join(" OR ");
            effectiveQuery = `${params.query} (${siteFilter})`;
        }
    }
    if (params.exclude_domains?.length) {
        const exclusions = params.exclude_domains.slice(0, 10).map(d => `-site:${d}`).join(" ");
        effectiveQuery = `${effectiveQuery} ${exclusions}`;
    }
    // Source-authority biasing: for research/official source_type, append the
    // social/PR domains to the query-level exclusions so the SERP itself
    // de-emphasizes them (cheaper + higher-quality than post-fetch filtering).
    // Skip domains the caller already excluded to avoid a bloated query.
    if (params.source_type === "research" || params.source_type === "official") {
        const already = new Set((params.exclude_domains ?? []).map(d => d.toLowerCase()));
        const socialExclusions = SOCIAL_PR_DOMAINS
            .filter(d => !already.has(d))
            .map(d => `-site:${d}`)
            .join(" ");
        if (socialExclusions)
            effectiveQuery = `${effectiveQuery} ${socialExclusions}`;
    }
    // Effective rerank intent: source_type overrides automatic query detection.
    const effectiveIntent = params.source_type === "research" || params.source_type === "official"
        ? "factual"
        : params.source_type === "social"
            ? "social"
            : detectIntent(params.query);
    // C1 (#39, 2026-11-18): per-engine submit+resolve, factored out so the
    // primary attempt (below, wrapped in the existing same-engine single retry)
    // and the cross-engine fallback race (also below, on failure OR a
    // legitimately empty primary) share ONE implementation instead of two
    // copies of the submit/poll/goto-resolve pipeline.
    const engineTimeParams = {
        time_range: params.time_range,
        start_date: params.start_date,
        end_date: params.end_date,
        country: params.country || undefined,
        language: params.language || undefined,
    };
    const runEngineSearch = async (cfg, timeoutMs) => {
        const submitted = await submitSearchScrapeTask(apiKey, cfg.scraper_name, cfg.scraper_id, effectiveQuery, overFetchNum, cfg.query_param, cfg.supports_num, engineTimeParams, timeoutMs);
        // search-goto-links-2026-11-04: bound the goto-resolution phase to at most
        // 8s of wall clock OR whatever remains of the shared callDeadline, whichever
        // is tighter — never a fresh, unbounded allotment on top of submit+poll.
        const gotoResolveDeadline = Math.min(Date.now() + 8_000, callDeadline);
        if (submitted.inlineResults) {
            return parseAndResolveScraperSearchResults(submitted.inlineResults, { deadlineMs: gotoResolveDeadline });
        }
        if (submitted.taskId) {
            // review2 MEDIUM #2: clamp the poll ceiling to whatever remains of the
            // SAME callDeadline the submit phase above just drew from — never a
            // fresh TIMEOUTS.SEARCH_TOTAL_CEILING allotment on top. On local,
            // callDeadline is Infinity so `remaining` is never binding and this is
            // a no-op (byte-identical to the pre-fix unconditional default).
            const pollCeilingMs = Math.min(TIMEOUTS.SEARCH_TOTAL_CEILING, Math.max(0, callDeadline - Date.now()));
            const resultData = await pollSearchResult(apiKey, submitted.taskId, pollCeilingMs);
            return parseAndResolveScraperSearchResults(resultData, { deadlineMs: gotoResolveDeadline });
        }
        return { results: [], unresolvedGotoLinks: 0 };
    };
    // C1: race the engines OTHER than the one just attempted (requested engine
    // first; the other 2 members of SCRAPER_SEARCH_ENGINES on a fallback).
    // Shared with novada_research via _core/search-fallback.ts — ONE fallback
    // policy, not two independently-maintained ones.
    const raceOtherEngines = async (excludeScraperName) => {
        const fallbackCfgs = Object.values(ENGINE_MAP).filter(cfg => cfg.scraper_name !== excludeScraperName);
        enginesTried.push(...fallbackCfgs.map(cfg => Object.entries(ENGINE_MAP).find(([, c]) => c === cfg)[0]));
        const errors = [];
        const attempts = fallbackCfgs.map(cfg => ({
            label: cfg.scraper_name,
            run: () => runEngineSearch(cfg, submitRetryBudget(callDeadline).totalMs)
                .then(r => r.results, (e) => { errors.push(e); throw e; }),
        }));
        return { ...await raceEngineFallbacks(attempts), errors, attempted: attempts.length };
    };
    const scraperNameToEngineKey = (scraperName) => {
        if (!scraperName)
            return null;
        const found = Object.entries(ENGINE_MAP).find(([, cfg]) => cfg.scraper_name === scraperName);
        return found ? found[0] : null;
    };
    {
        const engineCfg = ENGINE_MAP[engine];
        let primaryResults = [];
        try {
            // FIX B: absorb a single transient "upstream SERP failure" ourselves
            // instead of surfacing it on the first hit — see withSingleSerpRetry above.
            //
            // scrape-transient-2026-10-21 follow-up (MEDIUM): pass submitRetryBudget()
            // so the retry is wall-clock aware on hosted and submitSearchScrapeTask's
            // own axios timeout for THIS attempt is capped by what remains of that
            // budget, never a flat 60s — see submit-retry.ts's doc comment.
            // review2 MEDIUM #2: pass `callDeadline` (established once at the top of
            // this function) so the submit budget shares ONE wall-clock budget with
            // the poll phase below, instead of each getting an independent
            // HOSTED_SAFE_CEILING_MS allotment.
            primaryResults = await withSingleSerpRetry((timeoutMs) => runEngineSearch(engineCfg, timeoutMs)
                .then(r => r.results), undefined, submitRetryBudget(callDeadline));
        }
        catch (err) {
            // H3: Only genuine auth/entitlement/quota failures mean the SERP endpoint is
            // "not available for this API key" (a permanent account-level condition). A
            // transient network blip (timeout, 5xx, DNS, ECONNRESET) must NOT be reported
            // as a permanent entitlement defect — that sends the agent/customer down a
            // false "contact support to enable SERP" path. Either way, every ENGINE
            // shares the same account/key, so these never trigger a cross-engine
            // fallback — switching engines cannot fix an account-level wall.
            //
            // Entitlement signals: HTTP 401/402/403, or an error message carrying a 40x
            // code / permission / quota / unauthorized / forbidden keyword.
            const status = err instanceof AxiosError ? err.response?.status : undefined;
            const msg = err instanceof Error ? err.message : "";
            // B1 review must-fix #2 (2026-09-21): a typed INSUFFICIENT_BALANCE must
            // rethrow BEFORE the prose-based entitlement check below — upstream balance
            // messages can carry entitlement-looking words ("no permission to consume"),
            // and demoting a balance error to SERP_UNAVAILABLE sends the agent to
            // "activate the Scraper API" when the product IS active and the fix is a
            // top-up. Structured classification outranks prose matching.
            if (err instanceof NovadaError && err.code === NovadaErrorCode.INSUFFICIENT_BALANCE) {
                throw err;
            }
            const isEntitlement = status === 401 || status === 402 || status === 403 ||
                /code 40[0-9]|permission|quota|unauthorized|forbidden|no permission/i.test(msg);
            if (isEntitlement) {
                return toolFailure(SERP_UNAVAILABLE);
            }
            // Already-classified account-level NovadaError (INVALID_API_KEY /
            // PRODUCT_UNAVAILABLE / INVALID_PARAMS from submitSearchScrapeTask)
            // passes through unchanged so its auth/quota semantics survive — never
            // demote a real auth error to a generic blip, and never burn 2 more
            // calls racing engines that will hit the identical wall.
            if (err instanceof NovadaError && err.code !== NovadaErrorCode.API_DOWN) {
                throw err;
            }
            // C1 (#39): the remaining class — API_DOWN (already-classified, e.g.
            // upstream 500 / code 10000 / no task_id) or a generic network error —
            // is engine-specific/transient, not account-level. Race the OTHER
            // engines instead of surfacing the first hit.
            const outcome = await raceOtherEngines(engineCfg.scraper_name);
            if (outcome.results.length === 0) {
                throwIfOutOfCredits(outcome.errors, outcome.attempted - outcome.errors.length); // an engine that found nothing did work
                // Never a silent 0 after a genuine upstream error: either fallback
                // results (handled below) or this honest, disclosed failure.
                throw makeNovadaError(NovadaErrorCode.API_DOWN, `Search temporarily unavailable on every engine tried (${enginesTried.join(", ")}) — upstream issue: ${sanitizeServerMsg(msg).slice(0, 200)}`);
            }
            primaryResults = outcome.results;
            servedByEngine = scraperNameToEngineKey(outcome.servedBy) ?? servedByEngine;
        }
        // C1 review round 2 (HIGH, cost): a clean, successful-but-EMPTY primary
        // result (no exception — the SERP genuinely has no hits) must NEVER
        // trigger the fallback race. Each race attempt is a real, separately
        // billed Scraper API submission (README: "every call bills your Novada
        // account balance directly") — racing 2 more engines on every merely-
        // narrow/niche query that legitimately returns 0 results would silently
        // triple the billed cost of the common case for zero benefit (a
        // genuinely empty SERP on google is not evidence duckduckgo/yandex has
        // the page). The fallback race above only ever runs when the primary
        // attempt itself THREW a transient (non-account-level) error — the only
        // signal that switching engines might actually help. A clean empty is
        // reported honestly below (broaden the query / try another engine
        // explicitly), with zero extra billed calls. Same rule for
        // novada_research's searchWithFallback (research.ts) — one rule, both
        // callers, not two independently-tunable cost policies.
        scraperResults = primaryResults;
    }
    let results = scraperResults;
    // G3: engines an agent could still switch to — every engine hint below
    // (empty branch, all-urls-unavailable warning) lists only these, never the
    // engine that was just used (068 suggested engine="google" after google).
    const untriedEngines = [...SCRAPER_SEARCH_ENGINES].filter(e => !enginesTried.includes(e));
    // G3 (2026-12-07, Q-quality I-02): every upstream row is accounted for —
    // upstream_rows = returned + Σ dropped[reason]. Rows without a usable url
    // are never dropped here (kept + flagged url_unavailable upstream of this
    // point); the only removals are the named reasons below, and each is
    // counted. Disclosed whenever the response is not simply "all N upstream
    // rows returned", so "requested:5 returned:1" can no longer be mistaken for
    // a silent drop when upstream itself sent one row (089), and a fully
    // resolved response keeps its pre-G3 header byte-for-byte.
    const upstreamRows = scraperResults.length;
    const dropped = {};
    const countDrop = (reason, before, after) => {
        if (before > after)
            dropped[reason] = before - after;
    };
    // Filters that shape the upstream request or the returned set — shared by
    // the empty branch (to say which filters produced 0 rows) and the markdown
    // header below.
    const filterLabels = [];
    if (params.country)
        filterLabels.push(`country:${params.country}`);
    if (params.time_range)
        filterLabels.push(`time:${params.time_range}`);
    if (params.start_date || params.end_date) {
        filterLabels.push(`dates:${params.start_date || "*"}→${params.end_date || "*"}`);
    }
    if (params.include_domains?.length)
        filterLabels.push(`only:${params.include_domains.join(",")}`);
    if (params.exclude_domains?.length)
        filterLabels.push(`exclude:${params.exclude_domains.join(",")}`);
    if (params.source_type && params.source_type !== "any")
        filterLabels.push(`source:${params.source_type}`);
    if (params.exclude_social)
        filterLabels.push(`exclude_social:true`);
    // exclude_social: hard-drop social/PR results post-fetch. Applied before the
    // empty-check; the drop is counted, so an all-social SERP is reported as
    // "N upstream rows, all excluded", never as "no results".
    if (params.exclude_social) {
        const before = results.length;
        results = results.filter(r => !isSocialOrPr(r.url || r.link));
        countDrop("excluded_social", before, results.length);
    }
    const droppedStr = () => {
        const parts = Object.entries(dropped).map(([k, v]) => `${k}=${v}`);
        return parts.length ? `dropped:${parts.join(",")}` : "";
    };
    if (results.length === 0) {
        // F16: honour format="json" in the empty-results branch — previously always emitted
        // markdown which caused JSON.parse to throw on the caller side.
        // NOV-682: surface truncation on the zero-result path too — otherwise an
        // agent retrying the same over-long query never learns it was modified.
        //
        // G3: two different situations, never conflated:
        //   upstream_rows == 0 → upstream genuinely sent no rows: "No results found",
        //     naming any active filter (068: time_range:week returned 0 rows for a
        //     query that has results without it) as the first thing to relax.
        //   upstream_rows > 0  → rows existed and OUR post-filter removed them all:
        //     say so, with the count and the filter — never "No results found".
        // The engine hint only names engines NOT already tried (068 told the agent
        // to try engine="google" — the engine it had just used).
        const engineHint = untriedEngines.length
            ? `Try a different engine: ${untriedEngines.map(e => `engine="${e}"`).join(" or ")}.`
            : "";
        const hasDateFilter = Boolean(params.time_range || params.start_date || params.end_date);
        const hasDomainFilter = Boolean(params.include_domains?.length || params.exclude_domains?.length);
        const removedByUs = upstreamRows > 0;
        const headline = removedByUs
            ? `All ${upstreamRows} upstream result(s) for "${params.query}" were removed by exclude_social=true (social/PR domains) — retry without exclude_social to see them.`
            : `No results found for: "${params.query}"`;
        const hints = removedByUs
            ? [
                "Retry without exclude_social=true to see the social/PR results upstream returned",
                "Or use source_type=\"research\"/\"official\" to bias the SERP itself away from social/PR domains",
            ]
            : [
                ...(hasDateFilter
                    ? [`Upstream returned 0 rows with the date filter (${filterLabels.filter(f => f.startsWith("time:") || f.startsWith("dates:")).join(", ")}) — widen or drop time_range/start_date/end_date before concluding nothing exists`]
                    : []),
                ...(hasDomainFilter ? ["Drop or widen include_domains/exclude_domains"] : []),
                "Try a broader or rephrased query",
                ...(engineHint ? [engineHint] : []),
                "Use novada_research for multi-source investigation",
                "Use novada_map + novada_extract if you have a known site",
            ];
        const agentInstruction = removedByUs
            ? `0 of ${upstreamRows} upstream results remain after exclude_social. Retry without exclude_social, or use novada_research for multi-source investigation.`
            : `No results found. ${hasDateFilter ? "Widen or drop the date filter first, then try " : "Try "}rephrasing the query${engineHint ? ", switching engine" : ""}, or using novada_research for multi-source investigation.`;
        let emptyResult;
        if (params.format === "json") {
            const emptyJson = {
                status: "ok",
                result_count: 0,
                results: [],
                query: params.query,
                engine: `${engine} (via scraper-api)`,
                search_id: `search-${Date.now()}-${++_searchCounter}`,
                upstream_rows: upstreamRows,
                hints,
                agent_instruction: agentInstruction,
            };
            if (Object.keys(dropped).length)
                emptyJson.dropped = dropped;
            if (filterLabels.length)
                emptyJson.filters = filterLabels;
            if (queryTruncated)
                emptyJson.query_truncated = queryTruncated;
            // C1: when the fallback race was actually attempted, disclose every
            // engine tried — this "0 results" is an honest, cross-engine-confirmed
            // empty SERP, not just one engine's miss.
            if (enginesTried.length > 1)
                emptyJson.engines_tried = enginesTried;
            emptyResult = JSON.stringify(emptyJson, null, 2);
        }
        else {
            const headerParts = [
                `results:0`,
                `engine:${engine}`,
                ...(enginesTried.length > 1 ? [`engines_tried:${enginesTried.join(",")}`] : []),
                ...(queryTruncated ? [queryTruncated] : []),
                `upstream_rows:${upstreamRows}`,
                ...(droppedStr() ? [droppedStr()] : []),
                ...filterLabels,
            ];
            emptyResult = [
                `## Search Results`,
                headerParts.join(" | "),
                ``,
                headline,
                ``,
                `## Agent Hints`,
                ...hints.map(h => `- ${h}`),
            ].join("\n");
        }
        // Cache empty results too so repeated calls don't re-poll the API
        _searchCache.set(cacheKey, { result: emptyResult, ts: Date.now() });
        if (_searchCache.size > 100) {
            const oldest = [..._searchCache.entries()].sort((a, b) => a[1].ts - b[1].ts)[0];
            _searchCache.delete(oldest[0]);
        }
        return emptyResult;
    }
    // Dedup by URL before scoring — upstream SERPs (and over-fetching) can repeat
    // the same link. Keep first occurrence; url-less (flagged url_unavailable)
    // rows are kept as-is. Removed duplicates are counted (G3).
    const seenUrls = new Set();
    const beforeDedup = results.length;
    results = results.filter(r => {
        const u = r.url || r.link;
        if (!u)
            return true;
        const key = u.toLowerCase();
        if (seenUrls.has(key))
            return false;
        seenUrls.add(key);
        return true;
    });
    countDrop("duplicate", beforeDedup, results.length);
    // Rerank by relevance to query, with bounded intent-gated domain-authority signal,
    // then enforce num as a hard ceiling (slice). This makes every engine — including
    // duckduckgo, which can over-return — respect num. When fewer than requested are
    // genuinely available we surface a scarcity hint (requested:N returned:M) below.
    const reranked = rerankResults(results, params.query, effectiveIntent).slice(0, requestedNum);
    countDrop("more_available", results.length, reranked.length);
    const scarcity = reranked.length < requestedNum
        ? `requested:${requestedNum} returned:${reranked.length}`
        : "";
    // G3: disclose the accounting whenever returned != upstream rows (or fewer
    // than requested came back) — silent only for the plain "all N upstream
    // rows returned, N >= num" case, whose header is unchanged.
    const showAccounting = reranked.length !== upstreamRows || scarcity !== "";
    // search-goto-links-2026-11-04 (G3: counted over the RETURNED rows only, so
    // it is always a subset of results — 088 showed goto_links_unresolved:7 on a
    // 5-row response because it counted the rows num later sliced off).
    const unresolvedGotoLinks = reranked.filter((r) => r.url_unavailable === true && r.url_unavailable_reason === undefined).length;
    // search-goto-links-2026-11-04 follow-up (SOP item 2): when EVERY result in
    // this batch had its Google redirect link resolved to nothing, the response
    // still carries real title/snippet content (retention policy — see
    // resolveGoogleLinksInPlace) but has ZERO working urls. That must never look
    // like a silent, near-empty success — surface it as an explicit warning in
    // both json and markdown below.
    const allUrlsUnavailable = reranked.length > 0 && reranked.every((r) => r.url_unavailable === true);
    // 0.9.57 follow-up: rows kept url_unavailable whose Google redirect can
    // still be followed carry it in redirect_url — say what it is, once.
    const redirectRows = reranked.filter((r) => r.url_unavailable === true && typeof r.redirect_url === "string" && r.redirect_url !== "").length;
    const redirectUrlHint = "Results without url have redirect_url: a Google redirect that reaches the page when followed " +
        "(e.g. novada_extract redirect_url); it is not the destination address.";
    // G3 round 2: word the warning by REASON — a row upstream sent with no link
    // is not a Google redirect failure — and only suggest engines not already
    // tried (same rule as the empty branch's engine hint).
    let urlUnavailableWarning = "";
    if (allUrlsUnavailable) {
        const noLinkRows = reranked.filter((r) => r.url_unavailable_reason === "no_link").length;
        const gotoRows = reranked.length - noLinkRows;
        const tryOther = untriedEngines.length ? `, or try ${untriedEngines.map(e => `engine="${e}"`).join(" / ")}` : "";
        urlUnavailableWarning = noLinkRows === 0
            ? `all ${reranked.length} result(s) could not be resolved to a real URL — Google's redirect-resolution ` +
                `step failed for every result in this batch (titles and snippets are still included). ` +
                `This is usually transient upstream rate-limiting — retry${tryOther}.`
            : `none of the ${reranked.length} result(s) has a usable URL — ${gotoRows} unresolved Google redirect(s), ` +
                `${noLinkRows} row(s) upstream sent with no link (titles and snippets are still included). Retry${tryOther}.`;
    }
    // P1-7: Auto-extract content from top N results when extract_options is provided
    // P2-1: enrich_top shorthand — equivalent to extract_options: { top_n: 1 }
    // Round 6 (review HIGH, class fix): this used to detect a failed extraction by
    // re-deriving its OWN copy of extract.ts's failure-heading text
    // (EXTRACT_FAILED_SENTINEL/EXTRACT_ERROR_SENTINEL, independently duplicated from
    // research.ts's equally-hardcoded copy of the same strings). Both broke silently
    // the moment toolFailure() started prepending an invisible marker ahead of that
    // text. novadaExtract is called in-process here, OUTSIDE the one transport choke
    // point (applyHonestFailureFlag) — this consumer must detect failure via
    // isToolFailure() itself, the same helper every other in-process consumer uses,
    // not a parallel text-literal copy.
    if (params.extract_options || params.enrich_top) {
        const opts = params.extract_options ?? { top_n: 1, format: "markdown" };
        const topN = opts.top_n ?? (params.enrich_top ? 1 : 3);
        const urlsToExtract = reranked.slice(0, topN)
            .map(r => r.url || r.link)
            .filter((u) => Boolean(u));
        const extractResults = await Promise.all(urlsToExtract.map(async (url) => {
            try {
                const rawContent = await novadaExtract({
                    url,
                    format: opts.format ?? "markdown",
                    render: "auto",
                    fields: opts.fields,
                    max_chars: opts.max_chars,
                }, apiKey);
                // F6b / C4: a failed extraction must never propagate into extracted_content.
                // Round 6: isToolFailure() is the ONLY failure signal now — checked BEFORE
                // any text manipulation, never derived from the message's wording.
                if (isToolFailure(rawContent)) {
                    const errorText = stripToolFailureMark(rawContent);
                    return { url, content: null, extract_error: errorText.slice(0, 300), ok: false, sentinel: true };
                }
                const content = stripToolFailureMark(rawContent);
                // Strip the output-save prefix that novadaExtract prepends (📁 ...)
                const rawText = content.replace(/^📁[^\n]*\n\n/, "");
                // F6a: When BOTH extract_options.format==="json" AND the outer params.format==="json",
                // JSON.parse the content so extracted_content is a nested object in the JSON output.
                // When the outer format is markdown, keep rawText as a string so the markdown renderer
                // can push it into lines[] without producing "[object Object]" — the raw JSON text is
                // still re-parseable by callers who want it.
                if (opts.format === "json" && params.format === "json") {
                    try {
                        const parsed = JSON.parse(rawText);
                        return { url, content: parsed, ok: true, sentinel: false };
                    }
                    catch {
                        // Fallback: return raw string if it's not valid JSON
                        return { url, content: rawText, ok: true, sentinel: false };
                    }
                }
                return { url, content: rawText, ok: true, sentinel: false };
            }
            catch (err) {
                return { url, content: null, extract_error: String(err), ok: false, sentinel: false };
            }
        }));
        for (const er of extractResults) {
            const result = reranked.find(r => (r.url || r.link) === er.url);
            if (result) {
                if (er.ok) {
                    result.extracted_content = er.content;
                }
                else {
                    result.extract_error = er.extract_error;
                }
            }
        }
    }
    // ── F15: time_range / date-window annotation ──────────────────────────────
    // After receiving upstream results, when time_range or start/end_date is set,
    // parse each result's published date and annotate within_time_range.
    // Results with unparseable dates get within_time_range:null (not false).
    // Out-of-window results are flagged but kept — the caller decides whether to drop.
    let outOfWindowCount = 0;
    if (params.time_range || params.start_date || params.end_date) {
        const now = Date.now();
        // Build the window boundaries (ms)
        let windowStart = null;
        let windowEnd = null;
        if (params.time_range) {
            const MS = {
                day: 24 * 60 * 60 * 1000,
                week: 7 * 24 * 60 * 60 * 1000,
                month: 30 * 24 * 60 * 60 * 1000,
                year: 365 * 24 * 60 * 60 * 1000,
            };
            windowStart = now - (MS[params.time_range] ?? 0);
            windowEnd = now;
        }
        if (params.start_date) {
            const t = Date.parse(params.start_date);
            if (!isNaN(t))
                windowStart = t;
        }
        if (params.end_date) {
            const t = Date.parse(params.end_date);
            // end_date is inclusive — set to end of that day
            if (!isNaN(t))
                windowEnd = t + 24 * 60 * 60 * 1000 - 1;
        }
        for (const r of reranked) {
            const dateStr = r.published || r.date;
            if (!dateStr)
                continue; // no date — leave unset (treated as null implicitly)
            const ts = Date.parse(dateStr);
            if (isNaN(ts)) {
                // Unparseable date — within_time_range:null (never false)
                r.within_time_range = null;
                continue;
            }
            const inWindow = (windowStart === null || ts >= windowStart) &&
                (windowEnd === null || ts <= windowEnd);
            r.within_time_range = inWindow ? true : false;
            if (!inWindow)
                outOfWindowCount++;
        }
    }
    // ── JSON output mode ──────────────────────────────────────────────────────
    // C1 (#39): disclose which engine ACTUALLY served these results — defaults
    // to the requested `engine`, but reflects a fallback engine once one served.
    const engineLabel = `${servedByEngine} (via scraper-api)`;
    // FIX-6: Emit a search_id on every search so novada_search_feedback can reference it
    const searchId = `search-${Date.now()}-${++_searchCounter}`;
    if (params.format === "json") {
        // F6b: Count sentinel-triggered extract failures to determine outer status
        const enrichFailedCount = reranked.reduce((acc, r) => {
            const rExt = r;
            // A result has a sentinel failure if it has extract_error but no extracted_content
            return acc + (rExt.extract_error !== undefined && rExt.extracted_content === undefined ? 1 : 0);
        }, 0);
        // 0.9.57 (12-14 C N13): never point the agent at results[0].url when that
        // url is null (url_unavailable) — name the first result that has one, or
        // say that none has. Unchanged text when results[0] is usable.
        const firstUsable = reranked.findIndex((r) => Boolean(r.url || r.link));
        const firstRedirect = reranked.findIndex((r) => typeof r.redirect_url === "string" && r.redirect_url !== "");
        const extractStep = firstUsable >= 0
            ? `Call novada_extract with results[${firstUsable}].url to read the full page.`
            : firstRedirect >= 0
                ? `No result has a usable url (every result is url_unavailable) — call novada_extract with results[${firstRedirect}].redirect_url to reach the page through its Google redirect, or retry the search.`
                : `No result has a usable url (every result is url_unavailable) — retry the search before calling novada_extract.`;
        const redirectNote = redirectRows > 0 ? ` ${redirectUrlHint}` : "";
        const jsonResult = {
            // F6b: status is "partial" when any enrichment extraction failed via sentinel
            status: enrichFailedCount > 0 ? "partial" : "ok",
            query: params.query,
            engine: engineLabel,
            source: "live",
            search_id: searchId,
            result_count: reranked.length,
            results: reranked.map((r, i) => {
                const url = r.url || r.link;
                // G-2: wrap the snippet (free-text body from the SERP) — not `title`, which
                // is short markdown/JSON-anchor text with lower prose-injection surface and,
                // in the markdown branch below, sits inside a `[title](url)` link where the
                // multi-line delimiter would corrupt the link syntax. `rank`/`url`/`published`
                // are our own or purely structural fields, never wrapped.
                const rawSnippet = r.description || r.snippet || "";
                const result = {
                    rank: i + 1,
                    title: r.title || "Untitled",
                    url: url ? decodeBingRedirect(url) : null,
                    snippet: rawSnippet ? wrapUntrusted(rawSnippet, url || "search result") : "",
                };
                // search-goto-links-2026-11-04 follow-up: this result's Google redirect
                // could not be resolved — url is already null above; flag WHY explicitly
                // so an agent doesn't read a missing url as "this result simply has none".
                if (r.url_unavailable) {
                    result.url_unavailable = true;
                    // G3: only the no-link case carries a reason; absent = Google redirect unresolved.
                    if (r.url_unavailable_reason)
                        result.url_unavailable_reason = r.url_unavailable_reason;
                    // 0.9.57 follow-up: the followable Google redirect, in its own field.
                    if (typeof r.redirect_url === "string" && r.redirect_url !== "")
                        result.redirect_url = r.redirect_url;
                }
                if (r.published || r.date)
                    result.published = r.published || r.date;
                // F15: include within_time_range annotation when present
                const rAnnot = r;
                if (rAnnot.within_time_range !== undefined) {
                    result.within_time_range = rAnnot.within_time_range;
                }
                // Include extracted content if present (from extract_options or enrich_top)
                const rExt = r;
                if (rExt.extracted_content !== undefined)
                    result.extracted_content = rExt.extracted_content;
                if (rExt.extract_error)
                    result.extract_error = rExt.extract_error;
                return result;
            }),
            // TOW2-240 / search-C: only emit the feedback instruction when the tool is
            // reachable in the current runtime (defaults true → npm server unchanged).
            // On the hosted endpoint feedbackToolAvailable=false so the agent is never
            // told to call a tool that is not in the hosted 15-tool whitelist.
            agent_instruction: (options?.feedbackToolAvailable ?? true)
                ? `Search complete. search_id: ${searchId} — pass to novada_search_feedback to record quality. ${extractStep} Call novada_research for deeper multi-source investigation.${redirectNote}`
                : `Search complete. ${extractStep} Call novada_research for deeper multi-source investigation.${redirectNote}`,
        };
        // F6b: surface the count of enrichment failures when non-zero
        if (enrichFailedCount > 0) {
            jsonResult.enrich_failed_count = enrichFailedCount;
        }
        // F15: add a top-level warning when any results fall outside the requested window
        if (outOfWindowCount > 0) {
            jsonResult.time_range_warning = `${outOfWindowCount} of ${reranked.length} results fall outside the requested time_range — upstream freshness filter is best-effort`;
        }
        // Surface a scarcity signal when fewer than `num` results were genuinely
        // available, so agents don't assume the ceiling was hit.
        if (scarcity)
            jsonResult.scarcity = scarcity;
        // G3: upstream_rows = result_count + Σ dropped (see showAccounting above).
        if (showAccounting) {
            jsonResult.upstream_rows = upstreamRows;
            if (Object.keys(dropped).length)
                jsonResult.dropped = dropped;
        }
        if (queryTruncated)
            jsonResult.query_truncated = queryTruncated;
        // search-goto-links-2026-11-04: count of results whose Google redirect link
        // could not be resolved to a real URL — retained (url_unavailable:true on
        // the item above), never silently dropped from result_count.
        if (unresolvedGotoLinks > 0)
            jsonResult.goto_links_unresolved = unresolvedGotoLinks;
        // search-goto-links-2026-11-04 follow-up (SOP item 2): an explicit, honest
        // signal for the degenerate case — every result in this batch has no
        // working url. Titles/snippets are still present; this is NOT the same as
        // a genuinely empty SERP, so it must not look like one.
        if (allUrlsUnavailable) {
            jsonResult.url_resolution_warning = urlUnavailableWarning.charAt(0).toUpperCase() + urlUnavailableWarning.slice(1);
        }
        // Wire output save — best-effort, never breaks the tool.
        // Inject output_saved as a field so JSON remains valid and parseable.
        // FIX-1: Redact home path from output_saved before embedding in agent-visible JSON.
        try {
            const outputResult = await saveOutput({
                tool: "search",
                hint: params.query?.slice(0, 30) || "search",
                format: "json",
                data: { query: params.query, engine: params.engine, results: reranked },
                project: params.project,
            });
            jsonResult.output_saved = redactSecrets(outputResult.filePath);
        }
        catch { /* best-effort */ }
        const finalResult = JSON.stringify(jsonResult, null, 2);
        _searchCache.set(cacheKey, { result: finalResult, ts: Date.now() });
        if (_searchCache.size > 100) {
            const oldest = [..._searchCache.entries()].sort((a, b) => a[1].ts - b[1].ts)[0];
            _searchCache.delete(oldest[0]);
        }
        return finalResult;
    }
    // Active filters summary for agent metadata
    const activeFilters = [...filterLabels];
    if (scarcity)
        activeFilters.push(scarcity);
    // G3: upstream_rows = results + Σ dropped (see showAccounting above).
    if (showAccounting) {
        activeFilters.push(`upstream_rows:${upstreamRows}`);
        if (droppedStr())
            activeFilters.push(droppedStr());
    }
    if (queryTruncated)
        activeFilters.push(queryTruncated);
    if (unresolvedGotoLinks > 0)
        activeFilters.push(`goto_links_unresolved:${unresolvedGotoLinks}`);
    const filterStr = activeFilters.length ? ` | ${activeFilters.join(" | ")}` : "";
    const lines = [
        `## Search Results`,
        `results:${reranked.length} | engine:${engineLabel} | source: live | reranked:true | search_id:${searchId}${filterStr}`,
        ``,
    ];
    // search-goto-links-2026-11-04 follow-up (SOP item 2): same honest,
    // never-silent warning as the json branch above — placed right under the
    // header so it can't be missed, before the (still-present) results below.
    if (allUrlsUnavailable) {
        lines.push(`**Warning:** ${urlUnavailableWarning}`, ``);
    }
    lines.push(`---`, ``);
    // Item 3: track seen snippets to detect when Google falls back to the same
    // meta-description for multiple results. Duplicates are NOT dropped (the result
    // still has value) but are flagged with a note so agents aren't misled.
    const seenSnippets = new Set();
    for (let i = 0; i < reranked.length; i++) {
        const r = reranked[i];
        const rawUrl = r.url || r.link;
        // search-goto-links-2026-11-04 follow-up + G3 (2026-12-07): a url-less
        // row is always flagged url_unavailable by parseAndResolveScraperSearchResults
        // (unresolved Google redirect, or upstream sent no link) — render its
        // title/snippet WITHOUT a link. Never skip it: the header already counts
        // it in results:N, so skipping would be a silent drop.
        let url = rawUrl ? decodeBingRedirect(rawUrl) : "";
        // Item 2: strip inline HTML tags from snippets preserving word-boundary spaces.
        // Tag-boundary joins (e.g. <b>is</b> an) without a space produce "isan". Replace
        // each tag with a single space then collapse runs so we don't introduce double-spaces.
        const rawSnippet = (r.description || r.snippet || "")
            .replace(/<[^>]*>/g, " ")
            .replace(/  +/g, " ")
            .trim();
        // Strip trailing UI text ("Read more", "More")
        const fullSnippet = rawSnippet
            .replace(/\.{3}\s*Read\s+more\s*$/i, "...")
            .replace(/\s+Read\s+more\s*$/i, "")
            .replace(/\s+More\s*$/i, "")
            .trim();
        // Item 3: detect duplicate snippets (Google meta-description fallback).
        // Normalise to lower-case for the equality check; keep the original text.
        const snippetKey = fullSnippet.toLowerCase().slice(0, 200);
        const isDuplicate = snippetKey.length > 0 && seenSnippets.has(snippetKey);
        if (snippetKey.length > 0)
            seenSnippets.add(snippetKey);
        const snippetDisplay = isDuplicate ? `${fullSnippet} [snippet repeated — upstream fallback]` : fullSnippet;
        const cleanSnippet = snippetDisplay.length > 400
            ? snippetDisplay.slice(0, 397) + "..."
            : snippetDisplay || "No description";
        if (url) {
            lines.push(`## ${i + 1}. [${r.title || "Untitled"}](${url})`);
        }
        else {
            // url_unavailable: never render an empty markdown link "[title]()".
            lines.push(`## ${i + 1}. ${r.title || "Untitled"}`);
            lines.push(r.url_unavailable_reason === "no_link"
                ? `url: unavailable (upstream returned no link for this result)`
                : `url: unavailable (Google's redirect link could not be resolved)`);
            // 0.9.57 follow-up: labelled as a redirect, never as the url.
            if (typeof r.redirect_url === "string" && r.redirect_url !== "") {
                lines.push(`redirect_url: ${r.redirect_url} (Google redirect — reaches the page when followed, e.g. novada_extract; not the destination address)`);
            }
        }
        if (r.published || r.date)
            lines.push(`published: ${r.published || r.date}`);
        // G-2: "No description" is OUR fallback (no fetched text exists) — leave it
        // unwrapped. A genuine snippet is fetched-from-web free text.
        lines.push(cleanSnippet === "No description" ? cleanSnippet : wrapUntrusted(cleanSnippet, url || "search result"));
        // extracted_content is always a string here (markdown path): either raw text, raw JSON string,
        // or null. The cast reflects this — the object case only arises in the JSON output path above.
        const rExt = r;
        if (rExt.extracted_content != null) {
            lines.push(`extracted_content:`);
            lines.push(rExt.extracted_content);
        }
        if (rExt.extract_error) {
            lines.push(`extract_error: ${rExt.extract_error}`);
        }
        // F15 / C9: render per-result freshness annotation in markdown when any time filter is active.
        // Previously gated on time_range only; start_date/end_date callers also compute within_time_range
        // annotations but the gate suppressed the per-result lines for them.
        if ((params.time_range || params.start_date || params.end_date) && rExt.within_time_range !== undefined) {
            lines.push(`within_time_range: ${rExt.within_time_range}`);
        }
        lines.push("");
    }
    // F15: surface time_range_warning in markdown output when stale results were returned
    if (outOfWindowCount > 0) {
        lines.push(`time_range_warning: ${outOfWindowCount} of ${reranked.length} results fall outside the requested time_range — upstream freshness filter is best-effort`);
        lines.push(``);
    }
    lines.push(`---`);
    lines.push(`## Next Steps`);
    lines.push(`result_count: ${reranked.length}`);
    const topUrls = reranked.slice(0, 5).map((r, i) => `  [${i + 1}] ${r.url || r.link || "(url unavailable)"}`).join("\n");
    lines.push(`top_urls:\n${topUrls}`);
    lines.push(`- Reranked by relevance + bounded authority signal (*.gov, *.edu, arxiv.org, reuters.com …). Override: source_type or exclude_social=true.`);
    lines.push(`- Read a result in full: novada_extract with its url`);
    if (redirectRows > 0)
        lines.push(`- ${redirectUrlHint}`);
    lines.push(`- Deeper multi-source research: novada_research`);
    lines.push(`agent_instruction: Search complete. Call novada_extract with any url above to read the full page. Call novada_research for deeper multi-source investigation.`);
    lines.push(``);
    lines.push(`## Agent Memory`);
    const topResult = reranked[0];
    const topTitle = topResult?.title || "Untitled";
    const topUrl = topResult?.url || topResult?.link || "N/A";
    lines.push(`remember: Top result for '${params.query}': ${topTitle} — ${topUrl}`);
    let finalResult = lines.join("\n");
    // Wire output save — best-effort, never breaks the tool.
    // Prepend the file path to the HEADER so agents that truncate long responses still see it.
    // FIX-1: Redact the absolute path before embedding in agent-visible output.
    let savePrefix = "";
    try {
        const outputResult = await saveOutput({
            tool: "search",
            hint: params.query?.slice(0, 30) || "search",
            format: "json",
            data: { query: params.query, engine: params.engine, results: reranked },
            project: params.project,
        });
        // Only emit prefix when a file was actually written (filePath is empty on hosted)
        if (outputResult.filePath) {
            const safePath = redactSecrets(outputResult.filePath);
            savePrefix = `📁 ${safePath}\n\n`;
        }
    }
    catch { /* best-effort */ }
    finalResult = savePrefix + finalResult;
    _searchCache.set(cacheKey, { result: finalResult, ts: Date.now() });
    if (_searchCache.size > 100) {
        const oldest = [..._searchCache.entries()].sort((a, b) => a[1].ts - b[1].ts)[0];
        _searchCache.delete(oldest[0]);
    }
    return finalResult;
}
// FIX A (2026-07-30): unwrapBingUrl moved to src/utils/url.ts as the shared,
// exported `decodeBingRedirect` — research.ts needed the same decode (its
// bing.com fallback engine's result URLs were reaching the agent as raw
// ck/a tracking redirects, never routed through this file's decoder) and a
// second private copy would have drifted. See utils/url.ts for the
// implementation, fail-safe behavior, and provenance notes.
//# sourceMappingURL=search.js.map