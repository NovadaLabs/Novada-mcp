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
import { AxiosError, type AxiosResponse } from "axios";
import { fetchWithRetry, detectDefinitiveBotChallenge, structuralChallengeSignals, hasJsShellMarker, isTlsCertificateError } from "../utils/http.js";
import type { BlockPageContext } from "../utils/http.js";
import { extractMainContent, extractFullPageContent, extractTitle, extractLinks } from "../utils/html.js";
import { normalizeUrl, isContentLink } from "../utils/url.js";
import { wrapUntrusted } from "../utils/untrusted.js";
import { extractPdf, isPdfResponse, hasPdfSignature } from "../utils/pdf.js";
import { discoverViaSitemap } from "../utils/sitemap.js";
import { currentFetchPolicy, withFetchPolicy, DIRECT_FETCH_POLICY } from "../utils/fetch-policy.js";
import { compilePatterns, shouldCrawlUrl } from "./crawl.js";
import { tokenizeSearch, matchesSearchTokens } from "./map.js";
import { toolFailure, makeNovadaError, NovadaErrorCode } from "../_core/errors.js";
import { novadaWalletBalance } from "./wallet_balance.js";
import { isAuthFailure, shortReason } from "./account.js";
import { TIMEOUTS, JS_DETECTION_THRESHOLD } from "../config.js";
import type { ExtractParams, CrawlParams, MapParams } from "./types.js";
import type { AccountParams } from "./account.js";

const MAX_CHARS_DEFAULT = 25_000;
const HTML_MAX_CHARS_DEFAULT = 100_000;
const MIN_READABLE_WORDS = 20;
/**
 * Round 7: the shared bot-check heuristics (http.ts structuralChallengeSignals,
 * detectDefinitiveBotChallenge) use regexes that are quadratic on unclosed tags, and they run on the
 * event loop. The claude reader hands them at most this many chars of a body (sliced here; the
 * shared functions are unchanged). Challenge and block pages are 1–40 KB with their markers near
 * the top (the fedex capture is 1,757 B); a body longer than this is not a short page.
 */
const CLASSIFY_HEAD_CHARS = 32 * 1024;
const CRAWL_CONCURRENCY = 3;
const CRAWL_PAGE_CHARS = 3_000;
const CRAWL_TOTAL_CHARS = 25_000;
const MAP_MAX_URLS = 100;
const MAP_DEADLINE_MS = 45_000;

/**
 * One reason per way a plain read can fail — a table, not branches. `retryLater` = the cause may clear by
 * itself; `next` (optional) replaces the generic closing instruction so a reason that has a way forward
 * never reads as a dead end.
 */
interface FailureRow { text: string; retryLater: boolean; next?: string }
const FAILURE_REASONS = {
  not_allowed: { text: "the address points to a private, loopback or link-local network location, which this service never requests", retryLater: false },
  denied: { text: "the site refused the request", retryLater: false },
  rate_limited: { text: "the site asked for fewer requests (HTTP 429)", retryLater: true },
  not_found: { text: "the site reported that the page does not exist", retryLater: false },
  http_error: { text: "the site answered with an error status", retryLater: true },
  check_page: { text: "the site answered with an automated-access check page instead of the content", retryLater: false },
  needs_javascript: { text: "the page builds its content with JavaScript, which a plain HTTP request does not run", retryLater: false },
  // R5: a suspect page (structural signal AND a challenge signal, no definitive marker, not a JS shell) — fail closed, claim neither.
  ambiguous_page: { text: "the site answered with a page that does not look like its content (it may be an access check, or a page that needs JavaScript)", retryLater: false },
  empty: { text: "the page returned no readable text", retryLater: false },
  timeout: { text: "the site did not answer in time", retryLater: true },
  dns: { text: "the domain name could not be resolved", retryLater: false },
  too_large: { text: "the response is larger than the 10 MB limit", retryLater: false },
  unreadable: { text: "the response is a file this service cannot read as text (not a web page, text, JSON or PDF)", retryLater: false },
  network: { text: "the connection to the site failed", retryLater: true },
  // Round 6 (resource bound): crawl / map stop when the call has read CALL_BYTE_BUDGET; never a page failure.
  read_budget: { text: "the call reached its read budget of 30 MB", retryLater: false },
  // N4 (round 5): a redirect loop, or a chain longer than the redirect limit — retrying the same URL cannot help.
  too_many_redirects: { text: "the address redirects in a loop or through too many steps", retryLater: false },
  tls: { text: "the site's TLS certificate could not be verified", retryLater: false },
  // R3: only a NON-root crawl page can still end here (a root that changes host is re-based on its final URL).
  off_site: { text: "the address redirected to a different site", retryLater: false, next: "If that address is what the user wants, read it directly." },
  // Verifier F6: crawl / map need an HTML page with links; text, JSON, PDF and other files have none.
  not_html: { text: "the address returned a file or data, not a web page with links to follow", retryLater: false, next: "Read it with novada_extract, which returns text and JSON data as they are." },
  // Round 9 (R5-1): an error that did not come from the network (a module that failed to resolve, a TypeError, …)
  // is a fault in this service — never "the connection failed", never "try again later". The real cause is logged.
  internal: { text: "the service hit an internal error while processing the page (not a problem with the site)", retryLater: false, next: "Tell the user the page could not be read because of an internal error in the Novada service, not because of the site; do not retry the same URL." },

} satisfies Record<string, FailureRow>;
type FailureReason = keyof typeof FAILURE_REASONS;

class PlainReadFailure extends Error {
  /** `target`: the URL the request ended at, when the reason is about where it went (off_site). */
  constructor(readonly reason: FailureReason, readonly status?: number, readonly target?: string) {
    super(FAILURE_REASONS[reason].text);
  }
}

