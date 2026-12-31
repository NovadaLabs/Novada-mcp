// Balance notices: "running low", "expiring soon", "used up".
//
// ONE rule table and ONE function. novada_account, novada_setup and novada_proxy all call
// deriveBalanceNotices() with balance data they have ALREADY read; nothing here makes a request.
// (The credit-spending tools use the same function through low_credit_notice.ts, which does read.)
// A new ledger is a new row in BALANCE_RULES, never a new branch in a renderer. The wallet has no
// row on purpose: customers who pay by card keep it near 0.
//
// A notice needs a positive reading. An error, a product that is not on the account, a missing
// field, or a Capture value marked unverified is unknown, and an unknown is never a reason to ask
// for money. An expired plan keeps its existing "expired" text and gets no notice from here.

/** Traffic is shown in decimal units, as it is sold: 1 GB = 1000 MB = 10⁹ bytes. */
const GB = 1e9;
const MB = 1e6;
const HOUR_MS = 60 * 60 * 1000;

// "Low" is decided on the amount as displayed, so a text never says "running low: 3.0 GB left".

/** Below this many GB (10⁹ bytes, the unit the balance tables show) a traffic plan is low. */
const TRAFFIC_LOW_GB = 3;
/** Below this many credits the scraping (Capture) balance is low. */
const CAPTURE_LOW_CREDITS = 10;
/** A plan or IP that expires within this many hours is expiring. */
const EXPIRING_WITHIN_HOURS = 72;

// ─── Shared readers and formatters ───────────────────────────────────────────

/** THE traffic formatter, for every output that shows an amount of traffic: MB, and GB from 1000 MB (as displayed) up. */
export function trafficToHuman(bytes: number, decimals = 1): string {
  const mb = (bytes / MB).toFixed(decimals);
  return Number(mb) >= 1000 ? `${(bytes / GB).toFixed(decimals)} GB` : `${mb} MB`;
}

/**
 * The Capture (scraping credits) balance, from either shape: the live API returns a bare number;
 * `{ balance: <number> }` is accepted too. Undefined = not a readable balance, a negative bare number
 * included: the API is not known to send one, so it is no ground for "Capture is 0, top up".
 */
export function parseCaptureBalance(raw: unknown): number | undefined {
  if (typeof raw === "number" && raw < 0) return undefined;
  const value = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>).balance : raw;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * The Capture balance for the notices. Only a bare 0 goes through plan_balance_all's zero check, so an
 * empty balance in any other shape is unconfirmed, and an unconfirmed zero is no reason to ask for money.
 */
function captureForNotice(raw: unknown): number | undefined {
  const credits = parseCaptureBalance(raw);
  return credits !== undefined && credits <= 0 && raw !== 0 ? undefined : credits;
}

const balanceField = (raw: unknown): number | undefined => {
  const value = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>).balance : undefined;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
};

// ─── Rule table ──────────────────────────────────────────────────────────────

/** Marks a visit that came from a notice, so that orders placed after one can be counted. */
const fromNotice = (url: string): string => `${url}${url.includes("?") ? "&" : "?"}utm_source=mcp&utm_medium=alert`;

/** Where the user can buy or renew, per product. One place to change when product pages exist. */
const PRODUCT_URLS = {
  residential: fromNotice("https://dashboard.novada.com"),
  isp: fromNotice("https://dashboard.novada.com"),
  datacenter: fromNotice("https://dashboard.novada.com"),
  capture: fromNotice("https://dashboard.novada.com"),
  static: fromNotice("https://dashboard.novada.com"),
} as const;

export type NoticeProduct = keyof typeof PRODUCT_URLS;

interface AmountRule {
  product: NoticeProduct;
  label: string;
  /** Short product name, in "a new … plan". Set for traffic: what is unused carries over to a new plan of the same product. */
  plan?: string;
  /** "Scraping credits are …", "Residential proxy traffic is …" */
  verb: "is" | "are";
  /** Unit of `read`, `lowBelow` and the notice's `remaining`. */
  unit: string;
  read: (raw: unknown) => number | undefined;
  /** Decimals the amount is displayed with (in `unit`). */
  decimals: number;
  /** The amount in words; a positive amount is never shown as zero. */
  show: (amount: number, raw: unknown) => string;
  lowBelow: number;
  /** Omitted when the API exposes no expiry for this ledger. */
  expiringWithinHours?: number;
}

