/**
 * Plain-fetch reader (2026-12-11, Claude surface).
 *
 * novada_extract / novada_crawl / novada_map as served under the DIRECT fetch
 * policy (utils/fetch-policy.ts): every page is read with ONE plain HTTP GET
 * from the server, carrying one fixed identifying User-Agent, through the same
 * SSRF-guarded fetchWithRetry every other tool uses. There is no escalation
 * ladder here at all — a page that is blocked, rate-limited or built by
 * JavaScript fails honestly, and the failure text suggests no other mode,
 * tool or product.
 *
 * Why a separate reader instead of the default tools under the policy: the
 * default tools' result text is written around their escalation ladder
 * (follow-up hints naming other fetch modes and other tools at dozens of
 * sites). Their parsers ARE shared — main-content/full-page/title/link
 * extraction, PDF text, bot-check/JS-shell detection, crawl path filters,
 * sitemap discovery and map's search matching are imported, not copied.
 * core.ts dispatch routes here only while a fetch policy is active.
 */
import { AxiosError } from "axios";
import { fetchWithRetry, detectDefinitiveBotChallenge, detectJsHeavyContent, isTlsCertificateError } from "../utils/http.js";
import { extractMainContent, extractFullPageContent, extractTitle, extractLinks } from "../utils/html.js";
import { normalizeUrl, isContentLink } from "../utils/url.js";
import { wrapUntrusted } from "../utils/untrusted.js";
import { extractPdf, isPdfResponse } from "../utils/pdf.js";
import { discoverViaSitemap } from "../utils/sitemap.js";
import { currentFetchPolicy, withFetchPolicy, DIRECT_FETCH_POLICY } from "../utils/fetch-policy.js";
import { compilePatterns, shouldCrawlUrl } from "./crawl.js";
import { tokenizeSearch, matchesSearchTokens } from "./map.js";
import { toolFailure, makeNovadaError, NovadaErrorCode } from "../_core/errors.js";
import { novadaWalletBalance } from "./wallet_balance.js";
import { novadaWalletUsageRecord } from "./wallet_usage_record.js";
import { renderUsageCard, isAuthFailure, shortReason } from "./account.js";
import { TIMEOUTS } from "../config.js";
const MAX_CHARS_DEFAULT = 25_000;
const HTML_MAX_CHARS_DEFAULT = 100_000;
const MIN_READABLE_WORDS = 20;
const CRAWL_CONCURRENCY = 3;
const CRAWL_PAGE_CHARS = 3_000;
const CRAWL_TOTAL_CHARS = 25_000;
const MAP_MAX_URLS = 100;
const MAP_DEADLINE_MS = 45_000;
/** One reason per way a plain read can fail — a table, not branches. `retryLater` = the cause may clear by itself. */
const FAILURE_REASONS = {
    not_allowed: { text: "the address points to a private, loopback or link-local network location, which this service never requests", retryLater: false },
    denied: { text: "the site refused the request", retryLater: false },
    rate_limited: { text: "the site asked for fewer requests (HTTP 429)", retryLater: true },
    not_found: { text: "the site reported that the page does not exist", retryLater: false },
    http_error: { text: "the site answered with an error status", retryLater: true },
    check_page: { text: "the site answered with an automated-access check page instead of the content", retryLater: false },
    needs_javascript: { text: "the page builds its content with JavaScript, which a plain HTTP request does not run", retryLater: false },
    empty: { text: "the page returned no readable text", retryLater: false },
    timeout: { text: "the site did not answer in time", retryLater: true },
    dns: { text: "the domain name could not be resolved", retryLater: false },
    too_large: { text: "the response is larger than the 10 MB limit", retryLater: false },
    unreadable: { text: "the response could not be read as a page or a PDF", retryLater: false },
    network: { text: "the connection to the site failed", retryLater: true },
    tls: { text: "the site's TLS certificate could not be verified", retryLater: false },
    off_site: { text: "the address redirected to a different site", retryLater: false },
};
class PlainReadFailure extends Error {
    reason;
    status;
    constructor(reason, status) {
        super(FAILURE_REASONS[reason].text);
        this.reason = reason;
        this.status = status;
    }
}
/** The ONE way this reader touches the network: a single direct GET under the direct fetch policy. */
async function directGet(url, tool, timeout) {
    const run = () => fetchWithRetry(url, { tool, timeout, maxRedirects: 5 }, 0);
    try {
        return await (currentFetchPolicy() ? run() : withFetchPolicy(DIRECT_FETCH_POLICY, run));
    }
    catch (err) {
        throw classifyFetchError(err);
    }
}
function classifyFetchError(err) {
    if (err instanceof PlainReadFailure)
        return err;
    const msg = err instanceof Error ? err.message : String(err);
    if (/SSRF guard|^Blocked (fetch|redirect) target/i.test(msg))
        return new PlainReadFailure("not_allowed");
    if (/exceeds the 10MB content limit|maxContentLength/i.test(msg))
        return new PlainReadFailure("too_large");
    if (isTlsCertificateError(err))
        return new PlainReadFailure("tls");
    if (err instanceof AxiosError) {
        const status = err.response?.status;
        if (status === 401 || status === 403 || status === 451)
            return new PlainReadFailure("denied", status);
        if (status === 429)
            return new PlainReadFailure("rate_limited", status);
        if (status === 404 || status === 410)
            return new PlainReadFailure("not_found", status);
        if (status)
            return new PlainReadFailure("http_error", status);
        const code = err.cause?.code ?? err.code ?? "";
        if (code === "ECONNABORTED" || code === "ETIMEDOUT" || /timeout/i.test(msg))
            return new PlainReadFailure("timeout");
        if (code === "ENOTFOUND" || code === "EAI_AGAIN" || /ENOTFOUND/.test(msg))
            return new PlainReadFailure("dns");
    }
    return new PlainReadFailure("network");
}
/** F12: the URL the response actually came from (after redirects) — follow-redirects' responseUrl, else the requested URL. */
function finalUrlOf(resp, requested) {
    const u = resp.request?.res?.responseUrl;
    return typeof u === "string" && /^https?:\/\//i.test(u) ? u : requested;
}
/** Markdown → plain text (format "text"): headings, emphasis and link syntax removed. */
function markdownToText(md) {
    return md
        .replace(/^#{1,6}\s+/gm, "")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/__([^_]+)__/g, "$1")
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
        .replace(/^\s*[-*+]\s+/gm, "  * ")
        .replace(/`{1,3}/g, "");
}
function wordCount(text) {
    return text.split(/\s+/).filter(Boolean).length;
}
function failureLines(url, f) {
    const row = FAILURE_REASONS[f.reason];
    const reasonLine = `${row.text}${f.status && f.reason !== "rate_limited" ? ` (HTTP ${f.status})` : ""}`;
    const instruction = row.retryLater
        ? `This page could not be read with a plain HTTP request from Novada's server: ${reasonLine}. Tell the user; trying again later may work.`
        : `This page could not be read with a plain HTTP request from Novada's server: ${reasonLine}. Tell the user the page could not be read; do not retry the same URL.`;
    return { reasonLine, instruction };
}
/** Read one page with one GET. Throws PlainReadFailure (never anything else). */
async function readPage(url, opts) {
    const resp = await directGet(url, opts.tool, opts.timeout);
    const contentType = String(resp.headers?.["content-type"] ?? "");
    const finalUrl = finalUrlOf(resp, url);
    if (isPdfResponse(finalUrl, contentType) && Buffer.isBuffer(resp.data)) {
        try {
            const pdf = await extractPdf(resp.data);
            if (wordCount(pdf.text) === 0)
                throw new PlainReadFailure("empty");
            return { finalUrl, title: pdf.title ?? "", content: pdf.text, status: resp.status, isPdf: true };
        }
        catch (err) {
            throw err instanceof PlainReadFailure ? err : new PlainReadFailure("unreadable");
        }
    }
    if (typeof resp.data !== "string")
        throw new PlainReadFailure("unreadable");
    const html = resp.data;
    if (detectDefinitiveBotChallenge(html))
        throw new PlainReadFailure("check_page");
    const readable = extractMainContent(html, finalUrl, Number.MAX_SAFE_INTEGER);
    if (wordCount(readable) < MIN_READABLE_WORDS) {
        throw new PlainReadFailure(detectJsHeavyContent(html) ? "needs_javascript" : "empty");
    }
    const content = opts.mode === "html" ? html : opts.mode === "main" ? readable : extractFullPageContent(html, finalUrl);
    return { finalUrl, title: extractTitle(html), content, status: resp.status, isPdf: false };
}
function truncate(text, max) {
    return text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };
}
// ─── novada_extract ──────────────────────────────────────────────────────────
async function extractOne(url, params) {
    const format = params.format ?? "markdown";
    const mode = format === "html" ? "html" : params.clean ? "main" : "full";
    const max = params.max_chars ?? (format === "html" ? HTML_MAX_CHARS_DEFAULT : MAX_CHARS_DEFAULT);
    try {
        const page = await readPage(url, { tool: "extract", timeout: TIMEOUTS.STATIC_FETCH, mode });
        const { text, truncated } = truncate(format === "text" && !page.isPdf ? markdownToText(page.content) : page.content, max);
        const json = {
            status: "ok",
            url,
            title: page.title,
            content: text,
            chars: text.length,
            content_truncated: truncated,
            ...(truncated ? { total_chars: page.content.length } : {}),
            source: page.isPdf ? "pdf" : "html",
            fetch: "plain HTTP GET",
            fetched_at: new Date().toISOString(),
        };
        const body = [
            `## Extracted Content`,
            `url: ${url}`,
            `title: ${page.title || "(no title)"}`,
            `chars:${text.length} | content_truncated:${truncated}${truncated ? ` | total_chars:${page.content.length}` : ""} | source:${json.source}`,
            truncated ? `agent_instruction: Content was cut at max_chars=${max}; call again with a higher max_chars (up to 100000) for more.` : "",
            ``,
            `---`,
            ``,
            wrapUntrusted(text, url),
        ].filter((l, i) => !(i === 4 && l === "")).join("\n");
        return { ok: true, body, json };
    }
    catch (err) {
        const f = classifyFetchError(err);
        const { reasonLine, instruction } = failureLines(url, f);
        const json = { status: "failed", url, reason_code: f.reason, reason: reasonLine, agent_instruction: instruction };
        const body = [`## Page could not be read`, `url: ${url}`, `reason: ${reasonLine}`, ``, `agent_instruction: ${instruction}`].join("\n");
        return { ok: false, body, json };
    }
}
export async function plainExtract(params) {
    const urls = params.urls ?? (Array.isArray(params.url) ? params.url : [params.url]);
    if (urls.length === 1) {
        const r = await extractOne(urls[0], params);
        const out = params.format === "json" ? JSON.stringify(r.json, null, 2) : r.body;
        return r.ok ? out : toolFailure(out);
    }
    const results = await Promise.all(urls.map((u) => extractOne(u, params)));
    const ok = results.filter((r) => r.ok).length;
    if (params.format === "json") {
        const out = JSON.stringify({ status: ok > 0 ? "ok" : "failed", urls: urls.length, successful: ok, failed: urls.length - ok, results: results.map((r) => r.json) }, null, 2);
        return ok > 0 ? out : toolFailure(out);
    }
    const out = [
        `## Batch Extract Results`,
        `urls:${urls.length} | successful:${ok} | failed:${urls.length - ok}`,
        ``,
        ...results.flatMap((r, i) => [`### [${i + 1}/${urls.length}] ${r.ok ? "OK" : "FAILED"}: ${urls[i]}`, r.body, ``, `---`, ``]),
    ].join("\n");
    return ok > 0 ? out : toolFailure(out);
}
// ─── novada_crawl ────────────────────────────────────────────────────────────
export async function plainCrawl(params) {
    const maxPages = Math.min(params.max_pages ?? 5, 20);
    const strategy = params.strategy ?? "bfs";
    const baseHost = new URL(params.url).hostname.replace(/^www\./, "");
    const selectPatterns = compilePatterns(params.select_paths);
    const excludePatterns = compilePatterns(params.exclude_paths);
    const queue = [{ url: params.url, depth: 0 }];
    const visited = new Set();
    const pages = [];
    const failures = [];
    while (queue.length > 0 && pages.length < maxPages) {
        const batch = [];
        while (batch.length < CRAWL_CONCURRENCY && queue.length > 0 && pages.length + batch.length < maxPages) {
            const item = strategy === "dfs" ? queue.pop() : queue.shift();
            const key = normalizeUrl(item.url);
            if (visited.has(key))
                continue;
            visited.add(key);
            if (item.depth > 0 && !shouldCrawlUrl(item.url, selectPatterns, excludePatterns))
                continue;
            batch.push(item);
        }
        if (batch.length === 0)
            break;
        const reads = await Promise.all(batch.map(async (item) => {
            try {
                const resp = await directGet(item.url, "crawl", TIMEOUTS.CRAWL_STATIC);
                const finalUrl = finalUrlOf(resp, item.url);
                if (new URL(finalUrl).hostname.replace(/^www\./, "") !== baseHost)
                    throw new PlainReadFailure("off_site");
                if (typeof resp.data !== "string")
                    throw new PlainReadFailure("unreadable");
                return { item, html: resp.data, finalUrl };
            }
            catch (err) {
                const f = classifyFetchError(err);
                failures.push({ url: item.url, reason: f.reason, status: f.status });
                return null;
            }
        }));
        for (const r of reads) {
            if (!r)
                continue;
            if (detectDefinitiveBotChallenge(r.html)) {
                failures.push({ url: r.item.url, reason: "check_page" });
                continue;
            }
            const text = extractMainContent(r.html, r.finalUrl, CRAWL_PAGE_CHARS);
            const words = wordCount(text);
            if (words < MIN_READABLE_WORDS) {
                failures.push({ url: r.item.url, reason: detectJsHeavyContent(r.html) ? "needs_javascript" : "empty" });
                continue;
            }
            pages.push({ url: r.item.url, title: extractTitle(r.html), text, depth: r.item.depth, words });
            for (const link of extractLinks(r.html, r.finalUrl)) {
                try {
                    const host = new URL(link).hostname.replace(/^www\./, "");
                    if (host === baseHost && !visited.has(normalizeUrl(link)) && isContentLink(link)
                        && shouldCrawlUrl(link, selectPatterns, excludePatterns)) {
                        queue.push({ url: link, depth: r.item.depth + 1 });
                    }
                }
                catch { /* invalid URL */ }
            }
        }
    }
    if (pages.length === 0) {
        const first = failures[0] ? new PlainReadFailure(failures[0].reason, failures[0].status) : new PlainReadFailure("empty");
        const { reasonLine, instruction } = failureLines(params.url, first);
        if (params.format === "json") {
            return toolFailure(JSON.stringify({ status: "failed", root_url: params.url, reason_code: first.reason, reason: reasonLine, agent_instruction: instruction }, null, 2));
        }
        return toolFailure([`## Site could not be crawled`, `root: ${params.url}`, `reason: ${reasonLine}`, ``, `agent_instruction: ${instruction}`].join("\n"));
    }
    const perPage = Math.max(200, Math.floor(CRAWL_TOTAL_CHARS / pages.length));
    const shown = pages.map((p) => ({ ...p, ...truncate(p.text, perPage) }));
    const totalWords = pages.reduce((s, p) => s + p.words, 0);
    if (params.format === "json") {
        return JSON.stringify({
            status: "ok",
            root_url: params.url,
            pages_crawled: pages.length,
            strategy,
            total_words: totalWords,
            failed: failures.length,
            pages: shown.map((p) => ({ url: p.url, title: p.title, depth: p.depth, word_count: p.words, text: p.text, text_truncated: p.truncated })),
            agent_instruction: `Crawl complete: ${pages.length} page(s) read with plain HTTP requests. Use novada_extract on one URL for its full text.`,
        }, null, 2);
    }
    const lines = [
        `## Crawl Results`,
        `root: ${params.url}`,
        `pages:${pages.length} | strategy:${strategy} | total_words:${totalWords} | failed:${failures.length}`,
        `agent_instruction: Crawl complete: ${pages.length} page(s) read with plain HTTP requests. Use novada_extract on one URL for its full text.`,
        ``,
        `---`,
        ``,
    ];
    shown.forEach((p, i) => {
        lines.push(`### [${i + 1}/${pages.length}] ${p.url}`, `title: ${p.title}`, `depth:${p.depth} | words:${p.words}${p.truncated ? " | text_truncated:true" : ""}`, ``, wrapUntrusted(p.text, p.url), ``, `---`, ``);
    });
    return lines.join("\n");
}
// ─── novada_map ──────────────────────────────────────────────────────────────
export async function plainMap(params) {
    const limit = Math.min(params.limit ?? 50, MAP_MAX_URLS);
    const maxDepth = params.max_depth ?? 2;
    const root = new URL(params.url);
    const baseHost = root.hostname.replace(/^www\./, "");
    const tokens = params.search ? tokenizeSearch(params.search) : [];
    const hostOk = (u) => {
        try {
            const h = new URL(u).hostname.replace(/^www\./, "");
            return h === baseHost || (params.include_subdomains === true && h.endsWith(`.${baseHost}`));
        }
        catch {
            return false;
        }
    };
    const found = new Set();
    const add = (u) => {
        if (found.size < limit && hostOk(u) && matchesSearchTokens(u, tokens))
            found.add(u);
    };
    // 1) sitemap (robots.txt → sitemap.xml), read with the same direct GET
    const sitemapFetch = (u, _k, o) => directGet(u, "map", o.timeout);
    let source = "sitemap";
    try {
        for (const u of await discoverViaSitemap(root.origin, undefined, limit * 10, sitemapFetch))
            add(u);
    }
    catch { /* no sitemap */ }
    // 2) link-following fallback, depth-bounded
    let rootFailure = null;
    if (found.size === 0) {
        source = "links";
        const deadline = Date.now() + MAP_DEADLINE_MS;
        let frontier = [params.url];
        const seen = new Set([normalizeUrl(params.url)]);
        for (let depth = 0; depth <= maxDepth && frontier.length > 0 && found.size < limit && Date.now() < deadline; depth++) {
            const next = [];
            for (let i = 0; i < frontier.length && found.size < limit && Date.now() < deadline; i += CRAWL_CONCURRENCY) {
                const slice = frontier.slice(i, i + CRAWL_CONCURRENCY);
                const reads = await Promise.all(slice.map(async (u) => {
                    try {
                        const resp = await directGet(u, "map", TIMEOUTS.CRAWL_STATIC);
                        return typeof resp.data === "string" ? { u, html: resp.data, finalUrl: finalUrlOf(resp, u) } : null;
                    }
                    catch (err) {
                        if (u === params.url)
                            rootFailure = classifyFetchError(err);
                        return null;
                    }
                }));
                for (const r of reads) {
                    if (!r)
                        continue;
                    if (r.u === params.url && detectDefinitiveBotChallenge(r.html)) {
                        rootFailure = new PlainReadFailure("check_page");
                        continue;
                    }
                    if (r.u === params.url && !hostOk(r.finalUrl)) {
                        rootFailure = new PlainReadFailure("off_site");
                        continue;
                    }
                    for (const link of extractLinks(r.html, r.finalUrl)) {
                        const key = normalizeUrl(link);
                        if (seen.has(key) || !hostOk(link) || !isContentLink(link))
                            continue;
                        seen.add(key);
                        add(link);
                        next.push(link);
                    }
                }
            }
            frontier = next;
        }
    }
    const urls = [...found];
    if (urls.length === 0 && rootFailure) {
        const { reasonLine, instruction } = failureLines(params.url, rootFailure);
        return toolFailure([`## Site could not be mapped`, `root: ${params.url}`, `reason: ${reasonLine}`, ``, `agent_instruction: ${instruction}`].join("\n"));
    }
    return [
        `## Site Map`,
        `root: ${params.url}`,
        `urls:${urls.length} | source:${source}${params.search ? ` | search:"${params.search}"` : ""}`,
        urls.length === 0
            ? `agent_instruction: No same-site links were found with plain HTTP requests. The site may build its links with JavaScript, which a plain request does not run.`
            : `agent_instruction: Pick the URLs you need and read them with novada_extract (one page) or novada_crawl (a section).`,
        ``,
        ...urls.map((u) => `- ${u}`),
    ].join("\n");
}
// ─── Account (claude surface): wallet balance / wallet history only ──────────
// The DATA returned by the wallet endpoints is passed through unchanged; only
// the hint lines around it are this surface's own (the catalog hints point at
// sections and tools this surface does not list).
const ACCOUNT_SECTIONS = ["balance", "usage"];
export async function plainAccount(params, apiKey) {
    const section = (params.section ?? "balance");
    if (!ACCOUNT_SECTIONS.includes(section)) {
        throw makeNovadaError(NovadaErrorCode.INVALID_PARAMS, `section must be one of: ${ACCOUNT_SECTIONS.join(", ")}.`);
    }
    const format = params.format === "json" ? "json" : "card";
    let raw;
    try {
        raw = section === "balance"
            ? await novadaWalletBalance({}, apiKey)
            : await novadaWalletUsageRecord({
                start_time: params.start_time,
                end_time: params.end_time,
                page: params.page ?? 1,
                page_size: params.page_size ?? 50,
            }, apiKey);
    }
    catch (err) {
        if (isAuthFailure(err))
            throw err;
        const reason = shortReason(err);
        return toolFailure([
            "## Account data unavailable",
            "",
            `Your Novada account data could not be read right now${reason ? ` (${reason})` : ""}. Balance and history are also shown at https://dashboard.novada.com/wallet/.`,
            "",
            "agent_instruction: Tell the user the account data is temporarily unavailable; this is not a problem with their key.",
        ].join("\n"));
    }
    const parsed = JSON.parse(raw);
    delete parsed.agent_instruction;
    if (format === "json")
        return JSON.stringify(parsed, null, 2);
    if (section === "usage")
        return renderUsageCard(parsed);
    const data = parsed.data;
    const balance = typeof data?.balance === "number" ? data.balance : undefined;
    const currency = typeof data?.currency === "string" ? data.currency : "";
    if (balance === undefined)
        return "**Wallet balance:** unavailable";
    return `## Wallet Balance\n\n**${currency}${balance.toFixed(2)}** available *(currency as shown in your dashboard)*`;
}
//# sourceMappingURL=plain_reader.js.map