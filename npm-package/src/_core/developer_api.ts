// Shared HTTP client for Novada developer-api endpoints (KR-6 account-management tools).
//
// Base URL: https://api-m.novada.com (the live API host).
// Note: https://developer-api.novada.com is the GitBook docs URL, NOT a callable
// endpoint — it's served by Next.js/GitBook and returns 405 on /v1/* paths.
// Verified by raw curl smoke test: GET https://api-m.novada.com/v1/wallet/balance
// returns {"code":0,"data":{"balance":254.4},"msg":"success",...}.
//
// Auth: Bearer ${NOVADA_DEVELOPER_API_KEY} (falls back to NOVADA_API_KEY for single-key setups).
//
// REQUEST FORMAT: `multipart/form-data` (NOT JSON).
// Confirmed by fudong 2026-06-05 + the docs at proxy-user-management.md state
// "Content-Type: multipart/form-data (all endpoints)". An earlier comment in
// this file claimed "JSON body" — that was wrong, and is the root cause of
// historical `code:10001 Invalid parameter` responses from /v1/proxy_account/*.
// All scalars are coerced to strings; nested objects/arrays are JSON.stringify'd
// per multipart field semantics.
//
// All boss-requested endpoints (wallet, proxy_account, *_flow, capture) return
// `{ code: 0, msg: "success", data: {...} }` on success. Any non-zero code is
// surfaced via NovadaError so agents get a uniform failure_class + agent_instruction.

import axios, { AxiosError } from "axios";
import FormData from "form-data";
import { makeNovadaError, NovadaError, NovadaErrorCode, sanitizeServerMsg } from "./errors.js";
import { refuseAccountApiUnderFetchPolicy } from "../utils/fetch-policy.js";

export const DEVELOPER_API_BASE = "https://api-m.novada.com";
const DEFAULT_TIMEOUT_MS = 30_000;

export interface DeveloperApiEnvelope<T = unknown> {
  code?: number;
  msg?: string;
  message?: string;
  data?: T | null;
}

/**
 * INC-189 (Security): the proxy_account API family returns sub-account passwords
 * in cleartext (both `list` and `create` echo the account object). Recursively
 * walk any dev-api response value and replace every `password`-like key
 * (password / passwd / pwd, case-insensitive) with "****" before it is surfaced
 * to an agent/user via the MCP transcript.
 *
 * Key-based (not shape-based) so a nested or renamed container still gets masked
 * — the sibling `list` masker only handled `data.list[].password`, which would
 * pass cleartext through if the server nested it differently (audit L11).
 *
 * Mutates in place AND returns the same reference for call-site convenience.
 * Guards against prototype-pollution keys and cyclic structures.
 */
const PASSWORD_KEY_RE = /^(?:password|passwd|pwd)$/i;

export function maskPasswords<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value as object)) return value;
  seen.add(value as object);

  if (Array.isArray(value)) {
    for (const item of value) maskPasswords(item, seen);
    return value;
  }

  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    // Never touch prototype-pollution keys.
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    const v = obj[key];
    if (PASSWORD_KEY_RE.test(key) && typeof v === "string" && v.length > 0) {
      obj[key] = "****";
    } else if (v !== null && typeof v === "object") {
      maskPasswords(v, seen);
    }
  }
  return value;
}

// ─── General credential redaction (2026-10-30, account-tools-redaction) ───────
//
// INCIDENT: a static-ISP-IP list/export response echoed the per-IP dial
// username/password in plaintext — maskPasswords (above) only ever covered
// `password`/`passwd`/`pwd`; it has no notion of a USERNAME half of a
// dial-credential pair, and static_ip_mgmt.ts's handleList/handleExport (and
// plan_balance_all.ts's fetchStaticIpSummary, which hits the same endpoint)
// returned devApiPost's `data` completely raw — no masking call at all.
//
// CLASS-shaped table (feedback_class_not_instance): every credential-bearing
// field name Novada's developer-api is known (or could plausibly be found) to
// return is a ROW here, not a branch at a call site. Matching is EXACT +
// case-insensitive — NOT substring — so a lookalike field such as
// `password_updated_at` or `token_count` is left untouched (mirror rule,
// verified by tests/_core/mask_credentials.test.ts). Two renderings:
//   "secret"   → "***"           the credential itself (password/token/key)
//   "username" → "<PROXY_USER>"  the login half of a dial-credential pair —
//                                 same placeholder novada_proxy (proxy.ts)
//                                 already uses for issued credentials, so an
//                                 agent sees one consistent convention
// IPs, ports, regions, statuses, remarks, and expiry dates are never touched —
// they simply have no row in this table.
type CredentialFieldKind = "secret" | "username";

