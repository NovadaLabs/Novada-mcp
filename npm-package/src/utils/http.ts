import https from "https";
import crypto from "crypto";
import axios, { AxiosError, AxiosRequestConfig, AxiosResponse } from "axios";
import { classifyBusinessCode, makeNovadaError, NovadaErrorCode } from "../_core/errors.js";
import { WEB_UNBLOCKER_BASE, JS_DETECTION_THRESHOLD, TIMEOUTS, VERSION } from "../config.js";
import { getProxyCredentials, getResidentialProxyCredentials, resolveProxyCredentials, getWebUnblockerKey } from "./credentials.js";
import { assertUrlSafe, safeLookup } from "./ssrf.js";
import { currentFetchPolicy, refuseUnderFetchPolicy } from "./fetch-policy.js";
import { logRequest } from "../_core/request-log.js";
import { isPdfResponse, hasPdfSignature } from "./pdf.js";
import { isGoogleRedirectHost } from "./google_redirect.js";

const _sharedHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 10 });

/**
 * NOV-321: per-request telemetry headers (`x-mcp-*`) attached to every outbound
 * Novada API request. These let the Novada backend attribute traffic to the MCP
 * server, the calling tool, and a single process/session without carrying any
 * secret or PII.
 *
 *  - x-mcp-client:  server identity + version, e.g. "novada-mcp/0.8.2".
 *  - x-mcp-session: an opaque, in-process random id, regenerated each process
 *    start. Lets the backend group a session's requests; it is NOT a user id and
 *    never leaves as anything but a random hex string.
 *  - x-mcp-tool:    the originating MCP tool ("extract", "search", …), threaded
 *    through the fetch helpers' `tool` option. Best-effort: "unknown" if a caller
 *    doesn't supply it.
 */
const MCP_CLIENT_ID = `novada-mcp/${VERSION}`;
const MCP_SESSION_ID = crypto.randomBytes(8).toString("hex");

/**
 * Build the x-mcp-* header set for a given calling tool. client/session are
 * process-stable; only the tool varies per call.
 */
export function telemetryHeaders(tool: string | undefined): Record<string, string> {
  return {
    "x-mcp-client": MCP_CLIENT_ID,
    "x-mcp-session": MCP_SESSION_ID,
    "x-mcp-tool": tool ?? "unknown",
  };
}

/**
 * Internal extension of AxiosRequestConfig carrying the MCP-specific options that
 * the fetch helpers consume but axios must never see (`tool` for telemetry/logging;
 * `__noLog` to suppress duplicate request-log lines when a public helper delegates
 * to fetchWithRetry internally). Stripped before any axios call.
 */
type FetchExtras = { tool?: string; __noLog?: boolean };

/**
 * `safeLookup` is the DNS-rebinding guard (utils/ssrf.ts). Its runtime shape matches what
 * axios calls, but axios types `family` as the literal union 4|6 whereas Node's dns types
 * it as `number`; the structural difference is purely nominal, so we cast once here and use
 * the typed alias on every request config.
 */
const SAFE_LOOKUP = safeLookup as unknown as AxiosRequestConfig["lookup"];

/**
 * axios `beforeRedirect` hook: re-validate every 3xx redirect target against the SSRF
 * blocklist. Without this, a Zod-validated public URL can 30x-redirect to
 * http://169.254.169.254/ or http://localhost/ and the request would still be issued.
 * Throwing here aborts the redirect chain. Spread into every axios config that follows
 * redirects (maxRedirects > 0).
 */
function beforeRedirect(options: { protocol?: string; hostname?: string; href?: string }): void {
  const target = options.href ?? `${options.protocol ?? "https:"}//${options.hostname ?? ""}`;
  assertUrlSafe(target, "redirect target");
}

export const SSL_ERROR_CODES: ReadonlySet<string> = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

// Rotate through 3 realistic Chrome UAs to appear more human
const BROWSER_USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
];

function getRandomUA(): string {
  return BROWSER_USER_AGENTS[Math.floor(Math.random() * BROWSER_USER_AGENTS.length)];
}

/** @deprecated Use getRandomUA() for content fetches. Kept for interface compatibility. */
export const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 1000;

/**
 * #2 (2026-11-19, follow-up to #4): #4 made the fetch byte-exact but the DECODE
 * was still hardcoded `buf.toString("utf-8")` — correct for the overwhelming
 * majority of pages, but it mojibakes any page served in a legacy charset
 * (Shift_JIS/EUC-JP Japanese sites, GBK/GB2312/GB18030 Chinese sites,
 * windows-1252 Western European sites that omit/lie about their charset in a
 * way old browsers tolerated). Same precedence every browser uses: (1) the
 * `Content-Type` header's own `charset=` param, (2) a sniffed `<meta charset>`
 * or `<meta http-equiv="Content-Type" content="...charset=...">` tag, (3) UTF-8
 * default — unchanged behavior for the common case where none of the above
 * disagree with UTF-8.
 */
