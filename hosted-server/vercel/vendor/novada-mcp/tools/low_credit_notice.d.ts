import { type BalanceNoticeOptions } from "./balance_notices.js";
export declare const CLAIM_SECONDS: number;
/** How much longer a finished tool call may wait for the read. */
export declare const NOTICE_GRACE_MS = 500;
/** Takes the hour for the caller's API key: true for the one call that may read, false for every other. */
export type ClaimHour = () => boolean | Promise<boolean>;
/** A claim in process memory, for a server that runs with one API key. */
export declare function claimInMemory(now?: () => number): ClaimHour;
/**
 * Call when the tool call starts; the read runs beside it. The returned function takes the tool's raw
 * result and gives the notice, or null. It never rejects. A tool call that threw does not ask.
 */
export declare function startLowCreditNotice(tool: string, apiKey: string | undefined, claimHour: ClaimHour, options?: BalanceNoticeOptions): (result: string) => Promise<string | null>;
//# sourceMappingURL=low_credit_notice.d.ts.map