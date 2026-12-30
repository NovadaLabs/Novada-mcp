/**
 * OAuth 2.0 authorization server for the hosted Novada MCP endpoint
 * (Firecrawl-parity keyless auth). Implements:
 *   RFC 8414 — Authorization Server Metadata (/.well-known/oauth-authorization-server)
 *   RFC 9728 — Protected Resource Metadata   (/.well-known/oauth-protected-resource)
 *   RFC 7591 — Dynamic Client Registration   (POST /register — public clients only)
 *   RFC 6749 — Authorization Code grant       (GET|POST /authorize, POST /token)
 *   RFC 7636 — PKCE, S256 only (plain and absent method are rejected)
 *   RFC 8707 — the `resource` request parameter is accepted and bound into the
 *              code record (RFC 8414 defines no AS-metadata flag for it).
 *
 * ZERO module dependencies by design (not even @vercel/kv): every side effect
 * is injected through OAuthDeps (same dependency-injection convention this
 * file dir uses throughout, e.g. _telemetry.ts) so the whole
 * module is unit-testable side-effect-free under `node --test` — see
 * test/oauth.test.mjs. WebCrypto (globalThis.crypto), atob/btoa, URL and
 * Request/Response are all globals on Node ≥18 and the Vercel Node runtime.
 * mcp.ts wires the real deps via buildOAuthDeps(env).
 *
 * Token model: opaque 32 random bytes → base64url (43 chars) with prefixes
 *   nvo_ac_  authorization code — 120 s, single-use (atomic kvGetDel)
 *   nvo_at_  access token       — 1 h
 *   nvo_rt_  refresh token      — 30 d, rotated (invalidated) on every use
 *
 * Storage (values are JSON objects; plaintext tokens/keys are NEVER KV keys —
 * sha256-hex only, same rule as mcp.ts tokenKvHash):
 *   oauthclient:<client_id>        registered client            TTL 180 d
 *   oauthcode:<sha256(code)>       code + encrypted caller key  TTL 120 s
 *   oauthat:<sha256(at)>           access-token record          TTL 3600 s
 *   oauthrt:<sha256(rt)>           refresh-token record         TTL 30 d
 *   rl:oauth:<ip>:<minuteBucket>   per-IP rate-limit counter    TTL 120 s
 * Expiry = KV TTL only: a kvGet miss means expired/unknown — one error path.
 *
 * The caller's Novada API key is AES-256-GCM encrypted at rest (env
 * OAUTH_ENC_KEY, injected as deps.encKeyB64) with a FRESH random 12-byte IV
 * per record — enc objects are never copied between records; minting/rotating
 * always decrypts then re-encrypts.
 *
 * Security invariant: NEVER log a plaintext token, API key, or PKCE verifier —
 * only sha256-prefix fingerprints (first 12 hex chars), same rule as mcp.ts.
 */


// ─── DI interface ─────────────────────────────────────────────────────────────

export interface OAuthVerifyResult { valid: boolean; verified: boolean }

export interface OAuthDeps {
  kvGet(key: string): Promise<unknown>;
  kvSet(key: string, value: unknown, opts: { ex: number }): Promise<unknown>;
  /** Atomic read+delete — single-use codes and RT rotation. mcp.ts wires kv.getdel. */
  kvGetDel(key: string): Promise<unknown>;
  kvIncr(key: string): Promise<number>;
  kvExpire(key: string, seconds: number): Promise<unknown>;
  /** Wallet-probe key verification — mcp.ts wires validateToken(key, env).
   *  Same availability semantics as /mcp auth: {valid:true, verified:false} on
   *  upstream flake is ACCEPTED (format-only fallback), exactly like the
   *  raw-key path. Only `valid` gates the consent decision. */
  verifyKey(apiKey: string): Promise<OAuthVerifyResult>;
  /** Raw base64 (std) of the 32-byte AES-256-GCM key — env OAUTH_ENC_KEY. */
  encKeyB64: string | undefined;
  /** env OAUTH_ISSUER — overrides host-derived issuer when set. */
  issuerOverride?: string;
  /** Surface MCP paths (mcp.ts passes _surface.ts SURFACE_PATH_RULES) — each is its own
   *  protected resource with path-suffixed discovery. Absent = none. */
  surfaceResourcePaths?: ReadonlySet<string>;
  /** App names for the consent page by redirect host (mcp.ts passes _surface.ts
   *  APP_LABEL_HOST_RULES). Absent = every https client is shown as "Your AI app". */
  appHostRules?: readonly AppHostRule[];
  now?(): number;
  /** Injectable randomness for deterministic tests. Default: crypto.getRandomValues. */
  randomBytes?(n: number): Uint8Array;
}

// ─── KV failure classification ────────────────────────────────────────────────

/**
 * Thrown (by guardKv) when ANY KV dep call rejects — i.e. the store is
 * unreachable/erroring, as opposed to a clean miss (kvGet resolving null).
 * Callers map it to a retryable 503; a miss stays a 401/invalid_grant.
 * Defined here (not imported) so this module stays zero-import.
 */
export class KvUnavailableError extends Error {
  readonly cause?: unknown;
  constructor(op: string, cause?: unknown) {
    super(`KV unavailable during ${op}`);
    this.name = "KvUnavailableError";
    this.cause = cause;
  }
}

/** Seconds a client should wait before retrying after a KV failure. */
const KV_RETRY_AFTER_S = 5;

/** Wrap the five KV deps so any rejection becomes a KvUnavailableError. */
function guardKv(deps: OAuthDeps): OAuthDeps {
  const wrap = <A extends unknown[], R>(op: string, fn: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      try {
        return await fn(...a);
      } catch (err) {
        if (err instanceof KvUnavailableError) throw err;
        throw new KvUnavailableError(op, err);
      }
    };
  return {
    ...deps,
    kvGet: wrap("get", deps.kvGet),
    kvSet: wrap("set", deps.kvSet),
    kvGetDel: wrap("getdel", deps.kvGetDel),
    kvIncr: wrap("incr", deps.kvIncr),
    kvExpire: wrap("expire", deps.kvExpire),
  };
}

// ─── Constants ────────────────────────────────────────────────────────────────

/** Authorization codes — single-use, must be redeemed within this window. */
const CODE_TTL_S = 120;
/** Access tokens — short-lived; refresh via grant_type=refresh_token. */
const AT_TTL_S = 3600;
/** Refresh tokens — rotated (old one invalidated) on every use. */
const RT_TTL_S = 60 * 60 * 24 * 30;
/** Registered clients — DCR records expire after 180 days of KV retention. */
const CLIENT_TTL_S = 60 * 60 * 24 * 180;

/** Rate-limit bucket TTL — mirrors the rl: pattern in mcp.ts (2 min GC headroom). */
const RL_BUCKET_TTL_S = 120;
/** POST /register — unauthenticated KV writes, keep the flood ceiling low. */
const REGISTER_RATE_LIMIT_PER_MIN = 10;
/** POST /authorize + POST /token — brute-force guard on key pasting / redemption. */
const GRANT_RATE_LIMIT_PER_MIN = 20;

const MAX_REDIRECT_URIS = 10;
/** Per-URI cap — closes a KV-storage flood vector (registrations persist 180 days). */
const MAX_REDIRECT_URI_CHARS = 2048;
const MAX_CLIENT_NAME_CHARS = 100;
/** Defensive ceiling on client_id lookups — UUIDs are 36 chars; anything huge
 *  is garbage and must not become an oversized KV key. */
const MAX_CLIENT_ID_CHARS = 128;

// ─── Pure helpers ─────────────────────────────────────────────────────────────

export function b64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function sha256Hex(s: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** RFC 7636 §4.2: code_challenge = BASE64URL(SHA-256(ASCII(code_verifier))). */
export async function computeS256Challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return b64urlEncode(new Uint8Array(digest));
}

/** Short stable identifier for a secret, safe to log (SHA-256 first 12 hex chars). */
async function fingerprint(secret: string): Promise<string> {
  return (await sha256Hex(secret)).slice(0, 12);
}

export function mintToken(
  prefix: "nvo_ac_" | "nvo_at_" | "nvo_rt_",
  randomBytes: (n: number) => Uint8Array,
): string {
  return prefix + b64urlEncode(randomBytes(32));
}

/**
 * Native-app redirect callbacks — RFC 8252 §7.1 private-use URI scheme
 * redirects a client may register. ONE table, read by validateRedirectUri
 * (registration), buildAuthorizeCsp (the consent page's form-action), the
 * consent page wording and every /register rejection text. Closed allow-list,
 * and each row is PINNED to its client's exact callback host and path: under an
 * app scheme every other URI is an app deeplink (e.g. an MCP-install link), and
 * this server must never become a redirector into those (0.9.59 review R4-1).
 * Only a query may follow the pinned callback. Adding a client = adding a row,
 * with the evidence of its real callback; a changed callback = editing the row.
 *
 * RFC 8252 §8.4 says a server SHOULD reject private-use schemes that contain no
 * period (not reverse-DNS). `cursor` has none and is accepted deliberately, for
 * interoperability (0.9.59 decision 53): the list is closed and pinned, PKCE
 * S256 is mandatory (§8.1), every grant passes the consent page (§8.6), and the
 * code is bound to the exact registered URI. Row shape is checked at module
 * load: lowercase RFC 3986 scheme (SAFE_SCHEME_RE) that is no web/script scheme
 * (FORBIDDEN_NATIVE_SCHEMES), lowercase host (SAFE_HOST_RE), absolute path with
 * no "?", "#" or whitespace (SAFE_PATH_RE); a malformed row is ignored
 * everywhere (fail closed). test/native-redirect-schemes.test.mjs pins the table.
 */
export interface NativeRedirectScheme {
  /** Lowercase URI scheme, without the ":" (e.g. "cursor"). */
  readonly scheme: string;
  /** The callback's exact host (lowercase, no port, no userinfo). */
  readonly host: string;
  /** The callback's exact path (starts with "/"; a query may follow it). */
  readonly path: string;
  /** The client whose OAuth callback this is. */
  readonly client: string;
  /** What proves the client's real callback uses it. */
  readonly evidence: string;
  /** Date the row was added (YYYY-MM-DD). */
  readonly since: string;
}

export const NATIVE_REDIRECT_SCHEMES: readonly NativeRedirectScheme[] = Object.freeze([
  Object.freeze({ scheme: "cursor", host: "anysphere.cursor-mcp", path: "/oauth/callback", client: "Cursor", evidence: "Cursor 2.5.25 callback cursor://anysphere.cursor-mcp/oauth/callback, real-device test 2026-12-22", since: "2026-12-22" }),
]);

/** RFC 3986 scheme syntax, lowercase only — also guarantees no CSP punctuation
 *  (space ; , ') can reach the form-action header through a row. */
const SAFE_SCHEME_RE = /^[a-z][a-z0-9+.-]{0,31}$/;
/** Web, script and browser-internal schemes — never a native-app row. */
const FORBIDDEN_NATIVE_SCHEMES: ReadonlySet<string> = new Set([
  "http", "https", "ws", "wss", "ftp", "file", "javascript", "data", "vbscript",
  "blob", "about", "filesystem", "view-source", "chrome", "intent",
]);
/** A row's host: lowercase DNS-style labels only (no port, userinfo, brackets). */
const SAFE_HOST_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
/** A row's path: "/" + RFC 3986 path characters — never "?", "#" or whitespace. */
const SAFE_PATH_RE = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%\/-]*$/;
/** scheme → row, for the rows that pass every shape rule above (fail closed). */
const NATIVE_SCHEME_ROWS: ReadonlyMap<string, NativeRedirectScheme> = new Map(
  NATIVE_REDIRECT_SCHEMES
    .filter((r) => SAFE_SCHEME_RE.test(r.scheme) && !FORBIDDEN_NATIVE_SCHEMES.has(r.scheme)
      && SAFE_HOST_RE.test(r.host) && SAFE_PATH_RE.test(r.path))
    .map((r) => [r.scheme, r] as const),
);
/** Whitespace or control characters: the URL parser silently drops some of
 *  them, so a native-app URI carrying any is rejected outright. */
const NATIVE_URI_FORBIDDEN_CHARS_RE = /[\s\u0000-\u001f\u007f]/;

/** The table row for a parsed URL's scheme, or undefined. Normalisation rule:
 *  url.protocol is lowercased by the WHATWG parser (RFC 3986 §3.1: schemes are
 *  case-insensitive), so CURSOR:// matches the `cursor` row. The registered
 *  string itself is stored verbatim and /authorize matches it exactly. */