/** The fetch policy's per-response cap (http.ts POLICY_MAX_BODY_BYTES). */
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
/** Round 6 (resource bound): the most ONE crawl or map call reads, over every page and sitemap. */
const CALL_BYTE_BUDGET = 30 * 1024 * 1024;

function bodyBytes(data: unknown): number {
  if (Buffer.isBuffer(data)) return data.length;
  return typeof data === "string" ? Buffer.byteLength(data, "utf8") : 0;
}

/**
 * Per-call read budget (round 6). Each request reserves what it may read — at most the
 * per-response cap and at most what is still unreserved — and axios cuts it there
 * (maxContentLength), so even concurrent requests cannot read more than the budget in total.
 * The reservation is settled with the bytes actually read. A request that gets no reservation,
 * or is cut by a cap the budget lowered, ends the call with a partial result.
 */
class ByteBudget {
  private used = 0;
  private reserved = 0;
  spent = false;
  constructor(readonly total: number) {}
  reserve(): number {
    const r = Math.min(MAX_RESPONSE_BYTES, this.total - this.used - this.reserved);
    if (r <= 0) { this.spent = true; return 0; }
    this.reserved += r;
    return r;
  }
  settle(reservation: number, bytesRead: number): void {
    this.reserved -= reservation;
    this.used += Math.min(bytesRead, reservation);
  }
}

/** The ONE way this reader touches the network: a single direct GET under the direct fetch policy. */
async function directGet(url: string, tool: string, timeout: number, budget?: ByteBudget): Promise<AxiosResponse> {
  const cap = budget ? budget.reserve() : MAX_RESPONSE_BYTES;
  if (cap === 0) throw new PlainReadFailure("read_budget");
  const run = () => fetchWithRetry(url, { tool, timeout, maxRedirects: 5, ...(budget ? { maxContentLength: cap } : {}) }, 0);
  try {
    const resp = await (currentFetchPolicy() ? run() : withFetchPolicy(DIRECT_FETCH_POLICY, run));
    budget?.settle(cap, bodyBytes(resp.data));
    return resp;
  } catch (err) {
    const failure = classifyFetchError(err);
    if (budget) {
      if (failure.reason === "too_large" && cap < MAX_RESPONSE_BYTES) {
        // Cut by the budget's lowered cap, not by the page's own size limit: the call is over.
        budget.settle(cap, cap);
        budget.spent = true;
        throw new PlainReadFailure("read_budget");
      }
      budget.settle(cap, failure.reason === "too_large" ? cap : err instanceof AxiosError ? bodyBytes(err.response?.data) : 0);
    }
    throw failure;
  }
}

function classifyFetchError(err: unknown): PlainReadFailure {
  if (err instanceof PlainReadFailure) return err;
  const msg = err instanceof Error ? err.message : String(err);
  if (/SSRF guard|^Blocked (fetch|redirect) target/i.test(msg)) return new PlainReadFailure("not_allowed");
  if (/exceeds the 10MB content limit|maxContentLength/i.test(msg)) return new PlainReadFailure("too_large");
  if (isTlsCertificateError(err)) return new PlainReadFailure("tls");
  // N4: follow-redirects' RedirectionError (wrapped by axios with the same code).
  const errCode = (err as { code?: unknown } | null)?.code;
  if (errCode === "ERR_FR_TOO_MANY_REDIRECTS" || /maximum number of redirects exceeded/i.test(msg)) return new PlainReadFailure("too_many_redirects");
  if (err instanceof AxiosError) {
    const status = err.response?.status;
    if (status === 401 || status === 403 || status === 451) return new PlainReadFailure("denied", status);
    if (status === 429) return new PlainReadFailure("rate_limited", status);
    if (status === 404 || status === 410) return new PlainReadFailure("not_found", status);
    if (status) return new PlainReadFailure("http_error", status);
    const code = (err.cause as NodeJS.ErrnoException | undefined)?.code ?? err.code ?? "";
    if (code === "ECONNABORTED" || code === "ETIMEDOUT" || /timeout/i.test(msg)) return new PlainReadFailure("timeout");
    if (code === "ENOTFOUND" || code === "EAI_AGAIN" || /ENOTFOUND/.test(msg)) return new PlainReadFailure("dns");
    return new PlainReadFailure("network");
  }
  // Round 9 (R5-1): only the network layer is "network" — axios wraps every transport error (above), and a
  // bare socket error carries one of these codes. Anything else is a fault in this service.
  if (isNetworkErrorCode(errCode) || isNetworkErrorCode((err as { cause?: { code?: unknown } } | null)?.cause?.code)) return new PlainReadFailure("network");
  return internalFailure(err);
}

/** Socket / DNS error codes of Node (net, dns, tls) and undici — the transport failing, not this service. */
const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH", "EHOSTDOWN", "ENETUNREACH",
  "ENETDOWN", "ENETRESET", "EAI_AGAIN", "ENOTFOUND", "EPROTO", "ERR_SOCKET_CONNECTION_TIMEOUT", "ERR_STREAM_PREMATURE_CLOSE",
  "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_CLOSED",
]);
function isNetworkErrorCode(code: unknown): boolean {
  return typeof code === "string" && NETWORK_ERROR_CODES.has(code);
}

/** Module-resolution codes: a dependency of this service is missing or unloadable — an internal fault on any path. */
const RESOLUTION_ERROR_CODES = new Set(["MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED"]);
function isResolutionError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && RESOLUTION_ERROR_CODES.has(code);
}

/** Round 9 (R5-1): the caller gets the neutral "internal" reason; the real cause goes to the server log (stderr). */
function internalFailure(err: unknown): PlainReadFailure {
  const code = (err as { code?: unknown } | null)?.code;
  const cause = err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : String(err);
  console.error(`[novada-mcp] plain reader: internal error (reported as reason "internal", not as a network failure)${typeof code === "string" ? ` [${code}]` : ""}: ${cause}`);
  return new PlainReadFailure("internal");
}