const META_CHARSET_SNIFF_BYTES = 1024;
const META_CHARSET_RE = /<meta[^>]+charset\s*=\s*["']?\s*([a-z0-9_-]+)/i;
const META_HTTP_EQUIV_CHARSET_RE = /<meta[^>]+http-equiv\s*=\s*["']?content-type["']?[^>]*content\s*=\s*["'][^"']*charset=([a-z0-9_-]+)/i;

/**
 * Resolve the charset to decode with, from (1) Content-Type header, else
 * (2) a `<meta charset>`/`<meta http-equiv>` tag sniffed from the raw bytes,
 * else (3) "utf-8". The sniff decodes only the first `META_CHARSET_SNIFF_BYTES`
 * bytes as latin1 (1 byte → 1 code unit, so it can never corrupt the tag
 * itself) — safe because `<meta charset=...>` is pure ASCII syntax in every
 * encoding this function is ever asked to detect (Shift_JIS, GBK/GB18030,
 * EUC-KR, windows-1252 are all ASCII-compatible in their single-byte range).
 */
export function detectCharset(buf: Buffer, contentType: string): string {
  const headerMatch = /charset=([a-z0-9_-]+)/i.exec(contentType);
  if (headerMatch) return headerMatch[1].toLowerCase();
  const head = buf.subarray(0, META_CHARSET_SNIFF_BYTES).toString("latin1");
  const metaMatch = META_CHARSET_RE.exec(head) ?? META_HTTP_EQUIV_CHARSET_RE.exec(head);
  if (metaMatch) return metaMatch[1].toLowerCase();
  return "utf-8";
}

/**
 * #2 Round 2 (2026-11-20, CI failure on Node 20, PR #61): Node's `TextDecoder`
 * is ICU-backed and correct for windows-1252 on Node 22.23.5+/24 — but on
 * Node 20.20.2 (the floor this package's `engines.node` actually claims)
 * `new TextDecoder("windows-1252")` silently falls back to a plain byte-is-
 * codepoint mapping for 0x80-0x9F instead of windows-1252's real remapping
 * (confirmed: byte 0x80 decodes to U+0080 on Node 20.20.2, not € U+20AC).
 * The docstring above previously claimed TextDecoder "supports every label
 * on Node 20+" — that was wrong for this one encoding family; corrected here.
 *
 * Every WHATWG label that the Encoding Standard's own alias table points at
 * "windows-1252" is affected — including, confusingly, "iso-8859-1"/"latin1"
 * themselves: the spec deliberately treats those labels as windows-1252 for
 * web-compat (NOT the real ISO/IEC 8859-1 table), so a page honestly
 * labelled iso-8859-1 is supposed to get windows-1252's €, not a C1 control
 * code point at 0x80. Fixed by decoding this one family ourselves — a
 * 32-entry table for the only range where windows-1252 differs from a plain
 * byte-as-codepoint mapping — instead of trusting TextDecoder for it. Every
 * OTHER charset (shift_jis, gbk, euc-kr, big5, ...) is unaffected and still
 * goes through TextDecoder exactly as before.
 */
const WINDOWS_1252_LABELS = new Set([
  "ansi_x3.4-1968", "ascii", "cp1252", "cp819", "csisolatin1", "ibm819",
  "iso-8859-1", "iso-ir-100", "iso8859-1", "iso88591", "iso_8859-1",
  "iso_8859-1:1987", "l1", "latin1", "us-ascii", "windows-1252", "x-cp1252",
]);

/**
 * windows-1252's remapping table for bytes 0x80-0x9F (WHATWG Encoding
 * Standard, "windows-1252" index — https://encoding.spec.whatwg.org/#legacy-single-byte-encodings).
 * Every byte below 0x80 and at/above 0xA0 decodes to its own value as a code
 * point (plain Latin-1 identity) — the ONLY range covered by this table is
 * where windows-1252 differs from that identity mapping. Index 0 = byte
 * 0x80. Five entries (0x81, 0x8D, 0x8F, 0x90, 0x9D) are the spec's
 * intentionally-undefined indexes; real content essentially never contains
 * these bytes, but the decoder must still be total, so — exactly as the
 * spec's own decoder algorithm does for an undefined index — they fall back
 * to the C1 control code point at that same byte value.
 */
const WINDOWS_1252_0x80_TO_0x9F: readonly number[] = [
  0x20ac, 0x0081, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021,
  0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008d, 0x017d, 0x008f,
  0x0090, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
  0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x009d, 0x017e, 0x0178,
];

/** Decode a buffer as windows-1252 ourselves (see WINDOWS_1252_LABELS'
 *  doc comment for why TextDecoder can't be trusted for this one family on
 *  every supported Node runtime). Every code point here fits in one UTF-16
 *  code unit (no surrogate pairs), so a plain `String.fromCharCode` per byte
 *  is correct, not just an approximation. */
export function decodeWindows1252(buf: Buffer): string {
  const chars = new Array<string>(buf.length);
  for (let i = 0; i < buf.length; i++) {
    const byte = buf[i];
    const code = byte >= 0x80 && byte <= 0x9f ? WINDOWS_1252_0x80_TO_0x9F[byte - 0x80] : byte;
    chars[i] = String.fromCharCode(code);
  }
  return chars.join("");
}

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
export function decodeHtmlBuffer(buf: Buffer, contentType: string): string {
  const charset = detectCharset(buf, contentType);
  if (charset === "utf-8" || charset === "utf8") return buf.toString("utf-8");
  if (WINDOWS_1252_LABELS.has(charset)) return decodeWindows1252(buf);
  try {
    return new TextDecoder(charset).decode(buf);
  } catch {
    return buf.toString("utf-8");
  }
}

/**
 * #4 (2026-11-19): axios's default responseType ('json', falling back to its own
 * string decode on parse failure) reads the socket as text — for a real PDF
 * (irs.gov/pub/irs-pdf/f1040.pdf, a SEC 10-K PDF) this silently drops ~3% of the
 * bytes (invalid-UTF-8 continuation sequences collapse to the replacement
 * character) and corrupts the xref/trailer table, which is exactly why pdf-parse
 * then throws "Invalid Root reference" — the fetch "succeeded" but the bytes it
 * handed to the parser were never the real file.
 *
 * Fix: always fetch as `arraybuffer` (the only responseType that preserves every
 * byte) and decode HERE, once, immediately after the response headers are known —
 * PDF responses (by Content-Type OR a `.pdf` URL, the same two-signal check
 * extract.ts already uses via isPdfResponse) keep the raw Buffer; everything else
 * is decoded via decodeHtmlBuffer (#2 above) using the page's actual charset
 * instead of an unconditional UTF-8 decode.
 */
function normalizeResponseBody<T>(resp: AxiosResponse<T>, url: string): AxiosResponse {
  const data = resp.data as unknown;
  // Only a raw-byte container (what a real `responseType: "arraybuffer"` axios call
  // always hands back) needs the PDF-vs-text decision below. A string or an
  // already-parsed object is passed through untouched — the mocked-transport test
  // suite (and any caller whose `axiosOptions` spread overrides responseType back to
  // axios's default 'json') injects exactly those shapes directly, bypassing the real
  // network decode this function exists to fix; treating them as raw bytes would
  // crash (`Buffer.from(plainObject)`) instead of leaving pre-decoded content alone.
  const isRawBytes = Buffer.isBuffer(data) || data instanceof ArrayBuffer || ArrayBuffer.isView(data as ArrayBufferView);
  if (!isRawBytes) return resp as AxiosResponse;
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
  const contentType = String((resp.headers as Record<string, string>)?.["content-type"] ?? "");
  // Under a fetch policy (the direct-fetch reader, claude surface) the bytes decide, not the
  // address: a body with the %PDF- signature or a PDF content type is kept as bytes (round 5,
  // N5: a PDF behind a redirect or a generic octet-stream type), and a ".pdf" address that
  // answers with an HTML page is decoded as that page (round 6, 4b). Without a policy
  // (default /mcp) the decision is unchanged.
  const keepBytes = currentFetchPolicy() !== undefined
    ? hasPdfSignature(buf) || contentType.toLowerCase().includes("application/pdf")
    : isPdfResponse(url, contentType);
  (resp as AxiosResponse).data = keepBytes ? buf : decodeHtmlBuffer(buf, contentType);
  return resp as AxiosResponse;
}

/**
 * Direct fetch policy (utils/fetch-policy.ts), applied at this lowest chokepoint:
 * every request made under a policy carries the policy's ONE fixed User-Agent
 * (never a rotated one), never uses a proxy (`proxy:false` also disables axios'
 * HTTP(S)_PROXY env pickup) and never a caller-supplied connection agent — a
 * caller that asks for a proxy or an agent is refused. No policy = options
 * returned untouched (byte-identical behaviour for every other surface).
 */
const POLICY_MAX_BODY_BYTES = 10 * 1024 * 1024;

/** True for a TLS certificate-verification failure (the SSL_ERROR_CODES class). */
export function isTlsCertificateError(error: unknown): boolean {
  return error instanceof AxiosError && SSL_ERROR_CODES.has((error.cause as NodeJS.ErrnoException)?.code ?? error.code ?? "");
}

function positiveOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function applyFetchPolicy<T extends Partial<AxiosRequestConfig>>(opts: T, tool: string | undefined): T {
  const policy = currentFetchPolicy();
  if (!policy) return opts;
  if (opts.proxy || opts.httpAgent || opts.httpsAgent) refuseUnderFetchPolicy("proxy");
  return {
    ...opts,
    headers: {
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.5",
      "Accept-Encoding": "gzip, deflate, br",
      "Connection": "keep-alive",
      ...telemetryHeaders(tool),
      ...((opts.headers ?? {}) as Record<string, string>),
      "User-Agent": policy.userAgent,
    },
    proxy: false,
    // F2: bounded on EVERY policy request (after the caller's options — a caller cannot lift it).
    // Round 6: a caller may lower it (the plain reader's per-call byte budget), never raise it.
    maxContentLength: Math.min(POLICY_MAX_BODY_BYTES, positiveOr(opts.maxContentLength, POLICY_MAX_BODY_BYTES)),
    maxBodyLength: POLICY_MAX_BODY_BYTES,
  };
}

/** HTTP GET with exponential backoff retry on 429/503/network errors */
export async function fetchWithRetry(
  url: string,
  options: Partial<AxiosRequestConfig> & FetchExtras = {},
  retries: number = MAX_RETRIES
): Promise<AxiosResponse> {
  // SSRF chokepoint: every fetch (incl. runtime-discovered URLs) is re-validated here,
  // not just at the Zod boundary. beforeRedirect re-checks each 3xx hop.
  assertUrlSafe(url);
  // Strip MCP-only extras before they reach axios; keep them for telemetry/logging.
  const { tool, __noLog, ...callerAxiosOptions } = options;
  // Fetch policy (see applyFetchPolicy): fixed UA, no proxy, no caller agents.
  const axiosOptions = applyFetchPolicy(callerAxiosOptions, tool);
  const startMs = Date.now();
  try {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const resp = await axios.get(url, {
          headers: {
            "User-Agent": getRandomUA(),
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.5",
            "Accept-Encoding": "gzip, deflate, br",
            "Connection": "keep-alive",
            ...telemetryHeaders(tool),
          },
          timeout: TIMEOUTS.STATIC_FETCH,
          maxRedirects: 5,
          beforeRedirect,
          maxContentLength: 10 * 1024 * 1024, // 10MB cap — prevents OOM on huge pages
          maxBodyLength: 10 * 1024 * 1024,
          httpsAgent: _sharedHttpsAgent,
          ...axiosOptions,
          // #4: byte-exact fetch (see normalizeResponseBody doc comment above). Placed
          // after the spread, same as `lookup`, so a caller option can never disable it.
          responseType: "arraybuffer",
          // DNS-rebinding guard: re-check the RESOLVED IP before connect. Placed after the
          // spread so a caller option can never disable it. On proxied requests this resolves
          // the (public) proxy host; on direct requests it resolves the real target.
          lookup: SAFE_LOOKUP,
        });
        normalizeResponseBody(resp, url);
        if (!__noLog) logRequest({ tool: tool ?? "unknown", url, status: resp.status, ms: Date.now() - startMs, mode: "static" });
        return resp;
      } catch (error) {
        // Intercept 10MB cap violation and surface an actionable error
        if (error instanceof AxiosError && error.message?.toLowerCase().includes("maxcontentlength")) {
          throw new Error(
            `Response from ${url} exceeds the 10MB content limit. This is usually a binary file, a very large page, or a misconfigured server. ` +
            "Try a more specific subpage URL, or use novada_map to find the exact page you need."
          );
        }
        // SSL error: retry once ignoring certificate validation — common for small Chinese sites with expired/self-signed certs
        if (error instanceof AxiosError && SSL_ERROR_CODES.has((error.cause as NodeJS.ErrnoException)?.code ?? error.code ?? "")) {
          // F2: under a fetch policy there is no second, unverified request —
          // the caller reports the certificate failure honestly.
          if (currentFetchPolicy()) throw error;
          const resp = await axios.get(url, {
            headers: {
              "User-Agent": getRandomUA(),
              "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
              "Accept-Language": "en-US,en;q=0.5",
              "Accept-Encoding": "gzip, deflate, br",
              "Connection": "keep-alive",
              ...telemetryHeaders(tool),
            },
            maxRedirects: 5,
            beforeRedirect,
            // Round 8 (B4, owner-approved): the same 10 MB body cap as the primary GET above —
            // this second request had none, so its body was bounded only by process memory.
            maxContentLength: 10 * 1024 * 1024,
            maxBodyLength: 10 * 1024 * 1024,
            httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 10, rejectUnauthorized: false }),
            ...axiosOptions,
            responseType: "arraybuffer", // #4: same byte-exact fetch as the primary GET above.
            lookup: SAFE_LOOKUP, // DNS-rebinding guard (see main GET) — non-bypassable.
          }).catch((retryError: unknown) => {
            if (retryError instanceof AxiosError && retryError.message?.toLowerCase().includes("maxcontentlength")) {
              throw new Error(
                `Response from ${url} exceeds the 10MB content limit. This is usually a binary file, a very large page, or a misconfigured server. ` +
                "Try a more specific subpage URL, or use novada_map to find the exact page you need."
              );
            }
            throw retryError;
          });
          normalizeResponseBody(resp, url);
          if (!__noLog) logRequest({ tool: tool ?? "unknown", url, status: resp.status, ms: Date.now() - startMs, mode: "static" });
          return resp;
        }
        if (attempt === retries) throw error;
        const isRetryable =
          error instanceof AxiosError &&
          (error.response?.status === 429 ||
            error.response?.status === 503 ||
            !error.response);
        if (!isRetryable) throw error;
        const base = RETRY_BASE_DELAY_MS * Math.pow(2, attempt);
        const jitter = Math.random() * base;
        await new Promise((resolve) => setTimeout(resolve, Math.min(jitter, 30_000)));
      }
    }
    throw new Error(`Failed after ${retries + 1} attempts: ${url}`);
  } catch (err) {
    if (!__noLog) {
      const status = err instanceof AxiosError ? err.response?.status : undefined;
      logRequest({ tool: tool ?? "unknown", url, status, ms: Date.now() - startMs, mode: "static", error: err instanceof Error ? err.message : String(err) });
    }
    throw err;
  }
}