export const CREDENTIAL_FIELDS: ReadonlyArray<{ key: string; kind: CredentialFieldKind }> = [
  { key: "password", kind: "secret" },
  { key: "passwd", kind: "secret" },
  { key: "pwd", kind: "secret" },
  { key: "pass", kind: "secret" },
  { key: "secret", kind: "secret" },
  { key: "token", kind: "secret" },
  { key: "access_token", kind: "secret" },
  { key: "api_key", kind: "secret" },
  { key: "apikey", kind: "secret" },
  { key: "account", kind: "username" },
  { key: "username", kind: "username" },
  { key: "user_name", kind: "username" },
];

const CREDENTIAL_FIELD_MAP: ReadonlyMap<string, CredentialFieldKind> = new Map(
  CREDENTIAL_FIELDS.map((f) => [f.key.toLowerCase(), f.kind]),
);

/**
 * Recursively mask credential-bearing fields (see CREDENTIAL_FIELDS) anywhere
 * in a developer-api response before it reaches an agent/user. Generalizes
 * maskPasswords() — kept separately, unchanged, since its existing call sites
 * (proxy_account_list.ts, proxy_account_create.ts) and their tests pin its
 * password-only, "****" (no last-4) behavior.
 *
 * Key-based (not shape-based) and recursive so a nested or differently-named
 * container still gets masked. Mutates in place AND returns the same
 * reference (matches maskPasswords's call-site convention). Guards against
 * prototype-pollution keys and cyclic structures.
 */
export function maskCredentials<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value as object)) return value;
  seen.add(value as object);

  if (Array.isArray(value)) {
    for (const item of value) maskCredentials(item, seen);
    return value;
  }

  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    // Never touch prototype-pollution keys.
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    const kind = CREDENTIAL_FIELD_MAP.get(key.toLowerCase());
    const v = obj[key];
    if (kind && typeof v === "string" && v.length > 0) {
      obj[key] = kind === "secret" ? "***" : "<PROXY_USER>";
    } else if (v !== null && typeof v === "object") {
      maskCredentials(v, seen);
    }
  }
  return value;
}

// ─── Static-ISP-IP lifecycle status counting (2026-10-30, scope addition #1) ──
//
// CLASS-shaped (feedback_class_not_instance): TWO independent call sites surface
// "how many static IPs exist" — novada_static_ip_mgmt's list/export (per-call
// summary of what a status-default hides) AND novada_plan_balance_all's
// fetchStaticIpSummary (active_ip_count/region_breakdown for novada_account
// section="plans"/"summary" — the HOSTED-reachable path, which previously
// counted ALL statuses as "active"). ONE shared, lightweight count probe lives
// here so both call sites can never drift into two different answers for "how
// many expired IPs do I have".
//
// Status semantics per docs/novada-api/static-isp-proxies.md (/v1/static_house/
// list): ""=All, "1"=In use, "2"=Expired, "3"=Released — the SAME source used
// by static_ip_mgmt.ts's own status enum.
export async function staticHouseStatusTotal(
  status: "2" | "3",
  apiKey?: string,
): Promise<number | undefined> {
  try {
    // limit:1 — only `total` is read; this is a count-only probe, never a page
    // of actual IP rows.
    const data = await devApiPost<{ total?: number }>(
      "/v1/static_house/list",
      { page: 1, limit: 1, status },
      { apiKey },
    );
    return typeof data?.total === "number" ? data.total : undefined;
  } catch {
    // Best-effort — a failed count probe must never break its caller's
    // primary response.
    return undefined;
  }
}

/** Return the developer-api bearer token. Prefers NOVADA_DEVELOPER_API_KEY; falls back to NOVADA_API_KEY. */
export function getDeveloperApiKey(): string {
  const dev = process.env.NOVADA_DEVELOPER_API_KEY?.trim();
  if (dev) return dev;
  const fallback = process.env.NOVADA_API_KEY?.trim();
  if (fallback) return fallback;
  throw makeNovadaError(
    NovadaErrorCode.INVALID_API_KEY,
    "Neither NOVADA_DEVELOPER_API_KEY nor NOVADA_API_KEY is set. Account-management tools require a developer-api key from https://dashboard.novada.com/api-key/.",
  );
}

