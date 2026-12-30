import * as cheerio from "cheerio";
import { AsyncLocalStorage } from "node:async_hooks";
import { fetchWithRetry, fetchViaProxy, fetchWithRender, extractMainContent, extractFullPageContent, extractTitleFrom, extractDescriptionFrom, extractLinksFrom, detectJsHeavyContent, detectBotChallenge, identifyAntiBot, fetchViaBrowser, isBrowserConfigured, extractStructuredDataFrom, scoreExtraction, qualityLabel, lookupDomain, extractFields, isPdfResponse, extractPdf, USER_AGENT, detectKuferAvailability, truncatePreservingTable, stripBoilerplate } from "../utils/index.js";
import { matchHeadingSectionWithReason } from "../utils/fields.js";
import { saveOutput } from "../utils/output.js";
import { makeNovadaError, NovadaErrorCode, redactSecrets, summarizeAggregateError, isBlockClassFetchFailure, throwIfOutOfCredits, toolFailure, isToolFailure, stripToolFailureMark, getToolFailureReason } from "../_core/errors.js";
import { getCached, setCached } from "../_core/session-cache.js";
import { detectBlockPage } from "../utils/http.js";
import { getEffectiveApiKey, getWebUnblockerKey, getBrowserWs, getProxyCredentials } from "../utils/credentials.js";
import { getRouteHint, recordRouteSuccess } from "../_core/route-memory.js";
import { TIMEOUTS } from "../config.js";
import { CATALOG_BY_DOMAIN } from "../data/scraper_catalog.js";
import { isBrowserTransportAvailable, getBrowserUnavailableError } from "../utils/runtime.js";
import { wrapUntrusted } from "../utils/untrusted.js";
export { detectJsHeavyContent } from "../utils/index.js";
// ─── 0.9.58 (F2): content_ok for in-process callers ─────────────────────────────
// novada_research calls novadaExtract in-process and gets markdown back. content_ok is
// computed once in extractSingleInner (the `const contentOk` below) and otherwise only
// printed as header text, which a consumer must never parse (same rule as isToolFailure:
// a structured signal, not the heading). This hands the VALUE to the caller instead, through
// a per-call async context: no change to novadaExtract's signature, output or calls.
// The raw text/markdown/JSON passthrough returns print no content_ok at all; they record
// rawPassthroughContentOk (review M1), so every success return of a single-URL call has a verdict.
const contentOkSlot = new AsyncLocalStorage();
/**
 * Runs `run` (one in-process single-URL novadaExtract call) and returns its value together
 * with extract's own content_ok verdict for that call. Each call has its own slot, so
 * concurrent calls never see each other's verdict.
 *
 * The verdict is only meaningful for a NON-failure result: check isToolFailure() on the value
 * first (research does). `contentOk` is null when the call ended before any verdict (a fetch
 * error, a redirect-away, a ceiling abort). A failure returned AFTER the verdict line (the
 * boilerplate-stub and block-page failures in the final quality gate) leaves false recorded.
 * Batch calls (2+ URLs) share one slot and must not be run inside this.
 */
export async function withContentOk(run) {
    const slot = { contentOk: null };
    const value = await contentOkSlot.run(slot, run);
    return { value, contentOk: slot.contentOk };
}
/** Records extract's content_ok verdict for the enclosing withContentOk() call; a no-op
 *  outside one. Called where extract decides content_ok; exported so a test double that
 *  stands in for novadaExtract can give its verdict the same way. */
export function recordContentOk(contentOk) {
    const slot = contentOkSlot.getStore();
    if (slot)
        slot.contentOk = contentOk;
}
/** 0.9.58 (review M1): the content_ok verdict of a raw text/markdown/JSON passthrough, whose
 *  output prints no quality or content_ok value. Its body IS the live page, verbatim, so it is
 *  usable when it is non-empty and not a boilerplate stub (a "502 Bad Gateway" or
 *  cookie-wall body: the same signature table the HTML path's boilerplate check uses). */
function rawPassthroughContentOk(body) {
    return body.trim().length > 0 && !hasBoilerplateOnlySignature(body);
}
/**
 * Default character ceiling applied to extracted content when the caller does not
 * pass max_chars. Matches docs (novada-mcp-documentation.md) and the extract test
 * suite, and aligns with extractMainContent's internal 25000 cap so a default
 * extraction never double-truncates. Hoisted to module scope so the single-URL
 * path, the PDF slice, and any future call site share one source of truth.
 */
const MAX_CHARS_DEFAULT = 25000;
/**
 * F17 (2026-09-10 audit): extractMainContent has an INTERNAL default cap of 25000 chars.
 * When extract.ts relied on it (clean=true path), the content arrived pre-capped and the
 * flagged display-truncation check below (`displayContent.length > maxChars`) never
 * fired — a silent ~25K truncation with the schema-promised `content_truncated:true` +
 * `total_chars` flags never emitted (wikipedia row, eval F17). The PDF pre-slice was a
 * second member of the same class. Fix: extract.ts call sites pass an effectively
 * unbounded cap so the FLAGGED display truncation is the single truncation authority
 * (matching extractFullPageContent, which has no internal cap at all) and `total_chars`
 * reports the honest full length.
 */
const UNCAPPED_EXTRACT_CHARS = Number.MAX_SAFE_INTEGER;
/**
 * F15 (2026-09-10 audit): the readability/Turndown parse path can crash on hostile
 * real-world markup (amazon.com/dp/B0CX23V2ZK → raw "TypeError: Cannot read properties
 * of undefined (reading 'parentNode')" surfaced verbatim to the agent). Wrap the content
 * extraction so a parser crash becomes a CLASSIFIED parse-failure (PARSE_FAILED) whose
 * message getSuggestedFix recognizes — the fix bypasses the parser (format="html")
 * instead of re-inviting the same crash or blaming access/rendering.
 */
function extractContentSafe(html, url, useFullPage) {
    try {
        return useFullPage
            ? extractFullPageContent(html, url)
            : extractMainContent(html, url, UNCAPPED_EXTRACT_CHARS);
    }
    catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw makeNovadaError(NovadaErrorCode.PARSE_FAILED, `Content parse failed: the page's HTML crashed the readability/markdown parser (${detail}). ` +
            `The fetch itself succeeded — this is a parser limitation on this page's markup, not an access or rendering problem.`, `url:${url} parser crash in ${useFullPage ? "extractFullPageContent" : "extractMainContent"}`);
    }
}
/**
 * #41/#2 (2026-11-19): collapse one tier's failure to a short, redacted, single-line
 * string for the ladder's "name every tier tried" message — shared by every tier
 * entry in the static→render→browser loop so each leg is capped/redacted the same way
 * buildEscalationFailedInstruction already caps its one render-error slot.
 */
function oneLineErr(err, maxChars = 150) {
    const msg = err instanceof Error ? err.message : String(err);
    return redactSecrets(msg).replace(/\s+/g, " ").trim().slice(0, maxChars);
}
/**
 * F14 (2026-09-10 audit): the honest agent_instruction for a render escalation whose
 * FETCH failed (401/5xx/thrown) — shared by the markdown path (via
 * buildContextualAgentInstruction) and the JSON path so the two can never diverge.
 * ASSERT_INVARIANT: never recommends render="render" — that mode just failed.
 */
function buildEscalationFailedInstruction(escalationError, browserConfigured) {
    const err = escalationError
        ? ` (${redactSecrets(escalationError).replace(/\s+/g, " ").trim().slice(0, 200)})`
        : "";
    const alternatives = browserConfigured
        ? `use render="browser" (Browser API via NOVADA_BROWSER_WS)`
        : `set NOVADA_BROWSER_WS and use render="browser", verify the Web Unblocker is activated for this key (https://dashboard.novada.com/overview/web-unblocker/), or use format="html" to inspect the raw response`;
    return `status:failed | auto-escalation to render FAILED${err} — the page needs JS rendering and the static content above is an empty shell, not the real page. render="render" was just attempted automatically and failed; do not send it again. Instead: ${alternatives}`;
}
/** One row per skipped step: the status label, the "NOT retried with …" phrase and the
 *  markdown header note. */
const SKIPPED_STEP_TEXT = {
    render: { status: "needs_render", rule: "never switches tiers on its own", retriedWith: "JS rendering", headerNote: "batch mode does not switch to render" },
    browser: { status: "needs_browser", rule: "never switches tiers on its own", retriedWith: "a full browser", headerNote: "batch mode does not switch to browser" },
    archive: {
        status: "needs_archive_fallback",
        rule: "never tries the archive.org fallback on its own",
        retriedWith: "the archive.org (Wayback Machine) fallback",
        headerNote: "batch mode does not try the archive.org fallback",
    },
};
/**
 * Every caller parameter that changes the result, in the order it is re-attached to a
 * follow-up call. One ROW per parameter; `render` is not here (each row picks its own),
 * and `format` is omitted at its default so a call without it reads exactly as before.
 * Extending = a new row.
 */
const FOLLOW_UP_PARAMS = [
    { key: "fields", omit: (v) => !Array.isArray(v) || v.length === 0 },
    { key: "format", omit: (v) => v === undefined || v === "markdown" },
    { key: "query", omit: (v) => v === undefined || v === "" },
    { key: "country", omit: (v) => v === undefined },
    { key: "max_chars", omit: (v) => v === undefined },
    { key: "clean", omit: (v) => v === undefined },
    { key: "wait_for", omit: (v) => v === undefined || v === "" },
    { key: "wait_ms", omit: (v) => v === undefined },
    { key: "project", omit: (v) => v === undefined || v === "" },
];
/** The ONE builder for a follow-up call: every row goes through it, so no caller
 *  parameter that changes the result is ever dropped (copying the call must return the
 *  same kind of result). */
const followUpCall = (url, args, render) => {
    const extra = FOLLOW_UP_PARAMS
        .filter(({ key, omit }) => !omit(args[key]))
        .map(({ key }) => `, ${key}=${JSON.stringify(args[key])}`)
        .join("");
    return `novada_extract(url="${url}"${render ? `, render="${render}"` : ""}${extra})`;
};
/** Single-URL auto calls do switch tiers for these reasons, so "call it alone" works. */
const followUpAloneOrRender = (url, args) => `call ${followUpCall(url, args)} on this URL alone (single-URL calls escalate automatically), or pass render="render" explicitly`;
const followUpWithRender = (mode) => (url, args) => `call ${followUpCall(url, args, mode)}`;
const ESCALATION_SKIP_REASONS = {
    js_heavy: {
        text: "the static HTML needs JavaScript to show its content (an app shell or a 'checking your browser' interstitial)",
        nextTier: "render",
        followUp: followUpAloneOrRender,
    },
    bot_challenge: { text: "the static fetch returned a bot-challenge page", nextTier: "render", followUp: followUpAloneOrRender },
    low_content: { text: "the static fetch returned little or no usable content", nextTier: "render", followUp: followUpAloneOrRender },
    // I46: the recorded skip carries a `detail` naming the actual shape(s); this row text is
    // only the shape-neutral fallback.
    hydration_suspect: { text: "values on the page are empty until JavaScript fills them in", nextTier: "render", followUp: followUpAloneOrRender },
    static_blocked: {
        text: "the static fetch was blocked (an anti-bot, rate-limit or edge-error response)",
        nextTier: "render",
        followUp: followUpAloneOrRender,
    },
    // A single-URL auto call never re-fetches because fields are missing, so "call it
    // alone" would return the same static result — the follow-up must render AND keep fields.
    fields_unresolved: {
        text: "none of the requested fields were found in the static HTML (the values may be JavaScript-rendered)",
        nextTier: "render",
        followUp: (url, args) => `call ${followUpCall(url, args, "render")} — a call without render="render" does not re-fetch for missing fields`,
    },
    render_bot_challenge: { text: "the JS-render fetch returned a bot-challenge page", nextTier: "browser", followUp: followUpWithRender("browser") },
    render_failed: { text: "the JS-render fetch failed (error, timeout or block)", nextTier: "browser", followUp: followUpWithRender("browser") },
    browser_failed: { text: "the browser fetch failed", nextTier: "render", followUp: followUpWithRender("render") },
    // A single-URL call tries the archive.org (Wayback) rescue on a near-empty page; batch
    // mode never does (each page is fetched once at its starting tier).
    near_empty: {
        text: "the page was near-empty at its starting tier",
        nextTier: "archive",
        followUp: (url, args) => `call ${followUpCall(url, args)} on this URL alone to allow the archive.org fallback`,
    },
};
/** Batch mode: the skip reason for a start tier that FAILED (its row's nextTier is the
 *  tier AUTO_LADDER_FROM would have tried next from it). */
const TIER_FAILURE_SKIP_REASON = {
    static: "static_blocked",
    render: "render_failed",
    browser: "browser_failed",
};
const newRunOutcome = () => ({ escalationSkipped: null, routeToPin: null });
/** The one agent-facing sentence for a skipped tier switch — shared by the batch entry, JSON and markdown. */
function buildEscalationSkippedInstruction(url, skip, args) {
    const row = ESCALATION_SKIP_REASONS[skip.reason];
    const step = SKIPPED_STEP_TEXT[row.nextTier];
    return `status:${step.status} | ${skip.detail ?? row.text}. Batch mode (2+ URLs) fetches each URL once at its starting tier and ${step.rule}, so this URL was NOT retried with ${step.retriedWith}. Next: ${row.followUp(url, args)}.`;
}
/**
 * The agent_instruction for a per-URL TOTAL_REQUEST_CEILING abort. Issue #42: a
 * batch-default call fetched the URL once at its starting tier (static, or a pinned
 * render/browser tier) and never switched, so "try render=static to skip escalation"
 * is wrong there — the whole budget went to that one fetch. Kept neutral about which
 * tier that was. Single-URL (and explicit-render) text is unchanged.
 */
function buildCeilingInstruction(url, noEscalationBatch) {
    const ceilingS = TIMEOUTS.TOTAL_REQUEST_CEILING / 1000;
    return noEscalationBatch
        ? `This URL took too long (>${ceilingS}s; the ceiling is per-URL — the other URLs in this batch are unaffected). Batch mode fetched it once at its starting tier and never switched tiers, so the whole budget went to that single fetch — the host is slow or unresponsive to it. Retry it later on its own with novada_extract(url="${url}"), or use novada_scrape for platform-specific data.`
        : `This URL took too long (>${ceilingS}s). Try render="static" to skip escalation, or novada_scrape for platform-specific data.`;
}
/**
 * Cross-tool hint map: base domain → the best novada_scrape operation for structured data.
 * Used by both the JSON and markdown output paths, and by getSuggestedFix's error-path
 * hint, to suggest novada_scrape when extraction quality is poor (P2-3). Single source
 * of truth so all three hint sites can never drift from each other.
 *
 * FIX-2 (2026-07-30): Only list ops that are NOT backend_broken in the catalog. When the
 * best op for a platform is broken, either point at the next working op or suppress the
 * hint entirely (chatgpt — all ops broken; shein likewise as of Round 3/2026-10-13 below).
 *
 * FIX-3 (2026-09-02, audit): FIX-2 validated STATUS but not EXISTENCE — isCatalogOpUsable
 * (below) used to be isCatalogOpBroken, which returned false (= "not broken, hint is
 * safe") for any domain/op pair ABSENT from the catalog entirely, not just ones marked
 * backend_broken. That's fail-OPEN: a typo'd or stale entry here silently passed the
 * gate and emitted a phantom `novada_scrape(platform=..., operation=...)` suggestion the
 * backend would reject with 11006/11008. Full audit against scraper_catalog.ts (16
 * platforms, ~87 ops) found three bad entries, now fixed:
 *   - "reddit.com"    → removed. reddit.com is not a catalog domain at all (confirmed by
 *                       resources/index.ts's own "NOT AVAILABLE — use novada_extract
 *                       instead" list, and tests/data/scraper_catalog.test.ts's
 *                       "unknown domain returns undefined" case). Also currently
 *                       unreachable via extractSingleInner's own hint sites because
 *                       rewriteRedditUrl() rewrites reddit.com/www.reddit.com to
 *                       old.reddit.com BEFORE baseDomain is computed — but the map entry
 *                       was wrong regardless of that incidental shadowing, and
 *                       getSuggestedFix's error-path hint (below) reads the ORIGINAL
 *                       (pre-rewrite) url, so a fetch-throws case there was reachable.
 *   - "glassdoor.com" → removed. Same as reddit.com: not one of the 16 active catalog
 *                       domains (also explicitly listed as "NOT AVAILABLE" in
 *                       resources/index.ts) — genuinely reachable via the hint sites
 *                       below (glassdoor.com has no compensating URL-rewrite).
 *   - "instagram.com" → corrected "instagram_profile_url" (never existed in the catalog)
 *                       to "ins_profiles_profileurl" (real, status:"ok", takes the same
 *                       `profileurl` shape an agent already has). Live-reachable bug —
 *                       verified by driving novadaExtract() end-to-end against a mocked
 *                       low-quality instagram.com response.
 * "twitter.com" is intentionally kept pointing at the x.com-only op "twitter_profile_username":
 * scrape.ts's own PLATFORM_ALIASES resolves platform:"twitter.com" → "x.com" at call time,
 * so the hint is genuinely actionable even though CATALOG_BY_DOMAIN has no "twitter.com"
 * key — isCatalogOpUsable applies the same alias before checking the catalog (HINT_DOMAIN_ALIASES).
 *
 * Round 3 (S1-connector, live-verified 2026-10-13): "shein.com" → "shein_product_url" REMOVED.
 * shein_product_url (this entry's own "next working op" pick after shein_products_keyword
 * broke) is now ALSO backend_broken, joining the other 4 shein.com ops — SHEIN has 0/5
 * working ops today. Same treatment as chatgpt.com: suppress the hint entirely rather than
 * point at a slug that will reject every call. This is exactly the class of drift
 * tests/data/scraper-platforms-drift-guard.test.ts exists to catch (isCatalogOpUsable
 * fails closed on a backend_broken op, same as any absent/typo'd one).
 */
export const SCRAPER_PLATFORMS = {
    "amazon.com": "amazon_product_keywords",
    "github.com": "github_repository_repo-url", "tiktok.com": "tiktok_posts_url",
    "linkedin.com": "linkedin_company_information_url", "youtube.com": "youtube_video_search_label",
    "instagram.com": "ins_profiles_profileurl", "twitter.com": "twitter_profile_username",
    "x.com": "twitter_profile_username",
    // chatgpt.com: both chatgpt_answer_searchterm and chatgpt_answer_url are backend_broken — suppress
    // perplexity_answer_searchterm is ok
    "perplexity.ai": "perplexity_answer_searchterm",
};
/**
 * Domain aliases the generic novada_scrape tool resolves at call time (mirrors
 * scrape.ts's own PLATFORM_ALIASES, currently `{ "twitter.com": "x.com" }`). scrape.ts
 * does not export that table, so it is duplicated here — deliberately tiny (one entry)
 * and referenced from both places via comment so it doesn't silently drift. Used ONLY to
 * resolve a SCRAPER_PLATFORMS domain before validating it against the catalog; it has no
 * effect on scrape.ts's actual runtime resolution.
 */
const HINT_DOMAIN_ALIASES = { "twitter.com": "x.com" };
/**
 * FAIL-CLOSED (FIX-3): true only when `op` is a real, non-backend_broken operation for
 * `domain` (after alias resolution) in scraper_catalog.ts — the single source of truth
 * for what novada_scrape can actually execute. A domain or op ABSENT from the catalog now
 * returns false (suppress the hint) instead of the old isCatalogOpBroken's fail-open
 * default of true-means-broken/false-means-safe, which treated "not found" the same as
 * "confirmed working" (root cause of the reddit.com/instagram.com/glassdoor.com phantom
 * hints — see the SCRAPER_PLATFORMS doc comment above).
 */
export function isCatalogOpUsable(domain, op) {
    const resolvedDomain = HINT_DOMAIN_ALIASES[domain] ?? domain;
    const entry = CATALOG_BY_DOMAIN.get(resolvedDomain)?.get(op);
    return entry !== undefined && entry.status !== "backend_broken";
}
/**
 * Resolve the single-source-of-truth novada_scrape hint text for a domain, or null when
 * SCRAPER_PLATFORMS has no entry or the catalog can't confirm it's usable. Shared by the
 * two quality-hint emission sites and getSuggestedFix's error-path hint so there is
 * exactly one place that decides "is this domain's scrape hint safe to show" — no more
 * hand-duplicated per-domain override tables that can drift from SCRAPER_PLATFORMS
 * (getSuggestedFix used to hardcode its own instagram.com/x.com/amazon.com/linkedin.com
 * strings independently, which is how the instagram_profile_url phantom op survived in
 * TWO places at once).
 */
export function getScrapeHint(domain) {
    const scraperOp = SCRAPER_PLATFORMS[domain];
    if (!scraperOp || !isCatalogOpUsable(domain, scraperOp))
        return null;
    return `novada_scrape(platform="${domain}", operation="${scraperOp}")`;
}
/** Markdown annotation for a resolved field's source (used in the Requested Fields block). */
function sourceAnnotation(source) {
    switch (source) {
        case "jsonld":
            return " *(from schema)*";
        case "microdata":
            return " *(microdata)*";
        case "infobox":
            return " *(infobox)*";
        case "table":
            return " *(table)*";
        case "heading":
            return " *(from heading)*";
        case "llm":
            return " *(llm)*";
        default:
            return " *(pattern)*";
    }
}
/**
 * Parse the per-page returned/total char counts and truncation flag out of a single
 * extractSingle markdown/JSON result so the batch wrapper can surface consistent
 * per-item flags without re-truncating. Best-effort: an error/timeout block (no
 * recognizable content meta) is reported as not-truncated rather than crashing.
 */
function parseItemStats(content) {
    const returnedChars = content.length;
    // NOV-578 #4: match ONLY the extractor's own meta emission, never arbitrary page body.
    // extractSingle emits truncation exactly two ways:
    //   - markdown meta line:  `... | content_truncated:true | total_chars:N`  (pipe-separated)
    //   - JSON field:          `"content_truncated": true, ... "total_chars": N`  (quoted key)
    // The old loose regex (/content_truncated"?[:=]\s*true/i over the whole body, `=` allowed)
    // also fired when a SCRAPED PAGE contained the string — e.g. a doc page about this very API,
    // or a JSON sample — reporting phantom truncation and a wrong total_chars. Anchoring to the
    // pipe-prefixed markdown token or the quoted-key JSON form decouples it from page content.
    const truncated = /\|\s*content_truncated:true\b/.test(content) || // markdown meta line
        /"content_truncated"\s*:\s*true\b/.test(content); // JSON field
    let totalChars = null;
    const totalMatch = content.match(/\|\s*total_chars:(\d+)/) || // markdown meta line
        content.match(/"total_chars"\s*:\s*(\d+)/); // JSON field
    if (totalMatch)
        totalChars = parseInt(totalMatch[1], 10);
    return { returnedChars, truncated, totalChars };
}
/**
 * Extract readable/structured content from a URL.
 * Returns cleaned markdown, JSON fields, or summaries — content processed for agent consumption.
 *
 * Format guide:
 *   - novada_extract(format="markdown") → readable/structured content (default).
 *                       Best for: articles, docs, product pages, any page where you want processed text.
 *   - novada_extract(format="html")  → raw HTML (full DOM source) for custom parsing or inspecting page structure.
 *                       Best for: when you need the actual source, CSS-selector workflows, or debugging DOM.
 *
 * Handles Cloudflare, DataDome, JS-heavy SPAs automatically via auto-escalation.
 */