/**
 * Fetch a URL through Novada Residential Proxy (generic web fetch, no JS rendering).
 * Uses NOVADA_PROXY_USER / NOVADA_PROXY_PASS / NOVADA_PROXY_ENDPOINT env vars.
 * Falls back to direct fetch if proxy env vars are not set.
 *
 * Note: _apiKey param is kept for interface compatibility but unused.
 * For JS-rendered pages use fetchWithRender; for platform scrapers use the /request endpoint.
 */
// Session-level circuit breaker: skip proxy once we know it's unavailable this session.
// Auto-resets after PROXY_CIRCUIT_RESET_MS to recover from transient failures.
// Keyed by "${tier}:${endpoint}" so residential and datacenter tiers maintain independent
// circuit states even when they share the same endpoint (residential fallback scenario).
interface CircuitState {
  available: boolean | null;
  disabledAt: number | null;
}
const proxyCircuits = new Map<string, CircuitState>();
const PROXY_CIRCUIT_RESET_MS = 5 * 60 * 1000; // 5 minutes

function getCircuit(tier: string, endpoint: string): CircuitState {
  const key = `${tier}:${endpoint}`;
  let state = proxyCircuits.get(key);
  if (!state) {
    state = { available: null, disabledAt: null };
    proxyCircuits.set(key, state);
  }
  return state;
}

