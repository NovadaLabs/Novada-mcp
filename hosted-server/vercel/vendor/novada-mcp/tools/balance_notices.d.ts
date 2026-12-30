/** MB as shown in every balance table: GB from 1024 MB up. */
export declare function mbToHuman(mb: number): string;
/**
 * The Capture (scraping credits) balance, from either shape: the live API returns a bare number;
 * `{ balance: <number> }` is accepted too. Undefined = not a readable balance.
 */
export declare function parseCaptureBalance(raw: unknown): number | undefined;
/** Where the user can buy or renew, per product. One place to change when product pages exist. */
declare const PRODUCT_URLS: {
    readonly wallet: "https://dashboard.novada.com";
    readonly residential: "https://dashboard.novada.com";
    readonly isp: "https://dashboard.novada.com";
    readonly datacenter: "https://dashboard.novada.com";
    readonly capture: "https://dashboard.novada.com";
    readonly static: "https://dashboard.novada.com";
};
export type NoticeProduct = keyof typeof PRODUCT_URLS;
export type NoticeKind = "used_up" | "low" | "expiring" | "low_and_expiring";
export interface BalanceNotice {
    product: NoticeProduct;
    kind: NoticeKind;
    /** What is left, in `unit` (absent for static ISP). */
    remaining?: number;
    /** Absent for the wallet: the API returns no currency. */
    unit?: string;
    /** YYYY-MM-DD, UTC; the earliest one for static ISP. */
    expires_at?: string;
    message: string;
    url: string;
}
/** Whether this caller may be shown notices. Omitted = yes; a hosted surface can switch them off. */
export interface BalanceNoticeOptions {
    balanceNotices?: boolean;
}
/** Balance data a tool has already read. */
export interface BalanceReadings {
    /** The wallet endpoint's data: `{ balance, currency? }`. */
    wallet?: unknown;
    /** plan_balance_all's `per_product`, raw balances included. */
    perProduct?: Readonly<Record<string, unknown>>;
}
/** At most one notice per product, in table order. `now` is injectable for tests. */
export declare function deriveBalanceNotices(readings: BalanceReadings, now?: number): BalanceNotice[];
/** Markdown block for the card outputs; no lines when there is nothing to say. */
export declare function renderNotices(notices: readonly BalanceNotice[]): string[];
export {};
//# sourceMappingURL=balance_notices.d.ts.map