export async function novadaExtract(params, apiKey) {
    // P1-6: Normalize url/urls into a list
    const urlList = params.urls
        ? params.urls
        : Array.isArray(params.url)
            ? params.url
            : [params.url];
    if (urlList.length > 10) {
        throw makeNovadaError(NovadaErrorCode.INVALID_PARAMS, `Batch extract accepts at most 10 URLs per call. Received ${urlList.length}. Split into multiple calls.`, `url_count:${urlList.length} exceeds max:10`);
    }
    const isBatch = urlList.length > 1;
    // Batch mode: array of URLs (via urls param or url array)
    if (isBatch) {
        const urls = urlList;
        // Issue #42: a batch-default call (render omitted/"auto") never auto-escalates.
        const noEscalationBatch = (params.render ?? "auto") === "auto";
        /** Error body for a failed batch entry. When the entry carries its own header-level
         *  agent_instruction (a skipped escalation, or a ceiling abort), a regex-derived
         *  generic suggested_fix here would only contradict it (e.g. "retry with
         *  render=render" for a host that simply never answered) — so it is omitted. */
        const batchErrorContent = (url, message, rawMessage, hasOwnInstruction) => {
            // FIX-B: PMC mirror hint — null (no-op) for every other host.
            const pmcHint = getPmcMirrorHint(url);
            if (hasOwnInstruction)
                return `Error: ${message}${pmcHint ? `\n${pmcHint}` : ""}`;
            const fix = getSuggestedFix(url, rawMessage, params.render);
            return `Error: ${message}\n${pmcHint ? `${fix} | ${pmcHint}` : fix}`;
        };
        const thrown = [];
        const results = await Promise.all(urls.map((url, i) => {
            // Issue #42: batch mode never auto-escalates render="auto" (explicit render
            // modes are untouched — they never climb the ladder anyway). extractSingleInner
            // records, at the source, any escalation the single-URL ladder would have made.
            const runOpts = { autoEscalate: false, outcome: newRunOutcome() };
            const skipInstruction = (skip) => skip ? buildEscalationSkippedInstruction(url, skip, params) : null;
            return extractSingle({ ...params, url }, apiKey, runOpts)
                .then(content => {
                const skip = runOpts.outcome.escalationSkipped;
                // Round 7 (review HIGH, class fix): extractSingle can RESOLVE
                // (not reject) with a toolFailure()-marked string — e.g. the
                // browser-tier-unavailable-and-render-fallback-also-failed path
                // (extractSingleInner). Counting that as ok:true silently
                // inflated this batch's "successful:N" count with a genuine
                // failure. Detect and route it through the same ok:false shape
                // the .catch() branch below uses for a thrown error.
                if (isToolFailure(content)) {
                    const message = stripToolFailureMark(content);
                    // Structured reason tag (never the message text) identifies a ceiling abort.
                    const reason = getToolFailureReason(content);
                    // 0.9.57 (P1-C): a "blocked" entry (buildBlockPageFailure — our own text, none of the
                    // page) carries its agent_instruction; lift it to the entry's header line so the
                    // 500-char snippet cannot cut it, and add no contradicting generic suggested_fix.
                    // 0.9.58 (review L2): blocked wins over a recorded skip — in batch auto mode a block
                    // page also records a skipped escalation, and its header must still say status:blocked
                    // (the entry keeps escalation_skipped:true and its place in the follow-up list).
                    const blockedInstruction = reason === "blocked" ? (/^agent_instruction: (.+)$/m.exec(message)?.[1] ?? null) : null;
                    const instruction = blockedInstruction !== null
                        ? blockedInstruction
                        : skip
                            ? skipInstruction(skip)
                            : reason === "ceiling_timeout"
                                ? buildCeilingInstruction(url, noEscalationBatch)
                                : null;
                    return { i, url, content: batchErrorContent(url, message, message, instruction !== null), ok: false, skip, instruction };
                }
                // Fix 3 (round 2): route memory is pinned HERE, once every skip check in
                // extractSingleInner has run — several (hydration/low-content/fields) run after
                // the single-URL pin point. A skipped result is not a verified win for its mode.
                const route = runOpts.outcome.routeToPin;
                if (!skip && route)
                    recordRouteSuccess(route.url, route.mode);
                return { i, url, content, ok: true, skip, instruction: skipInstruction(skip) };
            })
                .catch(err => {
                thrown.push(err);
                const rawMessage = err instanceof Error ? err.message : String(err);
                const message = redactSecrets(rawMessage);
                const skip = runOpts.outcome.escalationSkipped;
                const instruction = skipInstruction(skip);
                return { i, url, content: batchErrorContent(url, message, rawMessage, instruction !== null), ok: false, skip, instruction };
            });
        }));
        // Issue #42: the former F2 batch-level render retry (re-fetch up to 3 URLs whose
        // requested fields all came back unresolved on a static fetch, with render="render")
        // was an automatic escalation in batch mode and is gone. extractSingleInner now
        // flags those URLs as escalation_skipped (reason fields_unresolved) instead, and
        // their entry below names the follow-up call.
        const successful = results.filter(r => r.ok).length;
        const failed = results.length - successful;
        throwIfOutOfCredits(thrown, successful);
        // NOV-670: Return a COMPACT inline summary so agents don't drown in 62k+ tokens
        // from concatenated full pages. Each item gets: url, ok/failed, title (extracted),
        // availability_status (if present), and a short snippet (~max_chars/N chars).
        // The full per-page content is still written to disk for recovery.
        //
        // NOV-563/568: Each extractSingle already honors max_chars (default MAX_CHARS_DEFAULT).
        // We no longer re-truncate per page — instead we emit compact summaries inline and
        // save full content to disk.
        // Per-item snippet budget: divide max_chars across all URLs (min 500 chars per item)
        const perItemBudget = Math.max(500, Math.floor((params.max_chars ?? MAX_CHARS_DEFAULT) / urls.length));
        // Build compact summary table
        const summaryLines = [
            `## Batch Extract Results`,
            `urls:${urls.length} | successful:${successful} | failed:${failed}`,
            ``,
        ];
        // Extract title from content block (best-effort)
        function extractTitleFromBlock(content) {
            const m = content.match(/^title:\s*(.+)$/m);
            return m ? m[1].trim() : "(no title)";
        }
        // Extract availability_status from Kufer block (if present)
        function extractAvailabilityFromBlock(content) {
            const m = content.match(/^availability_status:\s*(.+)$/m);
            return m ? m[1].trim() : null;
        }
        // PARAM-HONESTY (review round 2, MEDIUM): the country-not-applied disclosure
        // (## Warnings block / country_warning field, emitted by extractSingleInner) sits
        // BEFORE the "---\n" separator this loop slices from below, then gets truncated
        // away by perItemBudget for any realistically-sized page — types.ts explicitly
        // promotes batch mode for cross-country price comparison, the single most
        // country-sensitive use case, so silently losing the disclosure there defeats
        // the whole point of this fix. Anchor on the exact phrase this file's own
        // PARAM-HONESTY code emits (not a loose substring) so real scraped page content
        // that happens to contain "accepted but not applied" can't false-positive.
        function extractCountryNotAppliedFromBlock(content) {
            return /accepted but not applied — resolved via mode=/.test(content);
        }
        // F1: Consolidated fields summary table (≥3 URLs + fields requested).
        // Parses each result to build one compact cross-URL comparison table at the top.
        // Full detail sections remain below. Handles both markdown and JSON per-URL output.
        if (urls.length >= 3 && params.fields && params.fields.length > 0) {
            const fieldNames = params.fields;
            const CELL_MAX = 60;
            const truncCell = (v) => v.length > CELL_MAX ? v.slice(0, CELL_MAX - 1) + "…" : v;
            // Parse a field value from one URL's result content (markdown format)
            function parseFieldValueMarkdown(content, field) {
                // Section starts at "## Requested Fields" (or "## Requested Fields (none resolved)")
                const sectionStart = content.indexOf("## Requested Fields");
                if (sectionStart === -1)
                    return "—";
                const sectionEnd = content.indexOf("\n## ", sectionStart + 1);
                const section = sectionEnd !== -1
                    ? content.slice(sectionStart, sectionEnd)
                    : content.slice(sectionStart);
                // Line format: "fieldname: value *(source)* *(conf:X.XX)*" or "fieldname: — *(unresolved)*"
                const lineRe = new RegExp(`^${field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:\\s*(.+)$`, "m");
                const m = section.match(lineRe);
                if (!m)
                    return "—";
                // Strip annotation tags like *(jsonld)* *(conf:0.95)* *(warning: ...)* for table display
                const raw = m[1].trim();
                if (raw.startsWith("—"))
                    return "—";
                const cleaned = raw
                    .replace(/\s*\*\([^)]*\)\*/g, "") // *(tag)*
                    .replace(/\s*—\s*\*\([^)]*\)\*/g, "") // — *(tag)*
                    .trim();
                return truncCell(cleaned || "—");
            }
            // Parse a field value from one URL's result content (JSON format)
            function parseFieldValueJson(content, field) {
                try {
                    const parsed = JSON.parse(content);
                    const fields = parsed.fields;
                    if (!fields || !(field in fields))
                        return "—";
                    const val = fields[field]?.value;
                    if (val === null || val === undefined)
                        return "—";
                    const str = typeof val === "string" ? val : JSON.stringify(val);
                    return truncCell(str);
                }
                catch {
                    return "—";
                }
            }
            const parseFieldValue = params.format === "json" ? parseFieldValueJson : parseFieldValueMarkdown;
            // Markdown table: | url | field1 | field2 | ...
            const header = `| url | ${fieldNames.join(" | ")} |`;
            const separator = `| --- | ${fieldNames.map(() => "---").join(" | ")} |`;
            const tableRows = [header, separator];
            for (const r of results) {
                if (!r.ok) {
                    tableRows.push(`| ${truncCell(r.url)} | ${fieldNames.map(() => "error").join(" | ")} |`);
                    continue;
                }
                const cells = fieldNames.map(f => parseFieldValue(r.content, f));
                tableRows.push(`| ${truncCell(r.url)} | ${cells.join(" | ")} |`);
            }
            summaryLines.push(`## Fields Summary`);
            summaryLines.push(...tableRows);
            summaryLines.push(``);
        }
        // PARAM-HONESTY: count items where country was supplied but the per-item block
        // discloses it wasn't applied, so the aggregate ## Agent Hints below can point
        // the agent at the retry workaround even though each item's own agent_instruction
        // line is likely truncated out of THIS inline summary (still on disk, and still
        // on the header line below either way).
        let countryNotAppliedCount = 0;
        // Build compact per-item rows
        for (const r of results) {
            const stats = parseItemStats(r.content);
            const itemTitle = r.ok ? extractTitleFromBlock(r.content) : "FAILED";
            const availability = r.ok ? extractAvailabilityFromBlock(r.content) : null;
            const totalPart = stats.totalChars !== null ? ` | total_chars:${stats.totalChars}` : "";
            const availPart = availability ? ` | availability:${availability}` : "";
            const statusPart = r.ok ? "ok" : "failed";
            // PARAM-HONESTY (review round 2, MEDIUM): surface on the HEADER line — which is
            // never truncated — rather than relying on it surviving inside the per-item
            // snippet slice below, which drops the ## Warnings block for any realistically
            // sized page (see extractCountryNotAppliedFromBlock's doc comment).
            const countryNotAppliedForItem = Boolean(params.country) && r.ok && extractCountryNotAppliedFromBlock(r.content);
            if (countryNotAppliedForItem)
                countryNotAppliedCount++;
            const countryPart = countryNotAppliedForItem ? ` | country_not_applied:true` : "";
            // Issue #42: same never-truncated header placement as country_not_applied — the
            // skip flag and its follow-up call sit ABOVE the snippet budget slice.
            const skipPart = r.skip ? ` | escalation_skipped:true` : "";
            summaryLines.push(`### [${r.i + 1}/${urls.length}] ${statusPart.toUpperCase()}: ${r.url}${countryPart}${skipPart}`);
            if (r.instruction)
                summaryLines.push(`agent_instruction: ${r.instruction}`);
            summaryLines.push(`title: ${itemTitle}`);
            summaryLines.push(`chars:${stats.returnedChars} | content_truncated:${stats.truncated}${totalPart}${availPart}`);
            // Short snippet — strip the header block, take first perItemBudget chars of content
            if (r.ok) {
                const contentStart = r.content.indexOf("---\n");
                const snippetSource = contentStart !== -1 ? r.content.slice(contentStart + 4) : r.content;
                const snippet = snippetSource.slice(0, perItemBudget).trim();
                if (snippet) {
                    summaryLines.push(``);
                    summaryLines.push(snippet + (snippetSource.length > perItemBudget ? "\n…" : ""));
                }
            }
            else {
                summaryLines.push(``);
                summaryLines.push(r.content.slice(0, 500));
            }
            summaryLines.push(``);
            summaryLines.push(`---`);
            summaryLines.push(``);
        }
        summaryLines.push(`## Agent Hints`);
        if (failed > 0) {
            summaryLines.push(`- ${failed} URL(s) failed. Re-run failed URLs individually for details.`);
        }
        // PARAM-HONESTY: batch-level agent_instruction equivalent — fires only when at
        // least one item actually has the per-item country_not_applied:true header flag.
        if (countryNotAppliedCount > 0) {
            summaryLines.push(`- country="${params.country}" was accepted but NOT applied on ${countryNotAppliedCount} of ${urls.length} URL(s) above (see their header line) — do not rely on it for geo-restricted content there. Retry those URLs individually with render="render" (or render="js") and country="${params.country}" to have it actually honored; the default auto/static path drops it.`);
        }
        // Issue #42: batch-level count of entries the single-URL path would have switched
        // tiers on, each with its per-reason follow-up (the same row as its entry's line).
        const skipped = results.filter(r => r.skip);
        if (skipped.length > 0) {
            summaryLines.push(`- ${skipped.length} of ${urls.length} URL(s) were not escalated (see escalation_skipped:true on their header line) — batch mode fetches each URL once at its starting tier and never switches tiers or tries the archive.org fallback on its own. Next, per URL:`);
            for (const r of skipped) {
                if (r.skip)
                    summaryLines.push(`  - [${r.i + 1}/${urls.length}] ${ESCALATION_SKIP_REASONS[r.skip.reason].followUp(r.url, params)}`);
            }
        }
        summaryLines.push(`- Inline content is a compact snippet (${perItemBudget} chars/item). Full content per page is saved to disk — see path: line below.`);
        summaryLines.push(`- To get full content for a specific URL, call novada_extract with that single URL.`);
        summaryLines.push(`- Use novada_map to discover additional pages on any of these domains.`);
        // Build the full output for disk (the original full concatenation)
        const fullLines = [
            `## Batch Extract Results (Full)`,
            `urls:${urls.length} | successful:${successful} | failed:${failed}`,
            ``,
            `---`,
            ``,
        ];
        for (const r of results) {
            fullLines.push(`### [${r.i + 1}/${urls.length}] ${r.url}`);
            if (!r.ok)
                fullLines.push(`status: FAILED`);
            if (r.skip)
                fullLines.push(`escalation_skipped: true`);
            if (r.instruction)
                fullLines.push(`agent_instruction: ${r.instruction}`);
            const stats = parseItemStats(r.content);
            const totalPart = stats.totalChars !== null ? ` | total_chars:${stats.totalChars}` : "";
            fullLines.push(`returned_chars:${stats.returnedChars} | content_truncated:${stats.truncated}${totalPart}`);
            fullLines.push(``);
            fullLines.push(r.content);
            fullLines.push(``);
            fullLines.push(`---`);
            fullLines.push(``);
        }
        const batchOutput = fullLines.join("\n");
        // Best-effort: persist the FULL batch to disk; return compact summary inline.
        // Agents that truncate long responses still see where the full result landed.
        let batchPrefix = "";
        try {
            const firstUrl = urls[0];
            const hint = (() => {
                try {
                    return `batch-${new URL(firstUrl).hostname.replace(/^www\./, "")}`;
                }
                catch {
                    return "batch";
                }
            })();
            const outputResult = await saveOutput({
                tool: "extract",
                hint,
                format: "md",
                data: batchOutput,
                project: params.project,
            });
            // FIX-1: Redact absolute path so home dir doesn't leak to hosted consumers.
            batchPrefix = `path: ${redactSecrets(outputResult.filePath)}\n\n`;
        }
        catch { /* best-effort */ }
        // Return compact inline summary (NOV-670); full content is on disk at batchPrefix path
        return batchPrefix + summaryLines.join("\n");
    }
    // Single URL mode
    try {
        return await extractSingle({ ...params, url: urlList[0] }, apiKey);
    }
    catch (err) {
        throwIfOutOfCredits([err]);
        const rawMessage = err instanceof Error ? err.message : String(err);
        const message = redactSecrets(rawMessage);
        const suggestedFix = getSuggestedFix(urlList[0], rawMessage, params.render);
        // FIX-B: PMC mirror hint — null (no-op) for every other host.
        const pmcHint = getPmcMirrorHint(urlList[0]);
        // F14 invariant: never advertise render="render" in the hints when the failed
        // request already used the render tier (forced render/js, or a render-tier /
        // render-bot-challenge error message) — that is the mode that just failed.
        const renderAlreadyFailed = params.render === "render" || params.render === "js" ||
            /web unblocker error|web unblocker failed|render returned a bot challenge/i.test(rawMessage);
        return toolFailure([
            `## Extract Failed`,
            `url: ${urlList[0]}`,
            ``,
            `Error: ${message}`,
            ``,
            `## Agent Hints`,
            `- If the URL returns JSON or binary data, it cannot be extracted as HTML.`,
            `- If the URL is unreachable, check the domain and try novada_map first.`,
            renderAlreadyFailed
                ? `- render="render" was already attempted for this URL and failed — do not re-send it (see Agent Action below).`
                : `- For JS-heavy pages returning empty content, try with render="render".`,
            ``,
            `## Agent Action`,
            `agent_instruction: status:failed | ${suggestedFix}${pmcHint ? ` | ${pmcHint}` : ""}`,
        ].join("\n"));
    }
}
// ─── 0.9.57 (P1-C, 2026-12-14 test program): block pages, archive copies, session cache ─────
/**
 * The session-cache key for one extract call. Decision: KEY IN every input that can change the
 * result (no bypass), so two calls share an entry only when they would fetch the same thing:
 *  - caller identity: the apiKey argument plus the request-scoped credentials the fetch tiers
 *    actually use (hosted/SDK withCredentials: API key, Web Unblocker key, browser WS, proxy
 *    user@endpoint — env fallbacks on stdio). session-cache hashes them; nothing is stored raw.
 *    On hosted this keeps one wallet's result (the 12-14 Cloudflare block page) from being served
 *    to another.
 *  - every other extract parameter (country, max_chars, clean, wait_for, wait_ms, query, project
 *    — and any parameter added later): taken as "all params except the ones already in the key",
 *    so a new parameter is keyed by default instead of being silently shared. The extract schema
 *    has no headers / cookies / session-id inputs; one added later is keyed by the same rule.
 * Computed once per call, before any rewrite of params, and used for both the read and the write.
 */
function extractCacheKey(params, renderMode, format, apiKey) {
    // The destructured names are the parts keyed explicitly (or, for `urls`, the batch list that
    // never shapes a single URL's result); `options` is everything else.
    const { url, urls: _urls, render: _render, format: _format, fields, ...options } = params;
    const proxy = getProxyCredentials();
    return {
        url,
        renderMode,
        format,
        fields,
        options,
        caller: [apiKey, getEffectiveApiKey(), getWebUnblockerKey(), getBrowserWs(), proxy ? `${proxy.user}@${proxy.endpoint}` : undefined],
    };
}
/**
 * A cache hit says so in BOTH formats (the JSON `source` used to stay "live" — only the markdown
 * string was rewritten); fetched_at keeps the original fetch time. null = unreadable entry, which
 * the caller treats as a miss.
 */
function relabelCacheHit(cached, format) {
    if (format === "json") {
        try {
            const parsed = JSON.parse(cached);
            parsed.source = "cache";
            return JSON.stringify(parsed, null, 2);
        }
        catch {
            return null;
        }
    }
    return cached.replace(/^(mode: [^|\n]+ \| )source: live( \|)/m, "$1source: cache$2");
}
/**
 * An honest failure for a hard-block page (utils/http.ts BLOCK_PAGE_SIGNATURES), whichever tier
 * served it. None of the block page is returned (it is not page content), and the vendor reported
 * is the one OBSERVED on the page — never a DOMAIN_REGISTRY prior (g2.com's "kasada" was echoed
 * on 12-14 next to Cloudflare's block page). F14 invariant: never recommends render="render"
 * when the render tier was already tried on this URL.
 */
function buildBlockPageFailure(url, block, usedMode, ctx) {
    const own = blockPageSkipsTierRetry(block) ? BLOCK_PAGE_VENDOR_ADVICE[block.vendor] : undefined;
    const vendorName = block.vendor.charAt(0).toUpperCase() + block.vendor.slice(1);
    const next = own
        ? own.next
        : usedMode === "browser" || ctx.browserTried
            ? `the browser tier (the most capable fetch tier) was blocked too — tell the user the page could not be read; retrying the same URL right away will most likely be blocked again`
            : ctx.browserConfigured
                ? `retry with render="browser" (Browser API, ~$3/GB)${ctx.renderTried ? `; render="render" was already tried on this URL — do not re-send it` : ""}`
                : ctx.renderTried
                    ? `render="render" was already tried on this URL — do not re-send it; render="browser" needs NOVADA_BROWSER_WS, otherwise tell the user the page could not be read`
                    : `retry with render="render" (Web Unblocker), or render="browser" with NOVADA_BROWSER_WS`;
    const scrapeHint = own ? null : ctx.scrapeHint;
    return toolFailure([
        `## Extract Failed`,
        `url: ${url}`,
        `mode: ${usedMode} | content_ok:false | blocked:true | anti_bot: ${block.vendor}`,
        `reason: ${own ? own.reason : `the site's ${vendorName} protection served a hard-block page instead of the requested page`} — it is not page content, so none of it is returned`,
        ``,
        `agent_instruction: status:blocked | ${next}${scrapeHint ? ` | for structured data, try: ${scrapeHint}` : ""}`,
    ].join("\n"), "blocked");
}
/**
 * 0.9.58 (lane G): a block-page vendor whose page is the vendor's OWN interstitial rather than a
 * site's protection (Google's bot check, /sorry/ and consent pages, reached through a search
 * result's redirect_url) gets its own reason and next step instead of the tier-retry advice above:
 * P4 showed the render tier getting the same page, and an agent that follows redirect_url should
 * fall back to what it already has. In batch mode the entry's skipped tier switch is therefore not
 * offered as its follow-up either (blockPageSkipsTierRetry). Extending = a new row.
 */
const BLOCK_PAGE_VENDOR_ADVICE = {
    google: {
        reason: `Google served its own verification, "unusual traffic" or consent page instead of the destination page`,
        next: `Google served a verification or consent page instead of the destination — use the search result's snippet or another source; do not retry the same redirect in a loop`,
    },
};
/** True when a block page's vendor has its own advice (BLOCK_PAGE_VENDOR_ADVICE) — no tier retry is offered. */
function blockPageSkipsTierRetry(block) {
    return Object.prototype.hasOwnProperty.call(BLOCK_PAGE_VENDOR_ADVICE, block.vendor);
}
/**
 * 0.9.58 (REVIEW-r2 M1, class fix): the address that judges a page's HTML for the block-page table's
 * host-predicated rows (Google's interstitials) — ALWAYS the address of the fetch that produced that
 * HTML, never another tier's. Render and browser fetch the requested URL afresh, so the static leg's
 * final URL says nothing about their pages. One row per tier; extending = a new row.
 */
export const PAGE_ADDRESS_BY_TIER = {
    // Direct and proxy legs: the requested URL + the final URL THAT leg reported after redirects.
    static: (a) => ({ url: a.requestedUrl, finalUrl: a.staticFinalUrl }),
    // Web Unblocker: fetches the requested URL; it reports no final URL.
    render: (a) => ({ url: a.requestedUrl }),
    // Browser API: fetches the requested URL; it reports no final URL.
    browser: (a) => ({ url: a.requestedUrl }),
    // archive.org: the snapshot URL it fetched + the final URL that fetch reported.
    wayback: (a) => ({ url: a.waybackUrl, finalUrl: a.waybackFinalUrl }),
};
/** Attach the block-page verdict to a render-tier error (no-op when the page was not a block page). */
function withBlockPage(err, block, browserTried) {
    return block ? Object.assign(err, { blockPage: block, browserTried }) : err;
}
function blockPageErrorOf(err) {
    return err instanceof Error && err.blockPage ? err : null;
}
/** "20241224030510" → "2024-12-24T03:05:10Z"; null for anything that is not a real UTC instant. */
function isoFromWaybackStamp(stamp) {
    const iso = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:${stamp.slice(12, 14)}Z`;
    const t = Date.parse(iso);
    return Number.isNaN(t) || `${new Date(t).toISOString().slice(0, 19)}Z` !== iso ? null : iso;
}
/**
 * Decision #5 (2026-12-15): a Wayback copy keeps its content but says WHEN it was captured. The
 * 14-digit capture timestamp comes from the final archive URL when the transport discloses it,
 * else from the replay page itself — Wayback's `__wm.wombat(url, "<timestamp>", …)` bootstrap,
 * then the first `web.archive.org/web/<timestamp>` link. Unknown is said, never guessed.
 */
function waybackCaptureOf(wbHtml, finalUrl, targetUrl) {
    const stamp = finalUrl?.match(/web\.archive\.org\/web\/(\d{14})/)?.[1] ??
        wbHtml.match(/__wm\.wombat\(\s*"[^"]*"\s*,\s*"(\d{14})"/)?.[1] ??
        wbHtml.match(/web\.archive\.org\/web\/(\d{14})/)?.[1] ??
        null;
    const capturedAt = stamp ? isoFromWaybackStamp(stamp) : null;
    return { captured_at: capturedAt, archive_url: capturedAt ? `https://web.archive.org/web/${stamp}/${targetUrl}` : null };
}
/** The agent_instruction for an archive copy — shared verbatim by the markdown and JSON outputs. */
function buildArchiveInstruction(capture, truncation) {
    const when = capture.captured_at ? `captured ${capture.captured_at}` : "capture date unknown";
    const more = truncation
        ? ` | showing ${truncation.maxChars} of ${truncation.totalChars} chars — pass max_chars=${Math.min(truncation.maxChars * 2, 100000)} to retrieve more`
        : "";
    return `status:archive_copy | NOT the live page: this is an archived copy from web.archive.org (${when}) because the live page returned empty or blocked content — tell the user it may be outdated and do not present it as the current page${more}`;
}
/**
 * NOV-672: Build a context-aware agent_instruction from the actual extraction outcome.
 *
 * Priority order (first matching rule wins):
 * 00. 0.9.57: a Wayback archive copy → status:archive_copy (not the live page)
 * 1. fields requested & ≥half null → suggest render="render" for JS-rendered values
 * 2. content_truncated → suggest raising max_chars
 * 3. listing page (many rows/links, low prose) → suggest drilling into per-item URLs
 * 4. success with content_ok → minimal success note
 * 5. low quality → suggest render escalation
 */
function buildContextualAgentInstruction(ctx) {
    const { contentOk, qualityScore, contentPresent, shortButComplete, usedMode, renderMode, fieldResults, contentTruncated, maxChars, totalChars, mainContent, params, escalationAttempted, escalationFailed, escalationError, browserConfigured, escalationSkippedInstruction, archiveInstruction } = ctx;
    // FIX-B (2026-07-30): pmc.ncbi.nlm.nih.gov hard-blocks automated extraction — surface
    // the free official mirror on every no-content/blocked outcome below. Hint-only:
    // getPmcMirrorHint returns null (no-op) for every other host. Hoisted above the rule
    // chain so the F14 escalation-failed branch (which must run FIRST) can carry it too.
    const pmcHint = getPmcMirrorHint(params.url);
    const withPmcHint = (base) => (pmcHint ? `${base} | ${pmcHint}` : base);
    // 00. 0.9.57 (decision #5): an archive copy is NOT the live page — the first thing the agent must
    // know, ahead of every rule below (none of which may present the copy as the current page).
    if (archiveInstruction) {
        return withPmcHint(archiveInstruction);
    }
    // 0. F14 (2026-09-10 audit): a render escalation that ran and left the content bad is
    // the FIRST thing the agent must know — and no rule below may recommend the render
    // mode that was just tried (ASSERT_INVARIANT). Two honest shapes:
    //   - the escalation fetch itself FAILED (401/5xx/challenge/non-HTML) → status:failed,
    //     failure front-and-center; the shell content must not read as a success.
    //   - the escalation fetch succeeded but returned NO BETTER content → honest
    //     no_content that does not re-recommend render.
    // Gated on !contentOk so a genuinely short-but-complete page (render succeeded and
    // confirmed the page really is just short) still falls through to the success rules.
    if (escalationFailed && !contentOk) {
        if (escalationError) {
            return withPmcHint(buildEscalationFailedInstruction(escalationError, browserConfigured));
        }
        const alternatives = browserConfigured
            ? `use render="browser" (Browser API via NOVADA_BROWSER_WS)`
            : `set NOVADA_BROWSER_WS and use render="browser", or use format="html" to inspect the raw response`;
        return withPmcHint(`status:no_content | auto-escalation to render was attempted and returned no better content — do not send render="render" again. Instead: ${alternatives}`);
    }
    // 0b. Issue #42: batch mode skipped the escalation this page needed — the next action
    // is the follow-up call, ahead of every generic rule below. Never set on single-URL
    // calls, and mutually exclusive with rule 0 (nothing was escalated).
    if (escalationSkippedInstruction) {
        return withPmcHint(escalationSkippedInstruction);
    }
    // 1. Fields requested with ≥ half null → JS-rendered values likely missing
    if (fieldResults && fieldResults.length > 0) {
        const unresolvedCount = fieldResults.filter(r => r.source === "unresolved").length;
        if (unresolvedCount >= fieldResults.length / 2) {
            // F14 invariant: never recommend a render retry when the escalation already ran.
            const fieldsAdvice = escalationAttempted
                ? `values may be JS-rendered but an automatic render="render" attempt did not resolve them`
                : `values may be JS-rendered; retry with render="render" to fetch dynamic content`;
            return `status:partial_fields | ${unresolvedCount}/${fieldResults.length} fields null — ${fieldsAdvice}`;
        }
    }
    // 2. Content truncated → suggest raising max_chars
    if (contentTruncated) {
        const suggestedHigher = Math.min(maxChars * 2, 100000);
        return `status:truncated | showing ${maxChars} of ${totalChars} chars — pass max_chars=${suggestedHigher} to retrieve more content`;
    }
    // 3. Listing page detection: many markdown table rows or many list items, short avg line
    if (contentOk) {
        const tableRowCount = (mainContent.match(/^\|/gm) ?? []).length;
        const listItemCount = (mainContent.match(/^- /gm) ?? []).length;
        const isListingPage = tableRowCount >= 10 || listItemCount >= 15;
        if (isListingPage) {
            return `status:success | listing page detected — extract individual item URLs for detailed data on each entry`;
        }
    }
    // 4. Success with good content. R4: a short-but-complete page is a success, not
    // a low-quality verdict — emit an informational note, never a "retry render" fix.
    if (contentOk) {
        if (shortButComplete) {
            // F14 invariant: when the auto-escalation already ran (and merely confirmed the
            // page is short), never suggest re-running the mode that was just tried.
            const shortAdvice = escalationAttempted
                ? `an automatic render="render" attempt did not add content — the page really is this short`
                : `retry render="render" only if you expected more`;
            return `status:success | note: short page (${mainContent.trim() ? mainContent.trim().split(/\s+/).length : 0} words) — complete but brief; ${shortAdvice}`;
        }
        return `status:success`;
    }
    // 5. Content genuinely absent (empty / bot-challenge / JS-empty) → escalation helps.
    // R4: only reached when content is NOT present, so "retry render" is honest here
    // (the F14 rule-0 branch above already intercepted every attempted-escalation case,
    // so render has NOT been tried when these fire).
    if (!contentPresent && usedMode === "static" && renderMode === "auto") {
        return withPmcHint(`status:no_content | page returned no usable content — retry with render="render" for JS-heavy or bot-protected pages`);
    }
    // 6. Generic no-content on static.
    if (!contentPresent && usedMode === "static") {
        return withPmcHint(`status:no_content | retry with render="render"`);
    }
    return withPmcHint(`status:no_content quality:${qualityScore}/100`);
}
/**
 * Derive a suggested_fix hint from a URL + error message.
 *
 * F14 ASSERT_INVARIANT (2026-09-10 audit): the suggested fix must NEVER recommend the
 * render mode that just failed. `attemptedRender` carries the caller's render param —
 * when the failed request was itself render/js, ANY branch below that resolves to a
 * positive render="render" recommendation is intercepted and replaced with an honest
 * alternative. Enforced at the wrapper so no current or future branch can violate it.
 */
export function getSuggestedFix(url, errorMsg, attemptedRender) {
    const fix = deriveSuggestedFix(url, errorMsg);
    const renderWasAttempted = attemptedRender === "render" || attemptedRender === "js";
    if (renderWasAttempted && /render="render"/i.test(fix) && !/do not/i.test(fix)) {
        return `suggested_fix: render="render" is the mode that just failed — do not re-send it. Try render="static" (plain fetch), render="browser" with NOVADA_BROWSER_WS configured, or novada_extract(url="${url}", format="html") for raw HTML`;
    }
    return fix;
}
/**
 * B7 (wave B/C, 2026-11-18): DNS-specific suggested_fix, shared by both the aggregate
 * ("fetch strategies failed: ... ENOTFOUND ...") and single-leg ENOTFOUND branches.
 * Reads the disclosure `safeLookup` (utils/ssrf.ts) bakes into its ENOTFOUND message
 * when BOTH the system resolver and the fallback resolver (1.1.1.1) agree the name
 * doesn't resolve (the short `[resolvers:...;permanent]` tag) and gives honest,
 * non-retry advice; falls back to a generic-but-still-DNS-specific message when that
 * disclosure isn't present (e.g. a bare ENOTFOUND surfaced before the fallback
 * resolver ran, from a code path other than safeLookup, or — live-verified 2026-11-18
 * — the tag itself got clipped by summarizeAggregateError's ~120-char per-cause cap on
 * a pathologically long hostname; degrading to the generic DNS branch there is
 * correct, not a bug: the overall failure is still honestly reported either way).
 */