/** `text` is a positive amount as displayed; where that reads as zero, "less than 0.1 <unit>" instead. */
function neverZero(text: string, decimals: number, unit: string): string {
  return parseFloat(text) === 0 ? `less than ${(10 ** -decimals).toFixed(decimals)} ${unit}` : text;
}

const trafficRule = (product: NoticeProduct, plan: string): AmountRule => ({
  product, plan, label: `${plan} proxy traffic`, verb: "is", unit: "GB",
  read: (raw) => { const bytes = balanceField(raw); return bytes === undefined ? undefined : bytes / GB; },
  decimals: 1,
  show: (_gb, raw) => neverZero(trafficToHuman(balanceField(raw) ?? 0), 1, "MB"), // from the bytes, like the table
  lowBelow: TRAFFIC_LOW_GB,
  expiringWithinHours: EXPIRING_WITHIN_HOURS,
});

/**
 * One row per ledger with a remaining amount, in output order. Mobile has no row: its balance is a
 * request count whose plan sizes are not known, so any threshold would be a guess.
 */
const BALANCE_RULES: readonly AmountRule[] = [
  trafficRule("residential", "Residential"),
  trafficRule("isp", "Rotating ISP"),
  trafficRule("datacenter", "Rotating datacenter"),
  {
    product: "capture", label: "Scraping credits", verb: "are", unit: "credits",
    read: captureForNotice,
    decimals: 2,
    // 1 credit = 1 US dollar
    show: (credits) => `${Number(credits.toFixed(2)) === 0 ? "less than USD 0.01" : `USD ${credits.toFixed(2)}`} in scraping credits`,
    lowBelow: CAPTURE_LOW_CREDITS,
  },
];

/** Static ISP is billed per IP: no remaining amount, only each IP's expiry. */
const STATIC_IP_RULE = { product: "static", expiringWithinHours: EXPIRING_WITHIN_HOURS } as const;

// ─── Notices ─────────────────────────────────────────────────────────────────

export type NoticeKind = "used_up" | "low" | "expiring" | "low_and_expiring";

export interface BalanceNotice {
  product: NoticeProduct;
  kind: NoticeKind;
  /** What is left, in `unit` (absent for static ISP). */
  remaining?: number;
  /** Absent when `remaining` is. */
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
  /** plan_balance_all's `per_product`, raw balances included. */
  perProduct?: Readonly<Record<string, unknown>>;
}

const isoDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "31 hours" under 48 h, "2 days" from there; never "0 hours". */
function timeLeft(ms: number): string {
  const hours = ms / HOUR_MS;
  return hours < 48 ? plural(Math.max(1, Math.floor(hours)), "hour") : plural(Math.floor(hours / 24), "day");
}

/** `expire_time` (unix seconds) as ms; undefined when absent or not a real time. */
function expiryMs(raw: unknown): number | undefined {
  const exp = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>).expire_time : undefined;
  return typeof exp === "number" && Number.isFinite(exp) && exp > 0 ? exp * 1000 : undefined;
}

const isWithin = (expiry: number, now: number, hours: number): boolean => expiry > now && expiry <= now + hours * HOUR_MS;

function amountNotice(rule: AmountRule, raw: unknown, now: number): BalanceNotice | null {
  const expiry = expiryMs(raw);
  if (expiry !== undefined && expiry <= now) return null; // expired: has its own text
  const amount = rule.read(raw);
  const expiring = expiry !== undefined && rule.expiringWithinHours !== undefined && isWithin(expiry, now, rule.expiringWithinHours);
  const usedUp = amount !== undefined && amount <= 0;
  const low = amount !== undefined && amount > 0 && Number(amount.toFixed(rule.decimals)) < rule.lowBelow;
  if (!usedUp && !low && !expiring) return null;

  // The link ends each sentence with nothing after it: a period would be copied into the tracked URL.
  const url = PRODUCT_URLS[rule.product];
  const left = amount === undefined ? "" : rule.show(amount, raw);
  const when = expiry === undefined ? "" : `${isoDate(expiry)} UTC (in about ${timeLeft(expiry - now)})`;
  const carryOver = `Tell the user the unused traffic is kept: it carries over when they buy a new ${rule.plan} plan here: ${url}`;
  const [kind, message]: [NoticeKind, string] = usedUp
    ? ["used_up", `${rule.label} ${rule.verb} used up. Tell the user they can add more here: ${url}`]
    : low && expiring
      ? ["low_and_expiring", `${rule.label} ${rule.verb} running low (${left} left) and the plan expires on ${when}. ${carryOver}`]
      : low
        ? ["low", `${rule.label} ${rule.verb} running low: ${left} left. Tell the user they can add more here: ${url}`]
        : ["expiring", amount === undefined
          ? `The ${rule.label} plan expires on ${when}. Tell the user they can renew it here: ${url}`
          : `The ${rule.label} plan expires on ${when} with ${left} unused. ${carryOver}`];
  return {
    product: rule.product,
    kind,
    ...(amount !== undefined ? { remaining: Number(amount.toPrecision(4)), unit: rule.unit } : {}),
    ...(expiry !== undefined ? { expires_at: isoDate(expiry) } : {}),
    message,
    url,
  };
}

