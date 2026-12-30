import { writeFile } from "fs/promises";
import { fetchViaProxy, fetchWithRender, extractMainContent, extractTitle, extractLinks, normalizeUrl, isContentLink, discoverViaSitemap, resolveSiteCopyDir, safeSiteCopyFilePath, sanitizeSlug, } from "../utils/index.js";
import { detectJsHeavyContent, deriveTitleFromMarkdown, bodyLooksLikeHtml } from "./extract.js";
import { compilePatterns, shouldCrawlUrl } from "./crawl.js";
import { SITE_COPY_HARD_MAX } from "./types.js";
import { TIMEOUTS, RUNTIME } from "../config.js";
import { makeNovadaError, NovadaErrorCode, throwIfOutOfCredits } from "../_core/errors.js";
import { wrapUntrusted } from "../utils/untrusted.js";
const SITE_COPY_CONCURRENCY = 3;
/** Uncapped marker for extractMainContent — returns full clean markdown (no 3000-char crawl cap). */
const NO_CHAR_CAP = Number.MAX_SAFE_INTEGER;
/** Same-host test (optionally allowing subdomains of the base host). */
function isSameHost(url, baseHostname, includeSubdomains) {
    try {
        const h = new URL(url).hostname.replace(/^www\./, "");
        return h === baseHostname || (includeSubdomains && h.endsWith(`.${baseHostname}`));
    }
    catch {
        return false;
    }
}
/**
 * Parse the markdown link list out of an llms.txt / llms-full.txt body.
 * llms.txt is a flat markdown index of `[title](url)` links; we take every
 * absolute (or root-relative, resolved against origin) link.
 */
function parseLlmsTxtLinks(body, origin) {
    const out = [];
    const seen = new Set();
    // [text](url) — url may be absolute or relative
    const re = /\[[^\]]*\]\(\s*([^)\s]+)\s*\)/g;
    let m;
    while ((m = re.exec(body)) !== null) {
        const raw = m[1];
        if (raw.startsWith("#") || raw.startsWith("mailto:"))
            continue;
        let abs;
        try {
            abs = raw.startsWith("http") ? new URL(raw).href : new URL(raw, origin).href;
        }
        catch {
            continue;
        }
        if (!abs.startsWith("http"))
            continue;
        const norm = normalizeUrl(abs);
        if (!seen.has(norm)) {
            seen.add(norm);
            out.push(abs);
        }
    }
    return out;
}
/**
 * Canonical detection FIRST: fetch <origin>/llms.txt then /llms-full.txt and parse
 * the markdown link list as the page set. Returns the discovered method + URLs, or
 * null if neither file exists / yields links.
 */
async function discoverViaLlmsTxt(origin, apiKey) {
    const candidates = [
        { method: "llms.txt", path: "/llms.txt" },
        { method: "llms-full.txt", path: "/llms-full.txt" },
    ];
    for (const { method, path } of candidates) {
        try {
            const resp = await fetchViaProxy(`${origin}${path}`, apiKey, { tool: "site_copy", timeout: TIMEOUTS.SITEMAP });
            if (typeof resp.data !== "string")
                continue;
            const body = resp.data;
            // Guard: an HTML 404 page can be 200 + look like markdown — require it to not be an HTML doc.
            if (/^\s*<(?:!doctype|html)/i.test(body))
                continue;
            const urls = parseLlmsTxtLinks(body, origin);
            if (urls.length > 0)
                return { method, urls };
        }
        catch { /* not available — try next */ }
    }
    return null;
}
/** True when a fetched page's content-type indicates the body is already the final
 *  markdown/text content (never HTML to be Turndown-converted). Mirrors extract.ts's
 *  passthrough gate EXACTLY: text/markdown always qualifies; text/plain qualifies when
 *  it is not actually HTML. The bodyLooksLikeHtml guard (review HIGH 2026-07-22,
 *  TOW2-307) makes an origin that mislabels HTML as text/plain fall through to real
 *  extraction — not get written to disk with raw tags or skip the JS-render escalation.
 *  It deliberately does NOT gate on looksLikeMarkdown: Turndown corrupts ANY plain-text
 *  body (escapes markdown chars, collapses newlines), so even a short/heading-less
 *  text/plain note must pass through verbatim — gating on looksLikeMarkdown here would
 *  reintroduce the TOW2-307 bug for short pages (the divergence a second review caught).
 *  Title derivation downstream stays graceful: deriveTitleFromMarkdown falls back to the
 *  URL when the body has no heading, so a non-markdown text/plain body still gets a title. */