function nativeSchemeRow(url: URL): NativeRedirectScheme | undefined {
  return NATIVE_SCHEME_ROWS.get(url.protocol.slice(0, -1));
}

/** The pinned callback a row admits: scheme://host/path (a query may follow). */
function nativeCallback(r: NativeRedirectScheme): string {
  return `${r.scheme}://${r.host}${r.path}`;
}

/** Accepted redirect-URI forms, rendered from NATIVE_REDIRECT_SCHEMES — every
 *  /register rejection text names exactly what the policy accepts. */
const ACCEPTED_REDIRECT_FORMS = NATIVE_SCHEME_ROWS.size > 0
  ? `HTTPS (any host), http://localhost / http://127.0.0.1 loopback, or an allow-listed native-app callback: ${[...NATIVE_SCHEME_ROWS.values()].map((r) => `${nativeCallback(r)} (${r.client})`).join(", ")}`
  : "HTTPS (any host), or http://localhost / http://127.0.0.1 loopback";

/** /register rejection texts (error_description + agent_instruction), from the table. */
export const REDIRECT_URI_REJECTION = Object.freeze({
  countDescription: `redirect_uris must be a non-empty array of at most ${MAX_REDIRECT_URIS} URIs.`,
  countInstruction: `Provide 1-${MAX_REDIRECT_URIS} redirect URIs — ${ACCEPTED_REDIRECT_FORMS}.`,
  description: (uri: string): string =>
    `${uri}: redirect URIs must be ${ACCEPTED_REDIRECT_FORMS} — with no #fragment and at most ${MAX_REDIRECT_URI_CHARS} characters`,
  instruction: `Register redirect URIs that are ${ACCEPTED_REDIRECT_FORMS}. A native-app callback must be exactly the listed URI — only a ?query may follow it; no other host, path, port, user:password@, #fragment or spaces. Every other app URI and scheme (myapp://, javascript:, data:, file:) is rejected — a native app whose callback is not on the list should use a loopback redirect such as http://127.0.0.1:<port>/callback.`,
});

/** The loopback redirects the policy accepts: plain HTTP to exactly localhost or 127.0.0.1. Registration
 *  and the consent page's "app on this computer" wording both use this one definition. */
function isLoopbackRedirect(url: URL): boolean {
  return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
}

/**
 * Redirect-URI policy: HTTPS on any host (Firecrawl parity), plain HTTP
 * strictly on localhost / 127.0.0.1 loopback, or a native-app callback pinned
 * by NATIVE_REDIRECT_SCHEMES (RFC 8252 §7.1). Fragments are forbidden
 * (RFC 6749 §3.1.2). Every other scheme (myapp://, javascript:, data:, file:)
 * is rejected. Exact-match against the registration happens at authorize time.
 */
export function validateRedirectUri(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash !== "") return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return isLoopbackRedirect(url);
  const row = nativeSchemeRow(url);
  if (!row) return false;
  // Pinned callback (R4-1): the parsed host and path are exactly the row's, AND
  // the raw string is literally <scheme>://<host><path>, optionally followed by
  // "?query" (scheme compared case-insensitively) — so no dot-segments,
  // percent-encoded or backslash variants that the parser would normalise.
  const pinned = nativeCallback(row);
  const rest = uri.slice(pinned.length);
  return uri.length <= MAX_REDIRECT_URI_CHARS
    && !uri.includes("#") // any fragment, even an empty one ("x#" parses with hash "")
    && !NATIVE_URI_FORBIDDEN_CHARS_RE.test(uri)
    && url.username === "" && url.password === ""
    && url.host === row.host && url.pathname === row.path
    && uri.slice(0, row.scheme.length).toLowerCase() === row.scheme
    && uri.slice(row.scheme.length, pinned.length) === pinned.slice(row.scheme.length)
    && (rest === "" || rest.startsWith("?"));
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Derive the issuer origin from the request host. localhost / 127.0.0.1 get
 * http:// — REQUIRED because nodeReqToWebReq in mcp.ts hardcodes https:// (the
 * original scheme is lost), so local-harness metadata would otherwise
 * advertise https://localhost:4747 and break `npx mcp-remote`. An explicit
 * OAUTH_ISSUER override wins over host derivation.
 */
export function deriveIssuer(host: string, override?: string): string {
  if (override) return override;
  const hostname = host.split(":")[0].toLowerCase();
  const scheme = hostname === "localhost" || hostname === "127.0.0.1" ? "http" : "https";
  return `${scheme}://${host}`;
}

// ─── AES-256-GCM at-rest encryption of the caller's API key ──────────────────

/** Copy into a fresh, non-shared ArrayBuffer-backed view — WebCrypto's
 *  BufferSource rejects ArrayBufferLike-typed views (an injected randomBytes
 *  may be typed over SharedArrayBuffer). Buffers here are ≤64 bytes. */
function toBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(bytes.length);
  out.set(bytes);
  return out;
}

/** Decode a standard-base64 32-byte key (openssl rand -base64 32) into a CryptoKey. */
export async function importEncKey(b64: string): Promise<CryptoKey> {
  const bin = atob(b64);
  const raw = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) raw[i] = bin.charCodeAt(i);
  // Enforce AES-256: a shorter key would silently downgrade to AES-128/192.
  // loadEncKey catches this throw and fails closed to the server_error path.
  if (raw.length !== 32) throw new Error("OAUTH_ENC_KEY must decode to exactly 32 bytes (AES-256)");
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/** Encrypt with a FRESH random 12-byte IV per call — never reuse an IV or copy
 *  an {iv, ct} pair between records. Fields are base64url strings. */
export async function encryptApiKey(
  plaintext: string,
  key: CryptoKey,
  randomBytes: (n: number) => Uint8Array,
): Promise<{ iv: string; ct: string }> {
  const iv = toBufferSource(randomBytes(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext));
  return { iv: b64urlEncode(iv), ct: b64urlEncode(new Uint8Array(ct)) };
}

/** Returns null on any failure (tampered ciphertext, wrong key, malformed
 *  fields) — callers turn that into 400 invalid_grant, never a 500 oracle. */
export async function decryptApiKey(
  rec: { iv: string; ct: string },
  key: CryptoKey,
): Promise<string | null> {
  try {
    const iv = toBufferSource(b64urlDecode(rec.iv));
    const ct = toBufferSource(b64urlDecode(rec.ct));
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
    return new TextDecoder().decode(pt);
  } catch {
    return null;
  }
}

/** Import deps.encKeyB64, or null when absent/malformed — the caller fails
 *  closed with the operator-facing server_error response. */
async function loadEncKey(deps: OAuthDeps): Promise<CryptoKey | null> {
  if (!deps.encKeyB64) return null;
  try {
    return await importEncKey(deps.encKeyB64);
  } catch {
    return null;
  }
}

// ─── Metadata builders (RFC 8414 / RFC 9728) ─────────────────────────────────

/**
 * RFC 8414 Authorization Server Metadata. RFC 8707 note: the `resource`
 * request parameter is ACCEPTED on /authorize and bound into the code record,
 * but RFC 8414 defines no AS-metadata flag to advertise resource-indicator
 * support, so none is emitted here.
 */
export function buildAsMetadata(issuer: string): Record<string, unknown> {
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["novada"],
  };
}

/**
 * RFC 9728 Protected Resource Metadata. The MCP endpoint at <issuer>/mcp IS
 * the protected resource — both discovery paths (bare and /mcp suffixed) must
 * agree on it, so the router always passes resourcePath "/mcp".
 */
export function buildPrMetadata(issuer: string, resourcePath: string): Record<string, unknown> {
  return {
    resource: `${issuer}${resourcePath}`,
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
    scopes_supported: ["novada"],
    resource_documentation: "https://novada.com/products/novada-mcp/",
  };
}

// ─── Which key, and where to get it (0.9.59) ─────────────────────────────────

/**
 * ONE row: the credential the hosted MCP endpoint accepts and the page the user
 * copies it from. Every /mcp 401 text (mcp.ts) and the consent page's label, key link
 * and hint below are built from this row, so when the new dashboard moves the
 * page (Settings → API keys) or the accepted key type changes, it changes HERE only.
 */
export const NOVADA_KEY_SOURCE = {
  keyType: "Novada API key",
  /** Shape every key accepted so far has (Lane M D1.1, 2026-12-21: all 32-hex Novada product keys
   *  tested are accepted by the account API and by hosted auth). Describes what to send; the
   *  gateway's own format check (mcp.ts validateToken) is unchanged. */
  shape: "32 hex characters",
  url: "https://dashboard.novada.com/api-key/",
  where: "Novada dashboard → API key",
} as const;

/** "Novada API key (32 hex characters) from https://… (Novada dashboard → API key)" — the one
 *  phrase every /mcp 401 key text is built from. */
export const KEY_FROM = `${NOVADA_KEY_SOURCE.keyType} (${NOVADA_KEY_SOURCE.shape}) from ${NOVADA_KEY_SOURCE.url} (${NOVADA_KEY_SOURCE.where})`;

/**
 * The /mcp 401 texts (message + agent_instruction). The consent page has its own, CONSENT_ERROR_TEXT.
 * They say what IS accepted (key type + shape + page); they never guess which other
 * credential the user sent — every Novada product key tested is accepted (Lane M D1.1).
 */
export const KEY_REJECTION_TEXT = {
  /** 0.9.59 (I3): an Authorization header with a value but no "Bearer " scheme (the bare key,
   *  "Token <x>", "Basic <x>", "Bearer<key>"). Still MISSING_TOKEN / reject_reason "missing":
   *  nothing is read from the header and nothing reaches the account API. Never echoes it. */
  bearer_scheme_missing: {
    message: `The Authorization header does not start with "Bearer ", so no key was read from it and nothing was sent to Novada. Send your ${KEY_FROM} as "Authorization: Bearer " followed by the key.`,
    instruction: `Fix the header to "Authorization: Bearer " followed by the user's ${KEY_FROM}: the word Bearer, one space, then the key itself. A bare key, "Token <key>" or "Basic <key>" is not read as a credential.`,
  },
  /** Well-formed, but the Novada account API refused it. */
  upstream_rejected: {
    message: `The Novada account API did not accept this key (unknown, disabled, or from another account). Use your ${KEY_FROM}, signed in to your own Novada account.`,
    instruction: `Do not retry with the same key. Ask the user for their ${KEY_FROM} and send it as the Bearer token.`,
  },
  /** Not key-shaped (fails the gateway's format check: too short / characters a key never has). */
  malformed: {
    message: `Invalid API key format. Use your ${KEY_FROM} — the key characters only, no spaces, quotes or brackets.`,
    instruction: `Send the ${KEY_FROM} as the Bearer token: the header is "Authorization: Bearer " followed by the key itself and nothing else.`,
  },
  /** A LIVE OAuth sign-in whose linked Novada key the account API no longer accepts: refreshing
   *  cannot help (same key) — the user re-authorizes and enters a valid key on the consent page. */
  oauth_key_rejected: {
    message: `The Novada key linked to this sign-in is no longer accepted by the Novada account API (disabled, or from another account). Reconnect the Novada connector in your MCP client — re-authorize it, and on the Novada sign-in page enter your ${KEY_FROM}.`,
    instruction: `Tell the user to reconnect (re-authorize) the Novada connector in their MCP client and, on the Novada sign-in page, enter their ${KEY_FROM}. Refreshing the token will not help: it is linked to the same key.`,
  },
  /** An OAuth-shaped token (nvo_at_/nvo_rt_/nvo_ac_) that is not a live access token. The fix is
   *  to sign in again through the client — never to hand over a key (D1.2: 14 of 72 first-call
   *  failures were expired/unknown OAuth tokens). */
  oauth_unknown: {
    message: "This Novada sign-in is no longer valid: the OAuth access token is expired, revoked or unknown. Reconnect the Novada connector in your MCP client — re-authorize it (sign in again) and the client receives a new token.",
    instruction: "Tell the user to reconnect (re-authorize) the Novada connector in their MCP client. As the OAuth client, first try grant_type=refresh_token; if that fails, restart the OAuth flow (discovery: /.well-known/oauth-authorization-server).",
  },
  /** A live access token used on another endpoint than the one it was issued for
   *  (TokenRecord.surface_path). Same reject_reason as oauth_unknown: not a live token HERE. */
  oauth_other_endpoint: {
    message: "This Novada sign-in was made for a different Novada endpoint and does not work on this one. Connect to the endpoint you signed in to, or reconnect the Novada connector for this endpoint (sign in again).",
    instruction: "Tell the user to use the Novada endpoint this sign-in was made for, or to reconnect (re-authorize) the Novada connector for this endpoint. Refreshing the token will not help: a refreshed token stays tied to the same endpoint.",
  },
} as const;

