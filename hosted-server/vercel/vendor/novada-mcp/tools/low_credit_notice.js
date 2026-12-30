// "Scraping credits are running low" for the tools that spend them.
//
// These tools do not read the Capture balance themselves, so the notice needs a read of its own:
// at most ONE request per API key per hour. The hour is claimed BEFORE the read, so calls that run
// at the same time cannot all read, and a failed read does not give the hour back. The claim is the
// caller's: process memory for the local server, the shared store on hosted.
//
// The notice is secondary to the tool's result. It is only given when credits are low (a zero already
// fails the tool with its own top-up text), it adds at most NOTICE_GRACE_MS to a call, and nothing
// that goes wrong here reaches the caller.
import { devApiPost } from "../_core/developer_api.js";
import { isToolFailure } from "../_core/errors.js";
import { aiMonitorAllSearchesFailed } from "./ai_monitor.js";
import { deriveBalanceNotices } from "./balance_notices.js";
import { FLOW_BALANCE_ENDPOINTS } from "./plan_balance_all.js";
import { LEDGER_TOOL_NAMES } from "./registry.js";
export const CLAIM_SECONDS = 60 * 60;
const READ_TIMEOUT_MS = 2000;
/** How much longer a finished tool call may wait for the read. */
export const NOTICE_GRACE_MS = 500;
/** A claim in process memory, for a server that runs with one API key. */
export function claimInMemory(now = Date.now) {
    let claimedAt = -Infinity;
    return () => {
        if (now() - claimedAt < CLAIM_SECONDS * 1000)
            return false;
        claimedAt = now();
        return true;
    };
}
/** Tools whose calls are billed to the Capture ledger, from the registry's own `ledger` field. */
const CREDIT_TOOLS = new Set(LEDGER_TOOL_NAMES.capture);
const CAPTURE_BALANCE_PATH = FLOW_BALANCE_ENDPOINTS.find((e) => e.key === "capture").path;
const log = (reason) => console.error(JSON.stringify({ evt: "low_credit_notice", reason }));
async function readLowNotice(apiKey, claimHour) {
    let claimed;
    try {
        claimed = await claimHour();
    }
    catch {
        log("store_unavailable"); // not known whether another call has read this hour: do not read
        return null;
    }
    if (!claimed)
        return null;
    try {
        const balance = await devApiPost(CAPTURE_BALANCE_PATH, {}, {
            apiKey, timeoutMs: READ_TIMEOUT_MS, requireSuccessCode: true, singleAttempt: true,
        });
        const notices = deriveBalanceNotices({ perProduct: { capture: { status: "ok", balance } } });
        return notices.find((n) => n.kind === "low")?.message ?? null;
    }
    catch {
        log("read_failed");
        return null;
    }
}
/**
 * Call when the tool call starts; the read runs beside it. The returned function takes the tool's raw
 * result and gives the notice, or null. It never rejects. A tool call that threw does not ask.
 */
export function startLowCreditNotice(tool, apiKey, claimHour, options = {}) {
    if (options.balanceNotices === false || !apiKey || !CREDIT_TOOLS.has(tool))
        return async () => null;
    const read = readLowNotice(apiKey, claimHour);
    return async (result) => {
        if (isToolFailure(result) || (tool === "novada_ai_monitor" && aiMonitorAllSearchesFailed(result)))
            return null;
        let timer;
        const giveUp = new Promise((resolve) => { timer = setTimeout(() => resolve(null), NOTICE_GRACE_MS); });
        try {
            return await Promise.race([read, giveUp]);
        }
        finally {
            clearTimeout(timer);
        }
    };
}
//# sourceMappingURL=low_credit_notice.js.map