/**
 * Some Novada developer-api endpoints accept a typo'd field `strat_time` (and
 * matching `end_time`). To stay forward-compatible if/when the typo is fixed,
 * we always emit BOTH `strat_time` and `start_time` when a caller provides a
 * date-range. Server reads whichever it understands; the unused key is ignored.
 */
export function withDateRangeCompat<T extends Record<string, unknown>>(body: T, opts: {
  start?: string;
  end?: string;
}): T & Record<string, unknown> {
  const out: Record<string, unknown> = { ...body };
  if (opts.start !== undefined) {
    out.start_time = opts.start;
    out.strat_time = opts.start; // server-side typo compat
  }
  if (opts.end !== undefined) {
    out.end_time = opts.end;
  }
  return out as T & Record<string, unknown>;
}

/**
 * Build a `multipart/form-data` body from a plain object, applying multipart
 * field-encoding rules: skip undefined/null, JSON.stringify nested
 * objects/arrays, coerce scalars to strings.
 */
function toMultipart(body: Record<string, unknown>): FormData {
  const form = new FormData();
  for (const [k, v] of Object.entries(body)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "object") {
      // Nested objects / arrays — multipart only carries scalars + files, so
      // round-trip through JSON. Server side `json.loads(form["field"])` etc.
      form.append(k, JSON.stringify(v));
    } else {
      // string | number | boolean → string. `String(false)` → "false" etc.
      form.append(k, String(v));
    }
  }
  return form;
}

/**
 * Endpoints that WRITE / mutate account state (create a sub-account, add/remove
 * a whitelist entry, regenerate a key, purchase or renew a static IP). A retry
 * on these is not provably idempotent (e.g. a timed-out `proxy_account/create`
 * whose write actually landed server-side would create a second sub-account on
 * retry), so the 40002 auto-retry below is scoped to exclude every path in this
 * set — those calls keep today's fail-immediately behavior.
 */
const WRITE_PATHS = new Set<string>([
  "/v1/proxy_account/create",
  "/v1/white_list/add",
  "/v1/white_list/del",
  "/v1/white_list/remark",
  "/v1/capture/reset_apikey",
  "/v1/static_house/open",
  "/v1/static_house/renew",
]);

function isWritePath(path: string): boolean {
  try {
    const pathname = path.startsWith("http") ? new URL(path).pathname : path;
    return WRITE_PATHS.has(pathname);
  } catch {
    return WRITE_PATHS.has(path);
  }
}

/**
 * code=40002 ("No approval received") is a transient upstream handshake glitch
 * on api-m.novada.com itself — confirmed to self-recover on a plain retry
 * within 1-2 attempts. It is NOT something the caller can fix by changing
 * their request, unlike a genuine INVALID_PARAMS rejection.
 */
const RETRYABLE_BUSINESS_CODE = 40002;
const RETRYABLE_BUSINESS_MSG_RE = /no approval received/i;
const RETRY_DELAYS_MS = [300, 900]; // 2 retries max (3 total attempts), ~1.2s added worst-case latency

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface DevApiPostOptions {
  apiKey?: string;
  timeoutMs?: number;
  /**
   * Accept only a reply that carries the success code (0). By default a reply without any `code` is
   * accepted too; a caller that draws a conclusion from an EMPTY answer must not take one for it.
   */
  requireSuccessCode?: boolean;
  /** Send exactly one request: a reply that is normally retried fails the call instead. */
  singleAttempt?: boolean;
}

/**
 * POST to a developer-api endpoint and unwrap the standard `{code, msg, data}`
 * envelope. Body is encoded as `multipart/form-data` (NOT JSON) per the API
 * contract. Throws NovadaError on auth/transport/business failures.
 *
 * Auto-retries ONLY on business code 40002 ("No approval received"), and ONLY
 * for read-type endpoints (see WRITE_PATHS) — up to 2 retries with 300ms/900ms
 * backoff. Every other non-zero code (11000/10002/401/etc.) fails immediately,
 * unchanged from prior behavior.
 */