/** F12: the URL the response actually came from (after redirects) — follow-redirects' responseUrl, else the requested URL. */
function finalUrlOf(resp: AxiosResponse, requested: string): string {
  const u = (resp.request as { res?: { responseUrl?: unknown } } | undefined)?.res?.responseUrl;
  return typeof u === "string" && /^https?:\/\//i.test(u) ? u : requested;
}

/** Host identity for same-site checks (a leading "www." is the same site). */
function siteHost(u: string): string {
  return new URL(u).hostname.replace(/^www\./, "");
}

/**
 * Markdown → plain text (format "text"): headings, emphasis and link syntax removed.
 * R1: every pattern is linear — line-anchored patterns use [ \t] (never \s, which crosses
 * newlines under /m and made whitespace-heavy input quadratic), and the bracket/paren
 * classes exclude their own openers so a run of "[" or "](" cannot rescan to the end.
 * Exported for the timing test only.
 */
export function markdownToText(md: string): string {
  return md
    .replace(/^#{1,6}[ \t]+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/!\[([^[\]]*)\]\([^)\s[\]]*\)/g, "$1")
    .replace(/\[([^[\]]+)\]\(([^)\s[\]]+)\)/g, "$1 ($2)")
    .replace(/^[ \t]*[-*+][ \t]+/gm, "  * ")
    .replace(/`{1,3}/g, "");
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

function failureLines(url: string, f: PlainReadFailure): { reasonLine: string; instruction: string } {
  const row: FailureRow = FAILURE_REASONS[f.reason];
  const reasonLine = `${row.text}${f.target ? ` (${f.target})` : ""}${f.status && f.reason !== "rate_limited" ? ` (HTTP ${f.status})` : ""}`;
  const closing = row.next ?? (row.retryLater
    ? "Tell the user; trying again later may work."
    : "Tell the user the page could not be read; do not retry the same URL.");
  return { reasonLine, instruction: `This page could not be read with a plain HTTP request from Novada's server: ${reasonLine}. ${closing}` };
}

/**
 * What a response body is — decided ONCE, here, for extract, crawl and map alike (verifier F6:
 * a JSON or text answer must never be judged as a web page). A PDF is recognised by its %PDF-
 * signature or by its final URL / content type (N5); a body that is binary is binary whatever its
 * content type says (N2). Otherwise the content type decides; only a missing type, or a
 * generic/binary type whose body is plainly an HTML document, is read as HTML.
 */
type BodyKind = "html" | "pdf" | "text" | "binary";
const TEXT_MIME = /^(text\/[\w.+-]+|application\/([\w.-]+\+)?(json|xml)|application\/(javascript|ecmascript|x-javascript|x-ndjson|x-yaml|yaml|toml|csv))$/;
const HTML_MIME = new Set(["", "text/html", "application/xhtml+xml"]);
const BINARY_SNIFF_CHARS = 4096;
/** N2: the first 4 KB hold a NUL, or more than 10% C0 control characters other than \t \n \r. */
function looksBinary(text: string): boolean {
  const head = text.slice(0, BINARY_SNIFF_CHARS);
  let controls = 0;
  for (let i = 0; i < head.length; i++) {
    const c = head.charCodeAt(i);
    if (c === 0) return true;
    if (c < 32 && c !== 9 && c !== 10 && c !== 13) controls++;
  }
  return controls * 10 > head.length;
}
function bodyKindOf(resp: AxiosResponse, finalUrl: string): BodyKind {
  const contentType = String((resp.headers as Record<string, string> | undefined)?.["content-type"] ?? "");
  if (Buffer.isBuffer(resp.data) && (hasPdfSignature(resp.data) || isPdfResponse(finalUrl, contentType))) return "pdf";
  if (typeof resp.data !== "string" || looksBinary(resp.data)) return "binary";
  const mime = contentType.split(";")[0].trim().toLowerCase();
  if (HTML_MIME.has(mime)) return "html";
  if (TEXT_MIME.test(mime)) return "text";
  return /^\s*<(!doctype\s+html|html[\s>])/i.test(resp.data) ? "html" : "binary";
}

/**
 * Round 4 (R5 discriminator) — challenge signals, ONE table: vendor markers of a challenge page
 * (script src, cookie names, element ids/classes, the Akamai reference id) and challenge phrases.
 * Lower-case substrings, or a RegExp for a marker with a shape (the Akamai id).
 * A vendor row is matched in the raw HTML (after "&amp;" → "&"), or in the visible text when its
 * `in` column says "visible" (round 7, N9); a phrase row only in the visible text (round 5, N3 —
 * see challengeSuspect). Only CHALLENGE-specific markers are listed: the
 * passive sensor tags every page of a protected site carries (PerimeterX _pxAppId /
 * client.perimeterx.net, DataDome js.datadome.co, Akamai /akam/ sensor) and the Cloudflare
 * Turnstile form widget (challenges.cloudflare.com/turnstile, class cf-turnstile — N1, it sits on
 * ordinary contact and login forms) are deliberately absent, so a short normal page is not
 * refused. Extending = a new row.
 */
const CHALLENGE_SIGNALS: ReadonlyArray<{ signal: string | RegExp; kind: "vendor" | "phrase"; in?: "visible"; source: string }> = [
  // PerimeterX / HUMAN
  { signal: "px-captcha", kind: "vendor", source: "PerimeterX element id/class" },
  { signal: "captcha.px-cdn.net", kind: "vendor", source: "PerimeterX challenge script src" },
  { signal: "captcha.px-cloud.net", kind: "vendor", source: "PerimeterX challenge script src" },
  { signal: "_px2", kind: "vendor", source: "PerimeterX cookie name" },
  { signal: "_px3", kind: "vendor", source: "PerimeterX cookie name" },
  { signal: "_pxhd", kind: "vendor", source: "PerimeterX cookie name" },
  // DataDome
  { signal: "captcha-delivery.com", kind: "vendor", source: "DataDome challenge host (script src / iframe)" },
  { signal: "var dd={", kind: "vendor", source: "DataDome challenge config" },
  { signal: "datadome-captcha", kind: "vendor", source: "DataDome element id/class" },
  // Cloudflare
  { signal: "/cdn-cgi/challenge-platform/", kind: "vendor", source: "Cloudflare challenge script src" },
  { signal: "cf-chl", kind: "vendor", source: "Cloudflare challenge element id/class" },
  // Akamai
  { signal: "sec-if-cpt", kind: "vendor", source: "Akamai challenge element id" },
  { signal: "errors.edgesuite.net", kind: "vendor", source: "Akamai block-page reference link" },
  // Round 6 (verify R2-F1): the reference id every Akamai edge / NetStorage error page carries —
  // "Reference #18.c96656b8.1796979673.e0f096dc" (Access Denied), "Incident Number: 18.…" (fedex.com).
  // Round 7 (N9): matched in the VISIBLE text only — on both Akamai templates the id is page text,
  // while a build id / cache-buster of the same shape sits in a script URL or an inline script.
  { signal: /\b\d{1,3}\.[0-9a-f]{8}\.\d{10}\.[0-9a-f]{6,8}\b/, kind: "vendor", in: "visible", source: "Akamai error-page reference id" },
  { signal: "ak_bmsc", kind: "vendor", source: "Akamai cookie name" },
  { signal: "bm_sv", kind: "vendor", source: "Akamai cookie name" },
  // Phrases
  { signal: "verify you are human", kind: "phrase", source: "challenge phrase" },
  { signal: "verify you are a human", kind: "phrase", source: "challenge phrase" },
  { signal: "verifying you are human", kind: "phrase", source: "challenge phrase" },
  { signal: "confirm you are a human", kind: "phrase", source: "challenge phrase" },
  { signal: "are you a robot", kind: "phrase", source: "challenge phrase" },
  { signal: "not a robot", kind: "phrase", source: "challenge phrase" },
  { signal: "unusual traffic", kind: "phrase", source: "challenge phrase" },
  { signal: "access denied", kind: "phrase", source: "challenge phrase" },
  { signal: "access to this page has been denied", kind: "phrase", source: "challenge phrase" },
  { signal: "enable cookies", kind: "phrase", source: "challenge phrase" },
  { signal: "checking your browser", kind: "phrase", source: "challenge phrase" },
  { signal: "checking if the site connection is secure", kind: "phrase", source: "challenge phrase" },
  { signal: "press & hold", kind: "phrase", source: "challenge phrase" },
  { signal: "complete the security check", kind: "phrase", source: "challenge phrase" },
  { signal: "request unsuccessful", kind: "phrase", source: "challenge phrase" },
  { signal: "pardon our interruption", kind: "phrase", source: "challenge phrase" },
  { signal: "suspicious activity", kind: "phrase", source: "challenge phrase" },
];

const VENDOR_RAW_SIGNALS = CHALLENGE_SIGNALS.filter((row) => row.kind === "vendor" && row.in !== "visible").map((row) => row.signal);
const VENDOR_VISIBLE_SIGNALS = CHALLENGE_SIGNALS.filter((row) => row.kind === "vendor" && row.in === "visible").map((row) => row.signal);
const PHRASE_SIGNALS = CHALLENGE_SIGNALS.filter((row) => row.kind === "phrase").map((row) => row.signal)
  .filter((signal): signal is string => typeof signal === "string");
const vendorHit = (raw: string) => (signal: string | RegExp): boolean => (typeof signal === "string" ? raw.includes(signal) : signal.test(raw));

/** Tags removed, "&amp;" / "&nbsp;" decoded, whitespace collapsed. Linear: the tag class excludes "<", so nothing rescans. */
function tagFreeText(lowerHtml: string): string {
  return lowerHtml.replace(/<[^<>]*>/g, " ").replace(/&amp;/g, "&").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
}

/** Lower-case visible text: <script> / <style> blocks dropped (indexOf scan, linear), then tagFreeText. */
function visibleText(lowerHtml: string): string {
  let kept = "";
  let at = 0;
  let script = lowerHtml.indexOf("<script");
  let style = lowerHtml.indexOf("<style");
  for (;;) {
    if (script !== -1 && script < at) script = lowerHtml.indexOf("<script", at);
    if (style !== -1 && style < at) style = lowerHtml.indexOf("<style", at);
    const start = script === -1 ? style : style === -1 ? script : Math.min(script, style);
    if (start === -1) { kept += lowerHtml.slice(at); break; }
    kept += `${lowerHtml.slice(at, start)} `;
    const close = lowerHtml.indexOf(start === script ? "</script" : "</style", start);
    if (close === -1) break; // an unclosed block runs to the end of the document
    const gt = lowerHtml.indexOf(">", close);
    at = gt === -1 ? lowerHtml.length : gt + 1;
  }
  return tagFreeText(kept);
}

/** Lower-case text of every <title> and <h1> element (indexOf scan, linear). */
function headlineText(lowerHtml: string): string {
  const parts: string[] = [];
  for (const tag of ["title", "h1"]) {
    let from = 0;
    for (;;) {
      const open = lowerHtml.indexOf(`<${tag}`, from);
      if (open === -1) break;
      const next = lowerHtml.charAt(open + tag.length + 1);
      if (next !== ">" && !/\s/.test(next)) { from = open + 1; continue; } // <titlebar>, <h10>: another element
      const gt = lowerHtml.indexOf(">", open);
      if (gt === -1) break;
      const close = lowerHtml.indexOf(`</${tag}`, gt);
      if (close === -1) break;
      parts.push(lowerHtml.slice(gt + 1, close));
      from = close;
    }
  }
  return tagFreeText(parts.join(" "));
}

/**
 * R5 discriminator (round 4, refined in round 5 — N3): a page is suspect only when the STRUCTURAL
 * heuristics fire (short body, no title, no real layout — http.ts structuralChallengeSignals) AND
 * a challenge signal counts:
 *  - a vendor row, in the raw HTML (or, for a row marked "visible", in the visible text), with
 *    ≥ 1 structural point;
 *  - a phrase row, in the VISIBLE text only (not scripts, styles or attributes), and only when the
 *    phrase is in the <title> or an <h1>, or the page has ≥ 2 structural points.
 * Structure alone (a short directory listing, a short untitled page) is content; a phrase in the
 * body text of a short titled page ("enable cookies" on a cart-help page) is content; a challenge
 * phrase in a full article is content. One decision for extract, crawl and map.
 * Round 7: a body over CLASSIFY_HEAD_CHARS is not a short page — 0 structural points, so the
 * shared (quadratic) structural regexes never read more than 32 KB.
 */
function challengeSuspect(html: string): boolean {
  if (html.length > CLASSIFY_HEAD_CHARS) return false;
  const structural = structuralChallengeSignals(html);
  if (structural === 0) return false;
  const lower = html.toLowerCase();
  const raw = lower.replace(/&amp;/g, "&");
  if (VENDOR_RAW_SIGNALS.some(vendorHit(raw))) return true;
  const text = visibleText(lower);
  if (VENDOR_VISIBLE_SIGNALS.some(vendorHit(text))) return true;
  const headline = headlineText(lower);
  if (PHRASE_SIGNALS.some((phrase) => headline.includes(phrase))) return true;
  if (structural < 2) return false;
  return PHRASE_SIGNALS.some((phrase) => text.includes(phrase));
}

/**
 * Round 7: the definitive challenge check (shared; its <title> regex is quadratic on unclosed
 * tags) reads only the first CLASSIFY_HEAD_CHARS of the body. 0.9.58: `urls` (the requested and
 * the final URL; the final one decides when disclosed) lets the block-page table's host-predicated
 * rows (Google's interstitials) fire.
 */
function definitiveChallenge(html: string, urls: BlockPageContext): boolean {
  return detectDefinitiveBotChallenge(html.length > CLASSIFY_HEAD_CHARS ? html.slice(0, CLASSIFY_HEAD_CHARS) : html, urls);
}

/**
 * R5 — whether an HTML page is something other than the content, decided once for extract and
 * crawl. Definitive challenge markers → check_page. Otherwise, a suspect page (challengeSuspect),
 * or one with too few words, is never returned as content: a JS shell → needs_javascript; a
 * suspect page → ambiguous_page (claims neither cause); too few words and not suspect → empty,
 * except a tiny page with some text, which is content (round 6, 4a).
 */
function htmlPageProblem(html: string, readableWords: number, urls: BlockPageContext): FailureReason | null {
  if (definitiveChallenge(html, urls)) return "check_page";
  const suspect = challengeSuspect(html);
  if (!suspect && readableWords >= MIN_READABLE_WORDS) return null;
  if (looksLikeJsShell(html)) return "needs_javascript";
  if (suspect) return "ambiguous_page";
  // Round 6 (4a): a tiny page (under JS_DETECTION_THRESHOLD chars, no script, no JS marker) that
  // has text is simply a tiny page — content, not a JavaScript page.
  return html.length < JS_DETECTION_THRESHOLD && readableWords > 0 ? null : "empty";
}

/**
 * Round 6 (4a): the JavaScript-page call needs evidence — a JS-shell marker (http.ts
 * hasJsShellMarker: "enable JavaScript" texts, empty app-root mount points, challenge loops),
 * or a tiny document that loads a script. A tiny page with neither is not called a JS page.
 */
function looksLikeJsShell(html: string): boolean {
  return hasJsShellMarker(html) || (html.length < JS_DETECTION_THRESHOLD && /<script\b/i.test(html));
}

interface PageRead {
  finalUrl: string;
  title: string;
  /** Readable text (markdown) — or raw HTML for format "html"; the body as-is for text/JSON. */
  content: string;
  status: number;
  kind: "html" | "pdf" | "text";
}

/** Read one page with one GET. Throws PlainReadFailure (never anything else). */
async function readPage(url: string, opts: { tool: string; timeout: number; mode: "main" | "full" | "html" }): Promise<PageRead> {
  const resp = await directGet(url, opts.tool, opts.timeout);
  const finalUrl = finalUrlOf(resp, url);
  const kind = bodyKindOf(resp, finalUrl);
  if (kind === "pdf") {
    try {
      const pdf = await extractPdf(resp.data);
      if (wordCount(pdf.text) === 0) throw new PlainReadFailure("empty");
      return { finalUrl, title: pdf.title ?? "", content: pdf.text, status: resp.status, kind };
    } catch (err) {
      // Round 9 (R5-1): the PDF parser failing to LOAD is this service's fault, not the file's.
      throw err instanceof PlainReadFailure ? err : isResolutionError(err) ? internalFailure(err) : new PlainReadFailure("unreadable");
    }
  }
  if (kind === "binary") throw new PlainReadFailure("unreadable");
  if (kind === "text") {
    if (resp.data.trim() === "") throw new PlainReadFailure("empty");
    return { finalUrl, title: "", content: resp.data, status: resp.status, kind };
  }
  const html: string = resp.data;
  const readable = extractMainContent(html, finalUrl, Number.MAX_SAFE_INTEGER);
  const problem = htmlPageProblem(html, wordCount(readable), { url, finalUrl });
  if (problem) throw new PlainReadFailure(problem);
  const content = opts.mode === "html" ? html : opts.mode === "main" ? readable : extractFullPageContent(html, finalUrl);
  return { finalUrl, title: extractTitle(html), content, status: resp.status, kind };
}

function truncate(text: string, max: number): { text: string; truncated: boolean } {
  return text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };
}