export async function fetchViaProxy(
  url: string,
  apiKey: string | undefined,
  options: Partial<AxiosRequestConfig> & { proxyTier?: "residential" | "datacenter" } & FetchExtras = {}
): Promise<AxiosResponse> {
  // Fetch policy: a proxied fetch is never made under a direct-fetch policy.
  refuseUnderFetchPolicy("proxy");
  // SSRF chokepoint (also guards runtime-discovered URLs: sitemap/robots/llms.txt/BFS).
  assertUrlSafe(url);
  const { proxyTier, tool, __noLog, ...axiosOptionsRaw } = options;
  // Inner fetchWithRetry calls carry telemetry (tool) but suppress their own log line
  // (__noLog) — this wrapper emits exactly one request-log entry per logical proxy fetch,
  // regardless of how many direct/proxy/race sub-fetches it spawns.
  const axiosOptions = { ...axiosOptionsRaw, tool, __noLog: true as const };
  const _proxyStartMs = Date.now();
  // Emit one request-log line for the resolved proxy fetch, then hand the response back.
  const _logOk = (resp: AxiosResponse): AxiosResponse => {
    logRequest({ tool: tool ?? "unknown", url, status: resp.status, ms: Date.now() - _proxyStartMs, mode: "proxy" });
    return resp;
  };
  // Credentials: use residential creds if proxyTier === "residential", else resolve via apiKey.
  // resolveProxyCredentials(apiKey) prefers caller-supplied key for auto-fetch so on the hosted
  // server the caller's account is billed, not the server account.
  let effectiveTier = proxyTier ?? "datacenter";
  const proxyCreds = proxyTier === "residential"
    ? (() => {
        const residentialSpecific = process.env.NOVADA_RESIDENTIAL_PROXY_USER &&
          process.env.NOVADA_RESIDENTIAL_PROXY_PASS &&
          process.env.NOVADA_RESIDENTIAL_PROXY_ENDPOINT;
        if (!residentialSpecific) {
          console.warn(
            "[novada-mcp] NOVADA_RESIDENTIAL_PROXY_* env vars not set — " +
            "falling back to datacenter proxy credentials for residential tier. " +
            "Set NOVADA_RESIDENTIAL_PROXY_USER/PASS/ENDPOINT to use dedicated residential proxies."
          );
          effectiveTier = "datacenter";
        }
        return getResidentialProxyCredentials();
      })()
    : await resolveProxyCredentials(apiKey);
  const proxyUser = proxyCreds?.user;
  const proxyPass = proxyCreds?.pass;
  const proxyEndpoint = proxyCreds?.endpoint;

  try {
  if (proxyUser && proxyPass && proxyEndpoint) {
    const circuit = getCircuit(effectiveTier, proxyEndpoint);

    // Auto-reset circuit breaker after TTL (recovers from transient failures)
    if (circuit.available === false && circuit.disabledAt !== null && Date.now() - circuit.disabledAt > PROXY_CIRCUIT_RESET_MS) {
      circuit.available = null;
      circuit.disabledAt = null;
    }

    if (circuit.available === false) {
      return _logOk(await fetchWithRetry(url, axiosOptions));
    }

    const [proxyHost, proxyPortStr] = proxyEndpoint.split(":");
    const proxyPort = parseInt(proxyPortStr ?? "7777", 10);
    const proxyConfig = {
      host: proxyHost,
      port: proxyPort,
      auth: { username: proxyUser, password: proxyPass },
      protocol: "http",
    };

    if (circuit.available === true) {
      // Known-good: use proxy directly
      return _logOk(await fetchWithRetry(url, { headers: { "User-Agent": getRandomUA(), "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8", "Accept-Language": "en-US,en;q=0.5", "Accept-Encoding": "gzip, deflate, br", "Connection": "keep-alive" }, proxy: proxyConfig, timeout: TIMEOUTS.PROXY_FETCH, ...axiosOptions }));
    }

    // Unknown state: race proxy vs direct fetch — take the first successful response.
    // Probe proxy with 0 retries: a single failure is enough to mark circuit open and
    // fall back to direct without burning 3 retries × exponential backoff (~7s).
    const proxyProbeOptions = { headers: { "User-Agent": getRandomUA(), "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8", "Accept-Language": "en-US,en;q=0.5", "Accept-Encoding": "gzip, deflate, br", "Connection": "keep-alive" }, proxy: proxyConfig, timeout: TIMEOUTS.PROXY_FETCH, ...axiosOptions };
    const proxyFetch: Promise<AxiosResponse | null> = fetchWithRetry(url, proxyProbeOptions, 0)
      .then(r => { circuit.available = true; return r; })
      .catch((error: unknown) => {
        if (error instanceof AxiosError) {
          const status = error.response?.status;
          if (status === 407) {
            throw new Error(
              "Proxy authentication failed (HTTP 407). " +
              "Verify NOVADA_PROXY_USER and NOVADA_PROXY_PASS are correct. " +
              "Get credentials at: https://dashboard.novada.com → Residential Proxies → Endpoint Generator"
            );
          }
          if (status === 401 || status === 403) {
            throw error; // Auth failure — surface it, don't fall back
          }
        }
        circuit.available = false;
        circuit.disabledAt = Date.now();
        return null; // signal: proxy unavailable, caller will use directFetch result
      });

    const directFetch = fetchWithRetry(url, axiosOptions).catch((err: unknown) => {
      throw Object.assign(
        new Error(`Direct fetch failed: ${err instanceof Error ? err.message : String(err)}. Proxy circuit: ${circuit.available === false ? "open (disabled)" : "unknown"}`),
        { cause: err }
      );
    });

    // Use Promise.any semantics: whichever non-null result arrives first wins.
    // This lets directFetch resolve immediately if proxy fails fast (e.g., parse error),
    // without waiting for proxy to finish its full timeout window.
    const result = await Promise.any([
      proxyFetch.then(r => { if (r === null) throw new Error("proxy-unavailable"); return r; }),
      directFetch,
    ]).catch(async () => {
      // Both failed — last resort: return whatever we have (proxy null + direct error surfaced)
      const [proxyResult, directResult] = await Promise.allSettled([proxyFetch, directFetch]);
      if (proxyResult.status === "fulfilled" && proxyResult.value !== null) return proxyResult.value;
      if (directResult.status === "fulfilled") return directResult.value;
      throw directResult.status === "rejected" ? directResult.reason : new Error("All fetch paths failed");
    });
    return _logOk(result as AxiosResponse);
  }
  return _logOk(await fetchWithRetry(url, axiosOptions));
  } catch (err) {
    logRequest({ tool: tool ?? "unknown", url, status: err instanceof AxiosError ? err.response?.status : undefined, ms: Date.now() - _proxyStartMs, mode: "proxy", error: err instanceof Error ? err.message : String(err) });
    throw err;
  }
}

/**
 * Fetch a URL through Novada Web Unblocker (JS rendering, anti-bot bypass).
 * Endpoint: webunlocker.novada.com — uses NOVADA_WEB_UNBLOCKER_KEY (separate from scraper key).
 * Falls back to fetchViaProxy if web unblocker key is not configured.
 */