export async function devApiPost<T = unknown>(
  path: string,
  body: Record<string, unknown>,
  opts: DevApiPostOptions = {},
): Promise<T> {
  const apiKey = opts.apiKey ?? getDeveloperApiKey();
  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const url = path.startsWith("http") ? path : `${DEVELOPER_API_BASE}${path.startsWith("/") ? "" : "/"}${path}`;
  // V-F1: under a fetch policy only the wallet reads are reachable (fetch-policy.ts POLICY_ACCOUNT_API_PATHS).
  refuseAccountApiUnderFetchPolicy(url);
  const retryEligible = !isWritePath(path) && !opts.singleAttempt;

  for (let attempt = 0; ; attempt++) {
    // Rebuild the multipart form fresh on every attempt — a form-data instance
    // is a one-shot stream and cannot be re-piped into a second axios request.
    const form = toMultipart(body);
    // Send the finished multipart bytes, never the form-data stream itself.
    // 2026-12-03: with axios >= 1.21 an EMPTY form-data stream plus
    // maxBodyLength never finishes piping — the API waits for the body and the
    // request hangs until the timeout (30 s per call; novada_setup took 60 s and
    // then misread the timeout as "key works"). npm installs resolve axios
    // ^1.15.0 to the newest release, so every fresh install was affected.
    // A Buffer also gets an exact Content-Length. Safe: toMultipart only
    // appends strings, and getBuffer() handles any string/Buffer field.
    const payload = form.getBuffer();

    let envelope: DeveloperApiEnvelope<T>;
    try {
      const resp = await axios.post(url, payload, {
        headers: {
          // form.getHeaders() yields `Content-Type: multipart/form-data; boundary=...`
          // — we must NOT hard-code Content-Type or the boundary will be missing.
          ...form.getHeaders(),
          Authorization: `Bearer ${apiKey}`,
        },
        timeout,
        // Hard deadline. axios' own `timeout` never fires when the request goes
        // through an HTTP(S)_PROXY that accepts the connection but never answers
        // (repro 2026-12-03: >60 s with timeout=5 s); the abort signal does.
        signal: AbortSignal.timeout(timeout),
        // Don't auto-throw on 4xx — we want to inspect the envelope ourselves.
        validateStatus: () => true,
        // multipart bodies can be larger; lift the default 10 MB cap modestly.
        maxBodyLength: 50 * 1024 * 1024,
      });

      if (resp.status === 401 || resp.status === 403) {
        throw makeNovadaError(
          NovadaErrorCode.INVALID_API_KEY,
          "Developer-api rejected the credential. Verify NOVADA_DEVELOPER_API_KEY is set to a valid developer-api token (different from Scraper/Unblocker keys).",
        );
      }
      if (resp.status === 429) {
        throw makeNovadaError(
          NovadaErrorCode.RATE_LIMITED,
          "Developer-api rate limit hit. Back off 30s before retrying.",
        );
      }
      if (resp.status >= 500) {
        throw makeNovadaError(
          NovadaErrorCode.API_DOWN,
          `Developer-api returned HTTP ${resp.status}. Treat as transient — retry after 30s.`,
        );
      }
      // 404 = product not provisioned on this account OR endpoint not implemented
      // for this account tier. Distinct from "endpoint genuinely missing" — the
      // path is correct per docs; the server just doesn't expose it for this user.
      if (resp.status === 404) {
        throw makeNovadaError(
          NovadaErrorCode.PRODUCT_UNAVAILABLE,
          `Product not provisioned on this account or endpoint unavailable for this account tier (HTTP 404 at ${path}). Contact Novada support to enable the relevant product, or omit this product from \`products\` param.`,
        );
      }
      // Hard guard: response MUST be a JSON object envelope. If the server returns
      // text/plain (e.g. 405 from a misrouted endpoint) treat as endpoint error,
      // do NOT silently fall through to empty data.
      if (typeof resp.data !== "object" || resp.data === null || Array.isArray(resp.data)) {
        const bodyPreview = typeof resp.data === "string"
          ? resp.data.slice(0, 200)
          : `(non-object ${typeof resp.data})`;
        throw makeNovadaError(
          NovadaErrorCode.API_DOWN,
          `Developer-api returned non-JSON body (HTTP ${resp.status}): ${bodyPreview}. Endpoint path or base URL may be wrong.`,
        );
      }
      envelope = resp.data as DeveloperApiEnvelope<T>;
    } catch (err) {
      if (err instanceof AxiosError) {
        // Our own AbortSignal deadline surfaces as CanceledError("canceled");
        // name it for what it is so users and agents see "timed out".
        const msg = err.code === "ERR_CANCELED"
          ? `timed out after ${timeout}ms`
          : sanitizeServerMsg(err.message || "Network error reaching developer-api");
        throw makeNovadaError(
          NovadaErrorCode.API_DOWN,
          `Developer-api request failed: ${msg}`,
        );
      }
      throw err;
    }

    if (envelope.code === undefined && opts.requireSuccessCode) {
      throw makeNovadaError(NovadaErrorCode.API_DOWN, `Developer-api reply at ${path} carries no result code.`);
    }
    if (envelope.code === 0 || envelope.code === undefined) {
      return (envelope.data ?? ({} as T)) as T;
    }

    // Non-zero business code — map known patterns, otherwise surface as INVALID_PARAMS.
    const serverMsg = sanitizeServerMsg(envelope.msg ?? envelope.message ?? `code=${envelope.code}`);

    const is40002 =
      envelope.code === RETRYABLE_BUSINESS_CODE ||
      RETRYABLE_BUSINESS_MSG_RE.test(envelope.msg ?? envelope.message ?? "");
    if (is40002 && retryEligible && attempt < RETRY_DELAYS_MS.length) {
      const delayMs = RETRY_DELAYS_MS[attempt];
      console.error(JSON.stringify({
        evt: "devapi_40002_retry",
        path,
        attempt: attempt + 1,
        max_attempts: RETRY_DELAYS_MS.length + 1,
        delay_ms: delayMs,
      }));
      await sleep(delayMs);
      continue;
    }

    // 11000 = invalid API key (definite auth). 10002 = unauthorized / key disabled.
    // 401  = HTTP-style auth failure sometimes returned as a business code (confirmed in browser_flow).
    // 10001 ("Invalid parameter") is NOT auth — server is telling us the request
    // body is wrong, even when the key works for sibling endpoints. Smoke-verified
    // 2026-06-03: same key works for wallet/* but returns 10001 on proxy_account/list.
    if (envelope.code === 11000 || envelope.code === 10002 || envelope.code === 401) {
      throw makeNovadaError(
        NovadaErrorCode.INVALID_API_KEY,
        `Developer-api auth failure (code=${envelope.code}): ${serverMsg}. Check NOVADA_DEVELOPER_API_KEY or rotate the key at https://dashboard.novada.com/api-key/.`,
      );
    }
    throw makeNovadaError(
      NovadaErrorCode.INVALID_PARAMS,
      `Developer-api rejected request (code=${envelope.code}): ${serverMsg}`,
      undefined,
      typeof envelope.code === "number" ? envelope.code : undefined,
    );
  }
}