function isMarkdownPassthroughContentType(contentType, body) {
    if (contentType.includes("text/markdown"))
        return true;
    return contentType.includes("text/plain") && !bodyLooksLikeHtml(body);
}
/**
 * Fetch one page, honouring render mode + JS-heavy auto-escalation.
 *
 * TOW2-307 extension: fetchSitePage used to hand back the raw body unconditionally,
 * and the caller ran it through extractMainContent/Turndown (utils/html.ts) no matter
 * what the server actually served. Turndown assumes HTML input — fed a real
 * `text/markdown` (or markdown-shaped `text/plain`) page, its text-node escaping pass
 * escapes markdown-significant characters (`*`, `_`, `[`, `]`, backtick, ...) and its
 * whitespace-collapsing pass flattens every newline in a non-`<pre>` text node, so a
 * `.md` docs page got corrupted before ever reaching disk. This applies the SAME
 * content-type gate extract.ts uses (isMarkdownPassthroughContentType, defined above:
 * text/markdown, or non-HTML text/plain) so a markdown/plain response is flagged and
 * returned verbatim by the caller — never Turndown'd. A markdown/plain body is also never a
 * JS-rendered shell, so the JS-heavy auto-escalation is skipped once that's decided,
 * matching extract.ts's early-return behavior for the same content-type.
 */
async function fetchSitePage(url, apiKey, renderMode, failures) {
    const useRender = renderMode === "render";
    try {
        const resp = useRender
            ? await fetchWithRender(url, apiKey, { tool: "site_copy", timeout: TIMEOUTS.CRAWL_RENDER, maxRedirects: 3 })
            : await fetchViaProxy(url, apiKey, { tool: "site_copy", timeout: TIMEOUTS.CRAWL_STATIC, maxRedirects: 3 });
        let body = typeof resp.data === "string" ? resp.data : null;
        if (body === null)
            return null;
        let contentType = String(resp.headers?.["content-type"] ?? "");
        if (isMarkdownPassthroughContentType(contentType, body)) {
            return { body, isMarkdown: true };
        }
        // auto: escalate to render once if the static HTML looks JS-heavy.
        if (renderMode === "auto" && detectJsHeavyContent(body)) {
            try {
                const r = await fetchWithRender(url, apiKey, { tool: "site_copy", timeout: TIMEOUTS.CRAWL_RENDER, maxRedirects: 3 });
                if (typeof r.data === "string") {
                    body = r.data;
                    contentType = String(r.headers?.["content-type"] ?? "");
                    if (isMarkdownPassthroughContentType(contentType, body)) {
                        return { body, isMarkdown: true };
                    }
                }
            }
            catch { /* keep static body */ }
        }
        return { body, isMarkdown: false };
    }
    catch (err) {
        failures.push(err);
        return null;
    }
}
/**
 * Build the in-scope page set.
 *   1. llms.txt / llms-full.txt (canonical, flat).
 *   2. sitemap.xml (shared discoverViaSitemap).
 *   3. scoped BFS (reuses extractLinks link discovery), drained to completion.
 * Same-host + select/exclude path filters are applied to every candidate.
 */