// ─── novada_extract ──────────────────────────────────────────────────────────

async function extractOne(url: string, params: ExtractParams): Promise<{ ok: true; body: string; json: Record<string, unknown> } | { ok: false; body: string; json: Record<string, unknown> }> {
  const format = params.format ?? "markdown";
  const mode = format === "html" ? "html" : params.clean ? "main" : "full";
  const max = params.max_chars ?? (format === "html" ? HTML_MAX_CHARS_DEFAULT : MAX_CHARS_DEFAULT);
  try {
    const page = await readPage(url, { tool: "extract", timeout: TIMEOUTS.STATIC_FETCH, mode });
    const { text, truncated } = truncate(format === "text" && page.kind === "html" ? markdownToText(page.content) : page.content, max);
    // R3: content is labelled with where it actually came from — a redirect's final URL is shown and is the untrusted-content source.
    const redirected = page.finalUrl !== url;
    const json = {
      status: "ok",
      url,
      ...(redirected ? { final_url: page.finalUrl } : {}),
      title: page.title,
      content: text,
      chars: text.length,
      content_truncated: truncated,
      ...(truncated ? { total_chars: page.content.length } : {}),
      source: page.kind,
      fetch: "plain HTTP GET",
      fetched_at: new Date().toISOString(),
    };
    const body = [
      `## Extracted Content`,
      `url: ${url}`,
      redirected ? `final_url: ${page.finalUrl}` : null,
      `title: ${page.title || "(no title)"}`,
      `chars:${text.length} | content_truncated:${truncated}${truncated ? ` | total_chars:${page.content.length}` : ""} | source:${json.source}`,
      truncated ? `agent_instruction: Content was cut at max_chars=${max}; call again with a higher max_chars (up to 100000) for more.` : null,
      ``,
      `---`,
      ``,
      wrapUntrusted(text, page.finalUrl),
    ].filter((l): l is string => l !== null).join("\n");
    return { ok: true, body, json };
  } catch (err) {
    const f = classifyFetchError(err);
    const { reasonLine, instruction } = failureLines(url, f);
    const json = { status: "failed", url, reason_code: f.reason, reason: reasonLine, agent_instruction: instruction };
    const body = [`## Page could not be read`, `url: ${url}`, `reason: ${reasonLine}`, ``, `agent_instruction: ${instruction}`].join("\n");
    return { ok: false, body, json };
  }
}

