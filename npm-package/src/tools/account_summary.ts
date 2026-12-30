// Single-call account dashboard for Novada.
//
// Calls wallet_balance + plan_balance_all + capture_logs (last 7 days) in
// parallel and folds the three results into a single human-readable + agent-
// readable JSON summary. Designed for the most common prompt: "tell me my
// Novada account status" — agents shouldn't have to make 3 round-trips.
//
// Composition pattern: invokes existing tool functions and parses their JSON
// string outputs. All three already throw NovadaError on failure, so partial
// failures bubble up via Promise.allSettled isolation.
//
// capture_logs date range (live-confirmed 2026-08): /v1/capture/logs REQUIRES
// BOTH start_time AND end_time. {start_time only} returns
// `code 10000, "解析结束时间失败: parsing time \"\" ..."` (parse END time
// failed — withDateRangeCompat only emits end_time when opts.end is
// provided, so an omitted end_time stays empty and the server rejects); with
// neither date it fails on start_time first ("解析开始时间失败"). Both errors
// rendered as a misleading generic "service error" for capture_recent even
// on a perfectly healthy account. {start_time + end_time} is confirmed to
// return `code 0 success`; "YYYY-MM-DD" (date-only) is a confirmed-accepted
// format for both fields. Both dates are computed at request time
// (new Date()), so the window is always valid relative to TODAY, never a
// stale hardcoded date — start_time = 7 days ago, end_time = today.

import { z } from "zod";
import { novadaWalletBalance } from "./wallet_balance.js";
import { novadaPlanBalanceAll } from "./plan_balance_all.js";
import { novadaCaptureLogs } from "./capture_logs.js";
import { deriveBalanceNotices, hasBalanceReading, parseCaptureBalance, type BalanceNoticeOptions } from "./balance_notices.js";

// ─── Schema & Types ──────────────────────────────────────────────────────────

export const AccountSummaryParamsSchema = z.object({}).strict();
export type AccountSummaryParams = z.infer<typeof AccountSummaryParamsSchema>;

