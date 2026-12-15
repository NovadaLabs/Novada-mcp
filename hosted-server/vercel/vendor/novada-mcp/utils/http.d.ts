import { AxiosRequestConfig, AxiosResponse } from "axios";
/**
 * Build the x-mcp-* header set for a given calling tool. client/session are
 * process-stable; only the tool varies per call.
 */
export declare function telemetryHeaders(tool: string | undefined): Record<string, string>;
/**
 * Internal extension of AxiosRequestConfig carrying the MCP-specific options that
 * the fetch helpers consume but axios must never see (`tool` for telemetry/logging;
 * `__noLog` to suppress duplicate request-log lines when a public helper delegates
 * to fetchWithRetry internally). Stripped before any axios call.
 */
type FetchExtras = {
    tool?: string;
    __noLog?: boolean;
};
export declare const SSL_ERROR_CODES: ReadonlySet<string>;
/** @deprecated Use getRandomUA() for content fetches. Kept for interface compatibility. */
export declare const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
/**
 * Resolve the charset to decode with, from (1) Content-Type header, else
 * (2) a `<meta charset>`/`<meta http-equiv>` tag sniffed from the raw bytes,
 * else (3) "utf-8". The sniff decodes only the first `META_CHARSET_SNIFF_BYTES`
 * bytes as latin1 (1 byte → 1 code unit, so it can never corrupt the tag
 * itself) — safe because `<meta charset=...>` is pure ASCII syntax in every
 * encoding this function is ever asked to detect (Shift_JIS, GBK/GB18030,
 * EUC-KR, windows-1252 are all ASCII-compatible in their single-byte range).
 */
export declare function detectCharset(buf: Buffer, contentType: string): string;
/** Decode a buffer as windows-1252 ourselves (see WINDOWS_1252_LABELS'
 *  doc comment for why TextDecoder can't be trusted for this one family on
 *  every supported Node runtime). Every code point here fits in one UTF-16
 *  code unit (no surrogate pairs), so a plain `String.fromCharCode` per byte
 *  is correct, not just an approximation. */
export declare function decodeWindows1252(buf: Buffer): string;
/**
 * Decode raw response bytes using the detected charset. windows-1252 and
 * every label that aliases to it (WINDOWS_1252_LABELS above) are decoded by
 * decodeWindows1252, not TextDecoder — see its doc comment. Every other
 * legacy label this function can encounter in practice (shift_jis,
 * gbk/gb18030/gb2312, euc-kr, big5, etc.) goes through Node's `TextDecoder`
 * (ICU-backed; correct for these on every officially-supported Node version
 * this package targets). An unrecognized/garbled label (a lying
 * Content-Type) throws RangeError — caught here and never allowed to fail
 * the fetch; falls back to the prior, always-safe utf-8 decode instead.
 */
export declare function decodeHtmlBuffer(buf: Buffer, contentType: string): string;
/** True for a TLS certificate-verification failure (the SSL_ERROR_CODES class). */
export declare function isTlsCertificateError(error: unknown): boolean;
/** HTTP GET with exponential backoff retry on 429/503/network errors */
export declare function fetchWithRetry(url: string, options?: Partial<AxiosRequestConfig> & FetchExtras, retries?: number): Promise<AxiosResponse>;
export declare function fetchViaProxy(url: string, apiKey: string | undefined, options?: Partial<AxiosRequestConfig> & {
    proxyTier?: "residential" | "datacenter";
} & FetchExtras): Promise<AxiosResponse>;
/**
 * Fetch a URL through Novada Web Unblocker (JS rendering, anti-bot bypass).
 * Endpoint: webunlocker.novada.com — uses NOVADA_WEB_UNBLOCKER_KEY (separate from scraper key).
 * Falls back to fetchViaProxy if web unblocker key is not configured.
 */
export declare function fetchWithRender(url: string, scraperApiKey: string | undefined, options?: Partial<AxiosRequestConfig> & {
    country?: string;
    proxyTier?: "residential" | "datacenter";
} & FetchExtras): Promise<AxiosResponse>;
/** Detect if fetched HTML is a JS-required page (empty shell, Cloudflare, etc.) */
export declare function detectJsHeavyContent(html: string): boolean;
/**
 * The MARKER half of detectJsHeavyContent (extracted unchanged, 2026-12-11 claude surface
 * round 6): "enable JavaScript" texts, challenge-loop texts and empty app-root mount points.
 * detectJsHeavyContent = tiny/empty document OR one of these; the plain reader uses the
 * markers alone so a tiny page with no script is not called a JavaScript page.
 */
export declare function hasJsShellMarker(html: string): boolean;
/**
 * Detect if a rendered response is a bot challenge page (not real content).
 * This is different from JS-heavy: challenge pages may look like "complete" HTML
 * but contain only a verification loop, not actual content.
 */
/**
 * The DEFINITIVE part of detectBotChallenge: known challenge tokens and
 * structural Cloudflare / DataDome / block-page markers only — no size/shape
 * heuristics (a bare JS-only shell never matches). detectBotChallenge() calls
 * this first, so its own result is unchanged.
 */
export declare function detectDefinitiveBotChallenge(html: string): boolean;
export declare function detectBotChallenge(html: string): boolean;
/**
 * The STRUCTURAL half of detectBotChallenge's heuristics, one point each: short body text
 * (< 1500 chars after stripping scripts/styles), a blank or missing title, and no real layout
 * (< 3 divs and no <p>). Extracted unchanged (2026-12-11, claude surface round 4) so the
 * plain reader can require these AND a challenge signal; detectBotChallenge sums the same points.
 */
export declare function structuralChallengeSignals(html: string): number;
export interface BlockPageMatch {
    /** The vendor that served the block page (an AntiBotProvider name, e.g. "cloudflare"). */
    vendor: string;
    /** Which discriminator decided. */
    matchedBy: "title" | "layout" | "short_page";
}
/** The block-page row this HTML matches (see BLOCK_PAGE_SIGNATURES), or null. */
export declare function detectBlockPage(html: string): BlockPageMatch | null;
/** = text.replace(/<open[\s\S]*?<\/close>/gi, ""): every opener to the first closer after it, removed. */
declare function removeBlocks(text: string, open: RegExp, close: RegExp): string;
/** = text.replace(/<[^>]+>/g, " "): "<", at least one non-">" char, then the first ">". */
declare function tagsToSpace(text: string): string;
/** = (text.match(/<title[^>]*>([\s\S]*?)<\/title>/i) ?? [])[1]: the first title element's raw text. */
declare function firstTitleText(text: string): string | undefined;
/** = (text.match(/<div[\s\S]*?>/gi) ?? []).length: openers, each ended by the first ">" after it. */
declare function countOpeningTags(text: string, open: RegExp): number;
/** Test seam (round 8): the linear scans, for the differential test against the old regexes. */
export declare const __linearScans: {
    removeBlocks: typeof removeBlocks;
    tagsToSpace: typeof tagsToSpace;
    firstTitleText: typeof firstTitleText;
    countOpeningTags: typeof countOpeningTags;
    SCRIPT_OPEN: RegExp;
    SCRIPT_CLOSE: RegExp;
    STYLE_OPEN: RegExp;
    STYLE_CLOSE: RegExp;
    DIV_OPEN: RegExp;
};
/**
 * Identify which anti-bot provider is active in a page's HTML.
 * Returns a human-readable provider name, or null if none detected.
 * Unlike detectBotChallenge (boolean gate), this pinpoints the specific provider
 * for diagnostic output and escalation metadata.
 */
export declare function identifyAntiBot(html: string): string | null;
export {};
//# sourceMappingURL=http.d.ts.map