export async function fetchWithRender(
  url: string,
  scraperApiKey: string | undefined,
  options: Partial<AxiosRequestConfig> & { country?: string; proxyTier?: "residential" | "datacenter" } & FetchExtras = {}
): Promise<AxiosResponse> {
  // Fetch policy: no render/unblocker request is ever made under a direct-fetch policy.
  refuseUnderFetchPolicy("render");
  // SSRF chokepoint: validate the target before it is handed to the unblocker or the
  // proxy fallback. The unblocker POST itself targets Novada's own endpoint.
  assertUrlSafe(url);
  // Resolve web unblocker key via the credential store/env chain:
  //   store.webUnblockerKey → store.apiKey → NOVADA_WEB_UNBLOCKER_KEY → NOVADA_API_KEY
  // The store.apiKey path is the L3 unified-key fix: on the hosted server, withCredentials()
  // populates store.apiKey with the caller's key, so getWebUnblockerKey() returns it
  // without requiring a separate NOVADA_WEB_UNBLOCKER_KEY per-caller.
  // NOTE: scraperApiKey is the scraper-API key (different service) — never use it as the unblocker key.
  const unblockerKey = getWebUnblockerKey();
  const { country, proxyTier, tool, __noLog, ...axiosOptions } = options;
  const _renderStartMs = Date.now();

  if (unblockerKey) {
    // Web Unblocker API is intermittently flaky — inner data.code returns 403/502
    // on ~30% of requests even for simple targets. Retry up to 2 times on transient failures.
    const MAX_RETRIES = 2;
    let lastError: Error | null = null;

    try {
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        const params = new URLSearchParams();
        params.append("target_url", url);
        params.append("response_format", "html");
        params.append("js_render", "true");
        if (country) params.append("country", country);
        const resp = await axios.post(
          `${WEB_UNBLOCKER_BASE}/request`,
          params.toString(),
          {
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              "Authorization": `Bearer ${unblockerKey}`,
              ...telemetryHeaders(tool),
            },
            timeout: TIMEOUTS.RENDER,
            maxContentLength: 10 * 1024 * 1024,
            maxBodyLength: 10 * 1024 * 1024,
            httpsAgent: _sharedHttpsAgent,
            ...axiosOptions,
          }
        );
        // Response format: { code: 0, data: { code: 200, html: "...", msg, msg_detail } }
        // F10: outer code=5001 → PRODUCT_UNAVAILABLE — short-circuit immediately, no retries.
        // Retrying will not help: the product must be activated in the dashboard first.
        if (resp.data?.code === 5001 || resp.data?.data?.code === 5001) {
          throw new Error(
            `Web Unblocker not activated (code=5001) — render/js modes unavailable on this account. ` +
            `Activate at https://dashboard.novada.com/overview/web-unblocker/ or use render=static. ` +
            `Retrying will not help.`
          );
        }
        // Same for a refusal for an insufficient balance: typed, so the tools can report it as the cause.
        // The code alone decides; the message only counts when no page came back with it.
        const hasPage = Boolean(resp.data?.data?.html);
        for (const body of [resp.data, resp.data?.data]) {
          if (body?.code && classifyBusinessCode(Number(body.code), !hasPage && typeof body.msg === "string" ? body.msg : undefined) === NovadaErrorCode.INSUFFICIENT_BALANCE) {
            throw makeNovadaError(NovadaErrorCode.INSUFFICIENT_BALANCE, `Web Unblocker error (code ${Number(body.code)}): Insufficient balance`, `code ${Number(body.code)}`, Number(body.code));
          }
        }
        if (resp.data?.code === 0 && resp.data?.data?.html) {
          if (!__noLog) logRequest({ tool: tool ?? "unknown", url, status: resp.data.data.code ?? resp.status, ms: Date.now() - _renderStartMs, mode: "render" });
          return { ...resp, data: resp.data.data.html };
        }
        // Inner code check — outer code=0 but inner data.code indicates a transient error
        if (resp.data?.data?.code && resp.data.data.code !== 200) {
          const innerCode = resp.data.data.code;
          const innerMsg: string = resp.data.data.msg ?? "";
          // 503 "Faulted After Too Many Retries" means the unblocker already exhausted its
          // own internal retry budget — the target is genuinely hard (Cloudflare challenge,
          // bot detection, etc.). Retrying from our side wastes serverless budget and won't
          // succeed. Throw immediately so the caller can surface a useful error faster.
          // NOV-GB2: Part B — hosted render 503 fix.
          if (innerCode === 503 && innerMsg.toLowerCase().includes("faulted")) {
            throw new Error(
              `Web Unblocker error (503): ${innerMsg || "Faulted After Too Many Retries"} — ` +
              `the target rejected all render attempts. Use render="static" or the GitBook .md fallback instead.`
            );
          }
          // 403/429/500/502/503 are transient — retry
          if ([403, 429, 500, 502, 503].includes(innerCode) && attempt < MAX_RETRIES) {
            lastError = new Error(`Web Unblocker error (${innerCode}): ${innerMsg || "unknown"}`);
            const _base1 = Math.pow(2, attempt) * 1000;
            const _jitter1 = Math.random() * _base1;
            await new Promise(r => setTimeout(r, Math.min(_jitter1, 30_000)));
            continue;
          }
          throw new Error(`Web Unblocker error (${innerCode}): ${innerMsg || "unknown"}`);
        }
        if (resp.data?.code !== 0) {
          throw new Error(`Web Unblocker error: ${resp.data?.msg ?? "unknown"}`);
        }
        if (!__noLog) logRequest({ tool: tool ?? "unknown", url, status: resp.status, ms: Date.now() - _renderStartMs, mode: "render" });
        return resp;
      } catch (error) {
        if (error instanceof AxiosError && error.message?.toLowerCase().includes("maxcontentlength")) {
          throw new Error(
            `Web Unblocker response from ${url} exceeds the 10MB content limit. ` +
            "The rendered page may contain large embedded assets. Try a more specific subpage URL."
          );
        }
        // Retry on HTTP-level transient errors (502, 503, timeout)
        const status = (error as AxiosError)?.response?.status;
        if (status && [502, 503, 429].includes(status) && attempt < MAX_RETRIES) {
          lastError = error instanceof Error ? error : new Error(String(error));
          const _base2 = Math.pow(2, attempt) * 1000;
          const _jitter2 = Math.random() * _base2;
          await new Promise(r => setTimeout(r, Math.min(_jitter2, 30_000)));
          continue;
        }
        throw error;
      }
    }
    // All retries exhausted
    throw lastError ?? new Error("Web Unblocker failed after retries");
    } catch (err) {
      if (!__noLog) logRequest({ tool: tool ?? "unknown", url, status: err instanceof AxiosError ? err.response?.status : undefined, ms: Date.now() - _renderStartMs, mode: "render", error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  }

  // Fallback: no unblocker key configured — use proxy/direct fetch (best effort).
  // Thread tool through so the fallback proxy fetch still carries telemetry + logs once.
  return fetchViaProxy(url, scraperApiKey, { ...axiosOptions, ...(proxyTier ? { proxyTier } : {}), tool });
}

/** Detect if fetched HTML is a JS-required page (empty shell, Cloudflare, etc.) */
export function detectJsHeavyContent(html: string): boolean {
  if (!html || html.length < JS_DETECTION_THRESHOLD) return true;
  return hasJsShellMarker(html);
}

/**
 * The MARKER half of detectJsHeavyContent (extracted unchanged, 2026-12-11 claude surface
 * round 6): "enable JavaScript" texts, challenge-loop texts and empty app-root mount points.
 * detectJsHeavyContent = tiny/empty document OR one of these; the plain reader uses the
 * markers alone so a tiny page with no script is not called a JavaScript page.
 */
export function hasJsShellMarker(html: string): boolean {
  const lower = html.toLowerCase();
  const jsSignals = [
    "enable javascript",
    "please enable js",
    "javascript is required",
    "javascript must be enabled",
    "just a moment",
    "checking your browser",
    "ddos-guard",
    "ray id",
    "cf-browser-verification",
    "__cf_chl",
    "loading...</p>",
    'id="root"></div>',
    'id="app"></div>',
    // Single-quote variants emitted by React, Vue, and Angular scaffolds
    "id='root'></div>",
    "id='app'></div>",
    // Angular universal / Next.js hydration targets
    'id="__next"></div>',
    "id='__next'></div>",
  ];

  return jsSignals.some(signal => lower.includes(signal));
}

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
export function detectDefinitiveBotChallenge(html: string, urls?: BlockPageContext): boolean {
  if (!html) return false;
  const lower = html.toLowerCase();

  // --- Known challenge strings (each counts as 1 definitive signal) ---
  // ONLY strings that unambiguously indicate a bot challenge page.
  // Short/ambiguous patterns (ips.js, cd.js, _px, press & hold, akamaized)
  // moved to heuristic section below to avoid false positives.
  //
  // IMPORTANT — three patterns require STRUCTURAL context, not bare substring:
  //   "just a moment"  → only when it is the <title> AND a CF challenge element is present
  //   "ray id"         → only via class="ray-id" or "Ray ID: <hex>" inside a CF challenge block
  //                      (NOT in prose, NOT in CF error-page error sections)
  //   "datadome"       → only via challenge markers (dd_challenge div, /datadome/captcha/ action,
  //                      "powered by datadome" text); NOT the passive SDK <script src="js.datadome.co">
  const knownChallengeStrings = [
    // Cloudflare — structural tokens (unambiguous)
    "cf-browser-verification",
    "__cf_chl_opt",
    "cf_chl_",
    "__cf_bm",
    "checking your browser",
    // Akamai (specific bot-management cookies only — NOT "akamaized" which matches CDN asset URLs)
    "_abck",
    "bm_sz",
    "ak_bmsc",
    // Imperva / Incapsula
    "incap_ses_",
    "visid_incap_",
    "_incap_",
    // Generic (unambiguous)
    "please wait while we verify",
    "human verification",
    "human-challenge",
    // DataDome challenge page markers (not just the cookie name or SDK script src)
    "robot check",
    "enter the characters you see below",
    "sorry, we just need to make sure",
    // Amazon WAF
    "to discuss automated access to amazon data",
    "apologies, but we're having trouble saving your cookie",
  ];

  for (const signal of knownChallengeStrings) {
    if (lower.includes(signal)) {
      // A single known challenge string is sufficient to declare a challenge
      return true;
    }
  }

  // --- Structural context checks for ambiguous strings ---
  // These strings appear in both legitimate content AND challenge pages; require
  // co-presence of structural challenge markers to avoid false positives.

  // "just a moment" — only a challenge when it is the page <title> AND a CF challenge
  // element/script is co-present. Prose that mentions the phrase must not trigger.
  const titleLower = (firstTitleText(html) ?? "").trim().toLowerCase();
  const hasCfChallengeStructure =
    lower.includes("cf-browser-verification") ||
    lower.includes("__cf_chl_opt") ||
    lower.includes("cf_chl_") ||
    lower.includes("__cf_bm") ||
    lower.includes("cf-im-under-attack") ||
    lower.includes("cf-hcaptcha-container") ||
    /window\.__cf\b/.test(lower);
  if (titleLower.includes("just a moment") && hasCfChallengeStructure) {
    return true;
  }

  // "ray id" — only a challenge when it appears as a CSS class `ray-id` on a
  // CF challenge page, NOT in prose text, NOT in CF error pages (5xx).
  // CF bot-challenge pages don't use "Ray ID" prominently — it appears as a
  // footer diagnostic on error pages.  We skip this pattern entirely as a
  // standalone definitive signal; the CF challenge is always caught by
  // __cf_chl_opt / cf-browser-verification / cf_chl_ above.
  // (No action needed here — "ray id" is removed from the definitive list above.)

  // "datadome" — only a challenge via explicit DataDome challenge-page structures.
  // The passive SDK script (src="js.datadome.co/tags.js") is present on allowed
  // pages and must NOT trigger detection.
  const hasDataDomeChallengeStructure =
    lower.includes("dd_challenge") ||
    lower.includes("/datadome/captcha/") ||
    lower.includes("powered by datadome") ||
    lower.includes("datadome-captcha");
  if (hasDataDomeChallengeStructure) {
    return true;
  }

  // Hard-block pages (Cloudflare's "Attention Required! | Cloudflare" / "Sorry, you have been
  // blocked" page). These are not JS challenge pages but ARE bot-detection blocks — they must NOT
  // be returned as successful content. (Cloudflare's 1009/1020 "Access denied" pages are a
  // different template and are not in the table yet.) Decided by the ONE block-page table (BLOCK_PAGE_SIGNATURES below):
  // the pre-0.9.57 rule (block phrase + CF error-layout markers) is its `layout` discriminator;
  // 0.9.57 added the `title` and `short_page` discriminators; 0.9.58 the host-predicated rows
  // (Google's own interstitials), which need the page's URL.
  if (detectBlockPage(html, urls)) {
    return true;
  }

  // --- Heuristic signals (need 2+ to trigger) ---
  // Ambiguous patterns that could appear on legitimate pages — only count as signals, not definitive.

  // Kasada scripts (ips.js, cd.js can match tooltips.js etc. as substrings)
  return false;
}

/** `urls`: the page's requested / final URL, passed through to detectDefinitiveBotChallenge (0.9.58). */
export function detectBotChallenge(html: string, urls?: BlockPageContext): boolean {
  if (!html) return false;
  if (detectDefinitiveBotChallenge(html, urls)) return true;

  const lower = html.toLowerCase();
  let signals = 0;

  if (/["'/]ips\.js(\?|"|'|$)/i.test(html) || /["'/]cd\.js(\?|"|'|$)/i.test(html)) signals++;
  // PerimeterX (_px2, _px3 etc. — not bare "_px" which matches _pxref, analytics)
  if (/_px[2-9]\b/.test(lower)) signals++;
  // "press & hold" — appears in UI docs, music players; only a signal when combined
  if (lower.includes("press & hold")) signals++;
  // "akamaized" in a script src context (not just CDN asset URLs)
  if (/src=["'][^"']*akamaized[^"']*\.js/i.test(html)) signals++;

  signals += structuralChallengeSignals(html);

  return signals >= 2;
}

/**
 * The STRUCTURAL half of detectBotChallenge's heuristics, one point each: short body text
 * (< 1500 chars after stripping scripts/styles), a blank or missing title, and no real layout
 * (< 3 divs and no <p>). Extracted unchanged (2026-12-11, claude surface round 4) so the
 * plain reader can require these AND a challenge signal; detectBotChallenge sums the same points.
 */
export function structuralChallengeSignals(html: string): number {
  let signals = 0;
  // Body text length < 1500 chars after stripping scripts/styles
  const bodyTextLen = tagsToSpace(removeBlocks(removeBlocks(html, SCRIPT_OPEN, SCRIPT_CLOSE), STYLE_OPEN, STYLE_CLOSE))
    .replace(/\s+/g, " ")
    .trim().length;
  if (bodyTextLen < 1500) signals++;

  // Blank or missing title
  const titleText = (firstTitleText(html) ?? "").trim();
  if (!titleText) signals++;

  // Body contains only a single small <div> with no real content
  const divCount = countOpeningTags(html, DIV_OPEN);
  const pCount = (html.match(/<p[\b\s>]/gi) ?? []).length;
  if (divCount < 3 && pCount === 0) signals++;

  return signals;
}

// ─── 0.9.57 (P1-C, 2026-12-14 test program): hard-block pages — ONE table ───────────────────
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

/** Same bound as structuralChallengeSignals' "short body" point: visible text under 1500 chars. */
const BLOCK_PAGE_MAX_TEXT_CHARS = 1500;

/** Google's /sorry/ page is also served on its IP-version hosts (ipv4.google.com, ipv6.google.com).
 *  For the /sorry/ row only — isGoogleRedirectHost (wrapper detection, resolver target) stays as is. */
function isGoogleIpVersionHost(hostname: string): boolean {
  return /^ipv[46]\.google\.com$/.test(hostname.toLowerCase().replace(/\.$/, ""));
}

/** A search form on the page (`name=q` input/textarea, or a form posting to /search): Google's home
 *  and results pages carry one; its bot check does not. Linear: no unbounded run before a literal. */
const GOOGLE_SEARCH_FORM_RE = /(?:\bname\s*=\s*["']?q\b|\baction\s*=\s*["']?(?:https?:)?(?:\/\/[^\s"'>/]*)?\/search\b)/i;

/** Google's bot-check layout, any language: <title> exactly "Google" and no search form. Reached only
 *  after the row's phrase prefilter (its wording, or the /goto continuation in its script). */
function isGoogleBotCheckLayout(html: string): boolean {
  const title = (firstTitleText(html) ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  return title === "google" && !GOOGLE_SEARCH_FORM_RE.test(html);
}

/** Google's consent host: consent.google.<cc> (same country-domain class as isGoogleRedirectHost). */
function isGoogleConsentHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host.startsWith("consent.")) return false;
  const rest = host.slice("consent.".length);
  return !rest.startsWith("www.") && isGoogleRedirectHost(rest);
}

const BLOCK_PAGE_SIGNATURES: readonly BlockPageRow[] = [
  {
    vendor: "cloudflare",
    titles: ["attention required! | cloudflare"],
    phrases: ["sorry, you have been blocked", "attention required"],
    layoutMarkers: (html) =>
      /cf-error-footer/i.test(html) ||
      (/cf-error-details/i.test(html) && /cf-wrapper/i.test(html)),
    // The footer line "Cloudflare Ray ID: 8f1c2d3e4a5b6c7d" — the ID itself, not the words.
    corroborators: [/cloudflare ray id:?\s*[0-9a-f]{16}\b/],
  },
  // Google's bot check, served for a redirect read (/url, /goto) instead of the destination: title
  // "Google", ~107 visible chars. Seen on EC2 (0.9.57 P4, 2026-12-15) and on 2026-11-05 (4/4 fresh
  // /goto tokens, see google_redirect.ts). Its German wording is the only one observed; the
  // language-independent marker is the /goto continuation its script carries — JS-escaped
  // (`/goto?url\x3d…`, live 2026-11-05), `\u003d` or plain `=` (the forms google_redirect.ts (c3)
  // follows) — on a page titled exactly "Google" with no search form (isGoogleBotCheckLayout).
  {
    vendor: "google",
    hosts: isGoogleRedirectHost,
    titles: [],
    phrases: ["anfrage wird verifiziert", "/goto?url\\x3d", "/goto?url\\u003d", "/goto?url="],
    layoutMarkers: isGoogleBotCheckLayout,
    corroborators: [],
  },
  // Google's /sorry/ "unusual traffic" page (HTTP 429 on www.google.com/sorry/index, also on
  // ipv4./ipv6.google.com; a render or browser tier can still hand it back as a page). Its <title> is
  // the blocked URL. Language-independent marker: the solveSimpleChallenge( call in its body onload
  // (the real 2026-12-15 capture); the English sentence is the observed wording.
  {
    vendor: "google",
    hosts: (h) => isGoogleRedirectHost(h) || isGoogleIpVersionHost(h),
    titles: [],
    phrases: ["our systems have detected unusual traffic from your computer network", "solvesimplechallenge"],
    layoutMarkers: (html) => /solveSimpleChallenge\s*\(/.test(html),
    corroborators: [],
  },
  // Google's consent wall (consent.google.<cc>, or inline on a Google front-end host). The page
  // carries the cookie text and a language list — usually past the SHORT bound — so its exact title
  // decides; the phrase covers a short variant.
  {
    vendor: "google",
    hosts: (h) => isGoogleRedirectHost(h) || isGoogleConsentHost(h),
    titles: [
      "before you continue to google",
      "before you continue to google search",
      "bevor sie zu google weitergehen",
      "bevor sie zur google suche weitergehen",
    ],
    phrases: ["before you continue to google", "bevor sie zu google weitergehen", "bevor sie zur google suche weitergehen"],
    layoutMarkers: () => false,
    corroborators: [],
  },
];

/** Test seam (0.9.58): the table, read-only — for the row invariants test. */
export const __blockPageSignatures: readonly Readonly<BlockPageRow>[] = BLOCK_PAGE_SIGNATURES;

/** The lower-case hostname a host-predicated row judges: the FINAL URL's when the fetch disclosed
 *  one (the page came from there — a Google wrapper that redirected to a blog serves the blog), else
 *  the requested URL's (render and browser tiers disclose none). A URL that does not parse counts as
 *  not disclosed; neither parsing → no host (the rows stay dormant). */
function contextHosts(urls: BlockPageContext | undefined): string[] {
  for (const u of [urls?.finalUrl, urls?.url]) {
    if (typeof u !== "string" || u === "") continue;
    try {
      return [new URL(u).hostname.toLowerCase()];
    } catch {
      /* not an absolute URL: try the next one */
    }
  }
  return [];
}

/** Per row, one case-insensitive literal alternation of its phrases: the prefilter that lets a page
 *  with no block phrase (nearly every page) exit without a lower-cased copy or a visible-text scan. */
const BLOCK_PAGE_PHRASE_RES: readonly RegExp[] = BLOCK_PAGE_SIGNATURES.map(
  (row) => new RegExp(row.phrases.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "i")
);

export interface BlockPageMatch {
  /** The vendor that served the block page (an AntiBotProvider name, e.g. "cloudflare"). */
  vendor: string;
  /** Which discriminator decided. */
  matchedBy: "title" | "layout" | "short_page";
}

/** The page's visible text: scripts and styles dropped, tags to spaces, whitespace collapsed (linear scans). */
function visibleBodyText(html: string): string {
  return tagsToSpace(removeBlocks(removeBlocks(html, SCRIPT_OPEN, SCRIPT_CLOSE), STYLE_OPEN, STYLE_CLOSE))
    .replace(/\s+/g, " ")
    .trim();
}

/** The block-page row this HTML matches (see BLOCK_PAGE_SIGNATURES), or null. `urls`: the page's
 *  requested / final URL — a host-predicated row is skipped unless the page's own URL (the final one
 *  when disclosed, else the requested one) is on its host. */
export function detectBlockPage(html: string, urls?: BlockPageContext): BlockPageMatch | null {
  if (!html) return null;
  const title = (firstTitleText(html) ?? "").replace(/&amp;/gi, "&").replace(/\s+/g, " ").trim().toLowerCase();
  let visible: string | null = null;
  let hosts: string[] | null = null;
  for (let i = 0; i < BLOCK_PAGE_SIGNATURES.length; i++) {
    const row = BLOCK_PAGE_SIGNATURES[i];
    if (row.hosts) {
      hosts ??= contextHosts(urls);
      if (!hosts.some(row.hosts)) continue; // no URL, or none on the row's host: the row is dormant
    }
    if (title && row.titles.includes(title)) return { vendor: row.vendor, matchedBy: "title" };
    if (!BLOCK_PAGE_PHRASE_RES[i].test(html)) continue;
    // Only reached when a block phrase is somewhere in the raw HTML — the visible-text scan is linear.
    visible ??= visibleBodyText(html).toLowerCase();
    // Both remaining discriminators need a SHORT page (see BLOCK_PAGE_SIGNATURES).
    if (visible.length >= BLOCK_PAGE_MAX_TEXT_CHARS) continue;
    const text = visible;
    if (row.layoutMarkers(html)) return { vendor: row.vendor, matchedBy: "layout" };
    // The block page's own line corroborates the phrase; a host-predicated row with no such line is
    // corroborated by the host match above (a row with neither can never match here).
    const corroborated = row.corroborators.length > 0 ? row.corroborators.some((re) => re.test(text)) : row.hosts !== undefined;
    if (corroborated && row.phrases.some((phrase) => text.includes(phrase))) {
      return { vendor: row.vendor, matchedBy: "short_page" };
    }
  }
  return null;
}

// ─── Round 8 (DoS class): linear scans for the opener→closer regexes ─────────────────────────
// /<script[\s\S]*?<\/script>/gi, /<style[\s\S]*?<\/style>/gi, /<[^>]+>/g, /<div[\s\S]*?>/gi and
// /<title[^>]*>([\s\S]*?)<\/title>/i restart a forward scan at EVERY opener, so a body of
// unclosed openers cost O(n²): ~6 s at 288 KB, hours at the 10 MB cap, all of it a blocked event
// loop. These scans return exactly what those regexes returned (each opener is found once, each
// closer search starts where the regex's would) — pinned by a differential test against the old
// regexes (tests/utils/linear-scans-equivalence.test.ts). Openers and closers are found with the
// SAME case-insensitive literal regexes, so case folding is unchanged.
const SCRIPT_OPEN = /<script/gi;
const SCRIPT_CLOSE = /<\/script>/gi;
const STYLE_OPEN = /<style/gi;
const STYLE_CLOSE = /<\/style>/gi;
const TITLE_OPEN = /<title/gi;
const TITLE_CLOSE = /<\/title>/gi;
const DIV_OPEN = /<div/gi;

/** Index and length of the first match of a global literal regex at or after `from`; null if none. */
function findFrom(text: string, re: RegExp, from: number): { index: number; length: number } | null {
  re.lastIndex = from;
  const m = re.exec(text);
  return m ? { index: m.index, length: m[0].length } : null;
}

/** = text.replace(/<open[\s\S]*?<\/close>/gi, ""): every opener to the first closer after it, removed. */
function removeBlocks(text: string, open: RegExp, close: RegExp): string {
  let out = "";
  let at = 0;
  for (;;) {
    const o = findFrom(text, open, at);
    if (!o) break;
    const c = findFrom(text, close, o.index + o.length);
    if (!c) break; // no closer after this opener, so none after any later opener either
    out += text.slice(at, o.index);
    at = c.index + c.length;
  }
  return at === 0 ? text : out + text.slice(at);
}

/** = text.replace(/<[^>]+>/g, " "): "<", at least one non-">" char, then the first ">". */
function tagsToSpace(text: string): string {
  let out = "";
  let at = 0;
  let from = 0;
  for (;;) {
    const lt = text.indexOf("<", from);
    if (lt === -1) break;
    const gt = text.indexOf(">", lt + 1);
    if (gt === -1) break; // no ">" after this "<", so no tag after it either
    if (gt === lt + 1) { from = lt + 1; continue; } // "<>" is not a match; the regex moves on
    out += `${text.slice(at, lt)} `;
    at = gt + 1;
    from = gt + 1;
  }
  return at === 0 ? text : out + text.slice(at);
}

/** = (text.match(/<title[^>]*>([\s\S]*?)<\/title>/i) ?? [])[1]: the first title element's raw text. */
function firstTitleText(text: string): string | undefined {
  const o = findFrom(text, TITLE_OPEN, 0);
  if (!o) return undefined;
  const gt = text.indexOf(">", o.index + o.length);
  if (gt === -1) return undefined; // later openers have no ">" either
  const c = findFrom(text, TITLE_CLOSE, gt + 1);
  if (!c) return undefined; // later openers end at or after this ">", so no closer for them either
  return text.slice(gt + 1, c.index);
}

/** = (text.match(/<div[\s\S]*?>/gi) ?? []).length: openers, each ended by the first ">" after it. */
function countOpeningTags(text: string, open: RegExp): number {
  let count = 0;
  let at = 0;
  for (;;) {
    const o = findFrom(text, open, at);
    if (!o) break;
    const gt = text.indexOf(">", o.index + o.length);
    if (gt === -1) break;
    count++;
    at = gt + 1;
  }
  return count;
}

/** Test seam (round 8): the linear scans, for the differential test against the old regexes. */
export const __linearScans = { removeBlocks, tagsToSpace, firstTitleText, countOpeningTags, SCRIPT_OPEN, SCRIPT_CLOSE, STYLE_OPEN, STYLE_CLOSE, DIV_OPEN };

/**
 * Identify which anti-bot provider is active in a page's HTML.
 * Returns a human-readable provider name, or null if none detected.
 * Unlike detectBotChallenge (boolean gate), this pinpoints the specific provider
 * for diagnostic output and escalation metadata.
 * `urls` (0.9.58): the page's requested / final URL, for the block-page table's host-predicated rows.
 */
export function identifyAntiBot(html: string, urls?: BlockPageContext): string | null {
  if (!html) return null;
  const lower = html.toLowerCase();

  // Cloudflare — most common, check first
  if (lower.includes("cf_chl_") || lower.includes("cf-browser-verification") || lower.includes("__cf_chl_opt") || lower.includes("__cf_bm")) {
    return "cloudflare";
  }

  // 0.9.57: a hard-block page carries none of the challenge tokens above — the block-page table
  // names its vendor (Cloudflare's "Sorry, you have been blocked" page used to label as null here).
  const blockPage = detectBlockPage(html, urls);
  if (blockPage) {
    return blockPage.vendor;
  }

  // DataDome (datadome cookie/script is unambiguous; dd.js is too short — require path context)
  if (lower.includes("datadome")) {
    return "datadome";
  }

  // Kasada (require script src context to avoid matching tooltips.js etc.)
  if (/["'/]ips\.js(\?|"|'|$)/i.test(html) || /["'/]cd\.js(\?|"|'|$)/i.test(html)) {
    return "kasada";
  }

  // PerimeterX (require _px2/_px3 etc., not bare _px which matches analytics prefixes)
  if (/_px[2-9]\b/.test(lower) || lower.includes("human-challenge")) {
    return "perimeterx";
  }

  // Akamai (specific bot-management cookies — NOT "akamaized" CDN URLs)
  if (lower.includes("_abck") || lower.includes("ak_bmsc") || lower.includes("bm_sz")) {
    return "akamai";
  }

  // Imperva / Incapsula
  if (lower.includes("incap_ses_") || lower.includes("visid_incap_")) {
    return "incapsula";
  }

  return null;
}
