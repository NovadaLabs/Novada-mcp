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
 * `urls` (0.9.58): the requested / final URL of the page, for the block-page table's
 * host-predicated rows — without it those rows never fire (see BLOCK_PAGE_SIGNATURES).
 */
export declare function detectDefinitiveBotChallenge(html: string, urls?: BlockPageContext): boolean;
/** `urls`: the page's requested / final URL, passed through to detectDefinitiveBotChallenge (0.9.58). */
export declare function detectBotChallenge(html: string, urls?: BlockPageContext): boolean;
/**
 * The STRUCTURAL half of detectBotChallenge's heuristics, one point each: short body text
 * (< 1500 chars after stripping scripts/styles), a blank or missing title, and no real layout
 * (< 3 divs and no <p>). Extracted unchanged (2026-12-11, claude surface round 4) so the
 * plain reader can require these AND a challenge signal; detectBotChallenge sums the same points.
 */
export declare function structuralChallengeSignals(html: string): number;
/**
 * A vendor's HARD-BLOCK page ("Sorry, you have been blocked") is not a challenge a better tier can
 * solve, and it is never the requested page's content. The 12-14 run returned Cloudflare's as
 * `content_ok:true` on the browser tier (g2.com, crunchbase.com). Every consumer reads this ONE
 * table: detectDefinitiveBotChallenge (so the static and render tiers' checks and the plain reader
 * see it), identifyAntiBot (the vendor label), and extract's final quality gate (detectBlockPage),
 * which runs on whatever HTML any tier — static, render or browser — ended up serving.
 *
 * A row fires on ONE of three discriminators. Each is chosen so a page that merely MENTIONS the
 * block copy (an article quoting it, a help page explaining it, an issue pasting its markup) stays
 * content:
 *  - title:      the page <title> IS the vendor's block-page title (an article has its own title);
 *  - layout:     a block phrase AND the vendor's error-page layout markers (the pre-0.9.57 rule),
 *                on a SHORT page;
 *  - short_page: a block phrase AND the block page's own fixed line (for Cloudflare: the Ray ID line
 *                WITH a 16-hex Ray ID — a help page saying "send us the Cloudflare Ray ID" has
 *                none) in the visible text of a SHORT page.
 * SHORT = visible text under BLOCK_PAGE_MAX_TEXT_CHARS. A real block page is ~800 visible chars; a
 * 600-word article quoting it, or a GitHub issue / Stack Overflow question pasting its escaped
 * markup, is far past the bound — markers in a long page are a quotation, not the page.
 *
 * 0.9.58 (0.9.57 post-deploy P4): a row MAY carry a host predicate (`hosts`). Such a row fires only
 * when the page's own URL (the optional `urls` context every consumer passes: the FINAL URL when the
 * fetch disclosed one, else the requested URL — see contextHosts) is on a matching host — NEVER without a URL — and then on its title, or on a row phrase in
 * the visible text of a SHORT page: the host match stands in for the corroborating line, which a
 * vendor's own interstitial (Google's bot check, /sorry/ and consent pages) does not have in a
 * fixed form. A row without `hosts` (Cloudflare) is decided exactly as before, URL or not.
 * Extending = a new row.
 */
export interface BlockPageRow {
    vendor: string;
    /** Optional host predicate (lower-case hostname): the row fires only for a page whose own URL (the
     *  final URL when disclosed, else the requested one) is on a host it accepts, never without a URL. */
    hosts?: (hostname: string) => boolean;
    /** Exact block-page <title>s, lower-case, whitespace collapsed. */
    titles: readonly string[];
    /** Block phrases (lower-case): identify the page only together with `layout` or `short_page`. */
    phrases: readonly string[];
    /** The vendor's error-page layout markers, tested case-insensitively on the raw HTML (no copy). */
    layoutMarkers: (html: string) => boolean;
    /** The block page's own fixed line(s), tested on the lower-cased visible text (short pages only).
     *  Required on a row WITHOUT `hosts`; on a host-predicated row the host match corroborates. */
    corroborators: readonly RegExp[];
}
/** Where a page came from, for the host-predicated rows: the requested URL and, when the fetch
 *  disclosed it, the final URL. The final URL decides when disclosed (see contextHosts). */
export interface BlockPageContext {
    url?: string | null;
    finalUrl?: string | null;
}
/** Test seam (0.9.58): the table, read-only — for the row invariants test. */
export declare const __blockPageSignatures: readonly Readonly<BlockPageRow>[];
export interface BlockPageMatch {
    /** The vendor that served the block page (an AntiBotProvider name, e.g. "cloudflare"). */
    vendor: string;
    /** Which discriminator decided. */
    matchedBy: "title" | "layout" | "short_page";
}
/** The block-page row this HTML matches (see BLOCK_PAGE_SIGNATURES), or null. `urls`: the page's
 *  requested / final URL — a host-predicated row is skipped unless the page's own URL (the final one
 *  when disclosed, else the requested one) is on its host. */
export declare function detectBlockPage(html: string, urls?: BlockPageContext): BlockPageMatch | null;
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
 * `urls` (0.9.58): the page's requested / final URL, for the block-page table's host-predicated rows.
 */
export declare function identifyAntiBot(html: string, urls?: BlockPageContext): string | null;
export {};
//# sourceMappingURL=http.d.ts.map