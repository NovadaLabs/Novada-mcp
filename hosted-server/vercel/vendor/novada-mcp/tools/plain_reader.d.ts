import type { ExtractParams, CrawlParams, MapParams } from "./types.js";
import type { AccountParams } from "./account.js";
/**
 * Markdown → plain text (format "text"): headings, emphasis and link syntax removed.
 * R1: every pattern is linear — line-anchored patterns use [ \t] (never \s, which crosses
 * newlines under /m and made whitespace-heavy input quadratic), and the bracket/paren
 * classes exclude their own openers so a run of "[" or "](" cannot rescan to the end.
 * Exported for the timing test only.
 */
export declare function markdownToText(md: string): string;
export declare function plainExtract(params: ExtractParams): Promise<string>;
export declare function plainCrawl(params: CrawlParams): Promise<string>;
export declare function plainMap(params: MapParams): Promise<string>;
export declare function plainAccount(params: AccountParams, apiKey?: string): Promise<string>;
//# sourceMappingURL=plain_reader.d.ts.map