/**
 * Shape of every token this authorization server mints (see the token model in the file
 * header: nvo_ac_ code, nvo_at_ access token, nvo_rt_ refresh token). A Novada API key never
 * has it, so mcp.ts can tell "an OAuth token that is not a live access token" (→ oauth_unknown,
 * "reconnect") from a key (→ format check / account API) by shape alone — no KV round-trip.
 */
export function isOAuthTokenShape(token: string): boolean {
  return /^nvo_(?:ac|at|rt)_/.test(token);
}

/** What inspectPresentedCredential found — the caller answers 401 INVALID_TOKEN (or re-renders the consent page). */
export interface CredentialInputVerdict {
  /** Same values as _telemetry.ts AuthRejectReason (this file stays import-free). */
  reason: "placeholder" | "malformed";
  /** Id of the table row that matched (tests, logs) — never the presented value. */
  row: string;
  /** User-facing: what is wrong, the fix, and where to get the key. */
  message: string;
  /** Agent-facing next step. */
  instruction: string;
  /** True only when a real Novada key may be inside (wrapper-only verdicts: "Bearer <key>",
   *  quoted key). False for placeholders, other providers' keys and oversized values — the
   *  caller must not forward such a value anywhere (e.g. the HQ identity ciphertext). */
  mayCarryNovadaKey: boolean;
  /** Consent page only: a more exact error class than `reason`. */
  consentError?: ConsentError;
}

const PLACEHOLDER_INSTRUCTION = `This is not a real key, so nothing was sent to Novada. Ask the user for their ${KEY_FROM} and put the key itself in the MCP client configuration in place of the placeholder; do not retry until it is replaced.`;
const OTHER_PROVIDER_INSTRUCTION = `Nothing was sent to Novada. Ask the user for their ${KEY_FROM} and use it as the Bearer token instead.`;
const ECHO_MAX_CHARS = 48;
/** A matched placeholder is quoted back to the user (capped). Fixed-vocabulary rows (doc
 *  placeholders, unset literals, runs of x) use quote(); the ${…}/{{…}} rows can wrap anything,
 *  so they use quoteName() below. Wrapper/masked/other-provider rows never echo the input. */
const quote = (s: string): string => `"${s.length > ECHO_MAX_CHARS ? `${s.slice(0, ECHO_MAX_CHARS)}…` : s}"`;
/** Variable/template rows match ANY text inside ${…} / {{…}} — somebody may have wrapped their
 *  real key in the docs' ${…} form. Echo only when nothing in it looks like key material
 *  (no run of 16+ letters/digits; variable names are broken up by "_" / ":" / "."). */
const quoteName = (s: string): string => (/[A-Za-z0-9]{16,}/.test(s) ? "The value" : quote(s));
/** Longer than any credential this server accepts (Novada key 32, OAuth token ~50). Checked
 *  BEFORE any pattern runs, so the table's cost is bounded for attacker-sized input
 *  (POST /authorize accepts bodies up to 4 MB). */
export const CREDENTIAL_MAX_CHARS = 512;

/**
 * Wrapper rows: decoration AROUND a key that a real key never has. Each is stripped and the
 * inner value is inspected again (bounded passes), so "Bearer Bearer <YOUR_KEY>" reports the
 * placeholder, and a real key in quotes reports only the quotes. A wrapper alone → malformed.
 */
const CREDENTIAL_WRAPPER_ROWS: ReadonlyArray<{ id: string; strip: (s: string) => string | null; fix: string }> = [
  { id: "doubled_bearer", strip: (s) => (/^bearer(\s+|$)/i.test(s) ? s.replace(/^bearer\s*/i, "") : null),
    fix: `The Authorization header carries "Bearer" twice ("Bearer Bearer …"). Write it once: "Authorization: Bearer " followed by the key.` },
  { id: "surrounding_quotes", strip: (s) => (/^["'`‘’“”]|["'`‘’“”]$/.test(s) ? s.replace(/^["'`‘’“”]+|["'`‘’“”]+$/g, "") : null),
    fix: "The key is wrapped in quotes. Remove the quotes and send the key characters only." },
  { id: "angle_brackets", strip: (s) => (/^<[\s\S]*>$/.test(s) ? s.slice(1, -1) : null),
    fix: "The key is wrapped in <angle brackets>, which mark a placeholder in the docs. Remove the brackets and send the key characters only." },
];

/**
 * Value rows, tested against the value left after unwrapping. Patterns are anchored to
 * fixed words (a random key can never equal them), keyed on characters a Novada key never
 * contains ($ { } % * • …), or anchored to another provider's key prefix (sk-, fc-, tvly- —
 * a 32-hex key cannot start with them) — so a Novada key cannot match. Order = most specific
 * first. Extending = add a row.
 */
const CREDENTIAL_PLACEHOLDER_ROWS: ReadonlyArray<{
  id: string; match: RegExp; explain: (m: RegExpExecArray) => string;
  /** Default "placeholder"; another provider's key is a real secret of the wrong kind → "malformed". */
  reason?: "placeholder" | "malformed";
  /** The consent page's text for this row, when the reason's own text would mislead. */
  consentError?: ConsentError;
  instruction?: string;
}> = [
  { id: "vscode_env_variable", match: /\$\{env:[^}]*\}/i, consentError: "variable",
    explain: (m) => `${quoteName(m[0])} reached the server unexpanded: the MCP client did not substitute this environment variable (it is unset where the client runs, or this config field does not expand \${env:…}). Put the key itself in the config, or set the variable in the environment the client starts from.` },
  { id: "vscode_input_variable", match: /\$\{input:[^}]*\}/i, consentError: "variable",
    explain: (m) => `${quoteName(m[0])} reached the server unexpanded: the MCP client never resolved this input variable (no prompt was answered, or this config field does not expand \${input:…}). Put the key itself in the config, or answer the client's input prompt.` },
  { id: "shell_variable", match: /\$\{[^}]*\}|^\$[A-Za-z_][A-Za-z0-9_]*$|^\$env:[A-Za-z_][A-Za-z0-9_]*$/i, consentError: "variable",
    explain: (m) => `${quoteName(m[0])} is an unexpanded variable reference — it was sent literally, so no key reached Novada. Put the key itself in the config, or set the variable where your client reads it.` },
  { id: "template_variable", match: /\{\{[^}]*\}\}|^%[A-Za-z_][A-Za-z0-9_]*%$/, consentError: "variable",
    explain: (m) => `${quoteName(m[0])} is an unrendered template variable — it was sent literally, so no key reached Novada. Put the key itself in the config.` },
  { id: "unset_variable", match: /^(undefined|null|none|nil|NaN)$/i,
    explain: (m) => `The key was sent as the literal ${quote(m[0])}: the environment variable that should hold your key was empty when the client built the header.` },
  { id: "documentation_placeholder", match: /^(?:(?:your|my|the|insert|paste|enter|put|replace|add)[_\- .]?(?:with[_\- .]?)?(?:your[_\- .]?)?)?(?:novada[_\- .]?)?(?:api[_\- .]?)?(?:key|token|secret)(?:[_\- .]?(?:here|goes[_\- .]?here))?$/i,
    explain: (m) => `${quote(m[0])} is the placeholder from the setup instructions, not a real key.` },
  { id: "generic_placeholder", match: /^(?:changeme|change[_\- ]?me|replace[_\- ]?me|placeholder|example|dummy|test|todo|tbd)$/i,
    explain: (m) => `${quote(m[0])} is a placeholder, not a real key.` },
  { id: "runs_of_x", match: /^x{3,}(?:[_\-. ]x{3,})*$/i, // separator REQUIRED: an optional one makes this exponential (review 2026-12-21)
    explain: (m) => `${quote(m[0])} is a placeholder (a run of x), not a real key.` },
  { id: "masked_key", match: /[*•●…]/, consentError: "masked",
    explain: () => "This looks like a masked or shortened key as a dashboard displays it (it contains *, • or …), not the full key. Use the copy button to copy the whole key." },
  // Another provider's key (Lane M D1.2: 4 of 72 first-call failures). Only the PREFIX is echoed —
  // the rest is somebody's live secret. A 32-hex Novada key can never start with these.
  { id: "other_provider_key", match: /^(sk-ant-|sk-proj-|sk-|fc-|tvly-)[A-Za-z0-9_-]{8,}$/, reason: "malformed",
    instruction: OTHER_PROVIDER_INSTRUCTION,
    explain: (m) => `This looks like another provider's API key (it starts with "${m[1]}"), not a ${NOVADA_KEY_SOURCE.keyType}.` },
];

/**
 * Inspect a presented credential BEFORE any upstream verification (mcp.ts runs this
 * before validateToken; handleAuthorizePost before deps.verifyKey). Pure and local: no
 * I/O. Returns null when nothing in the tables matches (the key then goes on to the
 * normal format check + account-API probe).
 */
export function inspectPresentedCredential(raw: string): CredentialInputVerdict | null {
  const trimmed = raw.trim();
  if (trimmed.length > CREDENTIAL_MAX_CHARS) {
    return {
      reason: "malformed",
      row: "too_long",
      message: `This value is ${trimmed.length} characters long — far too long to be a key. Use your ${KEY_FROM}, the key characters only.`,
      instruction: KEY_REJECTION_TEXT.malformed.instruction,
      mayCarryNovadaKey: false,
    };
  }
  const direct = inspectOnce(trimmed);
  if (direct) return direct;
  // HTTP header bytes reach /mcp decoded as latin1, so a UTF-8 "…" / "•" / curly quote arrives
  // as "â\u0080¦"-style mojibake. Re-decode once so the non-ASCII rows also work on /mcp.
  const redecoded = utf8FromLatin1(trimmed);
  return redecoded === null ? null : inspectOnce(redecoded.trim());
}