export function validateAccountSummaryParams(
  args: Record<string, unknown> | undefined,
): AccountSummaryParams {
  return AccountSummaryParamsSchema.parse(args ?? {});
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

interface SectionOk<T> { ok: true; data: T }
interface SectionErr { ok: false; error: string }
type Section<T> = SectionOk<T> | SectionErr;

function tryParse<T = unknown>(jsonText: string): T {
  try { return JSON.parse(jsonText) as T; }
  catch { return { _parse_error: true, raw: jsonText.slice(0, 200) } as unknown as T; }
}

/** How many days back the "recent capture activity" snapshot looks. */
const CAPTURE_LOOKBACK_DAYS = 7;

/**
 * YYYY-MM-DD for `daysAgo` days before now (UTC), computed at request time so
 * it's always valid relative to TODAY — never a stale hardcoded date. Used to
 * satisfy capture_logs' required start_time (see file-header comment).
 */
function isoDateDaysAgo(daysAgo: number): string {
  return new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

async function runSection<T>(label: string, fn: () => Promise<string>): Promise<Section<T>> {
  try {
    const raw = await fn();
    const parsed = tryParse<T>(raw);
    if (parsed && typeof parsed === 'object' && '_parse_error' in parsed) {
      throw new Error('Failed to parse API response — raw: ' + String(raw).slice(0, 200));
    }
    return { ok: true, data: parsed };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `${label}: ${msg}` };
  }
}

// ─── Tool Implementation ─────────────────────────────────────────────────────

interface WalletPayload {
  status?: string;
  data?: { balance?: number; currency?: string };
}
interface PlanSummary {
  active_products?: string[];
  expired_products?: string[];
  unavailable_products?: string[];
  all_plans_expired?: boolean;
}
interface PlanPayload {
  status?: string;
  summary?: PlanSummary;
  per_product?: Record<string, unknown>;
  errors?: Array<{ product: string; error: string }>;
}
interface CaptureLogsPayload {
  status?: string;
  data?: { list?: unknown[] } | unknown;
}

// ─── Envelope unwrapping (R8 — max 1 nesting level to reach a value) ──────────
// Each sub-tool wraps its payload in {status, data|summary|..., agent_instruction}.
// runSection wraps THAT in {ok, data}. Forwarding both layers raw gives the
// caller `sections.wallet.data.data.balance` — two dead wrappers before the
// number. These helpers unwrap each section to a flat, single-level shape so a
// value is reachable at `wallet.balance`, `plans.per_product.*`, etc.

interface WalletSection {
  status: "ok" | "error";
  balance?: number;
  currency?: string;
  error?: string;
}

/** Per-product entry, flattened. Error products carry a pointer flag, not the
 *  full error string — the string lives once in the aggregate `errors[]` (R6).
 *  `balance_unverified` (capture zero-balance guard, plan_balance_all.ts) is
 *  propagated verbatim: downstream renderers must never show an unverified
 *  entry as exhausted. */
type FlatProduct =
  | { status: "ok"; balance: unknown; expired?: boolean; expires_at?: string; balance_unverified?: boolean }
  | { status: "error"; unavailable?: boolean; see_errors: true };

interface PlansSection {
  status: "ok" | "partial" | "all_failed" | "error";
  summary?: PlanSummary;
  per_product?: Record<string, FlatProduct>;
  /** Single source of truth for error strings — never duplicated per-product. */
  errors?: Array<{ product: string; error: string }>;
  error?: string;
}

interface CaptureSection {
  status: "ok" | "error";
  recent?: unknown[];
  error?: string;
}

/** Flatten the wallet envelope: {ok,data:{status,data:{balance}}} -> {status,balance}. */
function unwrapWallet(section: Section<WalletPayload>): WalletSection {
  if (!section.ok) return { status: "error", error: section.error };
  const payload = section.data;
  const balance = payload?.data?.balance;
  const currency = payload?.data?.currency;
  return {
    status: "ok",
    ...(typeof balance === "number" ? { balance } : {}),
    ...(currency ? { currency } : {}),
  };
}

/** Remove raw `expire_time` epoch from a per-product balance object — the human
 *  date is surfaced separately as `expires_at` (R7: one representation, not both). */
function stripEpoch(balance: unknown): unknown {
  if (!balance || typeof balance !== "object") return balance;
  const clone = { ...(balance as Record<string, unknown>) };
  delete clone.expire_time;
  return clone;
}

/** Flatten the plans envelope. Drops the doubled error string from per_product
 *  (keeps it once in `errors[]`), and drops raw `expire_time` epoch in favour of
 *  the human date already computed by plan_balance_all (R6 + R7). */
function unwrapPlans(section: Section<PlanPayload>): PlansSection {
  if (!section.ok) return { status: "error", error: section.error };
  const payload = section.data ?? {};
  const rawPerProduct = payload.per_product ?? {};
  const perProduct: Record<string, FlatProduct> = {};

  for (const [key, value] of Object.entries(rawPerProduct)) {
    if (value && typeof value === "object") {
      const v = value as Record<string, unknown>;
      if (v.status === "error") {
        // R6: don't repeat the 180-char error string here — point at errors[].
        perProduct[key] = {
          status: "error",
          ...(v.unavailable === true ? { unavailable: true } : {}),
          see_errors: true,
        };
      } else {
        // R7: keep ONE timestamp representation — the human date; drop raw epoch.
        perProduct[key] = {
          status: "ok",
          balance: stripEpoch(v.balance),
          ...(typeof v.expired === "boolean" ? { expired: v.expired } : {}),
          ...(typeof v.expires_at_human === "string" ? { expires_at: v.expires_at_human } : {}),
          // Capture zero-balance guard flag — must survive flattening or the
          // summary renderer falls back to deriving "exhausted" from the raw 0.
          ...(v.balance_unverified === true ? { balance_unverified: true } : {}),
        };
      }
    }
  }

  const status = (payload.status as PlansSection["status"]) ?? "ok";
  return {
    status,
    ...(payload.summary ? { summary: payload.summary } : {}),
    per_product: perProduct,
    ...(payload.errors && payload.errors.length ? { errors: payload.errors } : {}),
  };
}

/** Flatten the capture envelope: {ok,data:{status,data:{list}}} -> {status,recent}. */
function unwrapCapture(section: Section<CaptureLogsPayload>): CaptureSection {
  if (!section.ok) return { status: "error", error: section.error };
  const payload = section.data;
  const inner = payload?.data;
  const list =
    inner && typeof inner === "object" && Array.isArray((inner as { list?: unknown[] }).list)
      ? (inner as { list: unknown[] }).list
      : undefined;
  return { status: "ok", ...(list ? { recent: list } : {}) };
}

/**
 * One-call account-status snapshot. Parallel-runs the three READ tools and
 * folds them into a single human-readable headline plus per-section detail.
 */
export async function novadaAccountSummary(
  _params: AccountSummaryParams,
  apiKey?: string,
  options: BalanceNoticeOptions = {},
): Promise<string> {
  const t0 = Date.now();

  const [wallet, plans, capture] = await Promise.all([
    runSection<WalletPayload>("wallet_balance", () => novadaWalletBalance({} as never, apiKey)),
    runSection<PlanPayload>("plan_balance_all", () => novadaPlanBalanceAll({} as never, apiKey)),
    runSection<CaptureLogsPayload>("capture_logs", () =>
      novadaCaptureLogs(
        {
          page: 1,
          page_size: 5,
          start_time: isoDateDaysAgo(CAPTURE_LOOKBACK_DAYS),
          end_time: isoDateDaysAgo(0), // today
        } as never,
        apiKey,
      ),
    ),
  ]);

  // ─── Unwrap sub-tool envelopes (R8) ───────────────────────────────────────
  // Flatten each section so a value is reachable at one level (wallet.balance),
  // not wallet.data.data.balance. Aggregate error strings live once (R6).
  const walletSection = unwrapWallet(wallet);
  const plansSection = unwrapPlans(plans);
  const captureSection = unwrapCapture(capture);

  // ─── Headline derivation ────────────────────────────────────────────────
  const walletBalance = walletSection.balance;
  const planSummary = plans.ok ? plans.data?.summary : undefined;
  const allExpired = planSummary?.all_plans_expired === true;
  const activeCount = planSummary?.active_products?.length ?? 0;
  const expiredCount = planSummary?.expired_products?.length ?? 0;
  const unavailableCount = planSummary?.unavailable_products?.length ?? 0;

  // ─── G-12 (b): name BOTH ledgers in the human-readable headline ───────────
  // plan_balance_all already includes "capture" as one of its 6 products (it's
  // where the JSON payload's numeric capture balance actually lives —
  // sections.plans.per_product.capture.balance), but the headline used
  // to surface ONLY Wallet + an aggregate active/expired COUNT — never the
  // Capture NUMBER itself. Pull it out into its own headline segment so an
  // agent sees both balances at a glance, not buried two levels deep in JSON.
  const captureProduct = plansSection.per_product?.capture;
  // An unverified 0 is not a balance: it must not reach the "Capture is 0, top up" text below.
  const captureBalance =
    captureProduct?.status === "ok" && !captureProduct.balance_unverified
      ? parseCaptureBalance(captureProduct.balance)
      : undefined;

  const headline: string[] = [];
  if (walletBalance !== undefined) {
    // API omits currency — print the bare number, never invent €/$.
    const currency = typeof walletSection.currency === "string" ? walletSection.currency : "";
    headline.push(`Wallet: ${currency}${walletBalance.toFixed(2)}`);
  } else if (!wallet.ok) {
    headline.push(`Wallet: error`);
  }
  if (captureBalance !== undefined) {
    headline.push(`Capture: ${captureBalance.toFixed(2)}`);
  } else if (captureProduct?.status === "error" || !plans.ok) {
    // Two distinct failure shapes both land here: (a) plan_balance_all
    // succeeded overall but the capture PRODUCT within it errored, or
    // (b) the WHOLE plan_balance_all call failed (network/parse error), which
    // leaves plansSection.per_product undefined entirely — never silently
    // drop the Capture segment just because the failure was at the outer
    // level instead of the per-product level.
    headline.push(`Capture: error`);
  }
  headline.push(
    `Plans: ${activeCount} active / ${expiredCount} expired / ${unavailableCount} unavailable`,
  );
  if (allExpired) headline.push(`⚠️ ALL plans expired — buy at dashboard.novada.com`);

  /** The ledger whose top-up `agent_instruction` already asks for. */
  let topUpStatedFor: "capture" | undefined;
  // ─── Agent instruction ──────────────────────────────────────────────────
  let agent_instruction = "Account snapshot — Wallet and Capture are SEPARATE ledgers (see headline for both); plans are per-product MB quotas funded by wallet purchases; recent capture activity is included.";
  if (allExpired && walletBalance && walletBalance > 0) {
    agent_instruction = `User has ${typeof walletSection.currency === "string" ? walletSection.currency : ""}${walletBalance.toFixed(2)} in wallet (currency as shown in their dashboard) but ALL flow plans are expired. Suggest the user purchase a new plan at https://dashboard.novada.com to unlock proxy traffic again. Capture is funded separately.`;
  } else if (captureBalance !== undefined && captureBalance <= 0 && (walletBalance ?? 0) > 0) {
    // THE G-12 incident shape: Wallet is funded but Capture (the ledger that
    // funds search/scrape/render) is $0 — do not let this read as generic
    // "you're fine" just because Wallet has money.
    topUpStatedFor = "capture";
    agent_instruction = `Capture balance is 0.00 — novada_search, novada_scrape (+ every platform scraper), novada_verify, novada_ai_monitor, and the JS-render/Browser escalation inside novada_extract/crawl/research/site_copy/monitor will fail with insufficient funds even though Wallet has ${typeof walletSection.currency === "string" ? walletSection.currency : ""}${walletBalance!.toFixed(2)}. Wallet and Capture are DIFFERENT ledgers — top up Capture specifically at https://dashboard.novada.com; Wallet funds do not cover it.`;
  } else if (!wallet.ok || !plans.ok || !capture.ok) {
    agent_instruction = "Partial fetch — some sections errored. See sections.*.error for details. Call the individual tools directly to retry just the failing sections.";
  }

  // ─── Aggregate errors: one place, one copy (R6) ───────────────────────────
  // Collect fetch-level section errors + provisioning errors surfaced by
  // plan_balance_all. Deduped by (product|section + message) so a static-product
  // 404 appears exactly once, never in both per_product AND errors[].
  const errors: Array<{ product: string; error: string }> = [];
  const seenErrors = new Set<string>();
  const pushErr = (product: string, error: string) => {
    const key = `${product}::${error}`;
    if (seenErrors.has(key)) return;
    seenErrors.add(key);
    errors.push({ product, error });
  };
  if (walletSection.status === "error" && walletSection.error) pushErr("wallet", walletSection.error);
  if (plansSection.status === "error" && plansSection.error) pushErr("plans", plansSection.error);
  if (captureSection.status === "error" && captureSection.error) pushErr("capture_recent", captureSection.error);
  for (const e of plansSection.errors ?? []) pushErr(e.product, e.error);

  // The per-section aggregate error strings now live in the top-level errors[];
  // strip the duplicate list from the plans section so it is not carried twice.
  const plansOut: PlansSection = { ...plansSection };
  delete plansOut.errors;

  // From the raw payloads: unwrapPlans has dropped the exact expiry time.
  const readings = {
    wallet: wallet.ok ? wallet.data?.data : undefined,
    perProduct: plans.ok ? plans.data?.per_product : undefined,
  };
  const notices = options.balanceNotices === false || !hasBalanceReading(readings) ? undefined : deriveBalanceNotices(readings);

  return JSON.stringify(
    {
      status: wallet.ok && plans.ok && capture.ok ? "ok" : "partial",
      latency_ms: Date.now() - t0,
      headline: headline.join(" · "),
      sections: {
        wallet: walletSection,
        plans: plansOut,
        capture_recent: captureSection,
      },
      ...(errors.length ? { errors } : {}),
      agent_instruction,
      ...(notices ? { notices } : {}),
      ...(topUpStatedFor ? { top_up_stated_for: topUpStatedFor } : {}),
    },
    null,
    2,
  );
}