/** `raw` is plan_balance_all's static entry: the active rows are in `raw.list`, their count in `raw.total`. */
function staticIpNotice(raw: unknown, now: number): BalanceNotice | null {
  const page = (raw as { raw?: { list?: unknown; total?: unknown } } | null)?.raw;
  if (!Array.isArray(page?.list)) return null;
  const expiries = (page.list as unknown[]).flatMap((row) => {
    // only an IP that SAYS auto-renew is off needs a renewal prompt
    if (row === null || typeof row !== "object" || (row as Record<string, unknown>).auto_renew !== 0) return [];
    const expiry = expiryMs(row);
    return expiry !== undefined && isWithin(expiry, now, STATIC_IP_RULE.expiringWithinHours) ? [expiry] : [];
  });
  if (expiries.length === 0) return null;
  const url = PRODUCT_URLS.static;
  const earliest = isoDate(Math.min(...expiries));
  const n = expiries.length;
  // the list is one page; with more IPs than rows the count is a lower bound
  const count = `${typeof page.total === "number" && page.total > page.list.length ? "At least " : ""}${n}`;
  return {
    product: STATIC_IP_RULE.product,
    kind: "expiring",
    expires_at: earliest,
    message: `${count} static ISP ${n === 1 ? "IP expires" : "IPs expire"} within ${STATIC_IP_RULE.expiringWithinHours / 24} days (earliest ${earliest} UTC). Tell the user they can renew here: ${url}`,
    url,
  };
}

/** The raw balance of a per-product entry, or undefined when it is not a usable reading. */
function usableBalance(entry: unknown): unknown {
  if (entry === null || typeof entry !== "object") return undefined;
  const e = entry as Record<string, unknown>;
  return e.status === "ok" && e.expired !== true && e.balance_unverified !== true ? e.balance : undefined;
}

/** At most one notice per product, in table order. `now` is injectable for tests. */
export function deriveBalanceNotices(readings: BalanceReadings, now: number = Date.now()): BalanceNotice[] {
  const notices = BALANCE_RULES.map((rule) =>
    amountNotice(rule, usableBalance(readings.perProduct?.[rule.product]), now));
  notices.push(staticIpNotice(usableBalance(readings.perProduct?.static), now));
  return notices.filter((n): n is BalanceNotice => n !== null);
}

/**
 * Whether at least one ledger the rules cover was read. When none was, a result must leave its
 * notices out: an empty list would read as "checked, nothing to report".
 */
export function hasBalanceReading(readings: BalanceReadings): boolean {
  const entryRead = (product: NoticeProduct, isRead: (raw: unknown) => boolean): boolean => {
    const entry = readings.perProduct?.[product] as Record<string, unknown> | null | undefined;
    return entry?.status === "ok" && entry.balance_unverified !== true && isRead(entry.balance);
  };
  return BALANCE_RULES.some((rule) => entryRead(rule.product, (raw) => rule.read(raw) !== undefined))
    || entryRead("static", (raw) => {
      const page = (raw as { raw?: { list?: unknown; total?: unknown } } | null)?.raw;
      return Array.isArray(page?.list) || (page?.list === null && page.total === 0); // null = no IPs
    });
}

/** Markdown block for the card outputs; no lines when there is nothing to say. */
export function renderNotices(notices: readonly BalanceNotice[]): string[] {
  return notices.length === 0 ? [] : ["### Notices", "", ...notices.map((n) => `- ${n.message}`), ""];
}