/** latin1-decoded UTF-8 bytes → the intended string; null when not applicable/invalid. */
function utf8FromLatin1(s: string): string | null {
  if (!/[\u0080-\u00ff]/.test(s) || /[^\u0000-\u00ff]/.test(s)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(s, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

function inspectOnce(start: string): CredentialInputVerdict | null {
  let inner = start;
  const wrappers: string[] = [];
  const fixes: string[] = [];
  for (let pass = 0; pass < 4; pass++) {
    const hit = CREDENTIAL_WRAPPER_ROWS.map((w) => ({ w, s: w.strip(inner) })).find((x) => x.s !== null);
    if (!hit) break;
    wrappers.push(hit.w.id);
    if (!fixes.includes(hit.w.fix)) fixes.push(hit.w.fix);
    inner = (hit.s as string).trim();
  }
  for (const row of CREDENTIAL_PLACEHOLDER_ROWS) {
    const m = row.match.exec(inner);
    if (!m) continue;
    const also = fixes.length ? ` Also: ${fixes.join(" ")}` : "";
    return {
      reason: row.reason ?? "placeholder",
      row: row.id,
      message: `${row.explain(m)} ${row.reason === "malformed" ? "Use" : "Replace it with"} your ${KEY_FROM}.${also}`,
      instruction: row.instruction ?? PLACEHOLDER_INSTRUCTION,
      ...(row.consentError ? { consentError: row.consentError } : {}),
      mayCarryNovadaKey: false,
    };
  }
  if (wrappers.length === 0) return null;
  const empty = inner.length === 0 ? " No key followed it." : "";
  return {
    reason: "malformed",
    row: wrappers[0],
    message: `${fixes.join(" ")}${empty} Use your ${KEY_FROM}.`,
    instruction: KEY_REJECTION_TEXT.malformed.instruction,
    // An OAuth token in a wrapper (maybe a live refresh token) is not a Novada key either.
    mayCarryNovadaKey: inner.length > 0 && !isOAuthTokenShape(inner),
  };
}

// ─── Tidying a pasted key ────────────────────────────────────────────────────

const QUOTE_CHARS: ReadonlySet<string> = new Set(["\"", "'", "`", "‘", "’", "“", "”"]);
/** Whitespace and quote characters (straight or curly) at either end. */
const trimAndUnquote = (s: string): string => {
  const strippable = (c: string): boolean => QUOTE_CHARS.has(c) || c.trim() === "";
  let start = 0;
  let end = s.length;
  while (start < end && strippable(s[start])) start++;
  while (end > start && strippable(s[end - 1])) end--;
  return s.slice(start, end);
};

/**
 * Undo what copying a key out of a config file or a code block adds around it: whitespace, quote
 * characters, and one leading "Bearer " (case-insensitive). Consent page only — /mcp still tells
 * the caller to fix the header. Angle brackets stay: they mark a docs placeholder. Linear in the
 * input length (index scans, no backtracking), because the form body is attacker-sized.
 */
export function tidyPastedKey(raw: string): string {
  const outer = trimAndUnquote(raw);
  return trimAndUnquote(outer.replace(/^bearer\s+/i, ""));
}

// ─── App label ───────────────────────────────────────────────────────────────

/** One recognised web app: the exact https hosts its OAuth callback uses. */
export interface AppHostRule { readonly label: string; readonly hosts: readonly string[] }

/**
 * Where the authorization code goes, decided from the redirect URI alone:
 *   web     — an https host of a recognised app        native — a NATIVE_REDIRECT_SCHEMES callback
 *   local   — loopback: a program on the user's own computer        unknown — anywhere else
 */
export type AppKind = "web" | "native" | "local" | "unknown";

/** An app's name as the pages write it: at the start of a sentence, inside one, and as an icon. */
export interface AppLabel { readonly kind: AppKind; readonly start: string; readonly mid: string; readonly letter: string }

/** An app the page cannot name. */
const unnamedApp = (kind: AppKind): AppLabel => ({ kind, start: "Your AI app", mid: "your AI app", letter: "A" });

/** A proper name reads the same everywhere. The icon is its first letter or digit. */
const namedApp = (kind: AppKind, name: string): AppLabel => {
  const first = /[\p{L}\p{N}]/u.exec(name)?.[0].toUpperCase() ?? "A";
  return { kind, start: name, mid: name, letter: [...first][0] };
};

const LOCAL_NAME_DISPLAY_CHARS = 40;

/** A self-declared name that opens with our own would make the page read as if Novada itself asked
 *  ("Connect Novada Security Check"). "Starts with", not "contains": clients commonly add the server's
 *  name after their own — "Claude Code (novada)" — and those names are honest and useful. NFKC folds
 *  full-width and other compatibility spellings. */
const claimsToBeNovada = (name: string): boolean => name.normalize("NFKC").trimStart().toLowerCase().startsWith("novada");

/**
 * The app the consent page names. The redirect URI — where the code really goes — decides; the
 * https host is compared exactly, port included, and a native-app callback takes its row's
 * `client`. client_name is self-declared at registration (any client can call itself "Claude"), so
 * it names the app in ONE case only: a loopback redirect, where the code is sent to the user's own
 * computer. Even that proves nothing about the app: anyone can register a loopback redirect and
 * send the link, and when no program listens there the code stays in the address bar, ready to be
 * asked for. So the page only reports what the app says, and warns against sharing that address.
 */
export function appLabelFor(validatedRedirectUri: string, hostRules: readonly AppHostRule[] = [], clientName = ""): AppLabel {
  try {
    const url = new URL(validatedRedirectUri);
    const native = nativeSchemeRow(url);
    if (native) return namedApp("native", native.client);
    if (isLoopbackRedirect(url)) {
      const name = displayClientName(clientName, LOCAL_NAME_DISPLAY_CHARS);
      return name && !claimsToBeNovada(name) ? namedApp("local", name) : unnamedApp("local");
    }
    const row = url.protocol === "https:" ? hostRules.find((r) => r.hosts.includes(url.host)) : undefined;
    return row ? namedApp("web", row.label) : unnamedApp("unknown");
  } catch {
    return unnamedApp("unknown");
  }
}

// ─── Consent page (Option A: user pastes their own Novada API key) ───────────

/** Why a submitted key was refused on the consent page. */
export type ConsentError = "empty" | "placeholder" | "masked" | "variable" | "malformed" | "upstream_rejected";

/**
 * The consent page's own error texts, one row per class. A recognised value takes its table row's
 * `consentError` (CREDENTIAL_PLACEHOLDER_ROWS), else its reason. Fixed strings: nothing the user
 * submitted is ever quoted back. The /mcp 401 texts (KEY_REJECTION_TEXT and the placeholder
 * table) are written for a config file or an agent and stay separate.
 */
export const CONSENT_ERROR_TEXT: Readonly<Record<ConsentError, string>> = Object.freeze({
  empty: "Paste your Novada API key to continue.",
  placeholder: "That looks like a placeholder from our docs, not a real key. Paste your own key from the dashboard.",
  masked: "This key is shortened — part of it is hidden. Use the copy button in the dashboard to copy all of it.",
  variable: "That is the name of a variable, not the key itself. Paste the key from the dashboard.",
  malformed: "This doesn't look like a Novada API key (32 characters). Check you copied all of it from the dashboard.",
  upstream_rejected: "We couldn't find an active key like this. Check you copied all of it, and that the key is turned on in the dashboard.",
});

const NOVADA_SITE_URL = "https://www.novada.com";
const NOVADA_SIGN_UP_URL = "https://dashboard.novada.com/sign-up/";

/** Shared styles of every /authorize page. System fonts only: the CSP is default-src 'none'. */
const PAGE_CSS = `
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
           background: #f6f5fb; color: #1d1a2b; margin: 0; padding: 2.5rem 1rem; line-height: 1.5; }
    .page { max-width: 440px; margin: 0 auto; }
    .brand { display: flex; align-items: center; justify-content: center; gap: 0.5rem;
           margin: 0 0 1.25rem; font-size: 1.25rem; font-weight: 700; }
    main { background: #fff; border: 1px solid #e9e6f3; border-radius: 16px; padding: 1.75rem 1.5rem;
           box-shadow: 0 8px 30px rgba(41, 24, 97, 0.08); }
    h1 { font-size: 1.3rem; line-height: 1.3; margin: 0 0 0.5rem; text-align: center; }
    p { font-size: 0.925rem; margin: 0 0 0.75rem; overflow-wrap: anywhere; }
    a { color: #5a30c9; }
    a:focus-visible, button:focus-visible, input:focus-visible { outline: 3px solid #6c3fe0; outline-offset: 2px; }
    .lead { text-align: center; }
    .muted { color: #5f5b70; font-size: 0.825rem; }
    .apps { display: flex; align-items: center; justify-content: center; gap: 0.75rem; margin: 0 0 1rem; color: #5f5b70; }
    .app-icon { display: inline-flex; align-items: center; justify-content: center; width: 44px; height: 44px;
           border-radius: 12px; font-size: 1.25rem; font-weight: 700; background: #eceaf4; color: #1d1a2b; }
    .app-icon.novada { background: #6c3fe0; color: #fff; }
    .label-row { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0.25rem 1rem;
           margin: 1.25rem 0 0.35rem; font-size: 0.875rem; }
    label { font-weight: 600; }
    .key-input { width: 100%; padding: 0.7rem 0.75rem; border: 1px solid #8b869c; border-radius: 10px;
           font: inherit; font-size: 1rem; background: #fff; color: inherit; }
    .key-input[aria-invalid="true"] { border-color: #c0271d; box-shadow: 0 0 0 1px #c0271d; }
    .masked { -webkit-text-security: disc; text-security: disc; }
    .masked::placeholder { -webkit-text-security: none; text-security: none; }
    .key-row { position: relative; }
    .key-row .key-input { padding-right: 3rem; }
    .toggle { position: absolute; top: 0; right: 0; bottom: 0; width: 2.75rem; border: 0; border-radius: 10px;
           background: transparent; color: #5f5b70; cursor: pointer; display: flex; align-items: center; justify-content: center; }
    .toggle[aria-pressed="true"] { color: #5a30c9; }
    .toggle[aria-pressed="false"] .slash { display: none; }
    .error { color: #a81d14; font-size: 0.875rem; margin: 0.5rem 0 0; }
    .hint { margin: 0.5rem 0 0; }
    .primary { display: block; width: 100%; margin: 1.25rem 0 1rem; padding: 0.75rem; border: 0; border-radius: 10px;
           background: #6c3fe0; color: #fff; font: inherit; font-weight: 600; text-align: center;
           text-decoration: none; cursor: pointer; }
    .primary:hover { background: #5a30c9; }
    .note { background: #e9f7ef; border: 1px solid #b5e0c6; border-radius: 10px; color: #14532d; padding: 0.65rem 0.8rem; }
    .center { text-align: center; }
    .last { margin-bottom: 0; }
    summary { cursor: pointer; text-align: center; }
    summary:focus-visible { outline: 3px solid #6c3fe0; outline-offset: 2px; }
    details p { margin-top: 0.5rem; }
    .site { text-align: right; font-size: 0.825rem; margin: 0.9rem 0.25rem 0; }`;

/**
 * The consent page's only script: it un-hides the show/hide button, which masks and unmasks the
 * key input. No network, no storage, never reads the key. The page works without it.
 *
 * The input is served as type="text" and masked by CSS (.masked), because browsers offer to save
 * whatever is submitted from a password field as the site's password. In a browser with neither
 * text-security property the script falls back to a password field; there, with scripts off as
 * well, the key is visible while it is typed — accepted.
 */
const CONSENT_SCRIPT = `
(function () {
  var input = document.getElementById("api_key");
  var button = document.getElementById("toggle_key");
  if (!input || !button) return;
  var masked = true;
  var setMask = function () { input.classList.toggle("masked", masked); };
  var css = window.CSS;
  if (!(css && css.supports && (css.supports("-webkit-text-security", "disc") || css.supports("text-security", "disc")))) {
    setMask = function () { input.type = masked ? "password" : "text"; };
    setMask();
  }
  button.hidden = false;
  button.addEventListener("click", function () {
    var show = masked;
    masked = !masked;
    setMask();
    button.setAttribute("aria-pressed", show ? "true" : "false");
    button.setAttribute("aria-label", show ? "Hide key" : "Show key");
  });
})();
`;
/** CSP source for exactly that text — computed from the constant, so the two cannot drift. */
const CONSENT_SCRIPT_SRC = `'sha256-${btoa(String.fromCharCode(
  ...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(CONSENT_SCRIPT))),
))}'`;

const NOVADA_MARK = `<svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true" focusable="false"><rect width="28" height="28" rx="8" fill="#6c3fe0"/><path d="M9.5 19.5v-11l9 11v-11" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const EYE_ICON = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/><path class="slash" d="M4 4l16 16"/></svg>`;

/** The frame every /authorize page shares. `title` is escaped here; `main` is markup whose
 *  interpolations the caller has already escaped; `script` is only ever CONSENT_SCRIPT, and the
 *  response must then carry consentPageCsp(). */
function renderShell(p: { title: string; main: string; script?: typeof CONSENT_SCRIPT; refreshTo?: string }): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(p.title)}</title>${p.refreshTo ? `\n  <meta http-equiv="refresh" content="0;url=${escapeHtml(p.refreshTo)}">` : ""}
  <style>${PAGE_CSS}
  </style>
</head>
<body>
  <div class="page">
    <div class="brand">${NOVADA_MARK}<span>novada</span></div>
    <main>
${p.main}
    </main>
    <p class="site"><a href="${NOVADA_SITE_URL}" target="_blank" rel="noopener noreferrer">← novada.com</a></p>
  </div>${p.script ? `\n  <script>${p.script}</script>` : ""}
</body>
</html>
`;
}

/** Cap where the name is only quoted ("registered itself as"). */
const QUOTED_NAME_DISPLAY_CHARS = 60;
/** A self-declared client_name as it may be displayed: one line, no control, bidirectional,
 *  zero-width or otherwise invisible characters (Unicode Cc, Cf, Default_Ignorable_Code_Point, and
 *  U+2800, the blank braille pattern, which no property covers), no quote-like character that could seem to end the
 *  quotation it is shown in, at most `maxChars` characters. The stored name is unchanged. */
function displayClientName(name: string, maxChars: number): string {
  const clean = name.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, "").replace(/\s+/g, " ").replace(/\p{Cc}/gu, "")
    .replace(/[\p{Quotation_Mark}`´′″]/gu, "").replace(/ {2,}/g, " ").trim();
  const chars = [...clean];
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("")}…` : clean;
}

/** "[App letter] ⇄ [N]" — letter blocks, never a vendor's logo. */
function renderAppIcons(app: AppLabel): string {
  return `      <div class="apps" aria-hidden="true"><span class="app-icon">${escapeHtml(app.letter)}</span><span>⇄</span><span class="app-icon novada">N</span></div>`;
}

/**
 * Full inline-HTML consent page. EVERY interpolation goes through escapeHtml; the page is served
 * with a default-src 'none' CSP plus X-Frame-Options DENY (clickjacking). It never receives the
 * submitted key: an error is a class name, and the input is always rendered empty.
 */
export function renderConsentPage(p: {
  /** Self-declared at registration. appLabelFor() decides when it may name the app; for an
   *  unrecognised app it is only quoted ("registered itself as"). */
  clientName?: string;
  redirectUri: string; clientId: string; codeChallenge: string;
  codeChallengeMethod: string; state?: string; scope?: string;
  error?: ConsentError;
  /** Recognised apps by redirect host (OAuthDeps.appHostRules). */
  appHostRules?: readonly AppHostRule[];
  /** consentResource()'s decision. F9: when it names a surface path (e.g. /claude/mcp) the text
   *  makes no billing claim. Text and hidden field come from this one object, so they agree. */
  resource?: ConsentResource;
}): string {
  const app = appLabelFor(p.redirectUri, p.appHostRules, p.clientName);
  const [appStart, appMid] = [escapeHtml(app.start), escapeHtml(app.mid)];
  let redirectHost: string;
  try {
    redirectHost = escapeHtml(new URL(p.redirectUri).host);
  } catch {
    redirectHost = escapeHtml(p.redirectUri);
  }
  const hidden = (n: string, v: string): string =>
    `<input type="hidden" name="${escapeHtml(n)}" value="${escapeHtml(v)}">`;
  const hiddenFields = [
    hidden("client_id", p.clientId),
    hidden("redirect_uri", p.redirectUri),
    hidden("code_challenge", p.codeChallenge),
    hidden("code_challenge_method", p.codeChallengeMethod),
    ...(p.state ? [hidden("state", p.state)] : []),
    ...(p.resource?.value ? [hidden("resource", p.resource.value)] : []),
    ...(p.scope ? [hidden("scope", p.scope)] : []),
  ].join("\n        ");
  const description = p.resource?.surfacePath
    ? `${appStart} will use your Novada account to read public web pages.`
    : `${appStart} will use your Novada account to search the web and collect web data. Calls bill to your Novada balance.`;
  // An app no table recognises: where the code goes is the only trustworthy fact about it.
  const destination = app.kind === "unknown" ? ` It will send you back to <strong>${redirectHost}</strong>.` : "";
  const declaredName = app.kind === "unknown" ? displayClientName(p.clientName ?? "", QUOTED_NAME_DISPLAY_CHARS) : "";
  // The loopback line is a warning the user must see before pasting a key: body text, never muted.
  const aboutLine = app.kind === "local"
    ? `\n      <p class="center">This app says it runs on this computer. Continue only if you just started connecting from it, and never share the address of the page that opens next.</p>`
    : declaredName ? `\n      <p class="muted center">This app registered itself as “${escapeHtml(declaredName)}”.</p>`
    : "";
  const goBack: Readonly<Record<AppKind, string>> = {
    web: `>After connecting you'll go back to ${redirectHost}.`,
    unknown: `>After connecting you'll go back to ${redirectHost}.`,
    native: `>After connecting you'll go back to the ${appMid} app.`,
    local: ` title="${redirectHost}">After connecting you'll go back to an address on this computer.`,
  };
  const errorBlock = p.error
    ? `\n        <p class="error" id="api_key_error" role="alert">${escapeHtml(CONSENT_ERROR_TEXT[p.error])}</p>`
    : "";
  const inputState = p.error
    ? `aria-invalid="true" aria-describedby="api_key_error api_key_hint"`
    : `aria-describedby="api_key_hint"`;
  return renderShell({
    title: `Connect ${app.mid} to Novada`,
    main: `${renderAppIcons(app)}
      <h1>Connect ${appMid} to Novada</h1>
      <p class="lead">${description}${destination}</p>${aboutLine}
      <form method="POST" action="/authorize">
        <div class="label-row"><label for="api_key">Your ${escapeHtml(NOVADA_KEY_SOURCE.keyType)}</label><a href="${escapeHtml(NOVADA_KEY_SOURCE.url)}" target="_blank" rel="noopener noreferrer">Get my key ↗</a></div>
        <div class="key-row">
          <input class="key-input masked" type="text" id="api_key" name="api_key" placeholder="32-character key" autocomplete="off" spellcheck="false" autocapitalize="off" autocorrect="off" data-1p-ignore data-lpignore="true" data-bwignore data-gramm="false" writingsuggestions="false" autofocus ${inputState}>
          <button class="toggle" type="button" id="toggle_key" aria-label="Show key" aria-pressed="false" aria-controls="api_key" hidden>${EYE_ICON}</button>
        </div>${errorBlock}
        <p class="hint muted" id="api_key_hint">Find it in your ${escapeHtml(NOVADA_KEY_SOURCE.where)}. Paste it as-is — we'll tidy up extra spaces or quotes.</p>
        ${hiddenFields}
        <button class="primary" type="submit">Connect ${appMid}</button>
      </form>
      <p class="center">No account yet? <a href="${NOVADA_SIGN_UP_URL}" target="_blank" rel="noopener noreferrer">Create one free</a>.</p>
      <p class="muted center last"${goBack[app.kind]}</p>`,
    script: CONSENT_SCRIPT,
  });
}