async function discoverPages(params, apiKey, origin, baseHostname, maxPages, selectPatterns, excludePatterns) {
    const includeSub = params.include_subdomains;
    const inScope = (u) => isSameHost(u, baseHostname, includeSub) && shouldCrawlUrl(u, selectPatterns, excludePatterns);
    const seedDepths = new Map();
    // --- 1. llms.txt canonical detection FIRST ---
    const llms = await discoverViaLlmsTxt(origin, apiKey);
    if (llms) {
        const filtered = llms.urls.filter(inScope).slice(0, maxPages);
        for (const u of filtered)
            seedDepths.set(normalizeUrl(u), 0);
        if (filtered.length > 0)
            return { method: llms.method, urls: filtered, seedDepths };
    }
    // --- 2. sitemap fallback (shared util) ---
    const sitemapUrls = await discoverViaSitemap(origin, apiKey, maxPages);
    if (sitemapUrls.length > 0) {
        const filtered = sitemapUrls.filter(inScope).slice(0, maxPages);
        for (const u of filtered)
            seedDepths.set(normalizeUrl(u), 0);
        if (filtered.length > 0)
            return { method: "sitemap", urls: filtered, seedDepths };
    }
    // --- 3. scoped BFS, drained to completion (or maxPages ceiling) ---
    const discovered = [];
    const discoveredSet = new Set();
    const visited = new Set();
    const queue = [{ url: params.url, depth: 0 }];
    const maxDepth = params.max_depth;
    // Seed the root if it is in scope.
    if (inScope(params.url)) {
        const rootNorm = normalizeUrl(params.url);
        discovered.push(params.url);
        discoveredSet.add(rootNorm);
        seedDepths.set(rootNorm, 0);
    }
    while (queue.length > 0 && discovered.length < maxPages) {
        const batch = [];
        while (batch.length < SITE_COPY_CONCURRENCY && queue.length > 0) {
            const item = queue.shift();
            const norm = normalizeUrl(item.url);
            if (visited.has(norm))
                continue;
            visited.add(norm);
            batch.push(item);
        }
        if (batch.length === 0)
            break;
        const htmls = await Promise.all(batch.map(({ url, depth }) => depth >= maxDepth
            ? Promise.resolve(null)
            : fetchViaProxy(url, apiKey, { tool: "site_copy", timeout: TIMEOUTS.CRAWL_STATIC, maxRedirects: 3 })
                .then(r => (typeof r.data === "string" ? r.data : null))
                .catch(() => null)));
        for (let i = 0; i < htmls.length; i++) {
            const html = htmls[i];
            if (!html)
                continue;
            const { depth } = batch[i];
            for (const link of extractLinks(html, batch[i].url)) {
                if (discovered.length >= maxPages)
                    break;
                const norm = normalizeUrl(link);
                if (discoveredSet.has(norm) || visited.has(norm))
                    continue;
                if (!isContentLink(link) || !inScope(link))
                    continue;
                discoveredSet.add(norm);
                discovered.push(link);
                seedDepths.set(norm, depth + 1);
                if (depth + 1 < maxDepth)
                    queue.push({ url: link, depth: depth + 1 });
            }
        }
    }
    return { method: "bfs", urls: discovered.slice(0, maxPages), seedDepths };
}
/**
 * Copy an entire docs/site to disk as clean markdown, one .md file per page.
 *
 * Discovery: llms.txt → sitemap → scoped BFS. Pages are streamed to disk as they
 * complete (each writeFile happens per page, not once at the end). A manifest.json
 * records per-page metadata + run meta. Returns a COMPACT summary + manifest path +
 * agent_instruction — never the full page bodies.
 */