export async function plainExtract(params: ExtractParams): Promise<string> {
  const urls: string[] = params.urls ?? (Array.isArray(params.url) ? params.url : [params.url as string]);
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

export async function plainCrawl(params: CrawlParams): Promise<string> {
  const maxPages = Math.min(params.max_pages ?? 5, 20);
  const strategy = params.strategy ?? "bfs";
  // R3: the site being crawled is where the ROOT landed — re-based below if the root redirects.
  let baseHost = siteHost(params.url);
  let rootFinal = null as string | null;
  const selectPatterns = compilePatterns(params.select_paths);
  const excludePatterns = compilePatterns(params.exclude_paths);
  const queue: { url: string; depth: number }[] = [{ url: params.url, depth: 0 }];
  const visited = new Set<string>();
  /** Final URLs already read — two addresses that redirect to the same page are one page. */
  const landed = new Set<string>();
  const pages: { url: string; title: string; text: string; depth: number; words: number }[] = [];
  const failures: PlainReadFailure[] = [];
  const budget = new ByteBudget(CALL_BYTE_BUDGET);

  while (queue.length > 0 && pages.length < maxPages && !budget.spent) {
    const batch: { url: string; depth: number }[] = [];
    while (batch.length < CRAWL_CONCURRENCY && queue.length > 0 && pages.length + batch.length < maxPages) {
      const item = strategy === "dfs" ? queue.pop()! : queue.shift()!;
      const key = normalizeUrl(item.url);
      if (visited.has(key)) continue;
      visited.add(key);
      if (item.depth > 0 && !shouldCrawlUrl(item.url, selectPatterns, excludePatterns)) continue;
      batch.push(item);
    }
    if (batch.length === 0) break;
    const reads = await Promise.all(batch.map(async (item) => {
      try {
        const resp = await directGet(item.url, "crawl", TIMEOUTS.CRAWL_STATIC, budget);
        const finalUrl = finalUrlOf(resp, item.url);
        if (item.depth === 0) {
          // The root is always alone in the first batch. Every redirect hop was SSRF-checked
          // (fetchWithRetry's beforeRedirect), so the crawl continues on the site it landed on.
          if (finalUrl !== item.url) rootFinal = finalUrl;
          baseHost = siteHost(finalUrl);
        } else if (siteHost(finalUrl) !== baseHost) {
          throw new PlainReadFailure("off_site", undefined, finalUrl);
        }
        const kind = bodyKindOf(resp, finalUrl);
        if (kind !== "html") throw new PlainReadFailure(kind === "binary" ? "unreadable" : "not_html");
        return { item, html: resp.data as string, finalUrl };
      } catch (err) {
        const f = classifyFetchError(err);
        if (f.reason !== "read_budget") failures.push(f); // the budget ends the call; it is not a page failure
        return null;
      }
    }));
    for (const r of reads) {
      if (!r) continue;
      const finalKey = normalizeUrl(r.finalUrl);
      if (landed.has(finalKey)) continue;
      landed.add(finalKey);
      visited.add(finalKey);
      const text = extractMainContent(r.html, r.finalUrl, CRAWL_PAGE_CHARS);
      const words = wordCount(text);
      const problem = htmlPageProblem(r.html, words, { url: r.item.url, finalUrl: r.finalUrl });
      if (problem) { failures.push(new PlainReadFailure(problem)); continue; }
      pages.push({ url: r.finalUrl, title: extractTitle(r.html), text, depth: r.item.depth, words });
      for (const link of extractLinks(r.html, r.finalUrl)) {
        try {
          if (siteHost(link) === baseHost && !visited.has(normalizeUrl(link)) && isContentLink(link)
              && shouldCrawlUrl(link, selectPatterns, excludePatterns)) {
            queue.push({ url: link, depth: r.item.depth + 1 });
          }
        } catch { /* invalid URL */ }
      }
    }
  }

  if (pages.length === 0) {
    const first = failures[0] ?? new PlainReadFailure(budget.spent ? "read_budget" : "empty");
    const { reasonLine, instruction } = failureLines(params.url, first);
    if (params.format === "json") {
      return toolFailure(JSON.stringify({ status: "failed", root_url: params.url, ...(rootFinal ? { root_final_url: rootFinal } : {}), reason_code: first.reason, reason: reasonLine, agent_instruction: instruction }, null, 2));
    }
    return toolFailure([`## Site could not be crawled`, `root: ${params.url}`, ...(rootFinal ? [`root_final_url: ${rootFinal}`] : []), `reason: ${reasonLine}`, ``, `agent_instruction: ${instruction}`].join("\n"));
  }

  const perPage = Math.max(200, Math.floor(CRAWL_TOTAL_CHARS / pages.length));
  const shown = pages.map((p) => ({ ...p, ...truncate(p.text, perPage) }));
  const totalWords = pages.reduce((s, p) => s + p.words, 0);
  // Round 6: a call ended by the read budget is a PARTIAL result, with its reason — not a failure.
  const stopped = budget.spent ? `${FAILURE_REASONS.read_budget.text}; the pages below were read before it` : null;
  const instruction = stopped
    ? `Crawl stopped early: ${pages.length} page(s) read with plain HTTP requests before ${FAILURE_REASONS.read_budget.text}. Tell the user the crawl is partial; for more, crawl a narrower section (select_paths) or read single pages with novada_extract.`
    : `Crawl complete: ${pages.length} page(s) read with plain HTTP requests. Use novada_extract on one URL for its full text.`;
  if (params.format === "json") {
    return JSON.stringify({
      status: "ok",
      root_url: params.url,
      ...(rootFinal ? { root_final_url: rootFinal } : {}),
      pages_crawled: pages.length,
      strategy,
      total_words: totalWords,
      failed: failures.length,
      ...(stopped ? { stopped_early: true, stop_reason: stopped } : {}),
      pages: shown.map((p) => ({ url: p.url, title: p.title, depth: p.depth, word_count: p.words, text: p.text, text_truncated: p.truncated })),
      agent_instruction: instruction,
    }, null, 2);
  }
  const lines = [
    `## Crawl Results`,
    `root: ${params.url}`,
    ...(rootFinal ? [`root_final_url: ${rootFinal}`] : []),
    `pages:${pages.length} | strategy:${strategy} | total_words:${totalWords} | failed:${failures.length}`,
    ...(stopped ? [`stopped: ${stopped}`] : []),
    `agent_instruction: ${instruction}`,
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

export async function plainMap(params: MapParams): Promise<string> {
  const limit = Math.min(params.limit ?? 50, MAP_MAX_URLS);
  const maxDepth = params.max_depth ?? 2;
  const root = new URL(params.url);
  // R3: re-based on where the root landed if it redirects (link-following step below).
  let baseHost = siteHost(params.url);
  let rootFinal = null as string | null;
  const tokens = params.search ? tokenizeSearch(params.search) : [];
  const hostOk = (u: string): boolean => {
    try {
      const h = siteHost(u);
      return h === baseHost || (params.include_subdomains === true && h.endsWith(`.${baseHost}`));
    } catch { return false; }
  };
  const found = new Set<string>();
  const add = (u: string): void => {
    if (found.size < limit && hostOk(u) && matchesSearchTokens(u, tokens)) found.add(u);
  };

  // 1) sitemap (robots.txt → sitemap.xml), read with the same direct GET
  const budget = new ByteBudget(CALL_BYTE_BUDGET);
  const sitemapFetch = (u: string, _k: string | undefined, o: { timeout: number }) => directGet(u, "map", o.timeout, budget);
  // Round 6 (resource bound): only URLs this call will list are collected, and discovery stops
  // reading sitemaps once `limit` of them are in hand (discoverViaSitemap's maxUrls + keep).
  const readSitemap = async (origin: string): Promise<void> => {
    const kept = new Set<string>();
    const keep = (u: string): boolean => {
      if (kept.has(u) || found.has(u) || !hostOk(u) || !matchesSearchTokens(u, tokens)) return false;
      kept.add(u);
      return true;
    };
    try {
      for (const u of await discoverViaSitemap(origin, undefined, limit - found.size, sitemapFetch, keep)) add(u);
    } catch { /* no sitemap */ }
  };
  let source = "sitemap";
  await readSitemap(root.origin);

  // 2) the root, read once: re-based on where it landed; then link-following, depth-bounded
  let rootFailure: PlainReadFailure | null = null;
  if (found.size === 0) {
    source = "links";
    const deadline = Date.now() + MAP_DEADLINE_MS;
    const seen = new Set<string>([normalizeUrl(params.url)]);
    const readHtml = async (u: string): Promise<{ u: string; html: string; finalUrl: string } | null> => {
      try {
        const resp = await directGet(u, "map", TIMEOUTS.CRAWL_STATIC, budget);
        const finalUrl = finalUrlOf(resp, u);
        const kind = bodyKindOf(resp, finalUrl);
        if (kind !== "html") {
          if (u === params.url) rootFailure = new PlainReadFailure(kind === "binary" ? "unreadable" : "not_html");
          return null;
        }
        return { u, html: resp.data as string, finalUrl };
      } catch (err) {
        const f = classifyFetchError(err);
        if (u === params.url && f.reason !== "read_budget") rootFailure = f; // the budget is reported as a partial result
        return null;
      }
    };
    const collectLinks = (r: { html: string; finalUrl: string }, next: string[]): void => {
      for (const link of extractLinks(r.html, r.finalUrl)) {
        const key = normalizeUrl(link);
        if (seen.has(key) || !hostOk(link) || !isContentLink(link)) continue;
        seen.add(key);
        add(link);
        next.push(link);
      }
    };
    let frontier: string[] = [];
    const rootRead = await readHtml(params.url);
    if (rootRead) {
      // Every redirect hop was SSRF-checked (fetchWithRetry's beforeRedirect): map the site the root landed on.
      if (rootRead.finalUrl !== params.url) rootFinal = rootRead.finalUrl;
      baseHost = siteHost(rootRead.finalUrl);
      seen.add(normalizeUrl(rootRead.finalUrl));
      // N6 (round 5): a root that landed on another origin — that origin's sitemap is the site's sitemap.
      const finalOrigin = new URL(rootRead.finalUrl).origin;
      if (finalOrigin !== root.origin) {
        await readSitemap(finalOrigin);
        if (found.size > 0) source = "sitemap";
      }
      if (found.size === 0) {
        if (definitiveChallenge(rootRead.html, { url: params.url, finalUrl: rootRead.finalUrl })) {
          rootFailure = new PlainReadFailure("check_page");
        } else {
          // R5: a suspect root (challengeSuspect) still gives its links; the neutral failure is
          // served only if no same-site link is found at all.
          if (challengeSuspect(rootRead.html)) rootFailure = new PlainReadFailure(looksLikeJsShell(rootRead.html) ? "needs_javascript" : "ambiguous_page");
          collectLinks(rootRead, frontier);
        }
      }
    }
    for (let depth = 1; depth <= maxDepth && frontier.length > 0 && found.size < limit && Date.now() < deadline && !budget.spent; depth++) {
      const next: string[] = [];
      for (let i = 0; i < frontier.length && found.size < limit && Date.now() < deadline && !budget.spent; i += CRAWL_CONCURRENCY) {
        const reads = await Promise.all(frontier.slice(i, i + CRAWL_CONCURRENCY).map(readHtml));
        for (const r of reads) if (r) collectLinks(r, next);
      }
      frontier = next;
    }
  }

  const urls = [...found];
  if (urls.length === 0 && rootFailure) {
    const { reasonLine, instruction } = failureLines(params.url, rootFailure);
    return toolFailure([`## Site could not be mapped`, `root: ${params.url}`, ...(rootFinal ? [`root_final_url: ${rootFinal}`] : []), `reason: ${reasonLine}`, ``, `agent_instruction: ${instruction}`].join("\n"));
  }
  // Round 6: a call ended by the read budget is a PARTIAL result, with its reason — not a failure.
  const instruction = budget.spent
    ? `agent_instruction: The map stopped early (${FAILURE_REASONS.read_budget.text}), so this list is partial${urls.length === 0 ? " and empty: the site's sitemaps used the budget before any URL of this site was found" : ""}. Tell the user; for a smaller read, map a section URL or crawl the start page with novada_crawl.`
    : urls.length === 0
      ? `agent_instruction: No same-site links were found with plain HTTP requests. The site may build its links with JavaScript, which a plain request does not run.`
      : `agent_instruction: Pick the URLs you need and read them with novada_extract (one page) or novada_crawl (a section).`;
  return [
    `## Site Map`,
    `root: ${params.url}`,
    ...(rootFinal ? [`root_final_url: ${rootFinal}`] : []),
    `urls:${urls.length} | source:${source}${params.search ? ` | search:"${params.search}"` : ""}`,
    ...(budget.spent ? [`stopped: ${FAILURE_REASONS.read_budget.text}; the list below is partial`] : []),
    instruction,
    ``,
    ...urls.map((u) => `- ${u}`),
  ].join("\n");
}

// ─── Account (claude surface): wallet balance only (owner 2026-12-11) ─────────
// The DATA returned by the wallet endpoints is passed through unchanged; only
// the hint lines around it are this surface's own (the catalog hints point at
// sections and tools this surface does not list).

const ACCOUNT_SECTIONS = ["balance"] as const;

export async function plainAccount(params: AccountParams, apiKey?: string): Promise<string> {
  const section = (params.section ?? "balance") as string;
  if (!(ACCOUNT_SECTIONS as readonly string[]).includes(section)) {
    throw makeNovadaError(NovadaErrorCode.INVALID_PARAMS, `section must be one of: ${ACCOUNT_SECTIONS.join(", ")}.`);
  }
  const format = params.format === "json" ? "json" : "card";
  let raw: string;
  try {
    raw = await novadaWalletBalance({} as never, apiKey);
  } catch (err) {
    if (isAuthFailure(err)) throw err;
    const reason = shortReason(err);
    return toolFailure([
      "## Account data unavailable",
      "",
      `Your Novada account data could not be read right now${reason ? ` (${reason})` : ""}. The balance is also shown at https://dashboard.novada.com/wallet/.`,
      "",
      "agent_instruction: Tell the user the account data is temporarily unavailable; this is not a problem with their key.",
    ].join("\n"));
  }
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  delete parsed.agent_instruction;
  if (format === "json") return JSON.stringify(parsed, null, 2);
  const data = parsed.data as Record<string, unknown> | undefined;
  const balance = typeof data?.balance === "number" ? data.balance : undefined;
  const currency = typeof data?.currency === "string" ? data.currency : "";
  if (balance === undefined) return "**Wallet balance:** unavailable";
  return `## Wallet Balance\n\n**${currency}${balance.toFixed(2)}** available *(currency as shown in your dashboard)*`;
}