/** Page for /authorize requests that must NEVER redirect (unknown client, unregistered
 *  redirect_uri — open-redirect protection). Fixed texts: `reason` is the visible short cause,
 *  `message` the longer one for support and developers, folded away. */
function renderExpiredPage(reason: string, message: string): string {
  return renderShell({
    title: "This page has expired — Novada",
    main: `      <h1>This page has expired</h1>
      <p class="center">Go back to your AI app and connect again — it opens a fresh page.</p>
      <p class="muted center">Details: ${escapeHtml(reason)}.</p>
      <details class="muted"><summary>Technical details</summary><p class="muted last">${escapeHtml(message)}</p></details>`,
  });
}

/**
 * Shown once the code for a native-app client is minted. The page cannot know whether the app
 * opened or finished connecting, so it does not say so. A redirect to an app leaves the browser tab where it
 * was, so the hand-off is a page instead of a bare 302: it opens the callback at once (meta
 * refresh) and offers the same URL as a link. Only called for a redirect_uri that matched a
 * NATIVE_REDIRECT_SCHEMES row, so the URL can only be that row's pinned callback.
 */
function renderConnectedPage(p: { callback: string; app: AppLabel; surfaceResource: boolean }): string {
  const appMid = escapeHtml(p.app.mid);
  const callback = escapeHtml(p.callback);
  const note = p.surfaceResource
    ? `To disconnect ${appMid}, delete or disable this key in your dashboard.`
    : `Calls from ${appMid} will bill to your Novada balance. To stop them, delete or disable this key in your dashboard.`;
  return renderShell({
    title: `Opening ${p.app.mid}…`,
    refreshTo: p.callback,
    main: `${renderAppIcons(p.app)}
      <h1>Opening ${appMid}…</h1>
      <p class="center">If ${appMid} does not open, use the button below. You can close this tab once ${appMid} shows Novada as connected.</p>
      <p class="note">${note}</p>
      <a class="primary last" href="${callback}">Open ${appMid}</a>`,
  });
}

// ─── Response helpers ─────────────────────────────────────────────────────────

/** Security headers for every text/html response (consent page + error pages).
 *  content-security-policy here is the DEFAULT (form-action 'self' only) —
 *  the authorize consent page overrides it per-response via buildAuthorizeCsp
 *  once its redirect_uri is validated (see htmlResponse's cspOverride param). */
const HTML_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
};

/**
 * form-action CSP for the authorize consent page's <form>. Browsers enforce
 * form-action against the WHOLE navigation resulting from a form submission,
 * including any redirect that follows — not just the (same-origin,
 * action="/authorize") submission target. Plain 'self' therefore silently
 * blocks the 302 this flow eventually issues back to the client's
 * cross-origin redirect_uri, so clicking "Authorize" appears to do nothing in
 * Safari/Chrome (P0, 2026-08 — affects every DCR client: claude.ai, Cursor,
 * etc). Widen form-action to the redirect_uri's origin ONLY when
 * validatedRedirectUri is passed in — callers MUST NOT call this with a
 * redirect_uri that has not already passed the registered-client exact-match
 * check (handleAuthorizeGet steps 1-2, and handleAuthorizePost's re-run of the
 * same checks); doing so would let this header itself green-light an
 * attacker-chosen redirect target.
 */
// Only https/http origins made of hostname-legal chars + optional :port may be
// spliced into the CSP. WHATWG URL.origin can still carry CSP-meaningful
// punctuation (e.g. `https://evil.com;x` — the host parser accepts `;`), and
// registration is public (DCR), so treat the validated redirect_uri's origin as
// UNTRUSTED input to a security header: allowlist the shape, else fall back to
// plain 'self'. Defense-in-depth independent of validateRedirectUri (TOW2-377 review).
const SAFE_ORIGIN_RE = /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/;

export function buildAuthorizeCsp(validatedRedirectUri: string): string {
  let formAction = "'self'";
  try {
    const url = new URL(validatedRedirectUri);
    const native = nativeSchemeRow(url);
    if (SAFE_ORIGIN_RE.test(url.origin)) {
      formAction = `'self' ${url.origin}`;
    } else if (native && SAFE_SCHEME_RE.test(native.scheme)) {
      // Native-app redirect (RFC 8252 §7.1): its origin is opaque ("null"),
      // so widen with the scheme-source of its NATIVE_REDIRECT_SCHEMES row —
      // rendered from the row, never from the input, so the header can only
      // ever carry [a-z0-9+.-] and ":". Without it the browser blocks the
      // consent form's 302 to the app (same class as the 2026-08 P0 above).
      // A CSP scheme-source cannot carry a host for a custom scheme, so the
      // token is `cursor:`, not the pinned callback; that is enough because
      // the consent page is only ever rendered for a registered redirect_uri,
      // and registration admits only the row's pinned callback (R4-1).
      formAction = `'self' ${native.scheme}:`;
    }
    // Any other opaque origin (off-table scheme) or an origin containing
    // CSP-meaningful punctuation → stay 'self' (fail closed, never widen on junk).
  } catch {
    // Malformed input: keep plain 'self'. Fails safe rather than throwing.
  }
  return `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'`;
}

/** The consent page's CSP: buildAuthorizeCsp plus the hash of its one inline script. Every page
 *  without the script keeps a policy with no script-src (default-src 'none' blocks scripts). */
function consentPageCsp(validatedRedirectUri: string): string {
  return `${buildAuthorizeCsp(validatedRedirectUri)}; script-src ${CONSENT_SCRIPT_SRC}`;
}

function htmlResponse(status: number, html: string, cspOverride?: string): Response {
  return new Response(html, {
    status,
    headers: {
      ...HTML_HEADERS,
      ...(cspOverride ? { "content-security-policy": cspOverride } : {}),
    },
  });
}