export async function novadaSiteCopy(params, apiKey) {
    // NOV-578 #9: site_copy streams each page to the local ~/Downloads filesystem. On a
    // read-only serverless FS (RUNTIME.canWriteFiles === false — config.ts) writeFile throws
    // EROFS partway through the run, and the tool is intentionally not wired into the hosted
    // endpoint. Fail fast with a clear, actionable message instead of an uncaught crash if it
    // is ever invoked there.
    if (!RUNTIME.canWriteFiles) {
        throw makeNovadaError(NovadaErrorCode.PRODUCT_UNAVAILABLE, "novada_site_copy writes pages to your local ~/Downloads folder and cannot run on the hosted/serverless endpoint (read-only filesystem). Run the local MCP server (npx novada-mcp) to use site_copy, or use novada_crawl for hosted multi-page extraction.", "serverless_fs_readonly");
    }
    let baseHostname;
    let origin;
    try {
        const parsed = new URL(params.url);
        baseHostname = parsed.hostname.replace(/^www\./, "");
        origin = parsed.origin;
    }
    catch {
        throw makeNovadaError(NovadaErrorCode.INVALID_PARAMS, `Invalid URL: "${params.url}". URL must start with http:// or https://.`, `url:${params.url} failed URL parsing`);
    }
    // Safety ceiling: never exceed the hard max regardless of requested max_pages.
    const maxPages = Math.min(params.max_pages, SITE_COPY_HARD_MAX);
    const selectPatterns = compilePatterns(params.select_paths);
    const excludePatterns = compilePatterns(params.exclude_paths);
    const { method, urls, seedDepths } = await discoverPages(params, apiKey, origin, baseHostname, maxPages, selectPatterns, excludePatterns);
    if (urls.length === 0) {
        return [
            `## Site Copy`,
            `root: ${params.url}`,
            `discovery: ${method}`,
            `pages: 0`,
            ``,
            `⚠ No in-scope pages discovered for ${params.url}.`,
            `Possible causes: (1) JavaScript SPA with no static links, (2) select_paths excluded everything, (3) no llms.txt/sitemap and root has no same-host links.`,
            ``,
            `## Agent Action`,
            `agent_instruction: site_copy_empty | next: try render="render", relax select_paths, or use novada_map to inspect site structure`,
        ].join("\n");
    }
    // Resolve the output dir up-front — hard-constrained to the Downloads root.
    const dir = await resolveSiteCopyDir(baseHostname, params.project);
    const pages = [];
    let failedCount = 0;
    const fetchFailures = [];
    const usedSlugs = new Set();
    /**
     * Derive a unique, already-sanitized slug for a URL from its path (fallback to host).
     *
     * CRITICAL: uniqueness MUST be tracked on the SANITIZED filename, not the raw path
     * slug. safeSiteCopyFilePath → sanitizeSlug folds characters ('.', '%20', case,
     * unicode → '-') and truncates at 80 chars, so two distinct raw slugs
     * (e.g. "api-v1.0-users" vs "api-v1-0-users", or two long common-prefix paths) can
     * collapse to the SAME file. De-duping on the raw slug would let the second writeFile
     * silently overwrite the first → data loss + a manifest listing two pages at one file.
     * Returning the sanitized slug (idempotent for safe chars) keeps writeFile unique too.
     */
    function slugFor(url) {
        let base;
        try {
            const u = new URL(url);
            const path = u.pathname.replace(/^\/+|\/+$/g, "");
            base = path || u.hostname.replace(/^www\./, "");
        }
        catch {
            base = url;
        }
        // Replace path separators so nested paths flatten into one segment.
        base = base.replace(/\//g, "-");
        // Dedupe on the SANITIZED form — that is what becomes the on-disk filename.
        let slug = sanitizeSlug(base || "index");
        let n = 2;
        while (usedSlugs.has(slug)) {
            // Reserve room for the "-N" suffix so a long base whose first 80 chars are
            // identical can't truncate every candidate back to the same colliding slug
            // (which would loop forever). Trim the base, THEN append, THEN sanitize.
            const suffix = `-${n++}`;
            const trimmedBase = sanitizeSlug(base, Math.max(1, 80 - suffix.length));
            slug = sanitizeSlug(`${trimmedBase}${suffix}`);
        }
        usedSlugs.add(slug);
        return slug;
    }
    // Fetch + stream pages in bounded-concurrency batches; write each page as it completes.
    for (let i = 0; i < urls.length; i += SITE_COPY_CONCURRENCY) {
        const batch = urls.slice(i, i + SITE_COPY_CONCURRENCY);
        await Promise.all(batch.map(async (url) => {
            const depth = seedDepths.get(normalizeUrl(url)) ?? 0;
            // Reserve the slug synchronously (single-threaded JS) so concurrent pages
            // in the same batch never collide on a filename.
            const slug = slugFor(url);
            try {
                const page = await fetchSitePage(url, apiKey, params.render, fetchFailures);
                if (!page) {
                    failedCount++;
                    pages.push({ url, file: "", title: "", word_count: 0, depth, bytes: 0, status: "failed" });
                    return;
                }
                const { body, isMarkdown } = page;
                // TOW2-307: a text/markdown|text/plain body IS the final content already —
                // use it verbatim (title from its own H1, falling back to the URL like
                // extract.ts's formatMarkdownExtract) instead of running it through
                // extractMainContent/Turndown, which assumes HTML input.
                const title = isMarkdown ? (deriveTitleFromMarkdown(body) ?? url) : extractTitle(body);
                // Clean markdown per page WITHOUT the 3000-char crawl cap.
                const md = isMarkdown ? body : extractMainContent(body, url, NO_CHAR_CAP);
                const wordCount = md.split(/\s+/).filter(Boolean).length;
                const header = [
                    `<!-- source: ${url} -->`,
                    `# ${title}`,
                    ``,
                    md,
                    ``,
                ].join("\n");
                // SSRF/path-traversal guard: filename sanitized + re-checked against Downloads root.
                const filePath = safeSiteCopyFilePath(dir, slug);
                // STREAM: write this page now, not batched at the end.
                await writeFile(filePath, header, "utf-8");
                pages.push({
                    url,
                    file: filePath,
                    title,
                    word_count: wordCount,
                    depth,
                    bytes: Buffer.byteLength(header),
                    status: "ok",
                });
            }
            catch {
                // One bad page (write error, malformed content) must not abort the whole
                // run — record it as failed and keep draining the rest.
                failedCount++;
                pages.push({ url, file: "", title: "", word_count: 0, depth, bytes: 0, status: "failed" });
            }
        }));
    }
    throwIfOutOfCredits(fetchFailures, pages.length - failedCount);
    // ── manifest.json ──────────────────────────────────────────────────────────
    const manifest = {
        root: params.url,
        discovery: method,
        pages_total: pages.length,
        pages_failed: failedCount,
        generated_at: new Date().toISOString(),
        pages,
    };
    const manifestPath = safeSiteCopyFilePath(dir, "manifest", "json");
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf-8");
    const okPages = pages.filter(p => p.status === "ok");
    const totalWords = okPages.reduce((sum, p) => sum + p.word_count, 0);
    const totalBytes = okPages.reduce((sum, p) => sum + p.bytes, 0);
    // ── COMPACT summary — never the page bodies ─────────────────────────────────
    const lines = [
        `## Site Copy Complete`,
        `root: ${params.url}`,
        `discovery: ${method}`,
        `pages_written: ${okPages.length} | pages_failed: ${failedCount} | total_words: ${totalWords} | total_bytes: ${totalBytes}`,
        `output_dir: ${dir}`,
        `manifest: ${manifestPath}`,
        ``,
        `### Pages (first ${Math.min(okPages.length, 10)} of ${okPages.length})`,
        // G-2: `p.title` is the page's own <title>/H1 (fetched text — the full page
        // body is written to disk, not embedded in this response, but the title IS
        // embedded here). "(untitled)" is OUR fallback when no title was found and
        // stays unwrapped.
        ...okPages.slice(0, 10).map((p, idx) => `${idx + 1}. ${p.title ? wrapUntrusted(p.title, p.url) : "(untitled)"} — ${p.word_count}w — ${p.url}`),
    ];
    if (okPages.length > 10) {
        lines.push(`… ${okPages.length - 10} more — see manifest.json for the full list.`);
    }
    if (okPages.length >= maxPages) {
        lines.push(``, `note: reached max_pages=${maxPages} ceiling — more in-scope pages may exist. Raise max_pages (hard max ${SITE_COPY_HARD_MAX}) to copy more.`);
    }
    lines.push(``);
    lines.push(`## Agent Action`);
    lines.push(`agent_instruction: site_copy_complete pages:${okPages.length} discovery:${method} | ` +
        `read manifest.json (${manifestPath}) for {url,file,title,word_count,depth,bytes,status} per page | ` +
        `each page is a clean .md under ${dir} | Read individual .md files instead of re-fetching.`);
    return lines.join("\n");
}
//# sourceMappingURL=site_copy.js.map