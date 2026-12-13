import { NovadaError } from "../_core/errors.js";
export interface FetchPolicy {
    /** Only one policy exists today: a single direct request per page. */
    readonly kind: "direct";
    /** The ONE User-Agent sent on every request made under this policy. */
    readonly userAgent: string;
}
/** Honest, fixed, identifying User-Agent for direct fetches (crawler convention: "compatible; <name>; +<info url>"). */
export declare const DIRECT_FETCH_USER_AGENT = "Mozilla/5.0 (compatible; NovadaWebReader/1.0; +https://www.novada.com)";
export declare const DIRECT_FETCH_POLICY: FetchPolicy;
/**
 * Fetch modes the direct policy forbids — one row per lowest-level helper family.
 * "proxy" / "browser" also cover the product-credential LOOKUPS for those families
 * (utils/credentials.ts); "account_api" is any management-API call outside
 * POLICY_ACCOUNT_API_PATHS (_core/developer_api.ts devApiPost).
 */
export type ForbiddenFetchMode = "proxy" | "render" | "browser" | "account_api";
/** Run `fn` with `policy` attached to every fetch it (transitively) makes. */
export declare function withFetchPolicy<T>(policy: FetchPolicy, fn: () => Promise<T>): Promise<T>;
/** The policy attached to the current request, or undefined (no restriction). */
export declare function currentFetchPolicy(): FetchPolicy | undefined;
/**
 * Thrown when a forbidden helper is reached under a policy. The message is
 * model-visible if it ever escapes, so it names no mode, product or tool.
 */
export declare class FetchPolicyViolation extends NovadaError {
    readonly mode: ForbiddenFetchMode;
    constructor(mode: ForbiddenFetchMode);
}
/**
 * Neutral re-throw of an error from a policy handler (see POLICY_ERROR_TEXT). Schema (Zod) errors
 * pass through — their texts are field-level and neutral. R4: a non-Novada error (a defect, not
 * upstream weather) becomes UNKNOWN with retryable:false, and the ORIGINAL error is kept as the
 * non-enumerable `cause` — Sentry's linked-errors integration reports its real class, message and
 * stack (through the same beforeSend redaction), while only the neutral text is ever served.
 */
export declare function neutralizePolicyError(err: unknown): unknown;
/** First statement of every proxy / render / browser helper and product-credential lookup. Throws under any policy. */
export declare function refuseUnderFetchPolicy(mode: ForbiddenFetchMode): void;
/** Called by devApiPost with the full request URL before any I/O. No policy = no restriction. */
export declare function refuseAccountApiUnderFetchPolicy(url: string): void;
//# sourceMappingURL=fetch-policy.d.ts.map