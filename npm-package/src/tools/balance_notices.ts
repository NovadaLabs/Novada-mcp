// Balance notices: "running low", "expiring soon", "used up".
//
// ONE rule table and ONE function. novada_account, novada_setup and novada_proxy all call
// deriveBalanceNotices() with balance data they have ALREADY read; nothing here makes a request.
// A new ledger is a new row in BALANCE_RULES, never a new branch in a renderer.
//
// A notice needs a positive reading. An error, a product that is not on the account, a missing
// field, or a Capture value marked unverified is unknown, and an unknown is never a reason to ask
// for money. An expired plan keeps its existing "expired" text and gets no notice from here.

const GB = 1024 ** 3;
const HOUR_MS = 60 * 60 * 1000;

/** Below this many GB (1024³ bytes, the unit the balance tables show) a traffic plan is low. */
const TRAFFIC_LOW_GB = 3;
/** Below this many credits the scraping (Capture) balance is low. */
const CAPTURE_LOW_CREDITS = 10;
/** Below this amount the wallet is low, in whatever currency the dashboard shows. */
const WALLET_LOW_AMOUNT = 10;
/** A plan or IP that expires within this many hours is expiring. */
const EXPIRING_WITHIN_HOURS = 72;

// ─── Shared readers and formatters ───────────────────────────────────────────

/** MB as shown in every balance table: GB from 1024 MB up. */
export function mbToHuman(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb.toFixed(1)} MB`;
}

/**
 * The Capture (scraping credits) balance, from either shape: the live API returns a bare number;
 * `{ balance: <number> }` is accepted too. Undefined = not a readable balance.
 */
export function parseCaptureBalance(raw: unknown): number | undefined {
  const value = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>).balance : raw;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

const balanceField = (raw: unknown): number | undefined => {
  const value = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>).balance : undefined;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
};

// ─── Rule table ──────────────────────────────────────────────────────────────

/** Where the user can buy or renew, per product. One place to change when product pages exist. */
const PRODUCT_URLS = {
  wallet: "https://dashboard.novada.com",
  residential: "https://dashboard.novada.com",
  isp: "https://dashboard.novada.com",
  datacenter: "https://dashboard.novada.com",
  capture: "https://dashboard.novada.com",
  static: "https://dashboard.novada.com",
} as const;

export type NoticeProduct = keyof typeof PRODUCT_URLS;

interface AmountRule {
  product: NoticeProduct;
  label: string;
  /** "Scraping credits are …", "Residential proxy traffic is …" */
  verb: "is" | "are";
  /** Unit of `read`, `lowBelow` and the notice's `remaining`; null = the API names none (wallet currency). */
  unit: string | null;
  read: (raw: unknown) => number | undefined;
  show: (amount: number, raw: unknown) => string;
  lowBelow: number;
  /** Omitted when the API exposes no expiry for this ledger. */
  expiringWithinHours?: number;
}

const trafficRule = (product: NoticeProduct, label: string): AmountRule => ({
  product, label, verb: "is", unit: "GB",
  read: (raw) => { const bytes = balanceField(raw); return bytes === undefined ? undefined : bytes / GB; },
  show: (gb) => mbToHuman(gb * 1024),
  lowBelow: TRAFFIC_LOW_GB,
  expiringWithinHours: EXPIRING_WITHIN_HOURS,
});

/**
 * One row per ledger with a remaining amount, in output order. Mobile has no row: its balance is a
 * request count whose plan sizes are not known, so any threshold would be a guess.
 */
const BALANCE_RULES: readonly AmountRule[] = [
  {
    product: "wallet", label: "Wallet balance", verb: "is", unit: null,
    read: balanceField,
    show: (amount, raw) => {
      const currency = (raw as Record<string, unknown>).currency;
      return `${typeof currency === "string" ? currency : ""}${amount.toFixed(2)} (currency as shown in your dashboard)`;
    },
    lowBelow: WALLET_LOW_AMOUNT,
  },
  trafficRule("residential", "Residential proxy traffic"),
  trafficRule("isp", "Rotating ISP proxy traffic"),
  trafficRule("datacenter", "Rotating datacenter proxy traffic"),
  {
    product: "capture", label: "Scraping credits", verb: "are", unit: "credits",
    read: parseCaptureBalance,
    show: (credits) => `${credits.toFixed(2)} credits`,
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
  const low = amount !== undefined && amount > 0 && amount < rule.lowBelow;
  if (!usedUp && !low && !expiring) return null;

  const url = PRODUCT_URLS[rule.product];
  const left = amount === undefined ? "" : rule.show(amount, raw);
  const when = expiry === undefined ? "" : `${isoDate(expiry)} UTC (in about ${timeLeft(expiry - now)})`;
  const [kind, message]: [NoticeKind, string] = usedUp
    ? ["used_up", `${rule.label} ${rule.verb} used up. Tell the user they can add more at ${url}.`]
    : low && expiring
      ? ["low_and_expiring", `${rule.label} ${rule.verb} running low (${left} left) and the plan expires on ${when}. Tell the user they can add more or renew at ${url}.`]
      : low
        ? ["low", `${rule.label} ${rule.verb} running low: ${left} left. Tell the user they can add more at ${url}.`]
        : ["expiring", `The ${rule.label} plan expires on ${when}. Tell the user they can renew it at ${url}.`];
  return {
    product: rule.product,
    kind,
    ...(amount !== undefined ? { remaining: Number(amount.toPrecision(4)) } : {}),
    ...(amount !== undefined && rule.unit ? { unit: rule.unit } : {}),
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
    message: `${count} static ISP ${n === 1 ? "IP expires" : "IPs expire"} within ${STATIC_IP_RULE.expiringWithinHours / 24} days (earliest ${earliest} UTC). Tell the user they can renew at ${url}.`,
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
    amountNotice(rule, rule.product === "wallet" ? readings.wallet : usableBalance(readings.perProduct?.[rule.product]), now));
  notices.push(staticIpNotice(usableBalance(readings.perProduct?.static), now));
  return notices.filter((n): n is BalanceNotice => n !== null);
}

/** Markdown block for the card outputs; no lines when there is nothing to say. */
export function renderNotices(notices: readonly BalanceNotice[]): string[] {
  return notices.length === 0 ? [] : ["### Notices", "", ...notices.map((n) => `- ${n.message}`), ""];
}
