/**
 * Extract <loc> URLs from a sitemap XML string into `out`, capped at `max`.
 * Only http(s) URLs on the same host as `baseHostname` are kept. Mutates `out` in place.
 */
export declare function extractSitemapUrls(xml: string, out: string[], max: number, baseHostname: string, keep?: (url: string) => boolean): void;
/**
 * Round 8 (B3, DoS class): the trimmed text of every <loc>…</loc>, in order — exactly
 * [...xml.matchAll(/<loc>\s*(.*?)\s*<\/loc>/gs)].map((m) => m[1].trim()), which restarted a scan to
 * the end at every unclosed "<loc>" (O(n²): 8.9 s at 200 KB). Each opener is paired with the
 * first "</loc>" after it; regex \s and String.prototype.trim strip the same characters. Pinned
 * by tests/utils/linear-scans-equivalence.test.ts.
 */
export declare function locValues(xml: string): Generator<string>;
/**
 * Attempt to discover URLs via sitemap.xml. Returns an empty array if not available.
 * Strategy:
 *   1. Read robots.txt and prefer any `Sitemap:` declarations found there.
 *   2. Fall back to /sitemap.xml and /sitemap_index.xml.
 *   3. Recurse one level into sitemap indexes — ALL children up to a safety cap of 50
 *      (previously limited to 5, which silently discarded most of large sites' sitemaps).
 *
 * Callers pass a generous over-fetch budget (e.g. caller_limit * 10) so that upstream
 * sub-path filtering still leaves enough URLs after scope reduction.
 *
 * Shared by novada_map and novada_site_copy so both use identical discovery logic.
 */
export declare function discoverViaSitemap(origin: string, apiKey: string | undefined, maxUrls: number, fetchPage?: (url: string, apiKey: string | undefined, opts: {
    timeout: number;
}) => Promise<{
    data: unknown;
}>, keep?: (url: string) => boolean): Promise<string[]>;
//# sourceMappingURL=sitemap.d.ts.map