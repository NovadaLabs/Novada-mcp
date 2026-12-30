import type { ProxyParams } from "./types.js";
import { type BalanceNoticeOptions } from "./balance_notices.js";
/**
 * Return proxy configuration for use in HTTP clients, curl, or shell.
 *
 * Agents use this when they need to make HTTP requests through a residential proxy,
 * bypass geo-restrictions, or maintain IP consistency across a session.
 * `options.balanceNotices: false` leaves out the low / expiring notice.
 */
export declare function novadaProxy(params: ProxyParams, options?: BalanceNoticeOptions): Promise<string>;
//# sourceMappingURL=proxy.d.ts.map