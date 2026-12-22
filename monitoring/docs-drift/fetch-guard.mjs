/**
 * monitoring/docs-drift/fetch-guard.mjs
 *
 * The ONLY network layer the docs-drift check uses. It refuses, before any
 * byte leaves the process:
 *   - any host not in NETWORK_ALLOWLIST (one row per host — extending the
 *     allow-list is a new row, never a new branch);
 *   - any method a row does not allow;
 *   - any request that carries a credential (Authorization / Cookie / API-key
 *     style headers, or a credential-named query parameter). This check
 *     reads public documentation only and must never hold or send a key.
 * Redirects are followed by hand (redirect: "manual") so every hop passes the
 * same checks — a 3xx to another host is refused, never silently followed.
 *
 * Dependency-free (Node >= 20 built-in fetch), same convention as
 * monitoring/dingtalk/send.mjs.
 */

/** One row per host the docs-drift check may contact. */
export const NETWORK_ALLOWLIST = Object.freeze([
  Object.freeze({ host: "developer.novada.com", methods: Object.freeze(["GET", "HEAD"]), purpose: "public developer docs (GitBook pages, .md and llms.txt)" }),
  Object.freeze({ host: "mcp.novada.com", methods: Object.freeze(["GET", "POST"]), purpose: "unauthenticated endpoint probe only (expects 401)" }),
]);

/** Header names that carry a credential. Matched case-insensitively. */
export const CREDENTIAL_HEADER_NAMES = Object.freeze([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "api-key",
  "apikey",
  "x-novada-key",
  "x-novada-api-key",
]);

/** Query parameter names that carry a credential. Matched case-insensitively. */
export const CREDENTIAL_QUERY_NAMES = Object.freeze(["apikey", "api_key", "token", "access_token", "pathkey", "key"]);

export const DEFAULT_TIMEOUT_MS = 20_000;
export const MAX_REDIRECTS = 5;

export class NetworkPolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = "NetworkPolicyError";
    this.code = "NETWORK_POLICY";
  }
}

function headerNames(headers) {
  if (!headers) return [];
  if (typeof headers.keys === "function") return [...headers.keys()];
  if (Array.isArray(headers)) return headers.map(([k]) => k);
  return Object.keys(headers);
}

/**
 * Throws NetworkPolicyError when `url`/`init` would leave the allow-list or
 * carry a credential. Returns the matching allow-list row otherwise.
 */
export function assertAllowed(url, init = {}) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    throw new NetworkPolicyError(`refused: not a valid URL: ${String(url).slice(0, 120)}`);
  }
  if (parsed.protocol !== "https:") {
    throw new NetworkPolicyError(`refused: only https is allowed (got ${parsed.protocol}//${parsed.host})`);
  }
  if (parsed.username || parsed.password) {
    throw new NetworkPolicyError(`refused: URL userinfo is a credential (${parsed.host})`);
  }
  const row = NETWORK_ALLOWLIST.find((r) => r.host === parsed.hostname.toLowerCase());
  if (!row) {
    throw new NetworkPolicyError(
      `refused: host ${parsed.hostname} is not on the docs-drift allow-list (${NETWORK_ALLOWLIST.map((r) => r.host).join(", ")})`
    );
  }
  const method = String(init.method || "GET").toUpperCase();
  if (!row.methods.includes(method)) {
    throw new NetworkPolicyError(`refused: ${method} is not allowed for ${row.host} (allowed: ${row.methods.join(", ")})`);
  }
  for (const name of headerNames(init.headers)) {
    if (CREDENTIAL_HEADER_NAMES.includes(String(name).toLowerCase())) {
      throw new NetworkPolicyError(`refused: request to ${row.host} carries credential header "${name}" — this check never sends keys`);
    }
  }
  for (const name of parsed.searchParams.keys()) {
    if (CREDENTIAL_QUERY_NAMES.includes(name.toLowerCase())) {
      throw new NetworkPolicyError(`refused: request to ${row.host} carries credential query parameter "${name}" — this check never sends keys`);
    }
  }
  return row;
}

/**
 * Build the guarded fetch. `fetchImpl` is injectable so tests run offline.
 * @param {{fetchImpl?: typeof fetch, timeoutMs?: number}} [opts]
 * @returns {(url: string, init?: RequestInit) => Promise<Response>}
 */
export function createGuardedFetch({ fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return async function guardedFetch(url, init = {}) {
    let current = String(url);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      assertAllowed(current, init);
      const res = await fetchImpl(current, { ...init, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
      if (res.status >= 300 && res.status < 400 && res.headers?.get?.("location")) {
        current = new URL(res.headers.get("location"), current).toString();
        continue;
      }
      return res;
    }
    throw new NetworkPolicyError(`refused: more than ${MAX_REDIRECTS} redirects starting at ${String(url).slice(0, 120)}`);
  };
}