/** Run several developer-api calls in parallel and collect per-call outcomes. */
export interface ParallelResult<T> {
  key: string;
  ok: boolean;
  data?: T;
  error?: string;
  /**
   * Upstream developer-api business `code` from the envelope, when the
   * failure carries one (see NovadaError.businessCode). Lets callers (e.g.
   * plan_balance_all's `isUnavailable` classifier) key off the STRUCTURED
   * code — e.g. 11009 = "product not provisioned" for flow-balance endpoints —
   * instead of pattern-matching `error`.
   */
  code?: number;
}

export async function devApiParallel<T = unknown>(
  calls: Array<{ key: string; path: string; body: Record<string, unknown> }>,
  opts: { apiKey?: string; timeoutMs?: number } = {},
): Promise<ParallelResult<T>[]> {
  const settled = await Promise.allSettled(
    calls.map(c => devApiPost<T>(c.path, c.body, opts)),
  );
  return calls.map((c, i) => {
    const r = settled[i];
    if (r.status === "fulfilled") {
      return { key: c.key, ok: true, data: r.value };
    }
    const reason = r.reason;
    const msg = reason instanceof Error ? reason.message : String(reason);
    const code = reason instanceof NovadaError ? reason.businessCode : undefined;
    return { key: c.key, ok: false, error: msg, ...(code !== undefined ? { code } : {}) };
  });
}