/** Every JSON response (metadata included) carries CORS * + no-store. */
function oauthJson(status: number, body: Record<string, unknown>, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

/** Token-endpoint responses additionally carry pragma: no-cache (RFC 6749 §5.1). */
function tokenJson(status: number, body: Record<string, unknown>): Response {
  return oauthJson(status, body, { pragma: "no-cache" });
}

function methodNotAllowed(allow: string): Response {
  return oauthJson(405, {
    error: "invalid_request",
    error_description: "Method not allowed on this endpoint.",
    agent_instruction: "Use one of the methods listed in the `allow` response header.",
  }, { allow });
}

function rateLimitedResponse(limit: number): Response {
  return oauthJson(429, {
    error: "rate_limited",
    error_description: `Too many OAuth requests from your IP — the limit is ${limit}/minute.`,
    agent_instruction: "Wait 60 seconds and retry — OAuth endpoints are rate-limited per IP.",
  });
}

/** KV store down/erroring — retryable, and NOT a 500 (a 500 reads as "server bug"). */
export function kvUnavailableResponse(): Response {
  return oauthJson(503, {
    error: "temporarily_unavailable",
    error_description: "The authorization server's storage is temporarily unavailable.",
    agent_instruction: `Retry the same request after ${KV_RETRY_AFTER_S} seconds with backoff. Do NOT discard existing tokens or registrations — they are not invalid. If it persists, use a raw Novada API key as a Bearer token instead.`,
  }, { "retry-after": String(KV_RETRY_AFTER_S) });
}

/** Grant endpoints fail closed when the at-rest encryption key is absent or
 *  malformed — metadata discovery keeps working (pure functions, no config). */
function encKeyMissingResponse(): Response {
  return oauthJson(500, {
    error: "server_error",
    error_description: "OAuth is not configured on this deployment (OAUTH_ENC_KEY missing).",
    agent_instruction: "Operator: set OAUTH_ENC_KEY (base64, 32 bytes) in Vercel env and redeploy. Callers: use a raw Novada API key as Bearer instead.",
  });
}

/** 302 back to a VALIDATED redirect_uri with error(+description) and the
 *  caller's state echoed verbatim. Only reachable AFTER client_id and
 *  redirect_uri passed registration checks — never for unvalidated targets. */
function redirectError(redirectUri: string, error: string, description: string | undefined, state: string | undefined): Response {
  const u = new URL(redirectUri);
  u.searchParams.set("error", error);
  if (description) u.searchParams.set("error_description", description);
  if (state) u.searchParams.set("state", state);
  return new Response(null, {
    status: 302,
    headers: { location: u.toString(), "cache-control": "no-store" },
  });
}

// ─── Rate limiting (mirrors the rl: pattern in mcp.ts) ───────────────────────

async function oauthRateLimited(deps: OAuthDeps, ip: string, limit: number): Promise<boolean> {
  if (!ip || ip === "unknown") return false;
  const nowMs = deps.now?.() ?? Date.now();
  const bucket = Math.floor(nowMs / 60_000);
  const key = `rl:oauth:${ip}:${bucket}`;
  // Atomic increment — read-modify-write would let concurrent requests in the
  // same minute bucket each read a stale count and all slip past the limit.
  const count = await deps.kvIncr(key);
  if (count === 1) await deps.kvExpire(key, RL_BUCKET_TTL_S);
  return count > limit;
}

// ─── KV record parsing (KV returns unknown — validate shape, never trust) ────

interface ClientRecord {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: "none";
  created_at: number;
}

function parseClientRecord(raw: unknown): ClientRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.client_id !== "string" || !Array.isArray(r.redirect_uris)) return null;
  if (!r.redirect_uris.every((u) => typeof u === "string")) return null;
  return {
    client_id: r.client_id,
    client_name: typeof r.client_name === "string" ? r.client_name : "",
    redirect_uris: r.redirect_uris as string[],
    token_endpoint_auth_method: "none",
    created_at: typeof r.created_at === "number" ? r.created_at : 0,
  };
}

interface EncRecord { iv: string; ct: string }

function parseEnc(raw: unknown): EncRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.iv !== "string" || typeof r.ct !== "string") return null;
  return { iv: r.iv, ct: r.ct };
}

interface CodeRecord {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  resource?: string;
  /** See TokenRecord.surface_path. */
  surface_path?: string;
  scope?: string;
  enc: EncRecord;
  created_at: number;
}

function parseCodeRecord(raw: unknown): CodeRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const enc = parseEnc(r.enc);
  if (typeof r.client_id !== "string" || typeof r.redirect_uri !== "string"
    || typeof r.code_challenge !== "string" || !enc || !validSurfacePath(r.surface_path)) return null;
  return {
    client_id: r.client_id,
    redirect_uri: r.redirect_uri,
    code_challenge: r.code_challenge,
    resource: typeof r.resource === "string" ? r.resource : undefined,
    surface_path: r.surface_path,
    scope: typeof r.scope === "string" ? r.scope : undefined,
    enc,
    created_at: typeof r.created_at === "number" ? r.created_at : 0,
  };
}

interface TokenRecord {
  client_id: string;
  /** The one MCP path this sign-in was made for (its `resource` was a surface resource, decided at
   *  /authorize). Absent = not bound: every record without a surface resource, and every record
   *  written before 0.9.59.t2. */
  surface_path?: string;
  enc: EncRecord;
  created_at: number;
}

/** Absent, or a string. A present value of another type makes the record invalid (never unbound). */
const validSurfacePath = (v: unknown): v is string | undefined => v === undefined || typeof v === "string";

function parseTokenRecord(raw: unknown): TokenRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const enc = parseEnc(r.enc);
  if (typeof r.client_id !== "string" || !enc || !validSurfacePath(r.surface_path)) return null;
  return {
    client_id: r.client_id,
    surface_path: r.surface_path,
    enc,
    created_at: typeof r.created_at === "number" ? r.created_at : 0,
  };
}

/** Look up a registered client — null on absent/oversized id or malformed record. */
async function lookupClient(clientId: string, deps: OAuthDeps): Promise<ClientRecord | null> {
  if (!clientId || clientId.length > MAX_CLIENT_ID_CHARS) return null;
  return parseClientRecord(await deps.kvGet(`oauthclient:${clientId}`));
}

// ─── Router ───────────────────────────────────────────────────────────────────

/**
 * Surface paths (./_surface.ts SURFACE_PATH_RULES, e.g. /claude/mcp) are their
 * own protected resources: RFC 9728 path-suffixed discovery for each one is
 * served below, one row per surface path. Same authorization server, same tokens.
 */
// The surface paths come in from mcp.ts (OAuthDeps.surfaceResourcePaths /
// isSurfaceOAuthPath's argument) — this file stays import-free by design.
const NO_SURFACE_PATHS: ReadonlySet<string> = new Set();
function surfaceResourceFor(pathname: string, prefix: string, paths: ReadonlySet<string>): string | null {
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  return paths.has(rest) ? rest : null;
}

/**
 * The one decision about an authorization request's RFC 8707 `resource`: which surface endpoint it
 * names (null = none) and the value to carry forward. The consent text (F9), the form's hidden
 * field and the endpoint binding of the issued tokens all read this one object, on GET and POST.
 *
 * A match is carried as its CANONICAL URL, never as the raw input: the URL parser drops characters
 * (a trailing NUL, a tab) that the browser's HTML parser changes when it reads the hidden field, so
 * a raw value could match on GET, show the surface text, and no longer match — bind — on POST.
 *
 * R6: the whole resource is compared — scheme + host (+ port) against this server's issuer origin,
 * and the path against the surface paths; a query or fragment never matches. Any other resource
 * (another host with the same path included) keeps the default consent text and its raw value.
 */
interface ConsentResource { readonly value: string | undefined; readonly surfacePath: string | null }
function consentResource(raw: string | null, host: string, deps: OAuthDeps): ConsentResource {
  const unmatched: ConsentResource = { value: raw || undefined, surfacePath: null };
  if (!raw) return unmatched;
  const surfacePaths = deps.surfaceResourcePaths ?? NO_SURFACE_PATHS;
  try {
    const r = new URL(raw);
    const own = new URL(deriveIssuer(host, deps.issuerOverride));
    if (r.origin !== own.origin || r.search !== "" || r.hash !== "" || !surfacePaths.has(r.pathname)) return unmatched;
    return { value: `${own.origin}${r.pathname}`, surfacePath: r.pathname };
  } catch {
    return unmatched;
  }
}

/** RFC 9728 / RFC 8414 path-suffixed discovery for a surface path (e.g. /.well-known/oauth-protected-resource/claude/mcp). */
export function isSurfaceOAuthPath(pathname: string, surfacePaths: ReadonlySet<string>): boolean {
  return (
    surfaceResourceFor(pathname, "/.well-known/oauth-protected-resource", surfacePaths) !== null ||
    surfaceResourceFor(pathname, "/.well-known/oauth-authorization-server", surfacePaths) !== null
  );
}

export function isOAuthPath(pathname: string): boolean {
  return (
    pathname === "/.well-known/oauth-authorization-server" ||
    pathname === "/.well-known/oauth-authorization-server/mcp" ||
    pathname === "/.well-known/oauth-protected-resource" ||
    pathname === "/.well-known/oauth-protected-resource/mcp" ||
    pathname === "/register" ||
    pathname === "/authorize" ||
    pathname === "/token"
  );
}

/**
 * Dispatch an OAuth-path request. Metadata GETs are pure functions and work
 * WITHOUT KV or OAUTH_ENC_KEY; the grant endpoints (/register, /authorize,
 * /token) fail closed with server_error when OAUTH_ENC_KEY is missing.
 * Claude.ai's browser sends CORS preflights to /register and /token, so
 * OPTIONS short-circuits first (mirrors the /mcp preflight in mcp.ts).
 */
export async function handleOAuthRequest(request: Request, url: URL, ip: string, deps: OAuthDeps): Promise<Response> {
  const pathname = url.pathname;
  const method = request.method.toUpperCase();

  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "content-type, authorization, mcp-protocol-version",
        "access-control-max-age": "86400",
      },
    });
  }

  const issuer = deriveIssuer(url.host, deps.issuerOverride);

  const surfacePaths = deps.surfaceResourcePaths ?? NO_SURFACE_PATHS;
  const surfaceResource = surfaceResourceFor(pathname, "/.well-known/oauth-protected-resource", surfacePaths);
  if (surfaceResource) {
    if (method !== "GET") return methodNotAllowed("GET, OPTIONS");
    return oauthJson(200, buildPrMetadata(issuer, surfaceResource));
  }
  if (
    pathname === "/.well-known/oauth-authorization-server" ||
    pathname === "/.well-known/oauth-authorization-server/mcp" ||
    surfaceResourceFor(pathname, "/.well-known/oauth-authorization-server", surfacePaths) !== null
  ) {
    if (method !== "GET") return methodNotAllowed("GET, OPTIONS");
    return oauthJson(200, buildAsMetadata(issuer));
  }
  if (
    pathname === "/.well-known/oauth-protected-resource" ||
    pathname === "/.well-known/oauth-protected-resource/mcp"
  ) {
    if (method !== "GET") return methodNotAllowed("GET, OPTIONS");
    // Both discovery paths advertise the SAME resource: <issuer>/mcp IS the
    // protected resource (the bare path is an alias, not a different resource).
    return oauthJson(200, buildPrMetadata(issuer, "/mcp"));
  }

  // Grant endpoints below all persist or read encrypted caller keys — without
  // the encryption key the whole flow is unusable, so fail closed up front.
  if (!deps.encKeyB64) return encKeyMissingResponse();

  // Every KV rejection below (rate-limit incr included) becomes a structured,
  // retryable 503 instead of an unhandled throw → 500 INTERNAL_ERROR.
  try {
    return await dispatchGrantEndpoint(request, url, ip, guardKv(deps), method);
  } catch (err) {
    if (err instanceof KvUnavailableError) {
      console.error(JSON.stringify({
        evt: "oauth_kv_unavailable",
        path: pathname,
        error: err.cause instanceof Error ? err.cause.message.slice(0, 200) : String(err.cause ?? err.message).slice(0, 200),
      }));
      return kvUnavailableResponse();
    }
    throw err;
  }
}

async function dispatchGrantEndpoint(request: Request, url: URL, ip: string, deps: OAuthDeps, method: string): Promise<Response> {
  const pathname = url.pathname;

  if (pathname === "/register") {
    if (method !== "POST") return methodNotAllowed("POST, OPTIONS");
    if (await oauthRateLimited(deps, ip, REGISTER_RATE_LIMIT_PER_MIN)) {
      return rateLimitedResponse(REGISTER_RATE_LIMIT_PER_MIN);
    }
    return handleRegister(request, deps);
  }
  if (pathname === "/authorize") {
    if (method === "GET") return handleAuthorizeGet(url, deps);
    if (method === "POST") return handleAuthorizePost(request, ip, deps, url.host);
    return methodNotAllowed("GET, POST, OPTIONS");
  }
  if (pathname === "/token") {
    if (method !== "POST") return methodNotAllowed("POST, OPTIONS");
    return handleToken(request, ip, deps);
  }

  // Unreachable while isOAuthPath gates entry — defensive completeness.
  return oauthJson(404, {
    error: "invalid_request",
    error_description: "Unknown OAuth path.",
    agent_instruction: "Discover the endpoints at /.well-known/oauth-authorization-server.",
  });
}

// ─── POST /register — RFC 7591 Dynamic Client Registration ───────────────────

/**
 * Public clients only (token_endpoint_auth_method "none", PKCE-protected).
 * No client_secret is ever minted. Flood posture: 10/min/IP rate limit
 * (enforced by the router, which owns the IP), ≤10 redirect_uris, 100-char
 * client_name, 180-day KV TTL.
 */