function dnsSuggestedFix(lowerErrorMsg) {
    if (lowerErrorMsg.includes(";permanent]") || lowerErrorMsg.includes("failure_class=permanent")) {
        return `suggested_fix: DNS lookup failed on two independent resolvers (the system resolver and a public fallback, 1.1.1.1) — this domain does not exist. retry_recommended:false. This is not a block; verify the URL is spelled correctly or that the domain hasn't expired/moved`;
    }
    return `suggested_fix: DNS lookup failed (getaddrinfo ENOTFOUND). Verify the URL is spelled correctly — if it is, this may be a transient resolver gap rather than a dead domain; retry after a short delay`;
}
function deriveSuggestedFix(url, errorMsg) {
    const lower = errorMsg.toLowerCase();
    // #41 (2026-11-19): the ladder's "every tier tried" marker ("All N tiers failed: ...")
    // is distinct from the pre-escalation "fetch strategies failed" marker below — it
    // means render (and, when a browser runtime was available, browser too) were BOTH
    // genuinely attempted and BOTH blocked, not that escalation never got a turn.
    // Checked first (same reasoning as the FIX-A comment below): a quoted per-tier cause
    // could itself contain "fetch strategies failed" verbatim (the static leg's own
    // aggregate summary is nested inside this message) and must not fall through to the
    // generic "never-escalated" advice.
    if (lower.includes("tiers failed")) {
        return lower.includes("browser:")
            ? `suggested_fix: static, render, AND browser were all attempted and blocked — this site is actively blocking Novada's fetch infrastructure right now. retry_recommended after 30s (exponential backoff), or accept the URL is currently unavailable`
            : `suggested_fix: static and render were both attempted and blocked; no browser runtime/credentials were available to try next. Configure NOVADA_BROWSER_WS to let novada_extract fall back to a real browser (render="browser"), or accept the URL is currently unavailable`;
    }
    // FIX-A (2026-07-30): the aggregate-fetch-failure marker text is emitted ONLY by
    // summarizeAggregateError's crafted message ("All N fetch strategies failed: ...").
    // Must be checked FIRST — a distinct cause quoted verbatim inside that message can
    // itself contain "403"/"blocked"/"bot"/etc., which would otherwise match a LATER,
    // more generic branch below and produce a less accurate fix for a total-failure case.
    if (lower.includes("fetch strategies failed")) {
        // B7 (wave B/C, 2026-11-18): ENOTFOUND inside the aggregate message is a DNS
        // failure, not an anti-bot block — the generic "the site likely blocks both the
        // datacenter proxy and the web unblocker" framing below is actively wrong for it
        // (there IS no site to block anything; the name doesn't resolve). Checked before
        // the generic aggregate branch so this more specific cause wins.
        if (lower.includes("enotfound"))
            return dnsSuggestedFix(lower);
        return `suggested_fix: retry_recommended after 30s (use exponential backoff for repeated retries). If it persists, the site likely blocks both the datacenter proxy and the web unblocker — try render="browser" (novada_browser with NOVADA_BROWSER_WS configured), or accept the URL is currently unavailable`;
    }
    // P0: 5001 / PRODUCT_UNAVAILABLE — Web Unblocker not activated.
    // Must be checked FIRST: the 5001 message contains "render/JS modes" which would
    // otherwise match the generic "js" branch below and incorrectly suggest re-using
    // render="render" — the very mode that just triggered the 5001.
    if (lower.includes("5001") || lower.includes("retrying will not help")) {
        return `suggested_fix: Web Unblocker not activated on this account. Activate at https://dashboard.novada.com/overview/web-unblocker/ or retry with render="static" (no unblocker needed)`;
    }
    // F15 (2026-09-10 audit): a classified parse crash (extractContentSafe above). The
    // fetch succeeded — recommending a render retry re-runs the SAME crashing parser on
    // the same markup and misdiagnoses the failure as an access problem. format="html"
    // returns the raw DOM without the readability/Turndown pass (the failing component).
    // Checked BEFORE the generic keyword branches so no substring of the underlying
    // TypeError can route this to a misleading render/bot suggestion.
    if (lower.includes("content parse failed")) {
        let scrapePart = "";
        try {
            const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
            const scrapeHint = getScrapeHint(host);
            if (scrapeHint)
                scrapePart = `, or use ${scrapeHint} for structured ${host} data`;
        }
        catch { /* ignore */ }
        return `suggested_fix: the page fetched fine but crashed the HTML-to-markdown parser. Use novada_extract(url="${url}", format="html") for the raw page HTML (bypasses the parser) and parse it yourself${scrapePart}. Do not repeat the same call — the parser will crash on the same markup again`;
    }
    // F14: the Web Unblocker (render tier) ITSELF failed — never re-recommend the mode
    // that just failed. These message forms are emitted only by fetchWithRender
    // (utils/http.ts): "Web Unblocker error (NNN): …" / "Web Unblocker failed after retries".
    if (lower.includes("web unblocker error") || lower.includes("web unblocker failed")) {
        return `suggested_fix: the Web Unblocker (render tier) itself failed — do not re-send render="render". Verify the key/entitlement (novada_account section="summary", or https://dashboard.novada.com/overview/web-unblocker/), then try render="static" for a plain fetch, render="browser" with NOVADA_BROWSER_WS configured, or novada_extract(url="${url}", format="html") for raw HTML`;
    }
    // P1: render mode itself returned a bot-challenge page — do NOT suggest render="render"
    // again (it was just tried and returned the challenge). Escalate to browser or unblock.
    if (lower.includes("render returned a bot challenge") || lower.includes("bot challenge page")) {
        return `suggested_fix: render mode returned a bot-challenge page — do not retry with render="render". Try: render="browser" with NOVADA_BROWSER_WS configured, or novada_extract(url="${url}", format="html") for raw HTML via stealth browser`;
    }
    // Known anti-bot / access-denial patterns
    if (lower.includes("bot") || lower.includes("challenge") || lower.includes("captcha") ||
        lower.includes("cloudflare") || lower.includes("403") || lower.includes("forbidden") ||
        lower.includes("access denied") || lower.includes("blocked")) {
        return `suggested_fix: retry with render="render" (JS rendering + anti-bot bypass). If that also fails: novada_extract(url="${url}", format="html") returns raw HTML via stealth browser — parse the response body manually`;
    }
    // B7: same DNS-specific branch as above, for the non-aggregate (single fetch leg)
    // case — checked before the generic bundle below, which would otherwise swallow
    // ENOTFOUND into the same text used for rate-limiting/connection-refused.
    if (lower.includes("enotfound"))
        return dnsSuggestedFix(lower);
    if (lower.includes("all promises were rejected") || lower.includes("eai_again") ||
        lower.includes("econnrefused") || lower.includes("timeout")) {
        return `suggested_fix: domain may be unreachable or rate-limiting (transient). Verify the URL is correct, then retry — retry with render="render" if a plain fetch keeps failing. If it persists, run novada_account(section="summary") to check API status`;
    }
    if (lower.includes("js") || lower.includes("javascript") || lower.includes("js-heavy")) {
        return `suggested_fix: retry with render="render" for JavaScript-rendered pages`;
    }
    // Domain-specific overrides
    try {
        const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
        if (host === "zhihu.com")
            return `suggested_fix: zhihu.com blocks automated access. Use render="render" first; if blocked, use format="html" for raw HTML. Alternatively search via novada_search`;
        // FIX-3 (2026-09-02, audit): derive from the single SCRAPER_PLATFORMS source (validated
        // against scraper_catalog.ts via getScrapeHint) instead of a second, independently
        // hand-maintained per-domain table. The old hardcoded instagram.com override above
        // pointed at "instagram_profile_url" — a phantom op that never existed in the
        // catalog — the SAME root cause as the reddit.com/glassdoor.com SCRAPER_PLATFORMS
        // bug, just duplicated into a second call site. A single source means this can't
        // drift from the two quality-hint sites again.
        const scrapeHint = getScrapeHint(host);
        if (scrapeHint)
            return `suggested_fix: try ${scrapeHint} for structured ${host} data`;
    }
    catch { /* ignore */ }
    return `suggested_fix: retry with render="render" for JS-heavy pages. If blocked: novada_extract(url="${url}", format="html") returns raw HTML via stealth browser`;
}
/**
 * FIX-B (2026-07-30): pmc.ncbi.nlm.nih.gov hard-blocks automated extraction
 * (reCAPTCHA on the static fetch; the Web Unblocker render tier 503s on this host).
 * PMC full texts are freely available via two official mirrors that are NOT blocked
 * the same way: europepmc.org (same PMCID, different host) and NCBI E-utilities
 * efetch. This is a HINT ONLY — no auto-reroute this round (owner decision,
 * 2026-07-30) — so a blocked/failed extraction can tell the agent where the free
 * mirror lives instead of leaving it to guess "可能是限流" again.
 *
 * Matches both the modern host (pmc.ncbi.nlm.nih.gov) and the legacy path
 * (www.ncbi.nlm.nih.gov/pmc/...). The PMCID regex is a fixed literal run against
 * the URL string — never constructed from caller input — so no additional
 * MCP-param RegExp hardening is needed.
 *
 * @returns null for non-PMC hosts or unparsable URLs (never throws).
 */
export function getPmcMirrorHint(url) {
    let host;
    let pathname;
    try {
        const parsed = new URL(url);
        host = parsed.hostname.toLowerCase();
        pathname = parsed.pathname.toLowerCase();
    }
    catch {
        return null;
    }
    const isPmc = host === "pmc.ncbi.nlm.nih.gov" ||
        (host === "www.ncbi.nlm.nih.gov" && pathname.includes("/pmc"));
    if (!isPmc)
        return null;
    const pmcid = url.match(/PMC\d+/)?.[0];
    if (pmcid) {
        return `mirror_hint: pmc.ncbi.nlm.nih.gov blocks automated extraction (reCAPTCHA on static, 503 on render). Free official mirror with the same content: https://europepmc.org/article/PMC/${pmcid} — or NCBI E-utilities efetch with id=${pmcid}.`;
    }
    return `mirror_hint: pmc.ncbi.nlm.nih.gov blocks automated extraction (reCAPTCHA on static, 503 on render). Free official mirrors: europepmc.org (search by PMCID) or NCBI E-utilities efetch.`;
}
function rewriteRedditUrl(url) {
    try {
        const parsed = new URL(url);
        const host = parsed.hostname.toLowerCase();
        if ((host === "reddit.com" || host === "www.reddit.com") && !url.includes("old.reddit.com")) {
            parsed.hostname = "old.reddit.com";
            return parsed.toString();
        }
        return null;
    }
    catch {
        return null;
    }
}
/**
 * #1/#12: Keep the best result across escalation attempts.
 *
 * In render="auto" the static fetch can already hold real content; escalating to the
 * browser/CDP tier then unconditionally overwrote `html` with the browser response.
 * When that response is empty or a JS-challenge stub, the good static content was lost
 * and the request returned near-empty (quality ~1/100, content_present:false).
 *
 * This compares the candidate (browser) HTML against the current best by the SAME
 * extracted-content quality score the formatter uses, and only adopts the candidate
 * when it is genuinely better. A blank/whitespace candidate is never adopted, so a
 * non-empty static attempt always survives a failed escalation.
 *
 * Returns the winning html + which mode produced it, so callers set usedMode to match
 * the content they actually kept (not the tier they merely attempted).
 */
function pickBetterHtml(current, candidate, url, useFullPage) {
    // A blank/near-blank candidate can never beat a fetched current result.
    if (!candidate.html || candidate.html.trim().length === 0) {
        return { ...current, adopted: false };
    }
    // F15: score crash-safely. A candidate whose DOM crashes the readability/Turndown
    // parser must never crash the whole request out of an escalation comparison — it
    // scores -1 (can never win). Symmetrically, if the CURRENT html is the one that
    // crashes, a parseable candidate wins the comparison and rescues the request.
    const scoreOf = (h, mode) => {
        try {
            const main = useFullPage
                ? extractFullPageContent(h, url)
                : extractMainContent(h, url, UNCAPPED_EXTRACT_CHARS);
            return scoreExtraction(h, main, mode, false).score;
        }
        catch {
            return -1;
        }
    };
    const currentScore = scoreOf(current.html, current.mode);
    const candidateScore = scoreOf(candidate.html, candidate.mode);
    // Strictly-greater: ties keep the cheaper/earlier attempt (mode bonus already favors static).
    if (candidateScore > currentScore) {
        return { html: candidate.html, mode: candidate.mode, adopted: true };
    }
    return { ...current, adopted: false };
}
/**
 * NOV-GB1 / NOV-GB2: GitBook .md fallback.
 *
 * GitBook hosts serve raw markdown at <page>.md — a free, no-JS-needed path that
 * bypasses ALL rendering. This is critical on the hosted (Vercel serverless) endpoint,
 * where render mode 503s and browser mode is unavailable (no persistent CDP WebSocket).
 * On such runtimes the escalation ladder would otherwise short-circuit to a
 * "Browser Mode Unavailable" error and never surface the docs content at all.
 *
 * Detection gate — conservative, will NOT trigger on normal pages:
 *   (1) staticHtml contains "static-2v.gitbook.com" OR "api.gitbook.com/cache/" OR
 *       "gitbook-x-prod.appspot.com" — GitBook-specific CDN assets that appear in
 *       ALL GitBook-hosted sites and NOWHERE else.
 *       NOTE (NOV-GB2): we do NOT gate on detectJsHeavyContent — modern GitBook ships a
 *       ~500KB shell with no "__next"/"id=root" markers, so detectJsHeavyContent returns
 *       FALSE and the old gate never fired. The CDN signature alone is the correct gate:
 *       if a page is served by GitBook, its .md sibling is authoritative content.
 *   (2) URL does not already end in .md.
 *   (3) URL has a non-root path (can't append .md to a bare origin/).
 *
 * .md result accepted only when: content-type is text/markdown (or text/plain) AND
 * length > 200 chars (GitBook "Page Not Found" stubs are ~100-200 chars).
 *
 * @returns the raw markdown + a lightweight synthetic HTML wrapper (so downstream
 *          title/link/score helpers still work), or null when the fallback does not apply.
 */
async function attemptGitBookMdFallback(pageUrl, staticHtml) {
    if (!staticHtml || staticHtml.startsWith("pdf_pages:") || pageUrl.endsWith(".md"))
        return null;
    const htmlLower = staticHtml.toLowerCase();
    const isGitBook = htmlLower.includes("static-2v.gitbook.com") ||
        htmlLower.includes("api.gitbook.com/cache/") ||
        htmlLower.includes("gitbook-x-prod.appspot.com");
    if (!isGitBook)
        return null;
    let mdUrl;
    try {
        const parsed = new URL(pageUrl);
        const path = parsed.pathname.replace(/\/+$/, "");
        if (!path || path === "/")
            return null; // root path — nothing to append .md to
        mdUrl = `${parsed.origin}${path}.md`;
    }
    catch {
        return null;
    }
    try {
        const mdResp = await fetchWithRetry(mdUrl, { tool: "extract", timeout: 8000 });
        const mdCt = String(mdResp.headers?.["content-type"] ?? "");
        const mdBody = typeof mdResp.data === "string" ? mdResp.data : "";
        // Accept markdown responses that are longer than a "Page Not Found" stub AND look like
        // real docs. Structural check (review MEDIUM #2): require a markdown heading or a
        // non-trivial word count so a verbose text/plain custom-404 can't inject garbage as
        // page content. GitBook's own "Page Not Found" stub has neither an H1 nor 40+ words.
        const looksLikeDocs = /^#{1,6}\s+\S/m.test(mdBody) || mdBody.split(/\s+/).length >= 40;
        if (mdBody.length > 200 && looksLikeDocs && (mdCt.includes("text/markdown") || mdCt.includes("text/plain"))) {
            // Wrap the markdown in a lightweight HTML shell so downstream helpers
            // (title extraction, link extraction, scoreExtraction) still work. The
            // wrapper carries the H1 as <title>; the markdown body sits in a <main>.
            const mdTitle = mdBody.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? "";
            const wrapped = [
                `<html><head>`,
                `<title>${mdTitle || "GitBook Page"}</title>`,
                `<meta name="x-gitbook-md-fallback" content="true"/>`,
                `</head><body><main>`,
                mdBody,
                `</main></body></html>`,
            ].join("");
            return { md: mdBody, html: wrapped };
        }
    }
    catch {
        /* .md fetch failed — caller falls through to its normal path */
    }
    return null;
}
/**
 * TOW2-307: True when a text body reads as markdown-structured content — it has at
 * least one ATX heading (`# Heading`), or is long enough to be document-like
 * (>=40 words). Used to decide whether a `text/plain` response should be treated
 * the same way as an explicit `text/markdown` response (title-from-heading +
 * markdown-link parsing) versus returned as plain, unstructured text. Deliberately
 * independent of attemptGitBookMdFallback's own `looksLikeDocs` check above (same
 * shape, different call site — kept separate per scope: do not touch the GitBook
 * fast-path).
 *
 * Exported (with deriveTitleFromMarkdown below) so site_copy.ts can apply the SAME
 * text/markdown | text/plain passthrough gate to fetchSitePage — it had the identical
 * Turndown-corruption bug (see site_copy.ts's fetchSitePage doc comment). site_copy.ts
 * already imports detectJsHeavyContent from this module, so re-exporting these two is
 * the established, cycle-free way to share extract.ts's leaf logic (extract.ts imports
 * nothing from site_copy.ts).
 */
export function looksLikeMarkdown(body) {
    return /^#{1,6}\s+\S/m.test(body) || body.trim().split(/\s+/).filter(Boolean).length >= 40;
}
/**
 * A body whose first non-whitespace char is `<` is HTML/XML, even when the server
 * mislabels its content-type as `text/plain` (common on raw CDNs like
 * raw.githubusercontent.com, S3, and misconfigured origins). Mirrors the guard the
 * `application/json` branch already applies (`body.trimStart().startsWith("<")`) so
 * mislabeled HTML falls through to real HTML extraction instead of being returned
 * verbatim as "markdown" — which would both leak raw tags AND short-circuit
 * site_copy's JS-render escalation. Scoped to `text/plain` only: a `text/markdown`
 * response is explicitly declared and trusted (valid markdown may legitimately open
 * with an inline `<div>`/`<!-- -->`). Review HIGH 2026-07-22, TOW2-307.
 * Exported so site_copy.ts applies the identical guard on its passthrough gate.
 */
