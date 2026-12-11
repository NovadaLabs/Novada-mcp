import type { MapParams } from "./types.js";
/** Tokenize a free-text search query: lowercase, split on whitespace AND on the
 *  hyphen/underscore separators so "user guide", "user-guide" and "user_guide" all
 *  yield the same tokens. Used to match against URL path segments (finding #17). */
export declare function tokenizeSearch(query: string): string[];
/** Match a URL against tokenized search: every token must appear inside some path
 *  segment of the URL, where each segment is normalized so hyphen/underscore split
 *  into sub-tokens (so token "guide" matches segment "user-guide"). Falls back to
 *  matching against the raw segment string too, so a token like "v2" still matches a
 *  segment "api-v2". Replaces the old literal full-URL substring match (finding #17). */
export declare function matchesSearchTokens(url: string, tokens: string[]): boolean;
/**
 * Map a website to discover all URLs on the site.
 * Strategy:
 * 1. Try sitemap.xml / sitemap_index.xml / robots.txt → fast, complete coverage
 * 2. Fall back to parallel BFS crawl if no sitemap found
 */
export declare function novadaMap(params: MapParams, apiKey?: string): Promise<string>;
//# sourceMappingURL=map.d.ts.map