// Requested token_endpoint_auth_method values a registration is accepted with.
// Every client is registered as PUBLIC regardless — no client_secret is ever
// minted and the response always says "none" (RFC 7591 §3.2.1: the server
// returns the metadata it actually applied). Rejecting the client_secret_*
// requests outright (the previous behavior) made clients that default to them,
// such as OpenAI's plugin portal, fail registration with a 400.
const REGISTRABLE_AUTH_METHODS: ReadonlySet<string> = new Set(["none", "client_secret_post", "client_secret_basic"]);

export async function handleRegister(request: Request, deps: OAuthDeps): Promise<Response> {
  const nowMs = deps.now?.() ?? Date.now();

  let body: unknown;
  try {
    body = JSON.parse(await request.text());
  } catch {
    body = null;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return oauthJson(400, {
      error: "invalid_client_metadata",
      error_description: "Request body must be a JSON object.",
      agent_instruction: "POST a JSON body like {\"client_name\":\"My App\",\"redirect_uris\":[\"https://example.com/callback\"]}.",
    });
  }
  const meta = body as Record<string, unknown>;

  const redirectUris = meta.redirect_uris;
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > MAX_REDIRECT_URIS) {
    return oauthJson(400, {
      error: "invalid_redirect_uri",
      error_description: REDIRECT_URI_REJECTION.countDescription,
      agent_instruction: REDIRECT_URI_REJECTION.countInstruction,
    });
  }
  for (const uri of redirectUris) {
    // 2048-char cap closes a KV-storage flood vector — registrations persist
    // for 180 days, so unbounded URIs would let one client bloat storage.
    if (typeof uri !== "string" || uri.length > MAX_REDIRECT_URI_CHARS || !validateRedirectUri(uri)) {
      return oauthJson(400, {
        error: "invalid_redirect_uri",
        error_description: REDIRECT_URI_REJECTION.description(String(uri)),
        agent_instruction: REDIRECT_URI_REJECTION.instruction,
      });
    }
  }

  if (meta.token_endpoint_auth_method !== undefined
    && !(typeof meta.token_endpoint_auth_method === "string" && REGISTRABLE_AUTH_METHODS.has(meta.token_endpoint_auth_method))) {
    return oauthJson(400, {
      error: "invalid_client_metadata",
      error_description: "only public clients are supported",
      agent_instruction: "Omit token_endpoint_auth_method or set it to \"none\" — this server issues no client_secret; PKCE (S256) protects the code exchange.",
    });
  }

  const allowedGrants = new Set(["authorization_code", "refresh_token"]);
  if (meta.grant_types !== undefined) {
    if (!Array.isArray(meta.grant_types) || !meta.grant_types.every((g) => typeof g === "string" && allowedGrants.has(g))) {
      return oauthJson(400, {
        error: "invalid_client_metadata",
        error_description: "grant_types may only contain authorization_code and refresh_token.",
        agent_instruction: "Register with grant_types [\"authorization_code\",\"refresh_token\"] or omit the field.",
      });
    }
  }
  if (meta.response_types !== undefined) {
    if (!Array.isArray(meta.response_types) || !meta.response_types.every((r) => r === "code")) {
      return oauthJson(400, {
        error: "invalid_client_metadata",
        error_description: "response_types may only contain code.",
        agent_instruction: "Register with response_types [\"code\"] or omit the field.",
      });
    }
  }

  if (meta.client_name !== undefined && typeof meta.client_name !== "string") {
    return oauthJson(400, {
      error: "invalid_client_metadata",
      error_description: "client_name must be a string.",
      agent_instruction: "Pass client_name as a plain string (max 100 characters) or omit it.",
    });
  }
  const clientName = typeof meta.client_name === "string"
    ? meta.client_name.slice(0, MAX_CLIENT_NAME_CHARS)
    : "";

  const clientId = crypto.randomUUID();
  const record: ClientRecord = {
    client_id: clientId,
    client_name: clientName,
    redirect_uris: redirectUris as string[],
    token_endpoint_auth_method: "none",
    created_at: nowMs,
  };
  await deps.kvSet(`oauthclient:${clientId}`, record, { ex: CLIENT_TTL_S });

  console.log(JSON.stringify({ evt: "oauth_client_registered", clientId, redirectUriCount: redirectUris.length }));

  return oauthJson(201, {
    client_id: clientId,
    client_id_issued_at: Math.floor(nowMs / 1000),
    client_name: clientName,
    redirect_uris: redirectUris,
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
}

/**
 * True when /authorize may use `redirectUri` for this client: it equals a registered URI, and a
 * native-app URI is ALSO still exactly the callback its NATIVE_REDIRECT_SCHEMES row pins — checked
 * again here so a stored record can never hand a code to an app URI the table does not admit.
 */
function isRegisteredRedirect(client: ClientRecord, redirectUri: string): boolean {
  if (!redirectUri || !client.redirect_uris.includes(redirectUri)) return false;
  return /^https?:/i.test(redirectUri) || validateRedirectUri(redirectUri);
}

// ─── GET /authorize — validation + consent page ──────────────────────────────

/**
 * Validation ORDER is load-bearing (open-redirect protection): until BOTH the
 * client_id is registered AND the redirect_uri exactly matches a registered
 * entry, errors return a 400 HTML page and NEVER redirect. Only after both
 * pass may errors 302 back to the (now-trusted) redirect_uri.
 */
export async function handleAuthorizeGet(url: URL, deps: OAuthDeps): Promise<Response> {
  const q = url.searchParams;
  const clientId = q.get("client_id") ?? "";
  const redirectUri = q.get("redirect_uri") ?? "";
  const state = q.get("state") || undefined;

  // 1. client_id must reference a registered client — else 400 HTML, no redirect.
  const client = await lookupClient(clientId, deps);
  if (!client) {
    return htmlResponse(400, renderExpiredPage(
      "unknown client",
      "The client_id is missing or not registered. Register the client first via dynamic client registration (POST /register), then restart the authorization flow.",
    ));
  }

  // 2. redirect_uri must EXACTLY match a registered entry — else 400 HTML.
  //    Exact string equality: prefix/suffix variants of a registered URI are
  //    attacker-controlled destinations and must not receive a redirect.
  if (!isRegisteredRedirect(client, redirectUri)) {
    return htmlResponse(400, renderExpiredPage(
      "redirect address not registered",
      "The redirect_uri does not exactly match any URI registered for this client. Update the client registration or fix the authorization request.",
    ));
  }

  // 3. redirect_uri is now trusted — remaining errors 302 back with state verbatim.
  if (q.get("response_type") !== "code") {
    return redirectError(redirectUri, "unsupported_response_type", undefined, state);
  }
  const codeChallenge = q.get("code_challenge") ?? "";
  if (!codeChallenge) {
    return redirectError(redirectUri, "invalid_request", "code_challenge required", state);
  }
  // PKCE is mandatory and S256-only: an absent method is rejected the same as
  // "plain" (mcp-remote and every Firecrawl-parity client always send it).
  if (q.get("code_challenge_method") !== "S256") {
    return redirectError(redirectUri, "invalid_request", "only S256 supported", state);
  }

  // 4. Happy path — render the consent page (Option A: user pastes their key).
  // redirectUri is validated above (step 2: exact match against the client's
  // registered redirect_uris) — safe to widen form-action to its origin so
  // the browser follows the eventual cross-origin 302 (see buildAuthorizeCsp).
  return htmlResponse(200, renderConsentPage({
    clientName: client.client_name,
    redirectUri,
    clientId,
    codeChallenge,
    codeChallengeMethod: "S256",
    state,
    resource: consentResource(q.get("resource"), url.host, deps),
    appHostRules: deps.appHostRules,
    scope: q.get("scope") || undefined,
  }), consentPageCsp(redirectUri));
}

// ─── POST /authorize — verify key, mint the authorization code ───────────────

/**
 * CSRF decision: NO separate CSRF form token, deliberately. The consent POST
 * carries no ambient authority — there are no cookies or sessions on this
 * endpoint; the only secret (the API key) is typed by the user into the form
 * per submission. A cross-site auto-submitted form cannot include the victim's
 * key, so the classic CSRF vector (riding an ambient credential) does not
 * exist. The code is additionally bound at mint time to {client_id,
 * redirect_uri, code_challenge} and unusable without the attacker-unknowable
 * code_verifier. Residual UI risks are covered by X-Frame-Options DENY +
 * frame-ancestors 'none' (clickjacking) and exact redirect_uri matching (no
 * open redirect). As a second layer, a browser that labels the POST cross-site
 * (Sec-Fetch-Site) is refused: the form is only ever submitted from our own page.
 *
 * The hidden form fields are UNTRUSTED input — a forged POST re-runs the full
 * GET-authorize validation and must fail identically.
 */
export async function handleAuthorizePost(request: Request, ip: string, deps: OAuthDeps, requestHost?: string): Promise<Response> {
  // Host this request reached (consent wording compares the resource against it, R6).
  let host = requestHost ?? "";
  if (!requestHost) { try { host = new URL(request.url).host; } catch { /* unknown host → never a surface resource */ } }
  if (await oauthRateLimited(deps, ip, GRANT_RATE_LIMIT_PER_MIN)) {
    return rateLimitedResponse(GRANT_RATE_LIMIT_PER_MIN);
  }

  if (request.headers.get("sec-fetch-site")?.trim().toLowerCase() === "cross-site") {
    return htmlResponse(400, renderExpiredPage("cross-site request", "This form was submitted from another website."));
  }

  // Form-urlencoded body. Do NOT read nodeCtx.parsedBody in mcp.ts — the Node
  // adapter only JSON-parses; the raw body is preserved on the web Request.
  const form = new URLSearchParams(await request.text());
  const clientId = form.get("client_id") ?? "";
  const redirectUri = form.get("redirect_uri") ?? "";
  const codeChallenge = form.get("code_challenge") ?? "";
  const codeChallengeMethod = form.get("code_challenge_method") ?? "";
  const state = form.get("state") || undefined;
  const resource = consentResource(form.get("resource"), host, deps);
  const scope = form.get("scope") || undefined;

  // Re-run GET-authorize validation steps 1-3 on the hidden fields.
  const client = await lookupClient(clientId, deps);
  if (!client) {
    return htmlResponse(400, renderExpiredPage(
      "unknown client",
      "The client_id is missing or not registered. Register the client first via dynamic client registration (POST /register), then restart the authorization flow.",
    ));
  }
  if (!isRegisteredRedirect(client, redirectUri)) {
    return htmlResponse(400, renderExpiredPage(
      "redirect address not registered",
      "The redirect_uri does not exactly match any URI registered for this client. Update the client registration or fix the authorization request.",
    ));
  }
  if (!codeChallenge) {
    return redirectError(redirectUri, "invalid_request", "code_challenge required", state);
  }
  if (codeChallengeMethod !== "S256") {
    return redirectError(redirectUri, "invalid_request", "only S256 supported", state);
  }

  const encKey = await loadEncKey(deps);
  if (!encKey) return encKeyMissingResponse();

  const reRender = (error: ConsentError): Response =>
    htmlResponse(200, renderConsentPage({
      clientName: client.client_name,
      redirectUri,
      clientId,
      codeChallenge,
      codeChallengeMethod,
      state,
      resource,
      appHostRules: deps.appHostRules,
      scope,
      error,
      // Same CSP widening as the GET consent page: redirectUri is exact-match
      // validated against the registered client above, and without this the
      // retry-after-typo submit hits the same silently-blocked cross-origin
      // redirect this fix exists to prevent (TOW2-377).
    }), consentPageCsp(redirectUri));

  // Everything below (classification, verification, encryption) sees only the tidied value.
  const pastedKey = tidyPastedKey(form.get("api_key") ?? "");
  if (!pastedKey) return reRender("empty");

  // 0.9.59: documentation placeholders / unexpanded variables / wrappers are caught
  // locally, BEFORE deps.verifyKey — same table as /mcp (mcp.ts), this page's own texts — and
  // the account API is never asked about a value that cannot be a key.
  const presented = inspectPresentedCredential(pastedKey);
  if (presented) return reRender(presented.consentError ?? presented.reason);

  // Wallet-probe verification via deps (same validateToken path as /mcp auth;
  // an upstream flake yields {valid:true, verified:false} which is accepted).
  const verdict = await deps.verifyKey(pastedKey);
  if (!verdict.valid) {
    // No redirect, no code minted — the user retries on the same page.
    // verified=false on an invalid verdict = the local format check failed (no upstream call).
    return reRender(verdict.verified ? "upstream_rejected" : "malformed");
  }

  const nowMs = deps.now?.() ?? Date.now();
  const rand = deps.randomBytes ?? ((n: number) => crypto.getRandomValues(new Uint8Array(n)));
  const code = mintToken("nvo_ac_", rand);
  const record: CodeRecord = {
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
    ...(resource.value ? { resource: resource.value } : {}),
    ...(resource.surfacePath ? { surface_path: resource.surfacePath } : {}),
    ...(scope ? { scope } : {}),
    enc: await encryptApiKey(pastedKey, encKey, rand),
    created_at: nowMs,
  };
  await deps.kvSet(`oauthcode:${await sha256Hex(code)}`, record, { ex: CODE_TTL_S });

  console.log(JSON.stringify({ evt: "oauth_code_issued", clientId, codeFp: await fingerprint(code) }));

  const location = new URL(redirectUri);
  location.searchParams.set("code", code);
  if (state) location.searchParams.set("state", state);
  if (nativeSchemeRow(location)) {
    return htmlResponse(200, renderConnectedPage({
      callback: location.toString(),
      app: appLabelFor(redirectUri, deps.appHostRules),
      surfaceResource: resource.surfacePath !== null,
    }));
  }
  return new Response(null, {
    status: 302,
    headers: { location: location.toString(), "cache-control": "no-store" },
  });
}

// ─── POST /token — authorization_code (PKCE) + refresh_token grants ──────────

/** Parse the token-request parameters: form-urlencoded canonically, with a
 *  JSON fallback when content-type says so (some MCP clients send JSON). */
async function readTokenParams(request: Request): Promise<Record<string, string>> {
  const text = await request.text();
  const ctype = (request.headers.get("content-type") ?? "").toLowerCase();
  if (ctype.includes("application/json")) {
    try {
      const obj = JSON.parse(text);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
          if (typeof v === "string") out[k] = v;
        }
        return out;
      }
    } catch { /* fall through to form parsing */ }
  }
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(text)) out[k] = v;
  return out;
}

