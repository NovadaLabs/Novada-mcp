/**
 * Per-request fetch POLICY (2026-12-11, Claude surface).
 *
 * The hosted endpoint serves one surface (`/claude/mcp`) on which every page
 * fetch must be a single DIRECT request from the server with one fixed,
 * identifying User-Agent: no proxy agent, no JS-render / Web Unblocker call,
 * no browser (CDP) connection, no User-Agent rotation. The policy is carried
 * with the request in an AsyncLocalStorage (set by the hosted dispatcher via
 * withFetchPolicy) and enforced HERE, at the lowest fetch layer:
 *
 *   - fetchWithRetry (utils/http.ts) applies the fixed UA, forces `proxy:false`
 *     and refuses any caller-supplied proxy or connection agent;
 *   - fetchViaProxy / fetchWithRender (utils/http.ts), fetchViaBrowser
 *     (utils/browser.ts) and the browser tools call refuseUnderFetchPolicy()
 *     as their first statement, so reaching one of them under the policy
 *     throws before any request is built.
 *
 * Tool code needs no if-branch to stay inside the policy; a tool that tried
 * to escalate fails loudly here instead. No policy in the store (every other
 * surface, the npm stdio server) = the existing behaviour, unchanged.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { NovadaError, NovadaErrorCode } from "../_core/errors.js";

export interface FetchPolicy {
  /** Only one policy exists today: a single direct request per page. */
  readonly kind: "direct";
  /** The ONE User-Agent sent on every request made under this policy. */
  readonly userAgent: string;
}

/** Honest, fixed, identifying User-Agent for direct fetches (crawler convention: "compatible; <name>; +<info url>"). */
export const DIRECT_FETCH_USER_AGENT = "Mozilla/5.0 (compatible; NovadaWebReader/1.0; +https://www.novada.com)";

export const DIRECT_FETCH_POLICY: FetchPolicy = Object.freeze({
  kind: "direct",
  userAgent: DIRECT_FETCH_USER_AGENT,
});

/** Fetch modes the direct policy forbids — one row per lowest-level helper family. */
export type ForbiddenFetchMode = "proxy" | "render" | "browser";

const store = new AsyncLocalStorage<FetchPolicy>();

/** Run `fn` with `policy` attached to every fetch it (transitively) makes. */
export function withFetchPolicy<T>(policy: FetchPolicy, fn: () => Promise<T>): Promise<T> {
  return store.run(policy, fn);
}

/** The policy attached to the current request, or undefined (no restriction). */
export function currentFetchPolicy(): FetchPolicy | undefined {
  return store.getStore();
}

/**
 * Thrown when a forbidden helper is reached under a policy. The message is
 * model-visible if it ever escapes, so it names no mode, product or tool.
 */
export class FetchPolicyViolation extends NovadaError {
  readonly mode: ForbiddenFetchMode;
  constructor(mode: ForbiddenFetchMode) {
    super({
      code: NovadaErrorCode.INVALID_PARAMS,
      message: "This endpoint reads pages with one plain HTTP request only; that fetch mode is not available here.",
      agent_instruction: "Report to the user that the page could not be read with a plain HTTP request.",
      retryable: false,
    });
    this.name = "FetchPolicyViolation";
    this.mode = mode;
  }
}

/**
 * F1 (review 2026-12-11): every NovadaError that escapes a policy-surface
 * handler is re-thrown with the SAME code and retryable flag but a message and
 * agent_instruction from this ONE table — catalog INSTRUCTIONS and raw upstream
 * texts (which name other products, tools, sections and the local server) never
 * reach a policy surface. A new code gets the DEFAULT row until it has its own.
 */
const POLICY_ERROR_TEXT: Partial<Record<NovadaErrorCode, { message: string; instruction: string }>> = {
  [NovadaErrorCode.INVALID_API_KEY]: {
    message: "The Novada API key was rejected.",
    instruction: "Ask the user to check or replace the key in their Novada dashboard (https://dashboard.novada.com/api-key/), then reconnect.",
  },
  [NovadaErrorCode.INVALID_PARAMS]: {
    message: "The request is not valid on this endpoint.",
    instruction: "Use only the tools returned by tools/list, with the parameters in each tool's inputSchema.",
  },
  [NovadaErrorCode.RATE_LIMITED]: {
    message: "The Novada account API asked for fewer requests.",
    instruction: "Wait a minute, then try again.",
  },
};
const POLICY_ERROR_DEFAULT = {
  message: "The request could not be completed.",
  instruction: "Tell the user the request could not be completed; trying again later may work.",
};

/** Neutral re-throw of an error from a policy handler (see POLICY_ERROR_TEXT). Non-Novada errors become UNKNOWN; schema (Zod) errors pass through — their texts are field-level and neutral. */
export function neutralizePolicyError(err: unknown): unknown {
  if (err instanceof Error && err.name === "ZodError") return err;
  const code = err instanceof NovadaError ? err.code : NovadaErrorCode.UNKNOWN;
  const retryable = err instanceof NovadaError ? err.retryable : true;
  const row = POLICY_ERROR_TEXT[code] ?? POLICY_ERROR_DEFAULT;
  return new NovadaError({ code, message: row.message, agent_instruction: row.instruction, retryable });
}

/** First statement of every proxy / render / browser helper. Throws under any policy. */
export function refuseUnderFetchPolicy(mode: ForbiddenFetchMode): void {
  if (store.getStore()) throw new FetchPolicyViolation(mode);
}