export function bodyLooksLikeHtml(body) {
    return body.trimStart().startsWith("<");
}
/** Derive a title from the body's first ATX H1 (`# Heading`). Null when none is found. */
export function deriveTitleFromMarkdown(body) {
    const m = body.match(/^#\s+(.+)$/m);
    return m ? m[1].trim() : null;
}
/**
 * Parse markdown links `[text](url)` (optionally with a trailing `"title"`) out of a
 * raw markdown/text body, resolved against baseUrl. Malformed targets are skipped
 * rather than throwing, so one bad link never drops the rest.
 */
function extractMarkdownLinks(body, baseUrl) {
    const links = [];
    const re = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    let m;
    while ((m = re.exec(body)) !== null) {
        try {
            links.push(new URL(m[1], baseUrl).toString());
        }
        catch { /* skip malformed link target */ }
    }
    return links;
}
/**
 * TOW2-307: Format a `text/markdown` (or markdown-like `text/plain`) response
 * WITHOUT ever running it through Turndown. extractMainContent/extractFullPageContent
 * (utils/html.ts) call cheerio.load() + Turndown, which assumes HTML input — fed raw
 * markdown, Turndown escapes every markdown-significant character (`*`, `_`, `[`, `]`,
 * `` ` ``, etc.) via its text-node escaping pass AND collapses all whitespace
 * (including newlines) in non-`<pre>` text nodes, destroying real structure. The body
 * here IS the final output already; this only derives a title/links for the header
 * and applies the same max_chars contract as the HTML path (truncatePreservingTable).
 */
function formatMarkdownExtract(url, mode, body, maxChars, outputFormat, isMarkdown, contentType) {
    const limit = maxChars ?? MAX_CHARS_DEFAULT;
    const title = (isMarkdown ? deriveTitleFromMarkdown(body) : null) ?? url;
    const links = isMarkdown ? extractMarkdownLinks(body, url) : [];
    const totalChars = body.length;
    let content = body;
    let isTruncated = false;
    if (content.length > limit) {
        content = truncatePreservingTable(content, limit);
        isTruncated = true;
    }
    let origin = url;
    try {
        origin = new URL(url).origin;
    }
    catch { /* ignore */ }
    // Report the REAL Content-Type header the origin sent (charset stripped), not a
    // label inferred from body shape — a markdown-shaped text/plain body must not be
    // reported as "text/markdown" (TOW2-307 LOW). Fall back to the shape-based label
    // only when the header was empty.
    const contentTypeLabel = contentType.split(";")[0].trim() || (isMarkdown ? "text/markdown" : "text/plain");
    // G-2: wrap only the fetched body text — every metadata field above/below (title,
    // mode, chars, links, agent_instruction) stays OUR OWN text, unwrapped. Length/char
    // metrics are computed from the unwrapped `content` so wrapper overhead never
    // leaks into `chars:`/`total_chars`.
    const wrappedContent = wrapUntrusted(content, url);
    if (outputFormat === "json") {
        return JSON.stringify({
            url,
            title,
            mode,
            source: "live",
            content_type: contentTypeLabel,
            content: wrappedContent,
            content_truncated: isTruncated,
            total_chars: totalChars,
            links: { total: links.length, sample: links.slice(0, 15) },
            agent_instruction: `This URL returned raw ${isMarkdown ? "markdown" : "plain text"}, not HTML — the content above is verbatim (no HTML-to-markdown conversion was applied, since the source was already text). To discover more pages call novada_map with url="${origin}".`,
        }, null, 2);
    }
    const lines = [
        `## Extracted Content`,
        `url: ${url}`,
        `mode: ${mode} | source: live | content_type: ${contentTypeLabel}`,
        `title: ${title}`,
        `chars:${content.length}${isTruncated ? ` (truncated, full: ${totalChars})` : ""} | links:${links.length}`,
        ``,
        `---`,
        ``,
        wrappedContent,
    ];
    if (isTruncated) {
        const suggestedHigher = Math.min(limit * 2, 100000);
        lines.push(``, `[Content truncated — showing first ${limit} of ${totalChars} total characters. Pass max_chars=${suggestedHigher} to get more.]`);
    }
    if (links.length > 0) {
        lines.push(``, `---`, `## Links (${Math.min(links.length, 15)} of ${links.length})`);
        for (const l of links.slice(0, 15))
            lines.push(`- ${l}`);
    }
    lines.push(``, `---`, `## Agent Hints`, `- This URL returned raw ${isMarkdown ? "markdown" : "plain text"} — the content above is verbatim. Turndown/HTML-to-markdown conversion was NOT applied, since the source is already text (running it through Turndown would escape markdown characters and collapse newlines).`, `- To discover more pages: novada_map with url="${origin}"`, ``, `## Agent Action`, `agent_instruction: status:success | raw ${isMarkdown ? "markdown" : "text"} passthrough`);
    return lines.join("\n");
}
// ─── B2 (wave B/C, 2026-11-18): wrong-page-as-success discriminators ──────────
//
// layer-study.md's repro class: a live site silently 30x-redirects a dead/removed page
// to its own homepage, or to a generic archive/cache snapshot — content_ok's existing
// word/char floor (isShortButComplete) reads the landing page's chrome as ordinary
// short-but-complete prose and rescues it into a false success. Two discriminators:
// the redirect check below (`isRedirectedAwayFromRequestedPage`) is decided ONCE, at
// the static leg's own fetch (see its call site, ~line 1737) — round 4 owner decision,
// not folded into `isChallengePage`, see that function's own history comment. The
// boilerplate/CDN-stub check further down IS still folded into `isChallengePage` (a
// body-content signature, not a redirect-disclosure one — unaffected by this round).
/** Hosts that exist purely to serve a cached/archived COPY of a page, never the page
 *  itself. A table, not a single site: a new rescue host the backend starts
 *  redirecting to is a new row here, not a new branch. */
const GENERIC_RESCUE_HOSTS = ["web.archive.org", "archive.ph", "archive.today", "cachedview.nl", "webcache.googleusercontent.com"];
/** The URL a fetch response came from after redirects (follow-redirects' responseUrl), when disclosed. */
function responseUrlOf(resp) {
    return resp?.request?.res?.responseUrl ?? null;
}
/**
 * True when the fetch landed somewhere that is clearly NOT the requested resource —
 * scoped NARROWLY to two shapes so the extremely common, entirely legitimate case of a
 * redirect landing on a genuinely different TARGET host (URL shorteners, canonical-
 * domain migrations, i18n subdomain hops, CDN host changes) is never flagged:
 *
 *  1. the path collapses to the literal site root ("/") while the caller asked for a
 *     deep path — "redirected to the homepage". A request FOR the homepage itself has
 *     nowhere shallower to collapse to and is excluded up front (mirror: a deep path
 *     redirecting to ANOTHER deep path, or a locale redirect FROM root like "/"→"/en/",
 *     never matches — only landing on exactly "/" does).
 *  2. the final host is a known generic archive/cache host (GENERIC_RESCUE_HOSTS)
 *     while the request itself did not target one — "rescued into a snapshot instead
 *     of the live page" (mirror: a request that explicitly targets web.archive.org is
 *     unaffected, since requested-host and final-host both match the table there).
 *
 * http<->https, www<->apex, and trailing-slash-only differences never trigger either
 * shape: shape 1 only inspects the PATH (host is irrelevant to it), and shape 2 only
 * fires on a HOST that is itself in the rescue table (a scheme/www/trailing-slash
 * change alone never changes which host is in that table).
 */
function isRedirectedAwayFromRequestedPage(requestedUrl, finalUrl) {
    if (!finalUrl)
        return false; // no redirect disclosed by the static leg — never guess
    let req, fin;
    try {
        req = new URL(requestedUrl);
        fin = new URL(finalUrl);
    }
    catch {
        return false;
    }
    const isRescueHost = (host) => GENERIC_RESCUE_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
    const reqHost = req.hostname.toLowerCase();
    const finHost = fin.hostname.toLowerCase();
    if (isRescueHost(finHost) && !isRescueHost(reqHost))
        return true;
    const reqPath = req.pathname.replace(/\/+$/, "");
    const finPath = fin.pathname.replace(/\/+$/, "");
    if (reqPath === "" || reqPath === "/")
        return false; // request already targeted the homepage
    return finPath === "" || finPath === "/";
}
// B2 round 4 (owner decision, 2026-11-18): rounds 2-3 tried re-deriving this check's
// signal from the FINAL content (html-identity against the static leg's snapshot,
// then a canonical-link/og:url fallback for every other tier) so a later rescue or
// escalation couldn't leave a stale verdict in place. Both were reverted: the
// canonical/og:url fallback is unsafe in BOTH directions (a client-rendered SPA with
// a sitewide `og:url` pointing at its root falsely fails a correctly-rendered deep
// page; a homepage with no canonical tag at all still slips through as a false
// success). The owner's decision: decide wrong-page ONCE, at the one point a server
// redirect is actually disclosed (the static leg's own response, right after
// `finalUrl` is captured, above) — never re-derived from later content. See that
// call site's comment for the current check.
/**
 * Error/boilerplate-only page signatures: a body whose ENTIRE content is one of these
 * known non-content stubs (CDN/edge error page, cookie-consent-only wall) reads as
 * ordinary short-but-complete prose to the word/char floor below and must not be
 * rescued. Matched only when the signature phrase DOMINATES a short body (see
 * BOILERPLATE_MAX_WORDS) — a long, real article that happens to mention "bad gateway"
 * or quote a cookie banner in passing must never match (mirror case). A table, not a
 * per-site list: a new stub wording is a new row.
 */
const BOILERPLATE_SIGNATURES = [
    /\b(502|503|504)\s+(bad gateway|service (temporarily )?unavailable|gateway time-?out)\b/i,
    /\bthe server is (temporarily )?unable to (service|process|complete) your request\b/i,
    /\bfaulted after too many retries\b/i,
    /\bwe use cookies\b[\s\S]{0,200}\b(accept|consent|manage preferences)\b/i,
    /\bthis (site|website) uses cookies\b[\s\S]{0,200}\b(accept all|manage preferences|consent)\b/i,
];
/** Above this word count, a signature match is treated as a real article mentioning
 *  the phrase in passing, not a page that IS the stub. Deliberately kept BELOW
 *  `hasSubstantiveContent`'s 50-word presence floor (utils/html.ts) — a match can
 *  therefore never ALSO satisfy `quality.content_present`, so this check never needs
 *  its own override of `contentPresentDisplay` the way the redirect check does below;
 *  it only ever needs to block the short-page rescue it is folded into. */
const BOILERPLATE_MAX_WORDS = 45;
/**
 * #3 Round 2 (reviewer HIGH #1): a REAL web.archive.org "not archived" response is
 * NOT short — live-verified 2026-11-19 (a genuine `curl` against Wayback's own
 * not-found page): its extracted main content runs ~130 words once the
 * donate/nav/footer chrome is included, well past BOILERPLATE_MAX_WORDS, so folding
 * this into hasBoilerplateOnlySignature() (as the first attempt at this fix did)
 * never actually fires on real Wayback output — it only passed a hand-written
 * <45-word test fixture that doesn't represent what archive.org actually serves.
 *
 * This is a DELIBERATELY separate, uncapped check — not a generalization of the
 * table above — because the safety reasoning differs: BOILERPLATE_SIGNATURES caps at
 * 45 words so a real long article that happens to mention "bad gateway" in passing
 * never matches; that risk does not exist here, because this function is only ever
 * called on the response fetched directly FROM web.archive.org (the P2-1 rescue
 * below) — Wayback's own canonical "has not archived that URL" wording is UI text
 * belonging to Wayback's not-found page, not something a successfully-rescued
 * target page could ever legitimately contain instead of its own real content.
 */
const WAYBACK_BANNER_SIGNATURES = [
    /\bwayback machine (has not archived|does ?n'?t have) that (url|page)\b/i,
    /\bthis url has (no|not been) captured?\b/i,
];
function isWaybackNotArchivedBanner(waybackHtml) {
    return WAYBACK_BANNER_SIGNATURES.some((re) => re.test(waybackHtml));
}
function hasBoilerplateOnlySignature(mainContent) {
    const trimmed = mainContent.trim();
    if (!trimmed)
        return false;
    if (trimmed.split(/\s+/).length > BOILERPLATE_MAX_WORDS)
        return false;
    return BOILERPLATE_SIGNATURES.some((re) => re.test(trimmed));
}
// ─── B4 (wave B/C, 2026-11-18, issue #46): JS-gated table/widget hydration gap ──
//
// The existing auto-escalation gate (`quality.score < 40 && !quality.content_present`,
// below) operates on the WHOLE page: a page with substantial surrounding real content
// (nav/FAQ/footer — issue #46's own 3rd occurrence, "~10.4K chars ... zero per-tier
// rows") scores well above 40 and has content_present:true from that surrounding
// prose alone, so escalation never fires even though the ONE thing the caller asked
// for (the pricing table) is empty. This is a narrow, class-level DOM signature
// (table shape, not any specific site) checked independently of the whole-page score.
/** Cell values that mean "no data here" for this check. "Loading…" variants are the
 *  strongest unambiguous signal (the component is literally mid-hydration); a bare
 *  empty string / dash is weaker on its own (see detectHydrationSuspect's row-shape
 *  requirement below) but still counts once paired with a real header. */
const PLACEHOLDER_CELL_VALUES = new Set(["", "-", "—", "–", "n/a", "loading", "loading...", "…"]);
function isEmptyOrPlaceholderCell(text) {
    return PLACEHOLDER_CELL_VALUES.has(text.trim().toLowerCase());
}
const HYDRATION_SHAPE_ORDER = [
    "table", "definition_list", "output", "client_binding", "unrendered_template", "aria_busy",
];
/** Agent-facing phrase per shape (batch skip text, I46 R3b-6). */
const HYDRATION_SHAPE_PHRASE = {
    table: "a data table",
    definition_list: "a label/value list (<dl>)",
    output: "a calculator result (<output>)",
    client_binding: "a client-side bound value (x-text / v-text / ng-bind / data-bind)",
    unrendered_template: "an unrendered {{ }} template value",
    aria_busy: "a region marked aria-busy (still loading)",
};
function describeHydrationShapes(shapes) {
    if (shapes.length === 0)
        return ESCALATION_SKIP_REASONS.hydration_suspect.text;
    const list = shapes.map((sh) => HYDRATION_SHAPE_PHRASE[sh]).join(", ");
    return `${list} on the page ${shapes.length > 1 ? "are" : "is"} empty until JavaScript fills ${shapes.length > 1 ? "them" : "it"} in (hydration_suspect: ${shapes.join(",")})`;
}
// Flags carried down the tree in pass 1 (self OR any ancestor).
const F_HYD_EXCLUDED = 1; // chrome / literal-source regions: never a hydration target
const F_UI_STATE = 2; // button/label/dialog/alert/status/aria-live: bound text is UI state
const F_COL_EXCLUDED = 4; // chrome / menus / dialogs / trees: never a collapsed section
const F_IN_HEADING = 8; // inside h1–h6 / role=heading (WAI accordion pattern)
const F_IN_CLOSED_DETAILS = 16; // a strict ancestor is a closed <details> (nested: counted once)
const F_IN_CODE = 32; // inside code/pre
const F_IN_BODY = 64; // a strict descendant of <body>
const F_NO_TEXT = 128; // script/style/template/noscript: text is never content
const F_NEEDS_TEXT = 256; // self/ancestor is compared by TEXT (output/dd/td/table/bound/aria-busy):
// only these subtrees build text summaries; elsewhere a has-text bit suffices
const HYD_EXCLUDED_TAGS = new Set(["nav", "header", "footer", "code", "pre", "kbd", "samp", "template", "script", "style", "noscript", "textarea"]);
const HYD_EXCLUDED_ROLES = new Set(["navigation", "banner", "contentinfo"]);
const UI_STATE_TAGS = new Set(["button", "label", "dialog"]);
const UI_STATE_ROLES = new Set(["alert", "status", "dialog"]);
const COL_EXCLUDED_TAGS = new Set(["nav", "header", "footer", "aside", "dialog", "template"]);
const COL_EXCLUDED_ROLES = new Set(["navigation", "banner", "contentinfo", "complementary", "menu", "menubar", "listbox", "tree", "treegrid", "dialog", "alertdialog"]);
const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const NO_TEXT_TAGS = new Set(["script", "style", "template", "noscript"]);
/** One lookup per element: tag / role → the flags it sets on itself and its subtree. */
function buildFlagTable(entries) {
    const table = new Map();
    for (const [names, flag] of entries)
        for (const name of names)
            table.set(name, (table.get(name) ?? 0) | flag);
    return table;
}
const TAG_FLAGS = buildFlagTable([
    [HYD_EXCLUDED_TAGS, F_HYD_EXCLUDED], [UI_STATE_TAGS, F_UI_STATE], [COL_EXCLUDED_TAGS, F_COL_EXCLUDED],
    [HEADING_TAGS, F_IN_HEADING], [new Set(["code", "pre"]), F_IN_CODE], [NO_TEXT_TAGS, F_NO_TEXT],
]);
const ROLE_FLAGS = buildFlagTable([
    [HYD_EXCLUDED_ROLES, F_HYD_EXCLUDED], [UI_STATE_ROLES, F_UI_STATE], [COL_EXCLUDED_ROLES, F_COL_EXCLUDED],
    [new Set(["heading"]), F_IN_HEADING],
]);
/** Elements that are a value / content even without text (icon, control, media). */
const NON_TEXT_VALUE_TAGS = new Set(["input", "select", "textarea", "button", "img", "svg", "picture", "video", "iframe", "canvas", "object", "meter", "progress"]);
/** aria-busy only means "region still loading" on a container, not an inline spinner. */
const ARIA_BUSY_CONTAINER_TAGS = new Set(["div", "section", "main", "article", "table", "tbody", "ul", "ol", "dl"]);
const ARIA_BUSY_CONTAINER_ROLES = new Set(["region", "table", "grid", "list", "feed"]);
/** "loading" anywhere in a text node (table no-rows rule); scanned on a capped head. */
const LOADING_WORD = /loading/i;
const LOADING_SCAN_MAX = 4096;
/** Text summaries keep at most this many (whitespace-normalised) chars per element. */
const SUMMARY_CAP = 64;
/** Attributes whose value tells a client framework to supply the element's text. */
const CLIENT_TEXT_BINDING_ATTRS = ["x-text", "x-html", "v-text", "v-html", "ng-bind", "ng-bind-html"];
/** Binding attributes longer than this are not value slots and are never regex-tested.
 *  Defence in depth only — every operation on the expression is linear (R3b-4: real
 *  Knockout `data-bind`s combine text: with attr/css/visible and run to 300+ chars). */
const BINDING_EXPR_MAX = 2000;
/** One top-level Knockout binding segment that binds text/html (`text: total`), not a
 *  `text:` key nested inside a `css: {…}` object literal. Anchored; run per segment of a
 *  ≤BINDING_EXPR_MAX string. Captures the bound value expression. */
const KNOCKOUT_TEXT_SEGMENT = /^\s*(?:text|html)\s*:([\s\S]*)$/;
/** …error/message/toast slots, matched as whole identifier segments (`errors.email`,
 *  `flash.message`) so `stats.errorRate` or `plan?.price` stay value bindings. */
const NON_VALUE_BINDING_SEGMENT = /^(errors?|messages?|msg|toasts?|notifications?|notices?|alerts?|flash)$/i;
/** A whole-identifier mustache binding — `{{ tier.price }}`, `{{price|currency}}`.
 *  Linear: every repeat is length-capped and the filter part cannot contain `|`, `{`
 *  or `}`; it only ever runs on own-text ≤ UNRENDERED_SLOT_MAX_TEXT chars. */
const UNRENDERED_BINDING = /\{\{\s*[A-Za-z_$][\w$.[\]'"]{0,100}\s*(?:\|[^{}|]{0,80}){0,5}\}\}/;
const UNRENDERED_BINDING_ALL = new RegExp(UNRENDERED_BINDING.source, "g");
/** Own-text longer than this is prose, never a value slot — and is never regex-tested. */
const UNRENDERED_SLOT_MAX_TEXT = 300;
/** A binding that FILLS a value slot leaves at most a short label beside it
 *  ("Starting at {{ tier.price }} per month" = 4 words); one inside a sentence is
 *  prose that MENTIONS a template variable ("Use {{ user.name }} to insert the
 *  name." = 5; live false positive: resend.com/pricing FAQ, 2026-11-28). */
const UNRENDERED_SLOT_MAX_LABEL_WORDS = 4;
/** `style` values longer than this are not inspected for display:none. */
const STYLE_MAX = 500;
/** Review r1: bound the per-page aria-controls work (a hostile page can list 10k ids). */
const COLLAPSED_MAX_CONTROL_IDS = 5000;
/** Review r1: minimum render/static text-length ratio for gap-driven adoption. */
const RENDER_ADOPT_MIN_LENGTH_RATIO = 0.8;
/** A ternary (`open ? 'Hide' : 'Show'`) — UI state — by index scan, never a regex:
 *  some `?` not followed by `.`/`?` (optional chaining / nullish) with a `:` after it. */
export function hasTernary(expr) {
    const lastColon = expr.lastIndexOf(":");
    for (let i = expr.indexOf("?"); i !== -1 && i < lastColon; i = expr.indexOf("?", i + 1)) {
        const next = expr.charAt(i + 1);
        if (next !== "." && next !== "?")
            return true;
    }
    return false;
}
function isNonValueBindingExpr(expr) {
    return hasTernary(expr) || expr.split(/[^A-Za-z_$]+/).some((seg) => NON_VALUE_BINDING_SEGMENT.test(seg));
}
function isUnrenderedValueSlot(ownText) {
    if (ownText.length > UNRENDERED_SLOT_MAX_TEXT || !ownText.includes("{{"))
        return false;
    if (!UNRENDERED_BINDING.test(ownText))
        return false;
    const label = ownText.replace(UNRENDERED_BINDING_ALL, " ").trim();
    return (label ? label.split(/\s+/).length : 0) <= UNRENDERED_SLOT_MAX_LABEL_WORDS;
}
/** The bound expression when `attribs` carry a client-side TEXT binding, else null. */
function textBindingExpr(attribs) {
    for (const a of CLIENT_TEXT_BINDING_ATTRS) {
        if (attribs[a] !== undefined)
            return attribs[a].length <= BINDING_EXPR_MAX ? attribs[a] : null;
    }
    const kb = attribs["data-bind"];
    if (kb === undefined || kb.length > BINDING_EXPR_MAX)
        return null;
    // Knockout: drop nested `{…}` object literals, then return the VALUE of the top-level
    // text:/html: segment — the UI-state checks judge that value, not sibling bindings
    // like `visible: a ? b : c` or `css: {error: …}`.
    for (const segment of kb.replace(/\{[^{}]*\}/g, "").split(",")) {
        const m = KNOCKOUT_TEXT_SEGMENT.exec(segment);
        if (m)
            return m[1].trim();
    }
    return null;
}
/** HTML/JS whitespace (the same class the pass treats as blank). */
function isWsCode(c) {
    return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11 || c === 160 || c === 0xfeff ||
        (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0x1680;
}
/** Index of the first non-whitespace char, or -1 — a char scan, never a regex, so no
 *  regex in the pass ever sees an uncapped page string (round 3d invariant). */
function firstNonSpace(data) {
    for (let i = 0; i < data.length; i++)
        if (!isWsCode(data.charCodeAt(i)))
            return i;
    return -1;
}
/** UNIQUE whitespace-separated tokens of `s`, at most `max` distinct ones — a char
 *  scan (an aria-controls value can be page-controlled and arbitrarily long). Duplicates
 *  are dropped inside the scan, so 5,000 copies of `x` cannot hide a later `target`. */
function whitespaceTokens(s, max) {
    const seen = new Set();
    let start = -1;
    for (let i = 0; i <= s.length && seen.size < max; i++) {
        const ws = i === s.length || isWsCode(s.charCodeAt(i));
        if (ws) {
            if (start >= 0) {
                seen.add(s.slice(start, i));
                start = -1;
            }
        }
        else if (start < 0)
            start = i;
    }
    return [...seen];
}
/** The first SUMMARY_CAP+1 chars of `data` with whitespace runs collapsed to one
 *  space. Regexes only ever see a head of ≤ SUMMARY_CAP*4 chars (linear, bounded);
 *  a whitespace-only string yields " ", an empty one "". */
const NORMALIZE_HEAD = SUMMARY_CAP * 4;
function normalizedHead(data) {
    if (data.length === 0)
        return "";
    let head = data.length > NORMALIZE_HEAD ? data.slice(0, NORMALIZE_HEAD) : data;
    if (firstNonSpace(head) < 0) {
        if (head.length === data.length)
            return " ";
        const first = firstNonSpace(data); // long leading whitespace: skip it (single char scan)
        if (first < 0)
            return " ";
        head = " " + data.slice(first, first + NORMALIZE_HEAD);
    }
    const norm = /\s\s|[\t\n\r\f\u00a0]/.test(head) ? head.replace(/\s+/g, " ") : head;
    return norm.length > SUMMARY_CAP + 1 ? norm.slice(0, SUMMARY_CAP + 1) : norm;
}
const analysisCache = new WeakMap();
const NO_SIGNAL = { shapes: [], collapsed: { included: 0, not_loaded: 0 } };
/** Fail-open is not silent: every caught pass failure is counted and the last error
 *  kept (redacted, one line), readable through getCompletenessDiagnostics(). */
let completenessFailures = 0;
let lastCompletenessError = null;
/** Test-only fault injection (never set in production code paths). */
let completenessFaultForTest = null;
export function setCompletenessFaultForTest(fault) {
    completenessFaultForTest = fault;
}
export function getCompletenessDiagnostics() {
    return { failures: completenessFailures, lastError: lastCompletenessError };
}
/** One analysis per parsed document (the pre-escalation gate and the final
 *  disclosure share it when the served doc is the static doc). Fails open. */
function analyzePageCompleteness($doc) {
    const cached = analysisCache.get($doc);
    if (cached)
        return cached;
    let result;
    try {
        result = runCompletenessPass($doc).result;
    }
    catch (e) {
        // never let a detector failure break or block an extract — but record it: a counter
        // (tests), the per-document `failed` flag (surfaced on this call's result as
        // completeness_check:"failed"), and ONE stderr line (stdout belongs to stdio MCP).
        completenessFailures++;
        lastCompletenessError = oneLineErr(e);
        result = { ...NO_SIGNAL, failed: true };
        console.error(`[novada-mcp] extract: completeness check failed — hydration/collapsed signals unknown for this page: ${lastCompletenessError}`);
    }
    analysisCache.set($doc, result);
    return result;
}
/** Test hook: one UNCACHED pass, with its visit count (element visits by the two
 *  walks + every classification touch) and the number of elements walked. Used by
 *  the deterministic linearity gate (visits ≤ 3 × elements) and the scaling check. */
export function analyzeCompletenessForTest($doc) {
    return runCompletenessPass($doc);
}
function runCompletenessPass($doc) {
    if (completenessFaultForTest)
        completenessFaultForTest();
    let visits = 0;
    const root = $doc.root().get(0);
    if (!root || !root.children)
        return { result: NO_SIGNAL, visits, elements: 0 };
    // ── pass 1: pre-order (iterative); flags + structural context carried DOWN ──
    // Elements only (text is read by its parent in pass 2). Per-element data lives in
    // parallel arrays indexed by pre-order position; the frame stack is parallel
    // primitive arrays (no per-node tuple allocation).
    const nodes = [];
    const parentOf = [];
    const flagsOf = [];
    const firstChild = []; // first walked element child (pre-order index), -1 = none
    const nextSibling = []; // next walked element sibling, -1 = none
    const lastChild = [];
    const byId = new Map(); // first element per id
    const dlOfDtDd = new Map(); // dt/dd → nearest <dl>
    const headerTh = []; // [th, its table]: th in thead or in a first-child tr
    const tableRows = new Map();
    const rowCells = new Map(); // tr → its td cells, in order
    const templateParents = []; // elements with a "{{" direct text node
    const boundCandidates = [];
    const outputs = [];
    const busy = [];
    const controls = [];
    const tabpanels = [];
    const closedDetails = [];
    const tables = [];
    let showsTemplateCode = false;
    // ctx bits: 1 = inside a thead of the nearest table, 2 = inside a tbody of it,
    //           4 = this node is its parent's first element child, 8 = inside a first-child <tr>
    const sNode = [], sFlags = [], sParent = [], sDl = [], sTable = [], sTr = [], sCtx = [];
    const pushChildren = (kids, f, p, dl, table, tr, ctx) => {
        if (!kids)
            return;
        let firstEl = -1;
        for (let i = 0; i < kids.length; i++)
            if (kids[i].type === "tag") {
                firstEl = i;
                break;
            }
        for (let i = kids.length - 1; i >= 0; i--) {
            const k = kids[i];
            if (k.type === "text") {
                // direct text: only "{{" detection happens here (cheap substring test)
                const data = k.data;
                if (data !== undefined && data.length > 1 && data.includes("{{")) {
                    if ((f & F_IN_CODE) !== 0)
                        showsTemplateCode = true;
                    if (p >= 0 && (f & (F_NO_TEXT | F_HYD_EXCLUDED)) === 0 && (f & F_IN_BODY) !== 0 &&
                        templateParents[templateParents.length - 1] !== p)
                        templateParents.push(p);
                }
                continue;
            }
            if (k.type !== "tag" && k.type !== "script" && k.type !== "style")
                continue;
            sNode.push(k);
            sFlags.push(f);
            sParent.push(p);
            sDl.push(dl);
            sTable.push(table);
            sTr.push(tr);
            sCtx.push((ctx & 11) | (i === firstEl ? 4 : 0));
        }
    };
    pushChildren(root.children, 0, -1, -1, -1, -1, 0);
    while (sNode.length > 0) {
        visits++;
        const node = sNode.pop(), inherited = sFlags.pop(), p = sParent.pop(), dl = sDl.pop(), table = sTable.pop(), tr = sTr.pop(), ctx = sCtx.pop();
        const name = node.name ?? "";
        const attribs = node.attribs ?? {};
        const role = attribs.role;
        let f = inherited | (TAG_FLAGS.get(name) ?? 0);
        if (role !== undefined)
            f |= ROLE_FLAGS.get(role) ?? 0;
        if (attribs["aria-live"] !== undefined)
            f |= F_UI_STATE;
        if (name === "output" || name === "dd" || name === "td" || name === "table" || attribs["aria-busy"] === "true" ||
            attribs["data-bind"] !== undefined || attribs["x-text"] !== undefined || attribs["x-html"] !== undefined ||
            attribs["v-text"] !== undefined || attribs["v-html"] !== undefined || attribs["ng-bind"] !== undefined ||
            attribs["ng-bind-html"] !== undefined)
            f |= F_NEEDS_TEXT;
        const idx = nodes.length;
        nodes.push(node);
        parentOf.push(p);
        flagsOf.push(f);
        firstChild.push(-1);
        nextSibling.push(-1);
        lastChild.push(-1);
        // children of p are popped in document order, so this links them in order
        if (p >= 0) {
            if (lastChild[p] === -1)
                firstChild[p] = idx;
            else
                nextSibling[lastChild[p]] = idx;
            lastChild[p] = idx;
        }
        const id = attribs.id;
        if (id !== undefined && !byId.has(id))
            byId.set(id, idx);
        let childDl = dl, childTable = table, childTr = tr, childCtx = ctx & 11;
        switch (name) {
            case "dl":
                childDl = idx;
                break;
            case "dt":
            case "dd":
                if (dl >= 0)
                    dlOfDtDd.set(idx, dl);
                break;
            case "table":
                tables.push(idx);
                tableRows.set(idx, { body: [], all: [] });
                childTable = idx;
                childTr = -1;
                childCtx = 0;
                break;
            case "thead":
                if (table >= 0)
                    childCtx = (childCtx | 1) & ~10;
                break;
            case "tbody":
                if (table >= 0)
                    childCtx = (childCtx | 2) & ~9;
                break;
            case "tr":
                if (table >= 0) {
                    const rows = tableRows.get(table);
                    rows.all.push(idx);
                    if ((ctx & 2) !== 0)
                        rows.body.push(idx);
                    rowCells.set(idx, []);
                    // `tr:first-child th` — remember whether this row is its parent's first element child
                    childCtx = (ctx & 3) | ((ctx & 4) !== 0 ? 8 : 0);
                }
                childTr = idx;
                break;
            case "th":
                if (table >= 0 && (ctx & 9) !== 0)
                    headerTh.push([idx, table]);
                break;
            case "td":
                if (tr >= 0)
                    rowCells.get(tr)?.push(idx);
                break;
            case "output":
                outputs.push(idx);
                break;
        }
        if (attribs["aria-busy"] === "true")
            busy.push(idx);
        if (attribs["aria-expanded"] === "false" && attribs["aria-controls"] !== undefined)
            controls.push(idx);
        if (role === "tabpanel")
            tabpanels.push(idx);
        if (name === "details" && attribs.open === undefined && (inherited & F_IN_CLOSED_DETAILS) === 0)
            closedDetails.push(idx);
        if ((f & F_NEEDS_TEXT) !== 0 && (attribs["data-bind"] !== undefined || attribs["x-text"] !== undefined || attribs["x-html"] !== undefined ||
            attribs["v-text"] !== undefined || attribs["v-html"] !== undefined || attribs["ng-bind"] !== undefined ||
            attribs["ng-bind-html"] !== undefined))
            boundCandidates.push(idx);
        let childFlags = f & ~F_IN_BODY;
        if ((f & F_IN_BODY) !== 0 || name === "body")
            childFlags |= F_IN_BODY;
        if (name === "details" && attribs.open === undefined)
            childFlags |= F_IN_CLOSED_DETAILS;
        pushChildren(node.children, childFlags, idx, childDl, childTable, childTr, childCtx);
    }
    // ── pass 2: reverse pre-order (children before parents) ──
    // Each element appends its children's text IN DOCUMENT ORDER, whitespace-normalised,
    // and stops appending at SUMMARY_CAP (the remaining children only OR their value
    // bits in). Element children are found through the first-child / next-sibling
    // links from pass 1 (the shared parsed document is never mutated).
    const n = nodes.length;
    const summary = new Array(n);
    const valueBits = new Uint8Array(n); // 1 = non-text value, 2 = table, 4 = loading marker (descendant), 8 = has visible text, 16 = text contains "loading"
    const detailsHasBody = new Uint8Array(n); // closed <details>: content outside its <summary>
    for (let i = n - 1; i >= 0; i--) {
        visits++;
        const node = nodes[i];
        let cursor = firstChild[i];
        const f = flagsOf[i];
        const textMode = (f & F_NEEDS_TEXT) !== 0;
        const name = node.name ?? "";
        const isClosedDetails = name === "details" && node.attribs?.open === undefined;
        let text = "";
        let bodyHas = false;
        let bits = NON_TEXT_VALUE_TAGS.has(name) ? 1 : 0;
        if (name === "table")
            bits |= 2;
        if ((f & F_NO_TEXT) === 0) {
            for (const child of node.children ?? []) {
                let piece = "";
                let childBits = 0;
                if (child.type === "text") {
                    const data = child.data ?? "";
                    if (textMode) {
                        if (text.length <= SUMMARY_CAP || (bits & 8) === 0)
                            piece = normalizedHead(data);
                        if (piece !== "" && piece !== " ")
                            childBits = 8;
                        // the 0.9.50 table rule tests ALL table text for "loading", not just the
                        // 64-char summary: a per-node bit, case-insensitive scan of a capped head
                        if ((bits & 16) === 0 && data.length > 0 && LOADING_WORD.test(data.length > LOADING_SCAN_MAX ? data.slice(0, LOADING_SCAN_MAX) : data))
                            childBits |= 16;
                    }
                    else if (((bits & 8) === 0 || (isClosedDetails && !bodyHas)) && data.length > 0 && firstNonSpace(data) >= 0) {
                        childBits = 8;
                    }
                }
                else {
                    if (child.type !== "tag" && child.type !== "script" && child.type !== "style")
                        continue; // comments etc.
                    const ci = cursor;
                    if (ci < 0)
                        continue;
                    cursor = nextSibling[ci];
                    if (textMode)
                        piece = summary[ci];
                    childBits = valueBits[ci];
                    const a = child.attribs ?? {};
                    const cls = a.class;
                    if (a["aria-busy"] === "true" || (cls !== undefined && (cls.includes("skeleton") || cls.includes("loading"))))
                        childBits |= 4;
                }
                if (piece && text.length <= SUMMARY_CAP)
                    text += piece;
                bits |= childBits;
                if (isClosedDetails && !bodyHas && (childBits & 11) !== 0 && !(child.type === "tag" && child.name === "summary"))
                    bodyHas = true;
            }
        }
        summary[i] = text.length > SUMMARY_CAP ? text.slice(0, SUMMARY_CAP + 1) : text;
        valueBits[i] = bits;
        if (bodyHas)
            detailsHasBody[i] = 1;
    }
    /** Text of a node compared BY TEXT (F_NEEDS_TEXT subtree); "" elsewhere. */
    const textAt = (i) => (i >= 0 ? summary[i].trim() : "");
    /** Any visible text in the subtree — available for every node. */
    const hasText = (i) => i >= 0 && (valueBits[i] & 8) !== 0;
    const hasContent = (i) => hasText(i) || (valueBits[i] & 3) !== 0 ||
        NON_TEXT_VALUE_TAGS.has(nodes[i].name ?? "");
    // ── classify (constant work per candidate) ──
    const hit = new Set();
    const hydOk = (i) => (flagsOf[i] & F_HYD_EXCLUDED) === 0;
    // table (the 0.9.50 rule, nearest-table attribution): ≥2 non-empty header cells and
    // either a row whose cells beyond the first are all empty/placeholder, or no rows at
    // all plus an explicit loading/skeleton marker. Never on row absence alone.
    const headersByTable = new Map();
    for (const [th, table] of headerTh) {
        visits++;
        if (hasText(th))
            headersByTable.set(table, (headersByTable.get(table) ?? 0) + 1);
    }
    for (const t of tables) {
        if (hit.has("table"))
            break;
        visits++;
        if ((headersByTable.get(t) ?? 0) < 2)
            continue;
        const rows = tableRows.get(t);
        const rowsToCheck = rows.body.length > 0 ? rows.body : rows.all.slice(1);
        if (rowsToCheck.length === 0) {
            if ((valueBits[t] & 20) !== 0)
                hit.add("table"); // "loading" in its text, or a loading/skeleton/aria-busy marker
            continue;
        }
        for (const r of rowsToCheck) {
            const cells = rowCells.get(r) ?? [];
            visits += 1 + cells.length;
            if (cells.length === 0)
                continue;
            const dataCells = cells.slice(1);
            if (dataCells.length > 0 && dataCells.every((c) => isEmptyOrPlaceholderCell(textAt(c)))) {
                hit.add("table");
                break;
            }
        }
    }
    // definition_list: ≥2 real <dt> labels and EVERY <dd> empty/placeholder with no
    // non-text value (icon, control, media) — a partly-blank dl is by design.
    const dlLabels = new Map();
    const dlValues = new Map();
    const dlFilled = new Set();
    for (const [i, dl] of dlOfDtDd) {
        visits++;
        if (nodes[i].name === "dt") {
            if (hasText(i))
                dlLabels.set(dl, (dlLabels.get(dl) ?? 0) + 1);
            continue;
        }
        dlValues.set(dl, (dlValues.get(dl) ?? 0) + 1);
        if (!isEmptyOrPlaceholderCell(textAt(i)) || (valueBits[i] & 1) !== 0)
            dlFilled.add(dl);
    }
    for (const [dl, labels] of dlLabels) {
        if (labels >= 2 && (dlValues.get(dl) ?? 0) >= 2 && !dlFilled.has(dl) && hydOk(dl)) {
            hit.add("definition_list");
            break;
        }
    }
    // output: by spec "the result of a calculation" — empty = not computed yet.
    for (const i of outputs) {
        visits++;
        if (hydOk(i) && isEmptyOrPlaceholderCell(textAt(i))) {
            hit.add("output");
            break;
        }
    }
    // aria_busy: the explicit "still loading" contract, on a container only.
    for (const i of busy) {
        visits++;
        const name = nodes[i].name ?? "";
        const role = nodes[i].attribs?.role;
        if (!hydOk(i) || !(ARIA_BUSY_CONTAINER_TAGS.has(name) || (role !== undefined && ARIA_BUSY_CONTAINER_ROLES.has(role))))
            continue;
        const t = textAt(i);
        if (isEmptyOrPlaceholderCell(t) || /^loading\b[.…]*$/i.test(t)) {
            hit.add("aria_busy");
            break;
        }
    }
    // client_binding: an empty element whose text a client framework supplies, with a
    // LABEL beside it (the parent's capped summary, computed once per parent above),
    // outside UI-state containers, and not a UI-state expression.
    for (const i of boundCandidates) {
        visits++;
        if (!hydOk(i) || (flagsOf[i] & F_UI_STATE) !== 0)
            continue;
        const expr = textBindingExpr(nodes[i].attribs ?? {});
        if (expr === null || !isEmptyOrPlaceholderCell(textAt(i)) || isNonValueBindingExpr(expr))
            continue;
        if (hasText(parentOf[i])) {
            hit.add("client_binding");
            break;
        }
    }
    // unrendered_template: a literal `{{ binding }}` filling a value slot (≤4 label
    // words) — not on a page that shows template syntax as code (templating docs).
    if (!showsTemplateCode) {
        for (const p of templateParents) {
            visits++;
            let own = "";
            for (const child of nodes[p].children ?? []) {
                if (child.type === "text")
                    own += (child.data ?? "").slice(0, UNRENDERED_SLOT_MAX_TEXT + 1);
                if (own.length > UNRENDERED_SLOT_MAX_TEXT)
                    break;
            }
            if (isUnrenderedValueSlot(own)) {
                hit.add("unrendered_template");
                break;
            }
        }
    }
    // ── collapsed sections ──
    const collapsed = { included: 0, not_loaded: 0 };
    const seenNode = new Uint8Array(n);
    const seenMissing = new Set();
    const seen = { has: (i) => seenNode[i] === 1 };
    const classify = (key, included) => {
        if (typeof key === "number") {
            if (seenNode[key] === 1)
                return;
            seenNode[key] = 1;
        }
        else {
            if (seenMissing.has(key))
                return;
            seenMissing.add(key);
        }
        if (included)
            collapsed.included++;
        else
            collapsed.not_loaded++;
    };
    const colExcluded = (i) => (flagsOf[i] & F_COL_EXCLUDED) !== 0;
    let idBudget = COLLAPSED_MAX_CONTROL_IDS;
    for (const c of controls) {
        if (idBudget <= 0)
            break;
        visits++;
        const a = nodes[c].attribs ?? {};
        if (a["aria-haspopup"] !== undefined && a["aria-haspopup"] !== "false")
            continue;
        if (a.role === "combobox" || colExcluded(c))
            continue;
        // A missing target only means "loads on expand" for the WAI accordion pattern
        // (toggle inside a heading, or a data-state disclosure); elsewhere it is a popover
        // rendered on click (share/menu buttons) — not a collapsed section.
        const accordionPattern = (flagsOf[c] & F_IN_HEADING) !== 0 || a["data-state"] !== undefined;
        for (const id of whitespaceTokens(a["aria-controls"] ?? "", idBudget)) {
            if (idBudget-- <= 0)
                break;
            const target = byId.get(id);
            // a missing-id token touches no node (bounded by COLLAPSED_MAX_CONTROL_IDS instead)
            if (target !== undefined)
                visits++;
            if (target === undefined) {
                if (accordionPattern)
                    classify(`missing:${id}`, false);
                continue;
            }
            if (seen.has(target) || colExcluded(target))
                continue;
            classify(target, hasContent(target));
        }
    }
    for (const t of tabpanels) {
        visits++;
        const a = nodes[t].attribs ?? {};
        const hidden = a.hidden !== undefined || a["aria-hidden"] === "true" ||
            (a.style !== undefined && a.style.length <= STYLE_MAX && /display\s*:\s*none/i.test(a.style));
        if (!hidden || seen.has(t) || colExcluded(t))
            continue;
        classify(t, hasContent(t));
    }
    for (const d of closedDetails) {
        visits++;
        if (seen.has(d) || colExcluded(d))
            continue;
        classify(d, detailsHasBody[d] === 1);
    }
    return { result: { shapes: HYDRATION_SHAPE_ORDER.filter((s) => hit.has(s)), collapsed }, visits, elements: n };
}
/** Every hydration-gap shape present in the document (empty array = none). */
export function detectHydrationSuspectShapes($doc) {
    return analyzePageCompleteness($doc).shapes;
}
/** True when any shape fires — the gate the auto escalation and the
 *  `hydration_suspect` disclosure have used since 0.9.50 (table-only until I46). */
export function detectHydrationSuspect($doc) {
    return analyzePageCompleteness($doc).shapes.length > 0;
}
/** True when the completeness pass failed on this document (fail-open happened). */
function completenessCheckFailed($doc) {
    return analyzePageCompleteness($doc).failed === true;
}
/** Collapsed-by-default regions in the document — disclosure only, no escalation. */
export function detectCollapsedSections($doc) {
    return analyzePageCompleteness($doc).collapsed;
}
/**
 * I46 (#46): the agent-facing note for a response that is NOT the full page —
 * a hydration gap, or collapsed sections whose content was never in the HTML.
 * Null when neither applies (collapsed-but-INCLUDED content is complete; it only
 * gets a hint). The next action never recommends the fetch tier that already ran
 * (F14 invariant): explicit static → render; anything that already rendered →
 * novada_browser.
 */
function buildCompletenessNote(shapes, collapsed, ctx) {
    const parts = [];
    if (shapes.length > 0) {
        // Review r1 LOW: an explicit render/js request counts even when a later fallback
        // (GitBook .md) reset usedMode to "static".
        const renderAlreadyRan = ctx.usedMode !== "static" || ctx.escalationAttempted ||
            ctx.renderMode === "render" || ctx.renderMode === "js";
        const next = ctx.usedMode === "browser"
            ? `even a browser render left them empty — they likely need user input (e.g. a quantity); set it with novada_browser`
            : ctx.usedMode === "render-failed"
                ? `the render attempt failed — do not resend render="render"; load the page with novada_browser and read the widget`
                : ctx.escalationError
                    ? `the automatic render attempt failed (${oneLineErr(ctx.escalationError, 160)}) — do not resend render="render"; load the page with novada_browser and read the widget`
                    : renderAlreadyRan
                        ? `render did not fill them — load the page with novada_browser and read the widget, or fetch the data endpoint the widget calls`
                        : `retry with render="render" to run the page's JavaScript`;
        parts.push(`hydration_suspect (${shapes.join(",")}): this page labels values that its own JavaScript fills in, and they are empty in this response — the numbers are missing, not zero; ${next}`);
    }
    if (collapsed.not_loaded > 0) {
        parts.push(`collapsed_sections.not_loaded=${collapsed.not_loaded}: collapsed sections whose content is not in this HTML (it loads when expanded) — skipped, not absent; render does not expand them — open them with novada_browser (click the toggles) to read them`);
    }
    return parts.length > 0 ? parts.join(" | ") : null;
}
/** I46 (#46): hint lines shared by the JSON `hints` array and the markdown Agent Hints. */
function buildCompletenessHints(collapsed, completenessNote, checkFailed = false) {
    const hints = [];
    if (checkFailed) {
        hints.push(`[CHECK FAILED] completeness_check:failed — the hydration/collapsed-section check could not run on this page, so "no gap reported" here means UNKNOWN, not complete. If the numbers or sections you need are missing from the content above, retry with render="render" or load the page with novada_browser.`);
    }
    if (completenessNote)
        hints.push(`[INCOMPLETE] ${completenessNote}`);
    if (collapsed.included > 0) {
        hints.push(`[COLLAPSED] collapsed_sections.included=${collapsed.included}: content from ${collapsed.included} collapsed/hidden section(s) IS included above. A browser's visible text (innerText) omits collapsed content, so a smaller live-page reading does not mean this extract is wrong — static HTML and the rendered page can disagree in either direction.`);
    }
    return hints;
}
/** I46 (#46): a response flagged incomplete must not read `status:success`. */
function withCompletenessNote(note, base) {
    if (!note)
        return base;
    return /^status:success\b/.test(base)
        ? `${base.replace(/^status:success\b/, "status:partial")} | ${note}`
        : `${base} | ${note}`;
}
/**
 * #41 Round 2 (owner review): when a later ladder tier remains, this is the
 * minimum wall-clock slice reserved for it. No new global timeout — this only
 * shortens the CURRENT tier's own per-request axios timeout (which
 * fetchWithRender already accepts as a caller override) within the existing,
 * unchanged TOTAL_REQUEST_CEILING race in extractSingle. Review repro: apnews.com's
 * render leg alone consumed ~48.8s of the shared 50s budget, leaving browser no
 * turn even though it was "reachable in principle".
 */
const NEXT_TIER_MIN_SLICE_MS = 15_000;
/** Floor so a tight remaining budget never drives the capped tier's own timeout
 *  toward zero — it still gets a meaningful attempt even late in the request;
 *  the unchanged outer TOTAL_REQUEST_CEILING race is still the final backstop. */
const CAPPED_TIER_MIN_TIMEOUT_MS = 10_000;
/** Core extraction logic — called via extractSingle which enforces the total request ceiling. */
async function extractSingleInner(params, apiKey, tierAttemptLog = [], runOpts) {
    // #41 Round 2: wall-clock origin for this request, shared by the auto-ladder's
    // budget calculation below (how much of TOTAL_REQUEST_CEILING is already spent)
    // and by its per-tier elapsed-time disclosure in the failure message.
    const requestStartMs = Date.now();
    // Normalize render="js" → "render" (js is the agent-friendly alias)
    if (params.render === "js") {
        params = { ...params, render: "render" };
    }
    // Issue #42: batch mode asked for no automatic escalation. Only meaningful for
    // render="auto" (explicit modes never climb the ladder). Its results live under their
    // own cache key so a static-only batch result can never be served to a later
    // single-URL "auto" call (which would have escalated) — and results that skipped an
    // escalation are not cached at all (see the setCached guards below), so a cache hit
    // here never needs to re-report a skip.
    const noAutoEscalationRequested = runOpts?.autoEscalate === false && (params.render ?? "auto") === "auto";
    // Read through an object property (not a closure-assigned `let`) so TS's control-flow
    // narrowing can't freeze it at its initial null — same reason as isRenderFailed below.
    const escalationOutcome = runOpts?.outcome ?? newRunOutcome();
    /** Record the FIRST (root-cause) tier switch the single-URL path would have made here. */
    const recordEscalationSkip = (reason, detail) => {
        if (!escalationOutcome.escalationSkipped)
            escalationOutcome.escalationSkipped = detail ? { reason, detail } : { reason };
    };
    // Phase 3: Session dedup cache — skip fetch if the same caller made the same request recently.
    // 0.9.57 (P1-C): the key covers the caller and every result-shaping input (extractCacheKey), is
    // computed once here and reused for the writes below, and only content_ok:true live results are
    // ever written (see `storeInCache`).
    const cacheRenderMode = noAutoEscalationRequested ? "auto:no-escalation" : (params.render ?? "auto");
    const cacheFormat = params.format ?? "markdown";
    const cacheKeyInput = extractCacheKey(params, cacheRenderMode, cacheFormat, apiKey);
    const cached = getCached(cacheKeyInput);
    const cacheHit = cached !== null ? relabelCacheHit(cached, cacheFormat) : null;
    if (cacheHit !== null) {
        // source: cache in markdown AND JSON, so agents know it's from cache (fetched_at stays original)
        // 0.9.58 (F2): only a content_ok:true live result is ever stored (storeInCache), so a hit is ok.
        recordContentOk(true);
        return cacheHit;
    }
    // Issue #42: the URL the caller asked for — every batch follow-up call names it, so the
    // entry, the page's Agent Action and the Agent Hints agree (the Reddit rewrite below
    // changes params.url).
    const callerUrl = params.url;
    // Reddit rewrite: new reddit.com blocks all scrapers; old.reddit.com works with static fetch
    const redditUrl = rewriteRedditUrl(params.url);
    if (redditUrl) {
        params = { ...params, url: redditUrl, render: "static" };
    }
    const renderMode = params.render ?? "auto";
    const fetchedAt = new Date().toISOString();
    // Issue #42: the effective gate (the Reddit rewrite above can force "static").
    const batchNoEscalation = noAutoEscalationRequested && renderMode === "auto";
    // F2 (2026-11-18): initialized (was declared-but-unassigned) — each ladder
    // tier function (runStaticTier/runRenderTier/runBrowserTier) assigns `html`
    // via closure (opaque to TS control-flow analysis), so the compiler can no
    // longer prove every path assigns it before use. Every real control-flow
    // path still overwrites this before `html` is read.
    let html = "";
    let usedMode = "static";
    let renderError = null;
    // #41 Round 4: usedMode's "render-failed" assignments now live inside the
    // nested runStaticTier() tier-executor closure (moved there along with the
    // rest of the static-only continuation it was already part of). TS's
    // control-flow narrowing for the SHARED code after the ladder — which can't
    // see into a called closure — concludes at a few merge points that
    // "render-failed" is unreachable there, which is a narrowing artifact, not a
    // real behavior change (the value is still assigned and still read
    // correctly at runtime). Reading through this indirection sidesteps the
    // false-positive without changing any comparison's actual semantics.
    const isRenderFailed = () => usedMode === "render-failed";
    // 0.9.57 (P1-C review A5): did the browser tier run at all on this call (adopted or not)? A
    // block-page failure must not advise render="browser" right after the browser was tried —
    // usedMode alone says "render-failed" when the browser ran but its result was not adopted.
    let browserTierTried = false;
    const fetchBrowserTier = (...args) => {
        browserTierTried = true;
        return fetchViaBrowser(...args);
    };
    // PARAM-HONESTY: true only when `params.country` was actually included in the
    // fetch call whose result is the content currently held in `html`/`usedMode`.
    // fetchWithRender is called from three sites below — two forward params.country,
    // one (the low-quality-score escalation) does not — and Wayback/GitBook/browser
    // fallbacks never honor country regardless of what preceded them. Set precisely
    // at each site rather than inferred from usedMode alone, since usedMode can end
    // up "render" via the country-less escalation path too.
    //
    // Review round 2: audited by enumerating EVERY write site of `usedMode` in this
    // function (grep `usedMode = `) rather than spot-fixing the one reported bug —
    // three sibling `pickBetterHtml({ html: renderHtml, mode: "render" }, ...)` calls
    // exist and only one of them (the "render still JS-heavy → try browser" branch)
    // had forgotten to propagate this flag when the render candidate wins. The other
    // two pickBetterHtml call sites in this function never offer the country-fetched
    // render candidate at all (they compare pre-render static html against browser
    // html), so `best.mode` can never resolve to "render" there — nothing to set.
    let countryAppliedToServedContent = false;
    /** NOV-GB1: raw markdown from GitBook .md fallback, used to override mainContent extraction */
    let gitbookMdContent = null;
    /** Anti-bot provider detected during fetch (null = none detected) */
    let detectedAntiBot = null;
    // B2 round 4 (owner decision, 2026-11-18, "decide once, where disclosed"): the URL
    // actually served after following redirects, when known. Only the static/proxy
    // fetch leg (a real axios GET to the target, whether direct or through the proxy
    // tunnel) can disclose this — axios's Node adapter (follow-redirects) records it as
    // `response.request.res.responseUrl`. The wrong-page verdict is decided IMMEDIATELY
    // once this is captured (see the check right after it is set, below) — never later,
    // and never re-derived from any other tier's content (render/Web Unblocker discloses
    // no URL at all; browser's/Wayback's own page identity was tried in rounds 2-3 and
    // reverted — see those rounds' history — because it is unsafe in both directions: a
    // client-rendered SPA with a sitewide `og:url` pointing at its root falsely fails a
    // correctly-rendered deep page, and a homepage with no canonical tag at all still
    // slips through as a false success). A wrong page reached with NO disclosed redirect
    // at all (e.g. a JS-redirect, or a server that 200s a generic page without a 3xx) is
    // a known, documented scope limit — not detected by this check.
    let finalUrl = null;
    /** 0.9.58 (REVIEW-r2 M1): the archive.org fetch's address, set when a Wayback copy becomes the page. */
    let waybackAddress = null;
    /** 0.9.58 (REVIEW-r2 M1): the address that judges HTML produced by `tier` (PAGE_ADDRESS_BY_TIER).
     *  `staticFinalUrl`: the producing static leg's final URL (default: the winning leg's). */
    const addressOf = (tier, staticFinalUrl = finalUrl) => PAGE_ADDRESS_BY_TIER[tier]({
        requestedUrl: params.url,
        staticFinalUrl,
        waybackUrl: waybackAddress?.url ?? null,
        waybackFinalUrl: waybackAddress?.finalUrl ?? null,
    });
    /** The tier that produced the HTML now in `html` ("render-failed" keeps the static HTML). */
    const htmlTier = () => waybackAddress !== null ? "wayback" : usedMode === "render" ? "render" : usedMode === "browser" ? "browser" : "static";
    /** 0.9.58: true when `h`, produced by `tier`, is a block page whose vendor has its own advice
     * (Google's verification, "unusual traffic" or consent page — BLOCK_PAGE_VENDOR_ADVICE). Such a
     * page ends escalation: no browser tier is tried for it, so these pages never run more paid tiers
     * than 0.9.57 did. */
    const isOwnAdviceBlock = (h, tier) => {
        const b = detectBlockPage(h, addressOf(tier));
        return b !== null && blockPageSkipsTierRetry(b);
    };
    /** 0.9.58 (REVIEW-r2 L1, class): a Google interstitial returned by an ESCALATION fetch (render, or a
     *  browser fallback) ends the call as status:blocked — the throw extractSingle converts — never a
     *  render-failed / no_content result, another tier, or an archive.org fallback. */
    const throwIfOwnAdviceBlock = (h, tier) => {
        const b = h ? detectBlockPage(h, addressOf(tier)) : null;
        if (b === null || !blockPageSkipsTierRetry(b))
            return;
        throw withBlockPage(makeNovadaError(NovadaErrorCode.URL_UNREACHABLE, `${tier === "render" ? "Render" : "Browser"} returned a bot challenge page (a ${b.vendor} hard-block page — anti_bot: ${b.vendor})`, `url:${params.url} ${tier} returned the ${b.vendor} interstitial page; not escalated further`), b, browserTierTried);
    };
    /** Whether anti-bot was resolved via escalation */
    let antiBotResolved = false;
    // clean=true → main-content only; clean=false (default) → full page for maximum coverage.
    // Hoisted above the escalation block so pickBetterHtml (#1/#12) can score candidates
    // with the same extractor the formatter uses below.
    const useFullPage = params.clean !== true;
    // Domain registry: skip auto-detection probe for known sites. `registryEntry` is the
    // registry's answer whatever the caller's render mode (it also gates the route-memory
    // write below); only "auto" lets it pick the mode.
    const registryEntry = lookupDomain(params.url);
    const domainHint = renderMode === "auto" ? registryEntry : null;
    // NOV-330: session routing memory. Only consulted for "auto" when the hand-curated
    // DOMAIN_REGISTRY has no entry (registry is authoritative and always wins). If a prior
    // request this session already found the winning mode for this host, start there and
    // skip the static→render→browser ladder. Advisory: the escalation/quality checks below
    // still run, so a stale hint self-corrects (and recordRouteSuccess re-pins the new mode).
    const routeHint = renderMode === "auto" && !domainHint ? getRouteHint(params.url) : null;
    const effectiveMode = domainHint ? domainHint.method : (routeHint ?? renderMode);
    // Pre-populate anti-bot provider from domain registry if known
    if (domainHint?.provider) {
        detectedAntiBot = domainHint.provider;
    }
    // Force modes (or registry-resolved modes) skip escalation logic
    /**
     * F1/F2 (2026-11-18 reliability fix wave): the render-tier (Web Unblocker) fetch
     * + GitBook/bot-challenge handling, factored out of the `effectiveMode === "render"`
     * branch so it can be invoked from THREE call sites instead of duplicating this
     * logic:
     *  (a) explicit render="render" (unchanged behavior — see call site below)
     *  (b) F1: browser tier requested but unavailable on this runtime — try render
     *      before giving up (layer-study.md Cluster 1: discord.com/glassdoor.com/
     *      ticketmaster.com/g2.com failed instantly on hosted while direct Web
     *      Unblocker calls succeeded on 5/8 antibot URLs in the same run)
     *  (c) F2: static/auto fetch failed with a block-class HTTP status on BOTH legs
     *      — escalate to render instead of propagating the raw fetch error
     *      (layer-study.md Cluster 2: apnews.com/congress.gov/zeit.de/nowsecure.nl)
     *
     * Mutates the enclosing extractSingle()'s html/usedMode/gitbookMdContent/
     * countryAppliedToServedContent closures exactly as the original inline branch
     * did — callers must NOT re-derive these from a return value. The two
     * early-return response formats (JSON/Markdown bodies) are expressed as a
     * `{ terminal: true, value }` result instead of an early `return` from this
     * nested function, so each caller decides whether to `return` them from
     * extractSingle. Throws (bot-challenge with no browser fallback, non-HTML
     * render response) exactly as the original branch did — callers (b) and (c)
     * catch this to build an honest "render was also tried" failure message;
     * caller (a) lets it propagate to extractSingle's own top-level catch,
     * unchanged from today.
     */
    async function runRenderTier(timeoutMs) {
        // #41 Round 2 (owner review, budget-aware ladder): `timeoutMs`, when passed,
        // overrides fetchWithRender's default TIMEOUTS.RENDER for exactly ONE caller —
        // the auto-ladder's render tier, which caps it so a next tier (browser) still
        // gets a turn. The other two callers (explicit render="render"; browser-tier
        // unavailable → render fallback) pass nothing and keep today's full budget —
        // neither has a tier after render to protect time for.
        const response = await fetchWithRender(params.url, apiKey, { tool: "extract", ...(domainHint?.proxyTier ? { proxyTier: domainHint.proxyTier } : {}), ...(params.country ? { country: params.country } : {}), ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}) });
        const contentType = String(response.headers?.["content-type"] ?? "");
        if (isPdfResponse(params.url, contentType)) {
            const pdfBuffer = Buffer.isBuffer(response.data)
                ? response.data
                : Buffer.from(response.data, "binary");
            const pdf = await extractPdf(pdfBuffer);
            html = `pdf_pages:${pdf.pages}\n${pdf.title ? `title: ${pdf.title}\n` : ""}${pdf.text}`;
        }
        else if (contentType.includes("application/json")) {
            const body = typeof response.data === "string"
                ? response.data
                : JSON.stringify(response.data, null, 2);
            if (body.trimStart().startsWith("<")) {
                html = body;
            }
            else {
                recordContentOk(rawPassthroughContentOk(body)); // 0.9.58 (review M1)
                return { terminal: true, value: formatJsonExtract(params.url, "render", body, params.max_chars, params.format) };
            }
        }
        else if (typeof response.data === "string" && (contentType.includes("text/markdown") || (contentType.includes("text/plain") && !bodyLooksLikeHtml(response.data)))) {
            // TOW2-307: text/markdown or text/plain bodies are ALREADY the final content —
            // never run them through Turndown (see formatMarkdownExtract's doc comment).
            const body = response.data;
            const isMarkdownCT = contentType.includes("text/markdown");
            recordContentOk(rawPassthroughContentOk(body)); // 0.9.58 (review M1)
            return { terminal: true, value: formatMarkdownExtract(params.url, "render", body, params.max_chars, params.format, isMarkdownCT || looksLikeMarkdown(body), contentType) };
        }
        else {
            if (typeof response.data !== "string") {
                throw makeNovadaError(NovadaErrorCode.INVALID_PARAMS, "Response is not HTML. The URL may return JSON or binary data.", `url:${params.url} returned non-string content-type`);
            }
            html = response.data;
        }
        // NOV-GB2: render mode returned a GitBook shell — prefer the .md sibling.
        if (typeof html === "string") {
            const gb = await attemptGitBookMdFallback(params.url, html);
            if (gb) {
                gitbookMdContent = gb.md;
                html = gb.html;
                usedMode = "static";
            }
        }
        // F2 / QW-4: Detect bot-challenge pages returned by the Web Unblocker (any size).
        if (gitbookMdContent === null && typeof html === "string" && detectBotChallenge(html, addressOf("render"))) {
            // 0.9.57 (P1-C): a hard-block page names the vendor seen on it (block-page table) in every
            // failure below. The message keeps its "Render returned a bot challenge page" prefix — the
            // F14 render-already-failed check and getSuggestedFix match on it.
            const renderBlockPage = detectBlockPage(html, addressOf("render"));
            const renderChallengeMessage = `Render returned a bot challenge page${renderBlockPage ? ` (a ${renderBlockPage.vendor} hard-block page — anti_bot: ${renderBlockPage.vendor})` : ""}`;
            // Review A4: a hard-block page on the render tier ends as a "blocked" failure (status:blocked),
            // not a generic status:failed — extractSingle converts the error (single URL and batch alike).
            const renderChallengeError = (detail) => withBlockPage(makeNovadaError(NovadaErrorCode.URL_UNREACHABLE, renderChallengeMessage, detail), renderBlockPage, browserTierTried);
            // Issue #42 (owner decision B): batch mode never steps render → browser here.
            // Record the skipped switch (only when a browser could actually have run) and fail
            // this URL exactly like the no-browser branch below; the batch entry carries the
            // render="browser" follow-up. Single-URL / explicit render: unchanged.
            // 0.9.58: a Google interstitial (own advice) is final here — no browser try, no batch skip record.
            const ownAdviceBlock = renderBlockPage !== null && blockPageSkipsTierRetry(renderBlockPage);
            if (ownAdviceBlock) {
                throw renderChallengeError(`url:${params.url} render=render returned the ${renderBlockPage.vendor} interstitial page; not escalated to the browser tier`);
            }
            if (batchNoEscalation && isBrowserConfigured()) {
                recordEscalationSkip("render_bot_challenge");
                throw renderChallengeError(`url:${params.url} render=render returned a bot challenge page; batch mode did not switch to the browser tier`);
            }
            if (isBrowserConfigured()) {
                const browserHtml = await fetchBrowserTier(params.url, { waitForSelector: params.wait_for, wait_ms: params.wait_ms }).catch(() => null);
                throwIfOwnAdviceBlock(browserHtml, "browser"); // 0.9.58 (REVIEW-r2 L1, class)
                const best = pickBetterHtml({ html, mode: "render" }, { html: browserHtml ?? "", mode: "browser" }, params.url, useFullPage);
                if (best.adopted) {
                    html = best.html;
                    usedMode = "browser";
                }
                else {
                    throw renderChallengeError(`url:${params.url} render=render returned a bot challenge page; browser escalation also failed`);
                }
            }
            else {
                throw renderChallengeError(`url:${params.url} render=render returned a bot challenge page (Cloudflare/anti-bot interstitial). ` +
                    `Use render=browser with NOVADA_BROWSER_WS configured, or try a different URL.`);
            }
        }
        else if (gitbookMdContent === null) {
            usedMode = "render";
            // This call forwarded params.country.
            countryAppliedToServedContent = Boolean(params.country);
        }
        return { terminal: false };
    }
    // Force modes (or registry-resolved modes) skip escalation logic
    // #41 Round 4 (full merge, reviewer finding — "same bug class, 3 separate
    // branches"): ONE ladder over the fixed, universal tier order
    // [static, render, browser]. A DOMAIN_REGISTRY pin or session route-memory
    // hint ONLY chooses the START tier — an efficiency optimization (skip tiers
    // already known to fail for this domain), never a ceiling on how far a
    // genuine caller render="auto" request can escalate on failure. An EXPLICIT
    // params.render value (not "auto"/unset) fixes BOTH ends: the caller asked
    // for exactly that tier, so there is no ladder at all — explicit "static"
    // never escalates, explicit "render" never reaches browser (unchanged
    // invariant, asserted elsewhere as "F14: never recommend render='render'
    // after it just failed" — the mirror of that is never AUTOMATICALLY sending
    // it to browser either). Explicit "browser" is the one documented exception:
    // it still falls back to render on failure, preserving the F1 fix wave's
    // existing, live-verified, explicitly-tested behavior (discord.com/g2.com/
    // glassdoor.com/ticketmaster.com) — treated identically to a "browser" PIN's
    // fallback, since both start at the top of the ladder with nowhere to escalate
    // UP to.
    const AUTO_LADDER_FROM = {
        static: ["static", "render", "browser"],
        render: ["render", "browser"],
        browser: ["browser", "render"],
    };
    /** Static/proxy fetch tier. On success, runs the FULL static-only continuation
     * (wrong-page short-circuit, content-type dispatch, GitBook .md fallback,
     * JS-heavy/bot-challenge content escalation) exactly as before this round —
     * none of that moved or changed, only WHERE it lives (now self-contained here
     * instead of behind a `fetchErrorEscalatedViaRender` guard in the caller).
     * On fetch failure, throws the RAW error (AggregateError or single) — the
     * ladder loop below decides whether that's escalate-worthy (block-class) or
     * a hard stop (today's exact non-escalate behavior), since that classification
     * is specific to HTTP-level static/proxy semantics and has no equivalent at
     * the render/browser tiers. */
    async function runStaticTier() {
        // P1-2: Race a direct HTTP fetch (no proxy) against the proxy for "auto" mode.
        // Open static sites (HN, TechCrunch, Wikipedia) respond in ~300ms direct vs ~3s via proxy.
        // Direct "wins" only if it returns clean HTML (no bot challenge, no JS-heavy indicators).
        // Bot-protected or JS-heavy: direct rejects, proxy result is used — no change in behavior.
        const domainProxyTier = domainHint?.proxyTier;
        const r = await (effectiveMode === "auto"
            ? Promise.any([
                fetchWithRetry(params.url, { tool: "extract", headers: { "User-Agent": USER_AGENT }, timeout: 3000 })
                    .then(resp => {
                    const body = typeof resp.data === "string" ? resp.data : null;
                    if (body && !detectBotChallenge(body, addressOf("static", responseUrlOf(resp))) && !detectJsHeavyContent(body))
                        return resp;
                    // FIX-A polish: a descriptive rejection reason (not a bare sentinel like
                    // "not-static") so that if this leg ends up inside an AggregateError's
                    // cause list (summarizeAggregateError), the surfaced cause is actionable
                    // rather than an internal implementation detail.
                    throw new Error("direct fetch returned bot-challenge/JS-heavy content, deferring to proxy");
                }),
                fetchViaProxy(params.url, apiKey, { tool: "extract", ...(domainProxyTier ? { proxyTier: domainProxyTier } : {}) }),
            ])
            : fetchViaProxy(params.url, apiKey, { tool: "extract", ...(domainProxyTier ? { proxyTier: domainProxyTier } : {}) }));
        // B2: capture the real final URL this fetch leg landed on, if the underlying
        // adapter discloses it (axios's Node adapter sets this on every redirected
        // request; absent — e.g. under a mocked transport in tests — leaves it null
        // and the redirect-mismatch check below is simply skipped, never guessed at).
        finalUrl = responseUrlOf(r);
        // B2 round 4 (owner decision, "decide once, where disclosed"): decided HERE, the
        // one place a server-issued redirect is ever disclosed, BEFORE any content-type
        // dispatch or escalation — not re-evaluated later against whatever tier/rescue
        // ends up serving content. No escalation is attempted: a server-side redirect
        // (to its own homepage, or to an unrelated rescue host) is issued identically
        // regardless of which Novada fetch tier re-requests the SAME url, so retrying via
        // render/browser would only reproduce the same verdict at extra latency cost to
        // the caller. When no redirect is disclosed (`finalUrl` null, or it matches the
        // requested page), this is a no-op and the normal pipeline below is unaffected —
        // including the pre-existing Wayback/GitBook rescues, which never run at all once
        // this has already returned.
        if (isRedirectedAwayFromRequestedPage(params.url, finalUrl)) {
            return {
                terminal: true,
                value: toolFailure([
                    `## Extract Failed`,
                    `url: ${params.url}`,
                    `reason: the server redirected to ${finalUrl ? JSON.stringify(finalUrl) : "an unrelated page"} instead of the requested URL`,
                    ...(finalUrl ? [`final_url: ${finalUrl}`] : []),
                    ``,
                    `agent_instruction: status:wrong_page | this is the WRONG page, not a quality issue — the server redirected to its homepage (or an unrelated host) instead of the requested resource. Verify the URL is still correct (the resource may have moved or been removed); retrying with a different render mode will not help, since this redirect is issued identically regardless of fetch tier. If you need the page as it was before it was removed, call novada_extract on https://web.archive.org/web/${params.url}.`,
                ].join("\n"), "wrong_page"),
            };
        }
        const contentType = String(r.headers?.["content-type"] ?? "");
        if (isPdfResponse(params.url, contentType)) {
            const pdfBuffer = Buffer.isBuffer(r.data)
                ? r.data
                : Buffer.from(r.data, "binary");
            const pdf = await extractPdf(pdfBuffer);
            html = `pdf_pages:${pdf.pages}\n${pdf.title ? `title: ${pdf.title}\n` : ""}${pdf.text}`;
        }
        else if (contentType.includes("application/json")) {
            const body = typeof r.data === "string"
                ? r.data
                : JSON.stringify(r.data, null, 2);
            if (body.trimStart().startsWith("<")) {
                html = body;
            }
            else {
                recordContentOk(rawPassthroughContentOk(body)); // 0.9.58 (review M1)
                return { terminal: true, value: formatJsonExtract(params.url, "static", body, params.max_chars, params.format) };
            }
        }
        else if (typeof r.data === "string" && (contentType.includes("text/markdown") || (contentType.includes("text/plain") && !bodyLooksLikeHtml(r.data)))) {
            // TOW2-307: text/markdown or text/plain bodies are ALREADY the final content —
            // never run them through Turndown (see formatMarkdownExtract's doc comment).
            // This gate must run AHEAD of the generic HTML default below, which otherwise
            // treats every non-JSON/non-PDF body as HTML and Turndown-converts it.
            // text/plain that is actually HTML (mislabeled by raw CDNs) is excluded by
            // bodyLooksLikeHtml so it falls through to real HTML extraction (review HIGH).
            const body = r.data;
            const isMarkdownCT = contentType.includes("text/markdown");
            recordContentOk(rawPassthroughContentOk(body)); // 0.9.58 (review M1)
            return { terminal: true, value: formatMarkdownExtract(params.url, "static", body, params.max_chars, params.format, isMarkdownCT || looksLikeMarkdown(body), contentType) };
        }
        else {
            if (typeof r.data !== "string") {
                throw makeNovadaError(NovadaErrorCode.INVALID_PARAMS, "Response is not HTML. The URL may return JSON or binary data.", `url:${params.url} returned non-string content-type`);
            }
            html = r.data;
        }
        // GitBook .md fallback (NOV-GB1 / NOV-GB2):
        // If the static HTML is served by GitBook (CDN signature), fetch the authoritative
        // <url>.md sibling BEFORE any render/browser escalation. This is a free, no-JS path
        // that works on the hosted (Vercel) endpoint where render 503s and browser is
        // unavailable. See attemptGitBookMdFallback for the full detection contract.
        // NOV-GB2 fix: gate on the GitBook CDN signature ALONE — NOT detectJsHeavyContent,
        // which returns false on modern GitBook's ~500KB shell (no __next/id=root markers).
        {
            const gb = await attemptGitBookMdFallback(params.url, html);
            if (gb) {
                gitbookMdContent = gb.md;
                html = gb.html;
                usedMode = "static";
            }
        }
        // Skip JS detection if we already have PDF content (no escalation needed).
        // Also skip if domainHint resolved this domain — DOMAIN_REGISTRY classification is
        // authoritative for known domains and overrides JS-heavy detection heuristics.
        // NOV-GB1: also skip when the GitBook .md fallback already resolved the content —
        // the synthetic HTML wrapper we built is NOT JS-heavy; avoid a false re-escalation.
        if (renderMode === "auto" && !domainHint && !html.startsWith("pdf_pages:") && !gitbookMdContent && (detectJsHeavyContent(html) || detectBotChallenge(html, addressOf("static")))) {
            // Identify anti-bot provider from the static HTML before escalation
            detectedAntiBot = identifyAntiBot(html, addressOf("static"));
            // Issue #42: batch mode keeps the static result and records why it would have
            // escalated; the static-only continuation below (stillJsHeavy hints, quality
            // framing) then describes the page exactly as an explicit render="static" would.
            if (batchNoEscalation) {
                // A named anti-bot provider is the challenge signal; a bare "enable JavaScript"
                // noscript or app-shell root also trips detectBotChallenge, so it is not used here.
                recordEscalationSkip(detectedAntiBot ? "bot_challenge" : "js_heavy");
                return { terminal: false };
            }
            // Escalate to render mode (JS-heavy OR bot challenge on static fetch)
            try {
                const renderResponse = await fetchWithRender(params.url, apiKey, { tool: "extract", ...(params.country ? { country: params.country } : {}) });
                const renderHtml = String(renderResponse.data);
                if (detectBotChallenge(renderHtml, addressOf("render"))) {
                    // Re-check anti-bot on render result (may differ from static)
                    detectedAntiBot = detectedAntiBot ?? identifyAntiBot(renderHtml, addressOf("render"));
                    // 0.9.58 (REVIEW-r2 L1): a Google interstitial from render ends the call as status:blocked —
                    // the same throw as the render tier's own-advice branch (extractSingle converts it); no
                    // browser try and no archive.org fallback.
                    throwIfOwnAdviceBlock(renderHtml, "render");
                    // Render returned a bot challenge page — escalate to browser if available
                    // (0.9.58: never for a Google interstitial — isOwnAdviceBlock)
                    if (isBrowserConfigured() && !isOwnAdviceBlock(renderHtml, "render")) {
                        // #1/#12: browser can throw or return an empty challenge stub. Keep the
                        // static html (still in `html`) when the browser result isn't better.
                        const browserHtml = await fetchBrowserTier(params.url, { waitForSelector: params.wait_for, wait_ms: params.wait_ms }).catch(() => "");
                        throwIfOwnAdviceBlock(browserHtml, "browser"); // 0.9.58 (REVIEW-r2 L1, class)
                        const best = pickBetterHtml({ html, mode: usedMode }, { html: browserHtml, mode: "browser" }, params.url, useFullPage);
                        html = best.html;
                        usedMode = best.mode;
                        antiBotResolved = best.adopted;
                        if (!best.adopted) {
                            usedMode = "render-failed";
                            renderError = "Render returned a bot challenge page; browser fallback returned no better content";
                        }
                    }
                    else {
                        // No browser available — keep static html, mark as failed
                        usedMode = "render-failed";
                        renderError = "Render returned a bot challenge page";
                    }
                }
                else if (!detectJsHeavyContent(renderHtml)) {
                    html = renderHtml;
                    usedMode = "render";
                    antiBotResolved = detectedAntiBot !== null;
                    // The fetchWithRender call above forwarded params.country.
                    countryAppliedToServedContent = Boolean(params.country);
                }
                else if (isBrowserConfigured()) {
                    // render also JS-heavy — try full browser
                    // #1/#12: keep the best of {static html, render html, browser html}.
                    const browserHtml = await fetchBrowserTier(params.url, { waitForSelector: params.wait_for, wait_ms: params.wait_ms }).catch(() => "");
                    throwIfOwnAdviceBlock(browserHtml, "browser"); // 0.9.58 (REVIEW-r2 L1, class)
                    // Compare browser against render (render is JS-heavy but still better than static here).
                    const best = pickBetterHtml({ html: renderHtml, mode: "render" }, { html: browserHtml, mode: "browser" }, params.url, useFullPage);
                    html = best.html;
                    usedMode = best.mode;
                    antiBotResolved = best.adopted;
                    // Review round 2 (HIGH): unlike its two siblings above/below, this branch
                    // offers the country-fetched renderHtml itself as a pickBetterHtml candidate
                    // (mode:"render") — so when the browser candidate does NOT win (best.adopted
                    // false, best.mode stays "render"), the SERVED content is that render fetch,
                    // which forwarded params.country above. Must be set here too, not
                    // just in the two branches that skip pickBetterHtml entirely.
                    if (usedMode === "render") {
                        countryAppliedToServedContent = Boolean(params.country);
                    }
                }
                else {
                    // render worked but still JS-heavy, use it (better than static)
                    html = renderHtml;
                    usedMode = "render";
                    // Same fetchWithRender call as above — params.country was forwarded.
                    countryAppliedToServedContent = Boolean(params.country);
                }
            }
            catch (err) {
                // 0.9.58 (REVIEW-r2 L1): the blocked throw above is this call's answer, not a render failure.
                if (blockPageErrorOf(err))
                    throw err;
                // Early exit for SSL/TLS certificate errors — escalation won't fix server-side cert issues
                const certMsg = err instanceof Error ? err.message : String(err);
                const isCertError = certMsg?.includes('CERT_') || certMsg?.includes('SSL') || certMsg?.includes('certificate');
                if (isCertError) {
                    throw new Error(`SSL certificate error for ${params.url}. The site has an invalid/expired certificate. agent_instruction: This is a server-side issue, not fixable by changing render mode.`);
                }
                // render threw — try Browser API if available
                // (0.9.58: not when the static page is a Google interstitial — isOwnAdviceBlock)
                renderError = err instanceof Error ? err.message : String(err);
                if (isBrowserConfigured() && !isOwnAdviceBlock(html, "static")) {
                    // #1/#12: browser can also fail/return empty. Keep the static html (in `html`)
                    // when the browser result isn't better, instead of returning near-empty.
                    const browserHtml = await fetchBrowserTier(params.url, { waitForSelector: params.wait_for, wait_ms: params.wait_ms }).catch(() => "");
                    throwIfOwnAdviceBlock(browserHtml, "browser"); // 0.9.58 (REVIEW-r2 L1, class)
                    const best = pickBetterHtml({ html, mode: usedMode }, { html: browserHtml, mode: "browser" }, params.url, useFullPage);
                    html = best.html;
                    usedMode = best.adopted ? best.mode : "render-failed";
                    antiBotResolved = best.adopted;
                }
                else {
                    usedMode = "render-failed";
                }
            }
        }
        return { terminal: false };
    }
    /** Browser tier — trivial: fetchViaBrowser already lazily resolves its own
     * credentials (utils/browser.ts, getEffectiveApiKey()) and throws its own
     * honest error if the runtime/credentials genuinely aren't available. */
    async function runBrowserTier() {
        html = await fetchBrowserTier(params.url, { waitForSelector: params.wait_for, wait_ms: params.wait_ms });
        usedMode = "browser";
        return { terminal: false };
    }
    async function runLadderTier(tier, timeoutMs) {
        if (tier === "static")
            return runStaticTier();
        if (tier === "render")
            return runRenderTier(timeoutMs);
        return runBrowserTier();
    }
    // Start tier: a DOMAIN_REGISTRY pin wins; else session route-memory; else the
    // caller's own render value (defaulting to "static" when it's "auto" — i.e.
    // unpinned auto mode starts the ladder at the bottom, same as always).
    const startTier = (domainHint?.method ?? routeHint ?? (renderMode === "auto" ? "static" : renderMode));
    // Issue #42: batch mode walks ONLY its start tier (a pin/route hint still picks that
    // start tier — routing, not escalation). Unlike an explicit render="browser", a
    // browser start has no render fallback: batch mode never switches tiers on its own.
    const isExplicitCaller = renderMode !== "auto";
    let ladderPath = batchNoEscalation
        ? [startTier]
        : isExplicitCaller
            ? (startTier === "browser" ? ["browser", "render"] : [startTier])
            : AUTO_LADDER_FROM[startTier];
    // Transport gate (#41 Round 3, preserved): a genuinely transport-incapable
    // runtime never attempts browser at all, not even to fail honestly — but when
    // browser was going to be the START (pin or explicit), try a cheap GitBook .md
    // sibling probe first (NOV-GB2: the one way GitBook docs content is reachable
    // without CDP), cost-guarded by skipping when an anti-bot provider is already
    // identified (never a GitBook site).
    let gitbookPreProbeResolved = false;
    if (!isBrowserTransportAvailable()) {
        // Issue #42: not in batch mode — each page is fetched once at its starting tier, and
        // the block below starts a batch browser URL at render instead (single URL unchanged).
        if (ladderPath[0] === "browser" && !batchNoEscalation) {
            const probe = detectedAntiBot
                ? ""
                : await fetchWithRetry(params.url, { tool: "extract", headers: { "User-Agent": USER_AGENT }, timeout: 8000 })
                    .then(r => (typeof r.data === "string" ? r.data : ""))
                    .catch(() => "");
            const gb = probe ? await attemptGitBookMdFallback(params.url, probe) : null;
            if (gb) {
                gitbookMdContent = gb.md;
                html = gb.html;
                usedMode = "static";
                gitbookPreProbeResolved = true;
            }
        }
        ladderPath = ladderPath.filter(t => t !== "browser");
    }
    // Issue #42: a batch browser start on a runtime with no usable browser (no transport,
    // or no NOVADA_BROWSER_WS) STARTS at render instead — decided before any fetch, the
    // same tier the auto path would have ended up serving from; not a switch after failure.
    if (batchNoEscalation && !gitbookPreProbeResolved && startTier === "browser" &&
        (ladderPath.length === 0 || !isBrowserConfigured())) {
        ladderPath = ["render"];
    }
    if (!gitbookPreProbeResolved) {
        // #1 (2026-11-19): the shared log (see TierAttemptLog doc comment above) —
        // NOT a fresh local array — so a ceiling abort racing this call still sees
        // every tier that finished before the abort fired.
        const tierErrors = tierAttemptLog;
        const tierFailures = [];
        let ladderSucceeded = false;
        for (let i = 0; i < ladderPath.length; i++) {
            const tier = ladderPath[i];
            const hasNextTier = i < ladderPath.length - 1;
            const tierStartMs = Date.now();
            try {
                // #41 Round 2 (budget-aware ladder, preserved): when browser is next in
                // line after render, cap render's own timeout to the remaining
                // TOTAL_REQUEST_CEILING budget minus browser's reserved slice, so a
                // slow/hanging render can't eat the whole shared ceiling and leave
                // browser zero chance to run.
                const timeoutMs = (tier === "render" && hasNextTier && ladderPath[i + 1] === "browser")
                    ? Math.max(CAPPED_TIER_MIN_TIMEOUT_MS, TIMEOUTS.TOTAL_REQUEST_CEILING - (Date.now() - requestStartMs) - NEXT_TIER_MIN_SLICE_MS)
                    : undefined;
                const r = await runLadderTier(tier, timeoutMs);
                if (r.terminal)
                    return r.value;
                ladderSucceeded = true;
                break;
            }
            catch (err) {
                // Static-only hard stop (preserved exactly): a NOT-escalate-class static
                // failure (404/410/400/401, or anything unclassified) is a genuine
                // "this resource isn't there for anyone" signal, not a block to route
                // around — stop here, do not try render/browser at all, regardless of
                // whether this tier had a next one in the path. Only "static" carries
                // this distinction; render/browser failures have no equivalent "doesn't
                // exist" signal and always escalate to whatever remains in the path.
                if (tier === "static" && !isBlockClassFetchFailure(err)) {
                    const agg = summarizeAggregateError(err);
                    if (!agg)
                        throw err;
                    throw makeNovadaError(NovadaErrorCode.URL_UNREACHABLE, agg.message, `url:${params.url} direct-fetch and proxy-fetch both rejected`);
                }
                // 0.9.58: a tier that hit a Google interstitial (own advice) ends the walk — the next tier
                // would be another paid try at the same page; extractSingle turns it into status:blocked.
                const ownAdviceErr = blockPageErrorOf(err);
                if (ownAdviceErr && blockPageSkipsTierRetry(ownAdviceErr.blockPage))
                    throw err;
                tierErrors.push(`${tier}: ${summarizeAggregateError(err)?.causes.join(", ") ?? oneLineErr(err)} (${Date.now() - tierStartMs}ms)`);
                tierFailures.push(err);
                if (!hasNextTier) {
                    throwIfOutOfCredits(tierFailures);
                    // Issue #42: batch mode walked only its start tier. If the single-URL auto path
                    // would have switched to another tier that could actually run here (a browser
                    // only when one is configured), record which — one reason per failed tier — and
                    // fail this URL with that said plainly. Checked before the browser-start shape
                    // below, since a batch browser start has no render fallback to report. A static
                    // failure only gets here when block-class (the not-escalate class threw above).
                    if (batchNoEscalation) {
                        const autoPath = AUTO_LADDER_FROM[startTier].filter(t => t !== "browser" || isBrowserConfigured());
                        const skippedTier = autoPath[autoPath.indexOf(tier) + 1];
                        if (skippedTier) {
                            recordEscalationSkip(TIER_FAILURE_SKIP_REASON[tier]);
                            const cause = (tier === "static" ? summarizeAggregateError(err)?.message : undefined) ?? oneLineErr(err, 300);
                            throw makeNovadaError(NovadaErrorCode.URL_UNREACHABLE, `${cause} — the ${skippedTier} tier was not tried (batch mode never switches tiers on its own)`, `url:${params.url} ${tier} tier failed; batch mode skipped the ${skippedTier} tier`);
                        }
                    }
                    // Ladder exhausted. A request whose ORIGINAL intent started at
                    // "browser" (pin or explicit) ALWAYS keeps the existing
                    // getBrowserUnavailableError() shape every F1-wave test asserts on —
                    // checked FIRST, before the single-tier shortcut below, because the
                    // transport-incapable branch can reduce its walked path to just
                    // ["render"] (browser filtered out before the loop even started) and
                    // that must still report as a browser-unavailable-with-render-tried
                    // failure, not a generic single-tier one.
                    if (startTier === "browser") {
                        const browserTierError = tierErrors.find(e => e.startsWith("browser:"));
                        const renderTierError = tierErrors.find(e => e.startsWith("render:"));
                        return getBrowserUnavailableError("browser", "render", {
                            tried: true,
                            error: redactSecrets(browserTierError && renderTierError
                                ? `browser tier failed: ${browserTierError}; render tier also failed: ${renderTierError}`
                                : (renderTierError ?? browserTierError ?? tierErrors.join("; "))),
                        });
                    }
                    // A single-tier path (no escalation was ever even possible — an
                    // explicit non-browser request, or a pin-started tier with nothing
                    // else reachable) keeps TODAY'S exact non-ladder error shape instead
                    // of a confusing "All 1 tiers failed" wrapper.
                    if (ladderPath.length === 1) {
                        if (tier === "static") {
                            const agg = summarizeAggregateError(err);
                            if (!agg)
                                throw err;
                            throw makeNovadaError(NovadaErrorCode.URL_UNREACHABLE, agg.message, `url:${params.url} direct-fetch and proxy-fetch both rejected`);
                        }
                        throw err;
                    }
                    // A genuine multi-tier walk ran (not browser-started) and every tier
                    // failed — name all of them (#2) rather than only the first.
                    throw makeNovadaError(NovadaErrorCode.URL_UNREACHABLE, `All ${tierErrors.length} tiers failed: ${tierErrors.join("; ")}`, `url:${params.url} every available tier was tried and rejected — ${tierErrors.join("; ")}`);
                }
            }
        }
        void ladderSucceeded; // loop either returned/threw or fell through on success
    }
    // NOV-330: remember the winning mode for this host so the rest of the session can
    // start there. recordRouteSuccess ignores the "render-failed" pseudo-mode, so only a
    // genuine static/render/browser success is pinned. Cheap + best-effort.
    // NOV-GB2: do NOT pin a route when the GitBook .md fallback resolved — usedMode is set
    // to "static" as a synthetic label, but the host did NOT actually serve usable content
    // via a plain static fetch (it needed the .md special-path). Pinning "static" here would
    // misclassify the host for subsequent pages. The GitBook .md probe runs on all branches
    // anyway, so skipping the pin loses nothing.
    // Issue #42 (round 2 fix 3): in batch mode the pin is handed to the batch wrapper,
    // which records it only once the call settled with no skip — several skip checks
    // (hydration/low-content/fields) run AFTER this point. Single-URL: unchanged, here.
    // 0.9.57 (P1-C review A6): a hard-block page is not a win for its tier — pinning it would start
    // every later call on this host at that tier. The verdict is computed ONCE on the ladder's HTML
    // (PDF text and the GitBook .md fallback excluded) and reused by the html/text formats below.
    const ladderBlockPage = gitbookMdContent === null && !html.startsWith("pdf_pages:") ? detectBlockPage(html, addressOf(htmlTier())) : null;
    /** The honest failure for a block page served on this call (see buildBlockPageFailure).
     *  `renderEscalated`: the quality gate's own render escalation ran (declared further down). */
    const blockPageFailure = (block, renderEscalated) => {
        let host = "";
        try {
            host = new URL(params.url).hostname.replace(/^www\./, "");
        }
        catch { /* keep "" */ }
        // 0.9.58: a vendor interstitial with its own advice (BLOCK_PAGE_VENDOR_ADVICE) offers no tier
        // switch, so a batch entry does not carry the skipped one as its follow-up (status:blocked leads).
        if (blockPageSkipsTierRetry(block))
            escalationOutcome.escalationSkipped = null;
        return buildBlockPageFailure(params.url, block, usedMode, {
            renderTried: isRenderFailed() || renderEscalated || renderMode === "render" || renderMode === "js" || usedMode === "render",
            browserTried: browserTierTried,
            browserConfigured: isBrowserConfigured(),
            scrapeHint: host ? getScrapeHint(host) : null,
        });
    };
    // 0.9.57 lane Y: a URL the domain registry answers for never writes route memory. Route
    // memory is keyed by host and read only when the registry has NO answer (routeHint
    // above), so on a registry host its only reader is a Google redirect wrapper (no hint
    // since lookupDomain skips them). A pinned www.google.com/search read recording
    // `google.com -> render` would otherwise start every later wrapper read on render.
    if (gitbookMdContent === null && ladderBlockPage === null && registryEntry === null) {
        if (batchNoEscalation)
            escalationOutcome.routeToPin = { url: params.url, mode: usedMode };
        else
            recordRouteSuccess(params.url, usedMode);
    }
    // NOV-334: request logging now happens centrally in the fetch helpers (fetchViaProxy /
    // fetchWithRender / fetchWithRetry), so every tool — not just extract — emits one
    // structured stderr line per upstream request (silent unless NOVADA_LOG=debug). The
    // per-extract summary line was removed here to avoid double-logging.
    // Detect PDF output from router (prefixed with pdf_pages:N)
    const pdfPageMatch = html.match(/^pdf_pages:(\d+)\n/);
    let pdfPages = null;
    let pdfTitle;
    if (pdfPageMatch) {
        pdfPages = parseInt(pdfPageMatch[1], 10);
        // Extract optional title line before stripping prefix
        const titleLine = html.match(/^pdf_pages:\d+\ntitle: ([^\n]+)\n/);
        pdfTitle = titleLine?.[1];
        // Strip the pdf_pages prefix (and optional title line)
        html = html.replace(/^pdf_pages:\d+\n(?:title: [^\n]+\n)?/, "");
    }
    // NOV-577: parse the finalized HTML ONCE and share that read-only document across the
    // title/description/links/structured-data readers below, instead of each helper calling
    // cheerio.load(html) again (was 4 redundant parses per request). The content extractors
    // (extractMainContent/extractFullPageContent) mutate their DOM, so they still load their own.
    // PDFs have no HTML to parse — $doc stays null and the PDF branches supply values directly.
    let $doc = pdfPages !== null ? null : cheerio.load(html);
    let title = pdfPages !== null ? (pdfTitle ?? params.url) : extractTitleFrom($doc);
    let description = $doc ? extractDescriptionFrom($doc) : "";
    let stillJsHeavy = renderMode === "auto" && (usedMode === "static" || isRenderFailed()) && detectJsHeavyContent(html);
    // NOV-668: Kufer/webbasys availability detection — runs on the raw cheerio DOM
    // BEFORE markdown conversion strips inline styles and text nodes.
    const kuferResult = $doc ? detectKuferAvailability($doc, params.url) : null;
    if (params.format === "html") {
        // 0.9.57 (P1-C review A3): raw HTML of a block page is the block page, not the requested page —
        // the same honest failure as every other format (render's suggested fix points agents here).
        if (ladderBlockPage)
            return blockPageFailure(ladderBlockPage, false);
        // Honor max_chars for html format; default 100K for full-page DOM pipelines.
        // (Was hardcoded 10K — too small for full-page DOM pipelines that need the full source.)
        const htmlMaxChars = params.max_chars ?? 100000;
        let htmlOutput;
        if (html.length <= htmlMaxChars) {
            htmlOutput = html;
        }
        else {
            const truncated = html.slice(0, htmlMaxChars);
            const lastTagClose = truncated.lastIndexOf(">");
            htmlOutput = (lastTagClose > htmlMaxChars - 1000 ? truncated.slice(0, lastTagClose + 1) : truncated) +
                `\n<!-- Content truncated at ${htmlMaxChars} characters — pass max_chars to increase (max: 100000) -->`;
        }
        // Save full (untruncated) HTML to file — best-effort, never breaks the tool
        try {
            const domain = new URL(params.url).hostname.replace("www.", "");
            const outputResult = await saveOutput({
                tool: "extract",
                hint: domain,
                format: "html",
                data: html,
                project: params.project,
            });
            // FIX-1: Redact absolute path.
            htmlOutput += `\n<!-- Output saved: ${redactSecrets(outputResult.filePath)} -->`;
        }
        catch { /* best-effort */ }
        return htmlOutput;
    }
    // For PDF content, use the text directly (no HTML parsing needed).
    // NOV-GB1: when the GitBook .md fallback fired, use the raw markdown directly —
    // the standard HTML extractors would strip most content from the synthetic wrapper.
    // useFullPage is hoisted to the fetch section above (shared with pickBetterHtml).
    // F17: no pre-slice for PDFs and no internal extractMainContent cap here — the
    // flagged display truncation below is the single truncation authority, so
    // content_truncated:true + total_chars are emitted whenever content is cut
    // (the old html.slice(0, MAX_CHARS_DEFAULT) / internal-25000-cap paths truncated
    // SILENTLY below the flag check — eval F17).
    // F15: extractContentSafe converts a readability/Turndown crash into a classified
    // PARSE_FAILED error (honest "Content parse failed" + parser-bypass suggested_fix)
    // instead of a raw TypeError bubbling to the agent.
    let mainContent = gitbookMdContent !== null
        ? gitbookMdContent
        : pdfPages !== null
            ? html
            : extractContentSafe(html, params.url, useFullPage);
    let allLinks = $doc ? extractLinksFrom($doc, params.url) : [];
    let baseDomain;
    try {
        baseDomain = new URL(params.url).hostname.replace(/^www\./, "");
    }
    catch {
        baseDomain = "";
    }
    let sameDomainLinks = allLinks
        .filter(link => {
        try {
            return new URL(link).hostname.replace(/^www\./, "") === baseDomain;
        }
        catch {
            return false;
        }
    })
        .slice(0, 15);
    // P0-5: max_chars truncation — applies to ALL formats (text, markdown, html handled separately)
    const maxChars = params.max_chars ?? MAX_CHARS_DEFAULT;
    if (params.format === "text") {
        // 0.9.57 (P1-C): the same block-page verdict as the quality gate below — text output has no
        // content_ok field, so a block page returned here would read as the page itself.
        if (ladderBlockPage)
            return blockPageFailure(ladderBlockPage, false);
        let plainContent = mainContent
            .replace(/^#{1,6}\s+/gm, "")
            .replace(/^\- /gm, "  * ")
            .replace(/\*\*([^*]+)\*\*/g, "$1");
        const totalCharsText = plainContent.length;
        if (plainContent.length > maxChars) {
            const suggestedHigher = Math.min(maxChars * 2, 100000);
            plainContent = plainContent.slice(0, maxChars) +
                `\n\n[Content may be truncated — showing first ${maxChars} of ${totalCharsText} total characters. Pass max_chars=${suggestedHigher} to get more.]`;
        }
        const linksText = sameDomainLinks.length > 0
            ? `\nSame-domain links:\n${sameDomainLinks.map(l => `  ${l}`).join("\n")}`
            : "";
        return `${title}\n${description ? description + "\n" : ""}\n${plainContent}${linksText}`;
    }
    // Quality scoring (skip structured data extraction for PDFs — no HTML schema)
    let structuredData = $doc ? extractStructuredDataFrom($doc) : null;
    let hasStructuredData = structuredData !== null;
    let quality = scoreExtraction(html, mainContent, usedMode, hasStructuredData);
    // P0-1: Quality floor — never return quality:0 for non-empty content.
    // Only the display `score` is floored; `cleanliness_score` stays the raw markup value.
    if (mainContent && mainContent.length > 0 && quality.score === 0) {
        quality.score = 1;
    }
    // BUG-E1: Auto-escalation — retry with render when static quality is too low
    let autoEscalated = false;
    let autoEscalatedTo = null;
    // INC-199: Track failed escalation attempts so we can surface them instead of silent failure
    let escalationAttempted = false;
    let escalationFailed = false;
    let escalationError = null;
    // INC-202: Skip quality-score escalation when domain was resolved via DOMAIN_REGISTRY.
    // Registry entries are pre-classified — a low quality score on a "static" known domain
    // means the page is genuinely small (e.g. example.com), not that it needs JS rendering.
    // Without this guard, minimal static pages trigger fetchWithRender, adding 3–10s of latency.
    // NOV-565: also require !content_present — a page that already has substantive text
    // must not re-fetch via render/browser just because its cleanliness score is low.
    // B4 (wave B/C, 2026-11-18, issue #46): escalates regardless of the whole-page
    // score/content_present — a real data table can be empty while the surrounding
    // nav/FAQ/footer prose alone clears both of those floors. Checked on the STATIC
    // doc only, purely to decide whether to TRIGGER escalation; the response field
    // disclosed to the caller (`hydrationSuspectFinal`, below) is re-checked against
    // whatever doc ends up served, so a render fetch that genuinely filled the table
    // in is reported honestly as resolved, not still-suspect. Same `!domainHint` guard
    // as the score-based trigger (registry-pinned domains skip this entire escalation
    // block today for any reason, not just a low score — kept consistent rather than
    // carving a one-off exception for this new trigger).
    const hydrationSuspectPreEscalation = $doc !== null && detectHydrationSuspect($doc);
    const qualityEscalationWarranted = renderMode === "auto" && usedMode === "static" && !html.startsWith("pdf_pages:") && !domainHint &&
        (hydrationSuspectPreEscalation || (quality.score < 40 && !quality.content_present));
    // Issue #42: batch mode records the re-fetch it would have made instead of making it.
    if (qualityEscalationWarranted && batchNoEscalation) {
        if (hydrationSuspectPreEscalation && $doc !== null)
            recordEscalationSkip("hydration_suspect", describeHydrationShapes(detectHydrationSuspectShapes($doc)));
        else
            recordEscalationSkip("low_content");
    }
    if (qualityEscalationWarranted && !batchNoEscalation) {
        escalationAttempted = true;
        try {
            // PARAM-HONESTY: this call deliberately does NOT forward params.country (pre-existing
            // behavior, unchanged here) — so even if it sets usedMode="render" below,
            // countryAppliedToServedContent must stay false; do not add country here as a side
            // effect of this fix.
            const renderResponse = await fetchWithRender(params.url, apiKey, { tool: "extract" });
            if (typeof renderResponse.data !== "string") {
                // F14: render responded but with a non-HTML body — the page could NOT be
                // verified via render. Record it so the honest-failure framing below fires
                // instead of the short-but-complete rescue green-lighting the static shell.
                escalationError = "render escalation returned a non-HTML response";
            }
            else if (detectBotChallenge(renderResponse.data, addressOf("render"))) {
                // F14: render responded with a bot-challenge interstitial — same as above:
                // the real page was NOT verified; do not let the static shell read as success.
                escalationError = "render escalation returned a bot-challenge page";
            }
            else {
                const renderHtml = renderResponse.data;
                // NOV-577: one parse of the re-fetched HTML, shared across the readers in this branch.
                const $render = cheerio.load(renderHtml);
                // F15: extractContentSafe throws a CLASSIFIED parse error on a parser crash —
                // caught by this branch's catch below (escalationError), never a raw TypeError.
                const renderMain = extractContentSafe(renderHtml, params.url, useFullPage);
                const renderSD = extractStructuredDataFrom($render);
                const renderQuality = scoreExtraction(renderHtml, renderMain, "render", renderSD !== null);
                // I46 (#46): when THIS escalation was triggered by a hydration gap, the render
                // result that fills the gap is the better page even if the whole-page score
                // ties (filling a few values barely moves a length-driven score) — adopt it
                // when the gap is gone and the page still has content. Score rule unchanged.
                // Review r1 HIGH: …but never trade a richer static page for a much shorter render
                // (consent wall / login / geo page that is gap-free only because it is a
                // different page) — the render body must keep ≥80% of the static text.
                const renderFilledHydrationGap = hydrationSuspectPreEscalation &&
                    renderQuality.content_present && !detectHydrationSuspect($render) &&
                    renderMain.length >= RENDER_ADOPT_MIN_LENGTH_RATIO * mainContent.length;
                if (renderQuality.score > quality.score || renderFilledHydrationGap) {
                    html = renderHtml;
                    $doc = $render;
                    usedMode = "render";
                    mainContent = renderMain;
                    allLinks = extractLinksFrom($render, params.url);
                    sameDomainLinks = allLinks
                        .filter(link => {
                        try {
                            return new URL(link).hostname.replace(/^www\./, "") === baseDomain;
                        }
                        catch {
                            return false;
                        }
                    })
                        .slice(0, 15);
                    structuredData = renderSD;
                    hasStructuredData = renderSD !== null;
                    quality = renderQuality;
                    if (quality.score === 0 && mainContent.length > 0)
                        quality.score = 1;
                    title = extractTitleFrom($render);
                    description = extractDescriptionFrom($render);
                    stillJsHeavy = false;
                    autoEscalated = true;
                    autoEscalatedTo = "render";
                    detectedAntiBot = detectedAntiBot ?? identifyAntiBot(html, addressOf("render"));
                    antiBotResolved = detectedAntiBot !== null;
                }
            }
        }
        catch (e) {
            // INC-199: Track render escalation failure
            escalationError = e instanceof Error ? e.message : String(e);
        }
        // If render escalation didn't improve quality enough, try browser as final fallback
        // NOV-565: skip browser fallback when content is already present (full-text page).
        if (quality.score < 40 && !quality.content_present && isBrowserConfigured()) {
            try {
                const browserHtml = await fetchBrowserTier(params.url, { waitForSelector: params.wait_for, wait_ms: params.wait_ms });
                throwIfOwnAdviceBlock(browserHtml, "browser"); // 0.9.58 (REVIEW-r2 L1, class)
                // NOV-577: one parse of the browser HTML, shared across the readers in this branch.
                const $browser = cheerio.load(browserHtml);
                // F15: classified throw on parser crash — caught by this branch's own catch
                // (keep previous result), never a raw TypeError.
                const browserMain = extractContentSafe(browserHtml, params.url, useFullPage);
                const browserSD = extractStructuredDataFrom($browser);
                const browserQuality = scoreExtraction(browserHtml, browserMain, "browser", browserSD !== null);
                if (browserQuality.score > quality.score) {
                    html = browserHtml;
                    $doc = $browser;
                    usedMode = "browser";
                    mainContent = browserMain;
                    allLinks = extractLinksFrom($browser, params.url);
                    sameDomainLinks = allLinks
                        .filter(link => {
                        try {
                            return new URL(link).hostname.replace(/^www\./, "") === baseDomain;
                        }
                        catch {
                            return false;
                        }
                    })
                        .slice(0, 15);
                    structuredData = browserSD;
                    hasStructuredData = browserSD !== null;
                    quality = browserQuality;
                    if (quality.score === 0 && mainContent.length > 0)
                        quality.score = 1;
                    title = extractTitleFrom($browser);
                    description = extractDescriptionFrom($browser);
                    stillJsHeavy = false;
                    autoEscalated = true;
                    autoEscalatedTo = "browser";
                    detectedAntiBot = detectedAntiBot ?? identifyAntiBot(browserHtml, addressOf("browser"));
                    antiBotResolved = true;
                }
            }
            catch (e) {
                if (blockPageErrorOf(e))
                    throw e; // 0.9.58: the blocked answer, not a browser failure
                /* keep previous result */
            }
        }
        // INC-199: If quality is still low after all escalation attempts, mark as failed
        // NOV-565: don't flag escalation_failed when the page actually has content.
        if (quality.score < 40 && !quality.content_present && !autoEscalated) {
            escalationFailed = true;
        }
    }
    // P2-1: Wayback Machine auto-fallback — when content is very poor, try archive.org
    // Issue #42 (owner 2026-11-28): batch mode never sends a URL to archive.org — each page
    // is fetched once at its starting tier; a near-empty one is flagged instead, with the
    // follow-up call (single-URL behaviour unchanged).
    let waybackFallback = false;
    /** 0.9.57 (decision #5): when the Wayback copy is served, when it was captured (else null). */
    let waybackCapture = null;
    const waybackWarranted = mainContent.length < 100 && quality.score < 20 && !html.startsWith("pdf_pages:");
    // Gated on the caller's no-escalation intent from BEFORE the Reddit rewrite (which
    // forces render="static" and so turns batchNoEscalation off): the archive.org rescue is
    // not a tier switch, and a rewritten URL in a batch must not reach it either.
    if (waybackWarranted && noAutoEscalationRequested)
        recordEscalationSkip("near_empty");
    if (waybackWarranted && !noAutoEscalationRequested) {
        try {
            const archiveUrl = `https://web.archive.org/web/2024/${params.url}`;
            const wbResponse = await fetchViaProxy(archiveUrl, apiKey, { tool: "extract" });
            if (typeof wbResponse.data === "string" && wbResponse.data.length > 500) {
                const wbHtml = wbResponse.data;
                // F15: classified throw on parser crash — caught by the Wayback try/catch
                // (keep original result), never a raw TypeError.
                const wbMain = extractContentSafe(wbHtml, params.url, useFullPage);
                // #3 (2026-11-19): a longer Wayback capture is not automatically a BETTER
                // one — web.archive.org's own not-archived/empty-calendar banner is longer
                // than a near-empty live page too (donate/nav/footer chrome alone runs past
                // BOILERPLATE_MAX_WORDS — see isWaybackNotArchivedBanner's doc comment), and
                // was being adopted as `source: wayback` "success" purely on that length
                // comparison. Two gates, deliberately different shapes: the generic
                // word-capped table (short synthetic/alternate-viewer banners) AND the
                // uncapped Wayback-specific phrase check (what archive.org's OWN interstitial
                // actually looks like, live-verified).
                if (wbMain.length > mainContent.length &&
                    !hasBoilerplateOnlySignature(wbMain) &&
                    !isWaybackNotArchivedBanner(wbHtml)) {
                    // NOV-577: one parse of the Wayback HTML, shared across the readers in this branch.
                    const $wb = cheerio.load(wbHtml);
                    html = wbHtml;
                    $doc = $wb;
                    mainContent = wbMain;
                    title = extractTitleFrom($wb);
                    description = extractDescriptionFrom($wb);
                    allLinks = extractLinksFrom($wb, params.url);
                    sameDomainLinks = allLinks
                        .filter(link => {
                        try {
                            return new URL(link).hostname.replace(/^www\./, "") === baseDomain;
                        }
                        catch {
                            return false;
                        }
                    })
                        .slice(0, 15);
                    structuredData = extractStructuredDataFrom($wb);
                    hasStructuredData = structuredData !== null;
                    quality = scoreExtraction(wbHtml, wbMain, usedMode, hasStructuredData);
                    if (quality.score === 0 && wbMain.length > 0)
                        quality.score = 1;
                    waybackFallback = true;
                    waybackAddress = { url: archiveUrl, finalUrl: responseUrlOf(wbResponse) };
                    waybackCapture = waybackCaptureOf(wbHtml, wbResponse.request?.res?.responseUrl ?? null, params.url);
                    // PARAM-HONESTY: archive.org is fetched via fetchViaProxy with no country
                    // option — served content no longer reflects any earlier country-aware
                    // render, regardless of what usedMode still says.
                    countryAppliedToServedContent = false;
                }
            }
        }
        catch { /* Wayback unavailable — keep original result */ }
    }
    // PARAM-HONESTY: country is accepted but silently dropped on the default auto/static
    // path (fetchViaProxy has no country field — utils/http.ts) — types.ts:186 already
    // says so in the schema description, but that fine print never reaches a runtime
    // response. Fires only when the caller actually supplied country AND it genuinely
    // was not applied to the content that ended up being served (usedMode/countryAppliedToServedContent
    // are set precisely at each fetch call site above, not inferred/guessed here).
    const countryNotApplied = Boolean(params.country) && !countryAppliedToServedContent;
    // max_chars truncation for markdown format
    // NOV-671: use table-preserving truncation — when a table sits in the last ~30%
    // of content and would be cut, we trim boilerplate above and keep the table intact.
    const totalChars = mainContent.length;
    // Item 4 (TOW2-241): when clean=true the main-content extraction removes nav/footer,
    // but docs-site chrome ("Copy page", "YesNo", "⌘I", anchor-link marks) still leaks
    // through as inline text. Apply stripBoilerplate on the clean path before truncation
    // so the chrome never appears in the agent-facing output.
    // Root cause: OUR CODE — the clean path did not call stripBoilerplate on output.
    let displayContent = params.clean === true ? stripBoilerplate(mainContent) : mainContent;
    let contentTruncated = false;
    // G-2: kept OUT of displayContent (which gets wrapUntrusted-wrapped below) — this
    // is OUR OWN notice, not fetched text, and must render outside the untrusted block.
    let truncationNotice = null;
    if (displayContent.length > maxChars) {
        displayContent = truncatePreservingTable(displayContent, maxChars);
        const suggestedHigher = Math.min(maxChars * 2, 100000);
        truncationNotice = `[Content may be truncated — showing first ${maxChars} of ${totalChars} total characters. Pass max_chars=${suggestedHigher} to get more.]`;
        contentTruncated = true;
    }
    // G-2: the fetched page body — wrap ONCE here so both the JSON `content` field and
    // the markdown body (below) carry the same untrusted-source marking. Everything else
    // in this function's output (headers, quality, fields, hints, agent_instruction) is
    // OUR OWN text and stays unwrapped.
    const wrappedDisplayContent = wrapUntrusted(displayContent, params.url);
    // G-2: the exact string the JSON branch's `content` field holds — wrapper +
    // (when present) our own truncation notice appended AFTER the wrap so the
    // notice itself is never inside the untrusted block.
    const jsonContentField = wrappedDisplayContent + (truncationNotice ? `\n\n${truncationNotice}` : "");
    const contentLen = totalChars;
    const isTruncated = contentTruncated;
    // Field extraction
    // Use the FULL pre-truncation content (mainContent), not the display-capped slice.
    // displayContent is sliced to max_chars (default 25k) purely for inline rendering;
    // a field located past that cap on a long page must still resolve, so the markdown-text
    // layers (pattern/generic/tolerant/proximity/heading in fields.ts) get the uncapped text.
    let fieldResults = null;
    if (params.fields && params.fields.length > 0) {
        // NOV-577: reuse $doc (the single parse of the finalized html) so the field DOM layers
        // don't re-parse — $doc tracks every escalation re-fetch (render/browser/wayback) above.
        fieldResults = extractFields(params.fields, structuredData, mainContent, html, $doc);
    }
    const metaExtra = contentTruncated
        ? ` | content_truncated:true | total_chars:${totalChars}`
        : "";
    // R4: Quality signal, not quality verdict. A page that returned clean, real prose
    // is PRESENT even when it is short (example.com: 20 words, complete + correct).
    // `quality.content_present` (utils/html.ts) uses a 200char/50word "substantive"
    // threshold — good for ranking, wrong as a presence verdict: a short-but-complete
    // page fails it and used to render `content_present:false` next to the very text it
    // denies. Here we compute a display-level presence judgment that rescues the
    // short-but-complete case WITHOUT overclaiming on empty / bot-challenge / JS-empty
    // pages. Used only for FRAMING (header line, hints, agent_instruction) — the raw
    // numeric score is still reported for callers that want it.
    const fetchSucceeded = !isRenderFailed() && !stillJsHeavy;
    const wordCount = mainContent.trim() ? mainContent.trim().split(/\s+/).length : 0;
    // B4: re-checked against whatever doc ended up served (static/render/browser/wayback
    // all reassign `$doc` when adopted) — honest disclosure of whether the table/widget
    // that triggered escalation above actually got filled in, not just whether it looked
    // suspect on the original static fetch.
    const hydrationShapesFinal = $doc !== null ? detectHydrationSuspectShapes($doc) : [];
    // I46 R3b-2: the pass failed (fail-open) on the served doc — say so on THIS result.
    const completenessFailed = $doc !== null && completenessCheckFailed($doc);
    const hydrationSuspectFinal = hydrationShapesFinal.length > 0;
    // I46 (#46 classes 2+3): collapsed-by-default regions in the served doc — disclosure only.
    const collapsedSections = $doc !== null ? detectCollapsedSections($doc) : { included: 0, not_loaded: 0 };
    const hasCollapsedSections = collapsedSections.included + collapsedSections.not_loaded > 0;
    const completenessNote = buildCompletenessNote(hydrationShapesFinal, collapsedSections, {
        usedMode, renderMode, escalationAttempted, escalationError,
    });
    // A page whose returned HTML is a bot-challenge / anti-bot interstitial is NOT
    // "complete but short" — it is an absence dressed as content. Exclude it so the
    // rescue below never green-lights "Checking your browser…" style stubs.
    // B2 round 4: the redirect-away discriminator is NO LONGER part of this boolean —
    // it is decided once, early, at the static leg's own fetch (see ~line 1737) and
    // returns immediately when it fires, so execution never even reaches this point in
    // that case. Only the boilerplate/CDN-stub body-signature check remains folded in
    // here (a content-signature discriminator, not a redirect-disclosure one).
    const boilerplateOnlyPage = hasBoilerplateOnlySignature(mainContent);
    // 0.9.57 (P1-C): the ONE block-page table (utils/http.ts BLOCK_PAGE_SIGNATURES), run on whatever
    // HTML this call ended up serving — static, render, browser (the browser tier has no check of its
    // own) or a Wayback capture. isChallengePage below only ever blocked the short-page rescue, which
    // a ~130-word block page never needed: it cleared content_present and came out content_ok:true.
    const blockPage = gitbookMdContent === null && pdfPages === null ? detectBlockPage(html, addressOf(htmlTier())) : null;
    const isChallengePage = blockPage !== null ||
        detectedAntiBot !== null ||
        (typeof html === "string" && detectBotChallenge(html, addressOf(htmlTier()))) ||
        boilerplateOnlyPage;
    // F14 (2026-09-10 audit): the render escalation's FETCH itself failed or returned an
    // unverifiable body (thrown 401/5xx, bot-challenge interstitial, non-HTML). Distinct
    // from "render succeeded but added nothing" (escalationError stays null there): when
    // the fetch failed we could NOT verify the page via render, so the static shell must
    // never be rescued into a success — that is exactly the quotes.toscrape.com/js/ lie
    // (empty JS shell graded content_ok:true while the 401 sat buried in a hints line).
    const escalationFetchFailed = escalationFailed && escalationError !== null;
    // Short-but-complete: real prose returned on a successful, non-challenge fetch,
    // just under the "substantive" bar. Word floor (12) + length floor (80) keep
    // genuinely thin/challenge stubs (e.g. a 7-word "checking your browser" page) OUT,
    // while a complete brief page like example.com (~29 words) is correctly rescued.
    // F14: a shell whose escalation fetch FAILED is an absence dressed as chrome — the
    // rescue is blocked; a shell whose escalation succeeded-but-added-nothing has been
    // VERIFIED via render as genuinely short and may still be rescued (R4 preserved).
    const isShortButComplete = fetchSucceeded &&
        !isChallengePage &&
        !escalationFetchFailed &&
        !quality.content_present &&
        wordCount >= 12 &&
        mainContent.trim().length >= 80;
    // Display-level presence: true whenever there is usable content in THIS payload.
    // B2 round 4: the redirect-away case no longer needs an override here — it already
    // returned immediately at the static leg's own fetch (~line 1737), long before
    // `quality`/`isShortButComplete` are even computed.
    const contentPresentDisplay = quality.content_present || isShortButComplete;
    // NOV-565: content_ok is driven by content presence (substantive prose detected on the
    // CLEANED markdown), not the cleanliness score. Docs pages with full text but link-heavy
    // markup used to fail the old `score >= 40` gate; now a page with real content passes.
    // R4: a short-but-complete page (example.com) is also content_ok — it is not a failure.
    // 0.9.57 (decision #5): content_ok means the LIVE requested page is usable — an archive copy
    // keeps its content (labelled, with its capture date) but is never content_ok:true, and no
    // rescue above or below may flip that (this is the only assignment). A block page is never ok.
    const contentOk = contentPresentDisplay && fetchSucceeded && mainContent.length > 0 && !waybackFallback && blockPage === null;
    recordContentOk(contentOk); // 0.9.58 (F2): the value itself, for withContentOk callers (research)
    // B2 round 4: the redirect-away case is handled earlier (immediate return at the
    // static leg's own fetch) and never reaches here. Only the boilerplate/CDN-stub
    // body signature is decided at this point — a definitive "this is not real content"
    // signal (not a volume/quality judgment) — honest failure via toolFailure(), not a
    // soft "content_ok:false" caveat buried inside an otherwise success-shaped
    // "## Extracted Content" response (the exact bug this wave exists to fix).
    if (boilerplateOnlyPage) {
        return toolFailure([
            `## Extract Failed`,
            `url: ${params.url}`,
            `reason: the fetched page is a boilerplate stub (CDN error page or cookie-consent wall), not real content`,
            ``,
            `agent_instruction: status:wrong_page | this is the WRONG page, not a quality issue — the server served a generic fallback instead of the requested resource. Verify the URL is still correct; retrying with a different render mode will not help, since this response is issued identically regardless of fetch tier.`,
        ].join("\n"), "wrong_page");
    }
    // 0.9.57 (P1-C): a hard-block page is a definitive "not the page" signal — an honest failure
    // naming the vendor seen on the page, never a success-shaped "## Extracted Content".
    if (blockPage)
        return blockPageFailure(blockPage, escalationAttempted);
    // 0.9.57 (decision #5): the archive-copy instruction, shared by the JSON and markdown outputs.
    const archiveInstruction = waybackFallback
        ? buildArchiveInstruction(waybackCapture ?? { captured_at: null, archive_url: null }, contentTruncated ? { maxChars, totalChars } : null)
        : null;
    // 0.9.57 (P1-C): only a content_ok:true LIVE result is ever stored — never a not-ok, blocked
    // (returned above), archive or fallback result — so no caller is re-served a failure as a hit.
    // (The write sites also skip any result that skipped an escalation — Issue #42.)
    const storeInCache = contentOk && !waybackFallback && gitbookMdContent === null;
    // Compute extraction_quality label from fill-rate (resolved fields / requested fields)
    let extractionQuality = "n/a";
    if (fieldResults && fieldResults.length > 0) {
        // TOW2-258: a low_confidence-suppressed field has value=null (source still "proximity"/etc.);
        // it is NOT a resolved value, so exclude it from the fill-rate that drives extraction_quality.
        const matched = fieldResults.filter(r => r.source !== "unresolved" && !r.low_confidence).length;
        const total = fieldResults.length;
        if (matched === total) {
            extractionQuality = "high";
        }
        else if (matched === 0) {
            extractionQuality = "none";
        }
        else {
            // Partial fill: "low" when under half the requested fields resolved, else "partial".
            // (Avoids labelling 1-of-2 as "low" — that is a genuine partial match.)
            extractionQuality = matched < total / 2 ? "low" : "partial";
        }
    }
    // Issue #42: replaces the former batch-level F2 render retry (same trigger: every
    // requested field unresolved on a static fetch) with a recorded skip + follow-up.
    if (batchNoEscalation && extractionQuality === "none" && usedMode === "static") {
        recordEscalationSkip("fields_unresolved");
    }
    const escalationSkip = escalationOutcome.escalationSkipped;
    const escalationSkipInstruction = escalationSkip ? buildEscalationSkippedInstruction(callerUrl, escalationSkip, params) : null;
    // F14: the honest escalation-failed instruction, shared verbatim by the JSON path and
    // (via buildContextualAgentInstruction rule 0) the markdown path. Null unless the
    // escalation fetch genuinely failed.
    const escalationInstruction = escalationFetchFailed
        ? buildEscalationFailedInstruction(escalationError, isBrowserConfigured())
        : null;
    const qLabel = qualityLabel(quality.score);
    // R4: label used in agent-facing "remember" lines — reflects display-level presence
    // so a short-but-complete page is not memorised as "low quality".
    const displayQualityLabel = contentPresentDisplay ? (isShortButComplete ? "ok (brief)" : "ok") : qLabel;
    // 0.9.57: an archive copy is remembered as one, with its capture date — never as the live page.
    const rememberArchive = waybackFallback
        ? `ARCHIVE COPY captured ${waybackCapture?.captured_at ?? "unknown"} (not the live page), `
        : "";
    // R4: don't surface the raw "content_present:false … below threshold" reason next to
    // a page we are reporting as present — rewrite it to match the framing. Absent pages
    // keep the original diagnostic reasons untouched.
    const displayQualityReasons = isShortButComplete
        ? [`content_present:true (${contentLen} chars, ${wordCount} words — complete but below the 200char/50word "substantive" bar)`]
        : quality.quality_reasons;
    // JSON structured output — return early
    if (params.format === "json") {
        const jsonResult = {
            url: params.url,
            title,
            description: description || null,
            mode: usedMode,
            source: gitbookMdContent !== null ? "gitbook-md-fallback" : waybackFallback ? "wayback" : "live",
            fetched_at: fetchedAt,
            // R4/R7: quality is a signal, not a verdict. `content_present` is the
            // display-level presence (true whenever real content is in this payload,
            // including short-but-complete pages). The raw heuristic score + reasons are
            // kept for callers that want them, but never contradict a successful fetch.
            quality: {
                score: quality.score,
                cleanliness_score: quality.cleanliness_score,
                content_present: contentPresentDisplay,
                label: contentPresentDisplay ? "ok" : qLabel,
                content_ok: contentOk,
                ...(isShortButComplete ? { note: `short page (${contentLen} chars, ${wordCount} words) — complete but brief` } : {}),
                reasons: displayQualityReasons,
            },
            content: jsonContentField,
            content_truncated: contentTruncated,
            // G-2: reflects the ACTUAL length of `content` above (wrapper included) — was
            // `displayContent.length` pre-wrap, which is what extract.test.ts's
            // `returned_chars === content.length` invariant asserts; keep that invariant
            // true by deriving both from the same final string.
            returned_chars: jsonContentField.length,
            total_chars: totalChars,
            structured_data: structuredData ?? null,
            fields: fieldResults
                ? Object.fromEntries(fieldResults.map(r => [
                    r.field,
                    {
                        value: r.source === "unresolved" ? null : r.value,
                        source: r.source,
                        confidence: r.confidence,
                        // TOW2-258: a below-floor candidate is suppressed (value null) but surfaced
                        // transparently so the agent can see what was rejected and why.
                        ...(r.low_confidence ? { low_confidence: true } : {}),
                        ...(r.low_confidence_value !== undefined ? { low_confidence_value: r.low_confidence_value } : {}),
                        ...((r.source === "unresolved" || r.low_confidence) && r.agent_instruction ? { agent_instruction: r.agent_instruction } : {}),
                        ...(r.warning ? { warning: r.warning } : {}),
                    },
                ]))
                : null,
            links: { same_domain: sameDomainLinks, total: allLinks.length },
            hints: [],
            ...(pdfPages !== null ? { pdf: { pages: pdfPages, title: pdfTitle ?? null } } : {}),
            ...(autoEscalated ? { auto_escalated: true, ...(autoEscalatedTo ? { escalated_to: autoEscalatedTo } : {}) } : {}),
            // F14: when the escalation FETCH failed, the failure is front-and-center — a
            // top-level agent_instruction (status:failed), not only the buried hints entry.
            ...(escalationFailed ? { escalation_attempted: true, escalation_failed: true, ...(escalationError ? { escalation_error: escalationError } : {}), ...(escalationInstruction ? { agent_instruction: escalationInstruction } : {}) } : {}),
            // Issue #42: batch mode skipped an escalation this page needed (never on single-URL calls).
            ...(escalationSkip && escalationSkipInstruction ? { escalation_skipped: true, escalation_skipped_reason: escalationSkip.reason, agent_instruction: escalationSkipInstruction } : {}),
            ...(detectedAntiBot ? { anti_bot: detectedAntiBot, escalated: usedMode, resolved: antiBotResolved } : {}),
            // B4 (wave B/C, 2026-11-18, issue #46): a table/widget whose header cells are
            // populated but whose data cells are empty/placeholder — see detectHydrationSuspect.
            ...(hydrationSuspectFinal ? { hydration_suspect: true, hydration_shapes: hydrationShapesFinal } : {}),
            ...(completenessNote ? { completeness_note: completenessNote } : {}),
            // I46 (#46 classes 2+3): collapsed-by-default regions — see detectCollapsedSections.
            ...(hasCollapsedSections ? { collapsed_sections: collapsedSections } : {}),
            ...(completenessFailed ? { completeness_check: "failed" } : {}),
            ...(gitbookMdContent !== null ? { gitbook_md_fallback: true } : {}),
            ...(waybackFallback ? { wayback_fallback: true } : {}),
            // 0.9.57 (decision #5): an archive copy says so, with its capture date — not the live page.
            ...(waybackFallback ? {
                archive: {
                    copy: true,
                    live_page: false,
                    captured_at: waybackCapture?.captured_at ?? null,
                    archive_url: waybackCapture?.archive_url ?? null,
                },
            } : {}),
            // PARAM-HONESTY: country accepted but not applied — fires only when the caller
            // supplied it AND it was genuinely dropped (see countryNotApplied above).
            ...(countryNotApplied ? {
                country_warning: `country="${params.country}" accepted but not applied — resolved via mode="${usedMode}", not "render" (country only takes effect on render/js fetches; do not rely on it here)`,
                // F14 invariant: never recommend a render retry when the render escalation just
                // failed on this very URL — point at the failure instead. When both disclosures
                // apply, carry both (this spread would otherwise override the escalation one).
                agent_instruction: `${escalationInstruction ? `${escalationInstruction} | ` : ""}${escalationSkipInstruction ? `${escalationSkipInstruction} | ` : ""}country="${params.country}" was accepted but NOT applied to this extraction (resolved mode: "${usedMode}") — do not rely on it for geo-restricted content.${escalationFetchFailed ? ` A render fetch just failed on this URL (see escalation_error) — resolve that before retrying with country.` : ` Retry with render="render" (or render="js") and country="${params.country}" to have it actually honored; the default auto/static path drops it.`}`,
            } : {}),
            // NOV-668: Kufer availability data
            ...(kuferResult ? {
                kufer_availability: {
                    is_overview_page: kuferResult.is_overview_page,
                    status: kuferResult.status,
                    raw_text: kuferResult.raw_text,
                    ...(kuferResult.is_overview_page ? {
                        agent_instruction: "Kufer overview page — availability here is NOT reliable (icon alt text is generic). Fetch the individual course detail page for the real status."
                    } : {}),
                }
            } : {}),
            remember: `${title} at ${params.url} — ${rememberArchive}${displayQualityLabel} quality, ${contentLen} chars`,
        };
        // 0.9.57 (decision #5): the archive-copy instruction leads; any other instruction is kept after it.
        if (archiveInstruction) {
            const existing = jsonResult.agent_instruction;
            jsonResult.agent_instruction = typeof existing === "string" && existing ? `${archiveInstruction} | ${existing}` : archiveInstruction;
        }
        // Build hints array
        const hints = jsonResult.hints;
        if (redditUrl)
            hints.push("Reddit URL rewritten to old.reddit.com — new reddit.com blocks all scrapers.");
        if (gitbookMdContent !== null)
            hints.push("Content retrieved via GitBook .md fallback — the live page is JS-rendered; the raw markdown endpoint returned richer content.");
        if (waybackFallback)
            hints.push("Content retrieved from Wayback Machine (archive.org) — the live page returned empty/blocked content. Data may be outdated.");
        // F14 invariant: no render-retry advice when the render escalation just failed here.
        if (countryNotApplied)
            hints.push(`country="${params.country}" accepted but not applied on this fetch (mode="${usedMode}")${escalationFetchFailed ? " — the render fetch that would honor it just failed (see escalation_error)." : ` — retry with render="render" to have it honored.`}`);
        try {
            const extractedHost = new URL(params.url).hostname.replace(/^www\./, "");
            if (extractedHost === "trends24.in")
                hints.push("[THIRD-PARTY DATA] trends24.in is an independent aggregator, not an official X/Twitter source.");
        }
        catch { /* ignore */ }
        // F14 invariant: when render already ran and failed (JS-heavy path's render-failed,
        // or a failed quality escalation), never re-recommend render='js' here.
        if (stillJsHeavy)
            hints.push(isRenderFailed() || escalationFailed
                ? "Page is JavaScript-rendered and the render escalation already failed — do NOT re-send render='js'/render='render'. Use render='browser' (NOVADA_BROWSER_WS) or format='html' instead."
                : "Page is JavaScript-rendered. Content may be incomplete. Try render='js' or render='browser'.");
        // INC-199: Surface escalation failure so agents know quality:0 is not silent
        if (escalationFailed) {
            hints.push(`Auto-escalation attempted (render${isBrowserConfigured() ? "+browser" : ""}) but quality remained low (${quality.score}/100). ${escalationError ? `Render error: ${escalationError}` : "The page may require a specialized approach."}`);
            if (!isBrowserConfigured())
                hints.push("Set NOVADA_BROWSER_WS to enable Browser API as a final fallback for JS-heavy pages.");
        }
        // P2-3: Cross-tool intelligence — suggest better tools when extraction quality is poor.
        // FIX-3: getScrapeHint is fail-closed — a catalog-absent domain/op (or backend_broken
        // op) returns null and no hint is emitted, instead of the old fail-open check.
        if (!contentOk && baseDomain) {
            const scrapeHint = getScrapeHint(baseDomain);
            if (scrapeHint) {
                hints.push(`For structured ${baseDomain} data, try: ${scrapeHint}`);
            }
            // NOV-565: never show a bot-protection hint when the page already has full content.
            if (!quality.content_present && (isRenderFailed() || (stillJsHeavy && !contentOk))) {
                hints.push(`Page is bot-protected. Try: render="browser" with NOVADA_BROWSER_WS, or format="html" for raw HTML with anti-bot bypass.`);
            }
            // FIX-B (2026-07-30): PMC-specific mirror hint — mirrors the markdown path's
            // buildContextualAgentInstruction wiring. Null (no-op) for every other host.
            const pmcHint = getPmcMirrorHint(params.url);
            if (pmcHint)
                hints.push(pmcHint);
        }
        if (isTruncated)
            hints.push(`Content truncated at ${maxChars} chars (full: ${totalChars}). Pass max_chars=${Math.min(maxChars * 2, 100000)} to get more.`);
        // I46 (#46): completeness disclosures (hydration gap / collapsed sections).
        hints.push(...buildCompletenessHints(collapsedSections, completenessNote, completenessFailed));
        try {
            hints.push(`Discover more pages: novada_map(url="${new URL(params.url).origin}")`);
        }
        catch { /* ignore */ }
        // Wire output save — best-effort, never breaks the tool.
        // Add save path INTO the JSON object (not after it) to keep output parseable.
        try {
            const domain = new URL(params.url).hostname.replace("www.", "");
            const outputResult = await saveOutput({
                tool: "extract",
                hint: domain,
                format: "json",
                data: jsonResult,
                project: params.project,
            });
            // FIX-1: Redact absolute path.
            jsonResult.output_saved = redactSecrets(outputResult.filePath);
        }
        catch { /* best-effort */ }
        const jsonOutput = JSON.stringify(jsonResult, null, 2);
        // Issue #42: a result that skipped an escalation is incomplete by definition — never cache it.
        // 0.9.57: and only a content_ok:true live result is stored (storeInCache).
        if (!escalationSkip && storeInCache)
            setCached(cacheKeyInput, jsonOutput);
        return jsonOutput;
    }
    // #22: header rows are single-line `key: value`. title/description come from <title>/<h1>
    // /meta and can carry embedded newlines or whitespace runs (wrapped nav, multi-line meta);
    // collapse them to a single line so nav-chrome can't split into fake header rows. JSON output
    // keeps the raw values untouched (proper JSON strings, no header contract to break).
    const headerLine = (s) => s.replace(/\s+/g, " ").trim();
    // R4: frame quality as a signal, not a verdict. When content is present, the
    // header reports `quality:ok` (with the numeric score kept as informational
    // detail) and never says `content_present:false` next to real content. Only a
    // genuine absence (empty / bot-challenge / JS-empty fetch) is labelled low.
    const qualityFraming = contentPresentDisplay
        ? `quality:ok (score:${quality.score}/100) | content_present:true | content_ok:${contentOk}`
        : `quality:low (score:${quality.score}/100) | content_present:false | content_ok:false`;
    // A present-but-short page gets ONE informational note instead of a "low"/reasons
    // line that contradicts the body. Absent pages keep the diagnostic reasons.
    const qualityDetailLine = contentPresentDisplay
        ? (isShortButComplete
            ? `note: short page (${contentLen} chars, ${wordCount} words) — complete but brief; retry render="render" only if you expected more`
            : null)
        : `quality_reasons: ${quality.quality_reasons.join("; ")}`;
    const lines = [
        `## Extracted Content`,
        `url: ${params.url}`,
        `mode: ${usedMode} | source: ${gitbookMdContent !== null ? "gitbook-md-fallback" : waybackFallback ? "wayback" : "live"} | ${qualityFraming}`,
        // 0.9.57 (decision #5): an archive copy is labelled front-and-center, with its capture date.
        ...(waybackFallback ? [`archive_copy: true | captured_at: ${waybackCapture?.captured_at ?? "unknown"} | live_page: false — a web.archive.org copy, NOT the live page${waybackCapture?.archive_url ? ` (${waybackCapture.archive_url})` : ""}`] : []),
        // F14: a failed escalation fetch is FRONT-AND-CENTER — a header line, not only a
        // buried Agent Hints entry (the eval's exact complaint on quotes.toscrape.com/js/).
        ...(escalationFetchFailed ? [`escalation_failed: true — auto-escalation to render failed: ${headerLine(redactSecrets(escalationError ?? ""))}`] : []),
        // Issue #42: front-and-center like escalation_failed; the next action is in agent_instruction.
        ...(escalationSkip ? [`escalation_skipped: true — ${ESCALATION_SKIP_REASONS[escalationSkip.reason].text}; ${SKIPPED_STEP_TEXT[ESCALATION_SKIP_REASONS[escalationSkip.reason].nextTier].headerNote} (see agent_instruction)`] : []),
        ...(qualityDetailLine ? [qualityDetailLine] : []),
        `fetched_at: ${fetchedAt}`,
        // #22: omit extraction_quality when no fields were requested (n/a is noise).
        ...(extractionQuality !== "n/a" ? [`extraction_quality: ${extractionQuality}`] : []),
        `title: ${headerLine(title)}`,
        ...(description ? [`description: ${headerLine(description)}`] : []),
        `chars:${contentLen}${isTruncated ? " (truncated)" : ""} | links:${allLinks.length}${autoEscalated ? ` | auto_escalated:true${autoEscalatedTo ? ` | escalated_to:${autoEscalatedTo}` : ""}` : ""}${detectedAntiBot ? ` | anti_bot:${detectedAntiBot} | resolved:${antiBotResolved}` : ""}${hydrationSuspectFinal ? ` | hydration_suspect:true` : ""}${hasCollapsedSections ? ` | collapsed_sections:included=${collapsedSections.included},not_loaded=${collapsedSections.not_loaded}` : ""}${completenessFailed ? ` | completeness_check:failed` : ""}${pdfPages !== null ? ` | pdf:true | pages:${pdfPages}` : ""}${metaExtra}`,
        ``,
    ];
    // PARAM-HONESTY: country accepted but not applied — fires only when supplied AND
    // genuinely dropped (countryNotApplied computed above from the actual fetch path).
    if (countryNotApplied) {
        lines.push(`## Warnings`, JSON.stringify([
            `country="${params.country}" accepted but not applied — resolved via mode="${usedMode}", not "render" (country only takes effect on render/js fetches; do not rely on it here)`,
        ]), ``);
    }
    lines.push(`---`, ``);
    // Requested Fields block (before Structured Data)
    if (fieldResults && fieldResults.length > 0) {
        const allUnresolved = fieldResults.every(r => r.source === "unresolved");
        if (allUnresolved && fieldResults.length > 0) {
            lines.push(`## Requested Fields (none resolved)`);
            lines.push(`Fields [${fieldResults.map(r => r.field).join(', ')}] could not be resolved from JSON-LD, tables, microdata, or page patterns.`);
            lines.push(`The data may be present in the page content above — read the markdown body directly.`);
            const firstInstruction = fieldResults.find(r => r.agent_instruction)?.agent_instruction;
            // F14 invariant: the fallback advice must not re-recommend render when the
            // auto-escalation already ran on this URL.
            const fieldsFallback = escalationAttempted
                ? `For Wikipedia/wiki pages, parse the content body. A render="render" attempt already ran automatically and did not resolve these fields.`
                : `For Wikipedia/wiki pages, parse the content body. For finance/e-commerce pages, retry with render="render" to fetch JS-rendered values.`;
            lines.push(`agent_instruction: ${firstInstruction ?? fieldsFallback}`);
        }
        else {
            lines.push(`## Requested Fields`);
            for (const r of fieldResults) {
                const sourceTag = sourceAnnotation(r.source);
                if (r.source === "unresolved") {
                    lines.push(`${r.field}: — *(unresolved)*${r.agent_instruction ? ` — ${r.agent_instruction}` : ""}`);
                }
                else if (r.low_confidence) {
                    // TOW2-258: a below-floor candidate is suppressed (value null) but the rejected
                    // candidate is shown so the agent knows what was found and why it was not trusted.
                    lines.push(`${r.field}: — *(low_confidence: suppressed candidate "${r.low_confidence_value}", conf:${r.confidence.toFixed(2)})*${r.agent_instruction ? ` — ${r.agent_instruction}` : ""}`);
                }
                else {
                    // P0-3: Strip *(pattern)* annotation from the field value itself
                    const cleanValue = typeof r.value === "string"
                        ? r.value.replace(/ \*\(pattern\)\*/g, "").trimEnd()
                        : r.value;
                    const warningTag = r.warning ? ` *(warning: ${r.warning})*` : "";
                    lines.push(`${r.field}: ${cleanValue}${sourceTag} *(conf:${r.confidence.toFixed(2)})*${warningTag}`);
                }
            }
        }
        lines.push(``, `---`, ``);
    }
    // Prepend structured data block if available
    if (hasStructuredData && structuredData) {
        lines.push(`## Structured Data`);
        lines.push(`type: ${structuredData.type}`);
        for (const [key, value] of Object.entries(structuredData.fields)) {
            lines.push(`${key}: ${value}`);
        }
        lines.push(``, `---`, ``);
    }
    // NOV-668: inject Kufer availability block when detected
    if (kuferResult) {
        lines.push(kuferResult.markdown_block);
        lines.push(``, `---`, ``);
    }
    lines.push(wrappedDisplayContent);
    if (truncationNotice)
        lines.push(``, truncationNotice);
    if (sameDomainLinks.length > 0) {
        lines.push(``, `---`, `## Same-Domain Links (${sameDomainLinks.length} of ${allLinks.length})`);
        for (const link of sameDomainLinks) {
            lines.push(`- ${link}`);
        }
    }
    // Extraction Diagnostics — emit when fields were requested and at least one has a null value.
    // TOW2-258: a low_confidence suppression has value=null but source!=="unresolved", so gate on
    // the null value (not the source) — otherwise an all-low-confidence page skips diagnostics.
    let hasNoHeadingMatchField = false;
    if (fieldResults && fieldResults.some(r => r.value === null)) {
        lines.push(``, `---`, `## Extraction Diagnostics`);
        for (const r of fieldResults) {
            if (r.source !== "unresolved" && !r.low_confidence) {
                lines.push(`- ${r.field}: matched ✓ (via ${r.source}, conf:${r.confidence.toFixed(2)})`);
            }
            else if (r.low_confidence) {
                // Suppressed low-confidence candidate: show what was found + why it was not trusted.
                const attemptedList = r.attempted && r.attempted.length > 0 ? r.attempted.join(" → ") : "none";
                lines.push(`- ${r.field}: suppressed (low_confidence, via ${r.source}, conf:${r.confidence.toFixed(2)}) — candidate: ${r.low_confidence_value ?? "n/a"} — attempted: ${attemptedList}`);
                if (r.agent_instruction)
                    lines.push(`  agent_instruction: ${r.agent_instruction}`);
            }
            else {
                const attemptedList = r.attempted && r.attempted.length > 0 ? r.attempted.join(" → ") : "none";
                // Heading reason adds color to the "why" but the authoritative trail is `attempted`.
                // Use full mainContent (not display-truncated) to match field extraction's input —
                // otherwise a heading past the truncation point yields a misleading no_heading hint.
                const headingResult = matchHeadingSectionWithReason(mainContent, r.field);
                if (headingResult.reason === "no_heading_match")
                    hasNoHeadingMatchField = true;
                lines.push(`- ${r.field}: null — attempted: ${attemptedList}`);
                if (r.agent_instruction)
                    lines.push(`  agent_instruction: ${r.agent_instruction}`);
            }
        }
    }
    lines.push(``);
    lines.push(`## Agent Memory`);
    lines.push(`remember: ${title} at ${params.url} — ${rememberArchive}${displayQualityLabel} quality, ${contentLen} chars`);
    lines.push(``, `---`, `## Agent Hints`);
    if (redditUrl) {
        lines.push(`- Reddit URL rewritten to old.reddit.com (static HTML) — new reddit.com blocks all scrapers.`);
    }
    // NOV-GB1: surface GitBook .md fallback in markdown output hints
    if (gitbookMdContent !== null) {
        lines.push(`- [GITBOOK] Content retrieved via GitBook .md fallback — static HTML was JS-only; raw markdown endpoint returned full content.`);
    }
    if (waybackFallback) {
        lines.push(`- [WAYBACK] Content retrieved from Wayback Machine (archive.org) — the live page returned empty/blocked content. Data may be outdated.`);
    }
    // Warn when content is sourced from a known third-party aggregator
    try {
        const extractedHost = new URL(params.url).hostname.replace(/^www\./, "");
        if (extractedHost === "trends24.in") {
            lines.push(`- [THIRD-PARTY DATA] trends24.in is an independent aggregator, not an official X/Twitter source. Data may lag by minutes and coverage is limited to trending topics only.`);
        }
    }
    catch { /* ignore */ }
    if (autoEscalated) {
        lines.push(`- Auto-escalated to render mode (static quality score was < 40). Content above was fetched with JS rendering enabled.`);
    }
    // INC-199: Surface escalation failure in markdown output
    if (escalationFailed) {
        lines.push(`- [ESCALATION FAILED] Auto-escalation attempted (render${isBrowserConfigured() ? "+browser" : ""}) but quality remained low (${quality.score}/100).${escalationError ? ` Render error: ${escalationError}` : ""}`);
        // F14 invariant: the render tier was just tried on this URL — say so explicitly so
        // no other hint's render suggestion is followed.
        lines.push(`- Do NOT re-attempt render="render" — the auto-escalation already sent it and it did not produce usable content.`);
        if (!isBrowserConfigured()) {
            lines.push(`- Set NOVADA_BROWSER_WS to enable Browser API as final fallback for JS-heavy pages.`);
        }
    }
    if (hasNoHeadingMatchField) {
        lines.push(`- Some fields were not found via heading-match. For list or aggregated pages (bestseller lists, search results, news feeds), data is embedded as inline list items — parse the body markdown directly. Field extraction works best on single-entity pages (product detail pages, GitHub repos, articles).`);
    }
    if (pdfPages !== null) {
        lines.push(`- PDF extracted automatically: ${pdfPages} page(s). pdf_pages:${pdfPages} in metadata above.`);
        lines.push(`- PDF URLs are extracted automatically — use novada_extract the same way as HTML.`);
        lines.push(`- For large PDFs (>10MB), try a more specific page URL.`);
    }
    if (usedMode === "browser") {
        lines.push(`- Content fetched via Browser API (CDP). Cost: ~$3/GB — use only when static/render modes fail.`);
    }
    if (stillJsHeavy) {
        if (isRenderFailed()) {
            // Render was already attempted and failed — do NOT suggest retrying with render='render'
            lines.push(`- [WARNING] Page is JavaScript-rendered. Web Unblocker was attempted but failed.`);
            if (renderError)
                lines.push(`- Render error: ${renderError}`);
            lines.push(`- Do NOT retry with render="render" — it was already tried and failed.`);
            if (isBrowserConfigured()) {
                lines.push(`- Try render="browser" to use the Browser API instead. Note: Browser API costs ~$3/GB.`);
            }
            else {
                lines.push(`- To enable browser-level rendering: set NOVADA_BROWSER_WS env var (get credentials at https://dashboard.novada.com/overview/browser/), then retry with render="browser".`);
                lines.push(`- Also verify NOVADA_WEB_UNBLOCKER_KEY is set correctly.`);
                lines.push(`- Note: Browser API costs ~$3/GB — use sparingly.`);
            }
        }
        else if (usedMode === "static") {
            lines.push(`- [WARNING] Page appears JavaScript-rendered. Content above may be incomplete.`);
            lines.push(`- Retry with render="render" to use Novada Web Unblocker (JS rendering).`);
            if (!isBrowserConfigured()) {
                lines.push(`- For full browser rendering (costs ~$3/GB), set NOVADA_BROWSER_WS env var.`);
            }
        }
    }
    // P2-3: Cross-tool intelligence — suggest better tools when extraction quality is poor.
    // FIX-3: getScrapeHint is fail-closed — a catalog-absent domain/op (or backend_broken
    // op) returns null and no hint is emitted, instead of the old fail-open check.
    if (!contentOk && baseDomain) {
        const scrapeHint = getScrapeHint(baseDomain);
        if (scrapeHint) {
            lines.push(`- For structured ${baseDomain} data, try: ${scrapeHint}`);
        }
        // NOV-565: never show a bot-protection hint when the page already has full content.
        if (!quality.content_present && (isRenderFailed() || (stillJsHeavy && !contentOk))) {
            lines.push(`- Page is bot-protected. Try: render="browser" with NOVADA_BROWSER_WS, or format="html" for raw HTML with anti-bot bypass.`);
        }
    }
    // R4: only suggest a render retry when content is genuinely ABSENT, not merely
    // short. A complete-but-brief page (example.com) must not trigger a slow render retry.
    // F14 invariant: and never when the render escalation was already attempted on this
    // URL (failed or added nothing) — recommending the mode that just ran is circular.
    if (!contentPresentDisplay && usedMode === "static" && renderMode === "auto" && !escalationFailed) {
        lines.push(`- No usable content on static mode — try render="render" for JS-heavy or anti-bot protected pages.`);
    }
    // I46 (#46): completeness disclosures (hydration gap / collapsed sections).
    for (const hint of buildCompletenessHints(collapsedSections, completenessNote, completenessFailed)) {
        lines.push(`- ${hint}`);
    }
    if (isTruncated) {
        lines.push(`- Content was truncated at ${maxChars} chars (full: ${totalChars}). Pass max_chars=${Math.min(maxChars * 2, 100000)} to get more, or use novada_map to find specific subpages.`);
    }
    try {
        lines.push(`- To discover more pages: novada_map with url="${new URL(params.url).origin}"`);
    }
    catch { /* ignore */ }
    if (params.query) {
        lines.push(`- Query context: "${params.query}". Focus analysis on this topic.`);
    }
    // NOV-672: Context-aware agent_instruction — derive the next action from this call's
    // actual context rather than emitting a generic tool menu.
    const agentInstruction = withCompletenessNote(completenessNote, buildContextualAgentInstruction({
        contentOk,
        qualityScore: quality.score,
        contentPresent: contentPresentDisplay,
        shortButComplete: isShortButComplete,
        usedMode,
        renderMode,
        fieldResults,
        contentTruncated,
        maxChars,
        totalChars,
        mainContent,
        params,
        escalationAttempted,
        escalationFailed,
        escalationError,
        browserConfigured: isBrowserConfigured(),
        escalationSkippedInstruction: escalationSkipInstruction,
        archiveInstruction,
    }));
    lines.push(``);
    lines.push(`## Agent Action`);
    // PARAM-HONESTY: appended only when country was supplied AND genuinely not applied
    // (see countryNotApplied above) — never fires when country was honored via render/js.
    // F14 invariant: when the render escalation just failed here, do not append a
    // "retry with render" recommendation — point at the failure instead.
    const countryInstruction = countryNotApplied
        ? ` country="${params.country}" was accepted but NOT applied (resolved mode: "${usedMode}") — do not rely on it for geo-restricted content.${escalationFetchFailed ? ` A render fetch just failed on this URL (see escalation_failed above) — resolve that before retrying with country.` : ` Retry with render="render" (or render="js") and country="${params.country}" to have it actually honored; the default auto/static path drops it.`}`
        : "";
    // I46 3d: agents act on this line — a failed completeness check must be visible here too.
    const checkFailedInstruction = completenessFailed
        ? ` | completeness_check:failed — gap detection did not run; treat missing values as unknown`
        : "";
    lines.push(`agent_instruction: ${agentInstruction}${checkFailedInstruction}${countryInstruction}`);
    const mdOutput = lines.join("\n");
    // Wire output save — best-effort, never breaks the tool.
    // Prepend the file path to the HEADER so agents that truncate long responses still see it.
    let savePrefix = "";
    try {
        const domain = new URL(params.url).hostname.replace("www.", "");
        const outputResult = await saveOutput({
            tool: "extract",
            hint: domain,
            format: "md",
            data: mdOutput,
            project: params.project,
        });
        // #22: drop the stray leading folder emoji; match the batch path's `path: ` prefix.
        // FIX-1: Redact absolute path before surfacing to agent.
        // R1: only emit the `path:` header when a file was ACTUALLY written. On hosted
        // (Vercel) saveOutput returns an empty filePath — a dangling `path: ` label was
        // the first thing every response opened with. No file → no prefix.
        if (outputResult.filePath) {
            savePrefix = `path: ${redactSecrets(outputResult.filePath)}\n\n`;
        }
    }
    catch { /* best-effort */ }
    const finalOutput = savePrefix + mdOutput;
    // Issue #42: a result that skipped an escalation is incomplete by definition — never cache it.
    // 0.9.57: and only a content_ok:true live result is stored (storeInCache).
    if (!escalationSkip && storeInCache)
        setCached(cacheKeyInput, finalOutput);
    return finalOutput;
}
/**
 * #1 (2026-11-19): headroom subtracted from TIMEOUTS.TOTAL_REQUEST_CEILING for
 * the INTERNAL abort timer only — the stated "50s ceiling" in the error message
 * and every ladder tier-budget calculation (extractSingleInner) still use the
 * full, unchanged TOTAL_REQUEST_CEILING. Live evidence (release-0.9.51
 * consistency report, zeit.de/apnews.com) measured 50.78s/50.91s wall-clock —
 * ~0.8-0.9s OVER the advertised 50s — because the abort fired at exactly 50s
 * with zero room left for toolFailure() formatting + the hosted server's own
 * response transport. Firing the internal timer 1s early leaves that headroom
 * so the caller-visible latency stays at or under the advertised ceiling.
 */
const CEILING_ABORT_HEADROOM_MS = 1_000;
/**
 * Per-URL entry point with a hard total-request ceiling (TIMEOUTS.TOTAL_REQUEST_CEILING).
 * Uses Promise.race to guarantee no single URL blocks for more than 45s regardless of
 * how many auto-escalation steps (static → render → browser) are attempted.
 * The ceiling is per-URL so batch requests each get their own independent timer.
 */
async function extractSingle(params, apiKey, runOpts) {
    // Runtime SSRF guard for SDK direct callers (MCP path already has Zod validation)
    const blocked = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/i;
    if (blocked.test(params.url)) {
        throw new Error('Blocked: private/internal URLs are not allowed. agent_instruction: Use a public URL.');
    }
    // #1 (2026-11-19): one shared tier-attempt log for this request, passed into
    // extractSingleInner's ladder loop below. It is the SAME array the "All N
    // tiers failed" throw already builds from — not a second recording
    // mechanism — so the ceiling-abort catch block (which can't wait for
    // extractSingleInner to return once the race is lost) can still report
    // whichever tiers DID finish before the ceiling fired.
    const tierAttemptLog = [];
    let ceilingTimer = null;
    const ceiling = new Promise((_, reject) => {
        ceilingTimer = setTimeout(() => reject(new Error(`TOTAL_REQUEST_CEILING: extractSingle for ${params.url} exceeded ${TIMEOUTS.TOTAL_REQUEST_CEILING}ms`)), TIMEOUTS.TOTAL_REQUEST_CEILING - CEILING_ABORT_HEADROOM_MS);
    });
    try {
        const result = await Promise.race([
            extractSingleInner(params, apiKey, tierAttemptLog, runOpts),
            ceiling,
        ]);
        return result;
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith("TOTAL_REQUEST_CEILING:")) {
            // Return a structured error string in the same format as other extraction errors
            // so callers (batch mode, novadaExtract) get usable output rather than a thrown exception.
            const ceiling_s = TIMEOUTS.TOTAL_REQUEST_CEILING / 1000;
            // #1 (2026-11-19): same "${tier}: ${cause} (${ms}ms)" join the "All N
            // tiers failed" throw in extractSingleInner uses — read from the SHARED
            // log (see TierAttemptLog doc comment), not re-derived or re-recorded.
            // Empty only when the ceiling fired before even the FIRST tier finished
            // (said explicitly, rather than silently omitting the line).
            const tiersLine = tierAttemptLog.length > 0
                ? `Tiers attempted before abort: ${tierAttemptLog.join("; ")}`
                : `Tiers attempted before abort: none completed — the ceiling fired mid-way through the first tier.`;
            // Issue #42: the error line itself stays byte-identical (telemetry groups on it);
            // only the instruction differs for a no-escalation batch (see buildCeilingInstruction).
            const noEscalationBatch = runOpts?.autoEscalate === false && (params.render ?? "auto") === "auto";
            // Round 7 (review HIGH): tagged "ceiling_timeout" so a telemetry/outcome
            // consumer (hosted-server/vercel/api/mcp.ts) reads getToolFailureReason()
            // instead of re-deriving "was this a timeout?" from the "## Extraction
            // Error" heading text — the stale text check there was permanently false
            // once toolFailure() started prepending the marker ahead of it.
            return toolFailure([
                `## Extraction Error`,
                `url: ${params.url}`,
                `error: Request exceeded the ${ceiling_s}s total ceiling and was aborted.`,
                tiersLine,
                ``,
                `## Agent Action`,
                `agent_instruction: ${buildCeilingInstruction(params.url, noEscalationBatch)}`,
            ].join("\n"), "ceiling_timeout");
        }
        // 0.9.57 (P1-C review A4): the render tier hit a hard-block page — the same "blocked" failure
        // (status:blocked, observed vendor) as the static and browser tiers, not a generic error.
        const blockErr = blockPageErrorOf(err);
        if (blockErr) {
            // 0.9.58: as in extractSingleInner's blockPageFailure — no skipped tier switch is offered.
            if (blockPageSkipsTierRetry(blockErr.blockPage) && runOpts)
                runOpts.outcome.escalationSkipped = null;
            let host = "";
            try {
                host = new URL(params.url).hostname.replace(/^www\./, "");
            }
            catch { /* keep "" */ }
            return buildBlockPageFailure(params.url, blockErr.blockPage, "render", {
                renderTried: true,
                browserTried: blockErr.browserTried,
                browserConfigured: isBrowserConfigured(),
                scrapeHint: host ? getScrapeHint(host) : null,
            });
        }
        throw err;
    }
    finally {
        if (ceilingTimer !== null)
            clearTimeout(ceilingTimer);
    }
}
function formatJsonExtract(url, mode, jsonStr, maxChars, outputFormat) {
    const limit = maxChars ?? MAX_CHARS_DEFAULT;
    const isTruncated = jsonStr.length > limit;
    const truncatedStr = isTruncated ? jsonStr.slice(0, limit) : jsonStr;
    let origin = url;
    try {
        origin = new URL(url).origin;
    }
    catch { /* ignore */ }
    // M1: when the caller asked for format="json", return a bare, parseable JSON
    // envelope — NOT a ```json markdown fence. Fencing broke JSON.parse on the
    // caller side (same class as the search F16 bug). The fetched body is embedded
    // as parsed JSON when it's valid, else as a raw string so nothing is lost.
    //
    // G-2: `content` is only wrapUntrusted-wrapped in the RAW-STRING branch (below).
    // When jsonStr parses as valid JSON, `content` becomes the parsed structured
    // object — wrapping would force it back into a string and defeat M1's whole
    // point (a parseable, structured `content` field). Structured JSON data is a
    // lower-risk shape than free-form prose for the prompt-injection this wrapper
    // targets; the raw/unparseable/truncated fallback (the shape closest to
    // arbitrary fetched text) is what gets marked untrusted.
    if (outputFormat === "json") {
        let content = wrapUntrusted(truncatedStr, url);
        if (!isTruncated) {
            try {
                content = JSON.parse(jsonStr);
            }
            catch { /* keep the wrapUntrusted-wrapped raw string above */ }
        }
        return JSON.stringify({
            url,
            mode,
            source: "live",
            content_type: "application/json",
            content,
            content_truncated: isTruncated,
            agent_instruction: `This URL returned JSON, not HTML. 'content' holds the ${isTruncated ? "truncated raw JSON string" : "parsed JSON body"}. To discover more pages call novada_map with url="${origin}".`,
        }, null, 2);
    }
    const truncated = isTruncated ? truncatedStr + "\n\n[truncated]" : truncatedStr;
    return [
        `## Extracted Content`,
        `url: ${url}`,
        `mode: ${mode}`,
        `format: json (raw)`,
        ``,
        `---`,
        ``,
        "```json",
        wrapUntrusted(truncated, url),
        "```",
        ``,
        `---`,
        `## Agent Hints`,
        `- This URL returned JSON, not HTML. Showing raw JSON content.`,
        `- To discover more pages: novada_map with url="${origin}"`,
    ].join("\n");
}
//# sourceMappingURL=extract.js.map