/** client_id from an `Authorization: Basic base64(client_id:secret)` header, if
 *  any. A client registered with client_secret_basic may keep authenticating
 *  that way at /token; the secret part is ignored (none was ever issued — PKCE
 *  protects the code exchange). null when absent or malformed. */
function clientIdFromBasicAuth(request: Request): string | null {
  const header = request.headers.get("authorization") ?? "";
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header.trim());
  if (!m) return null;
  let decoded: string;
  try {
    decoded = atob(m[1]);
  } catch {
    return null;
  }
  const colon = decoded.indexOf(":");
  const id = colon === -1 ? decoded : decoded.slice(0, colon);
  try {
    return decodeURIComponent(id) || null;
  } catch {
    return null;
  }
}

const CODE_INVALID_GRANT = {
  error: "invalid_grant",
  error_description: "authorization code is invalid, expired, or already used",
  agent_instruction: "Restart the OAuth flow from /authorize — codes are single-use and expire in 120 seconds.",
};

const RT_INVALID_GRANT = {
  error: "invalid_grant",
  error_description: "refresh token is invalid, expired, or already rotated — restart the OAuth flow",
  agent_instruction: "Refresh tokens rotate on every use and expire after 30 days. Restart the OAuth flow via /.well-known/oauth-authorization-server discovery.",
};

export async function handleToken(request: Request, ip: string, deps: OAuthDeps): Promise<Response> {
  if (await oauthRateLimited(deps, ip, GRANT_RATE_LIMIT_PER_MIN)) {
    return rateLimitedResponse(GRANT_RATE_LIMIT_PER_MIN);
  }

  const encKey = await loadEncKey(deps);
  if (!encKey) return encKeyMissingResponse();

  const p = await readTokenParams(request);
  if (!p.client_id) {
    const basicClientId = clientIdFromBasicAuth(request);
    if (basicClientId) p.client_id = basicClientId;
  }
  const grantType = p.grant_type;
  if (grantType !== "authorization_code" && grantType !== "refresh_token") {
    return tokenJson(400, {
      error: "unsupported_grant_type",
      error_description: "grant_type must be authorization_code or refresh_token.",
      agent_instruction: "Use grant_type=authorization_code (with code, code_verifier, client_id, redirect_uri) or grant_type=refresh_token (with refresh_token, client_id).",
    });
  }

  const nowMs = deps.now?.() ?? Date.now();
  const rand = deps.randomBytes ?? ((n: number) => crypto.getRandomValues(new Uint8Array(n)));

  /** Decrypt the record's key and mint a fresh AT+RT pair, each re-encrypted
   *  with a FRESH IV (enc objects are never copied between records).
   *  `invalidGrantBody` is the grant's own generic miss message so a decrypt
   *  failure (tampered ciphertext) is indistinguishable from an expired grant
   *  — invalid_grant, never a 500 oracle. */
  const mintTokenPair = async (rec: { enc: EncRecord; surface_path?: string }, clientId: string, grant: string, invalidGrantBody: Record<string, unknown>): Promise<Response> => {
    const plainKey = await decryptApiKey(rec.enc, encKey);
    if (plainKey === null) {
      return tokenJson(400, { ...invalidGrantBody });
    }
    const at = mintToken("nvo_at_", rand);
    const rt = mintToken("nvo_rt_", rand);
    // The endpoint binding outlives every refresh; an unbound record keeps its previous shape.
    const binding = rec.surface_path === undefined ? {} : { surface_path: rec.surface_path };
    const atRecord: TokenRecord = { client_id: clientId, ...binding, enc: await encryptApiKey(plainKey, encKey, rand), created_at: nowMs };
    const rtRecord: TokenRecord = { client_id: clientId, ...binding, enc: await encryptApiKey(plainKey, encKey, rand), created_at: nowMs };
    await deps.kvSet(`oauthat:${await sha256Hex(at)}`, atRecord, { ex: AT_TTL_S });
    await deps.kvSet(`oauthrt:${await sha256Hex(rt)}`, rtRecord, { ex: RT_TTL_S });
    console.log(JSON.stringify({ evt: "oauth_token_issued", grant, clientId, atFp: await fingerprint(at) }));
    return tokenJson(200, {
      access_token: at,
      token_type: "Bearer",
      expires_in: AT_TTL_S,
      refresh_token: rt,
      scope: "novada",
    });
  };

  if (grantType === "authorization_code") {
    const { code, code_verifier: codeVerifier, client_id: clientId, redirect_uri: redirectUri } = p;
    if (!code || !codeVerifier || !clientId || !redirectUri) {
      return tokenJson(400, {
        error: "invalid_request",
        error_description: "code, code_verifier, client_id and redirect_uri are required.",
        agent_instruction: "Send all four parameters from the authorization response: code, code_verifier (the PKCE plaintext), client_id, redirect_uri.",
      });
    }
    // Unknown client → 401 invalid_client: DCR clients (mcp-remote) treat this
    // as "registration lost" and auto-re-register, then restart the flow.
    const client = await lookupClient(clientId, deps);
    if (!client) {
      return tokenJson(401, {
        error: "invalid_client",
        error_description: "client_id is not registered.",
        agent_instruction: "Re-register the client at POST /register (dynamic client registration), then restart the OAuth flow from /authorize.",
      });
    }

    // ATOMIC single-use: the code is consumed on ANY redemption attempt,
    // including failed PKCE below (RFC 6749 §4.1.2 — replay protection).
    const rec = parseCodeRecord(await deps.kvGetDel(`oauthcode:${await sha256Hex(code)}`));
    if (!rec) {
      return tokenJson(400, { ...CODE_INVALID_GRANT });
    }
    if (rec.client_id !== clientId || rec.redirect_uri !== redirectUri) {
      return tokenJson(400, {
        error: "invalid_grant",
        error_description: "authorization code was issued to a different client_id or redirect_uri",
        agent_instruction: "Restart the OAuth flow from /authorize — the code is bound to the exact client_id and redirect_uri used at authorization, and has now been consumed.",
      });
    }
    if (await computeS256Challenge(codeVerifier) !== rec.code_challenge) {
      return tokenJson(400, {
        error: "invalid_grant",
        error_description: "PKCE verification failed",
        agent_instruction: "Restart the OAuth flow from /authorize — the code_verifier must be the exact value whose S256 hash was sent as code_challenge, and the code has now been consumed (single-use).",
      });
    }
    return mintTokenPair(rec, clientId, "authorization_code", CODE_INVALID_GRANT);
  }

  // grant_type === "refresh_token"
  const { refresh_token: refreshToken, client_id: rtClientId } = p;
  if (!refreshToken || !rtClientId) {
    return tokenJson(400, {
      error: "invalid_request",
      error_description: "refresh_token and client_id are required.",
      agent_instruction: "Send the refresh_token from the last token response together with your client_id.",
    });
  }
  const rtClient = await lookupClient(rtClientId, deps);
  if (!rtClient) {
    return tokenJson(401, {
      error: "invalid_client",
      error_description: "client_id is not registered.",
      agent_instruction: "Re-register the client at POST /register (dynamic client registration), then restart the OAuth flow from /authorize.",
    });
  }

  // ROTATION: the old RT is invalidated atomically on use. The old AT is NOT
  // revoked (it expires within 1 h via its KV TTL — accepted trade-off).
  const rtRec = parseTokenRecord(await deps.kvGetDel(`oauthrt:${await sha256Hex(refreshToken)}`));
  if (!rtRec) {
    return tokenJson(400, { ...RT_INVALID_GRANT });
  }
  if (rtRec.client_id !== rtClientId) {
    return tokenJson(400, {
      error: "invalid_grant",
      error_description: "refresh token was issued to a different client_id",
      agent_instruction: "Use the client_id the token was issued to, or restart the OAuth flow from /authorize.",
    });
  }
  return mintTokenPair(rtRec, rtClientId, "refresh_token", RT_INVALID_GRANT);
}

// ─── Access-token resolution (wired into the /mcp auth path by mcp.ts) ───────

/**
 * Resolve a Bearer nvo_at_* access token to the underlying plaintext Novada
 * API key. Returns null on KV miss (expired/unknown), decrypt failure, or a
 * missing/malformed encryption key — mcp.ts turns null into a 401 with a
 * refresh instruction. Throws KvUnavailableError when the KV read itself
 * ERRORS (mcp.ts → 503, never 401).
 */
export async function resolveAccessToken(token: string, deps: OAuthDeps): Promise<string | null> {
  return (await resolveAccessTokenRecord(token, deps))?.apiKey ?? null;
}

export interface ResolvedAccessToken {
  /** The caller's plaintext Novada API key. */
  apiKey: string;
  /** The OAuth client the token was issued to — mcp.ts maps it to a tool surface. */
  clientId: string;
  /** The only MCP path the token may be used on; absent = any. mcp.ts enforces it. */
  surfacePath?: string;
}

/** Same resolution as resolveAccessToken, also returning the token's client_id. Throws KvUnavailableError on a KV error. */
export async function resolveAccessTokenRecord(token: string, deps: OAuthDeps): Promise<ResolvedAccessToken | null> {
  const encKey = await loadEncKey(deps);
  if (!encKey) return null;
  let raw: unknown;
  try {
    raw = await deps.kvGet(`oauthat:${await sha256Hex(token)}`);
  } catch (err) {
    // KV ERROR ≠ KV MISS. A miss (null, below) is a genuine expired/unknown
    // token → 401. An error must NOT become a 401: clients discard their
    // tokens on 401 and force a full re-auth. Surface it so mcp.ts → 503.
    throw err instanceof KvUnavailableError ? err : new KvUnavailableError("get", err);
  }
  const rec = parseTokenRecord(raw);
  if (!rec) return null;
  const apiKey = await decryptApiKey(rec.enc, encKey);
  if (apiKey === null) return null;
  return { apiKey, clientId: rec.client_id, ...(rec.surface_path === undefined ? {} : { surfacePath: rec.surface_path }) };
}

/**
 * A registered client's redirect URIs, or null when the client is unknown or
 * expired. Unlike resolveAccessToken this DOES throw on a KV error — the
 * caller (_surface.ts resolveClientSurface) decides the fallback.
 */
export async function lookupClientRedirectUris(clientId: string, deps: OAuthDeps): Promise<string[] | null> {
  const client = await lookupClient(clientId, deps);
  return client ? client.redirect_uris : null;
}
