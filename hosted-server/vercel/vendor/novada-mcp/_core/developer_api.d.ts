export declare const DEVELOPER_API_BASE = "https://api-m.novada.com";
export interface DeveloperApiEnvelope<T = unknown> {
    code?: number;
    msg?: string;
    message?: string;
    data?: T | null;
}
export declare function maskPasswords<T>(value: T, seen?: WeakSet<object>): T;
type CredentialFieldKind = "secret" | "username";
export declare const CREDENTIAL_FIELDS: ReadonlyArray<{
    key: string;
    kind: CredentialFieldKind;
}>;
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
export declare function maskCredentials<T>(value: T, seen?: WeakSet<object>): T;
export declare function staticHouseStatusTotal(status: "2" | "3", apiKey?: string): Promise<number | undefined>;
/** Return the developer-api bearer token. Prefers NOVADA_DEVELOPER_API_KEY; falls back to NOVADA_API_KEY. */
export declare function getDeveloperApiKey(): string;
/**
 * Some Novada developer-api endpoints accept a typo'd field `strat_time` (and
 * matching `end_time`). To stay forward-compatible if/when the typo is fixed,
 * we always emit BOTH `strat_time` and `start_time` when a caller provides a
 * date-range. Server reads whichever it understands; the unused key is ignored.
 */
export declare function withDateRangeCompat<T extends Record<string, unknown>>(body: T, opts: {
    start?: string;
    end?: string;
}): T & Record<string, unknown>;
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
export declare function devApiPost<T = unknown>(path: string, body: Record<string, unknown>, opts?: DevApiPostOptions): Promise<T>;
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
export declare function devApiParallel<T = unknown>(calls: Array<{
    key: string;
    path: string;
    body: Record<string, unknown>;
}>, opts?: {
    apiKey?: string;
    timeoutMs?: number;
}): Promise<ParallelResult<T>[]>;
export {};
//# sourceMappingURL=developer_api.d.ts.map