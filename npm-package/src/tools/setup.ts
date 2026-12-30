import { z, ZodError } from "zod";
import { novadaWalletBalance } from "./wallet_balance.js";
import { novadaPlanBalanceAll, validatePlanBalanceAllParams } from "./plan_balance_all.js";
import { deriveBalanceNotices, parseCaptureBalance, renderNotices, type BalanceNoticeOptions } from "./balance_notices.js";
import { NovadaError, NovadaErrorCode } from "../_core/errors.js";
import { VERSION } from "../config.js";

export const SetupParamsSchema = z.object({}).strict();
export type SetupParams = z.infer<typeof SetupParamsSchema>;

export function validateSetupParams(raw: Record<string, unknown>): SetupParams {
  try {
    return SetupParamsSchema.parse(raw);
  } catch (e) {
    if (e instanceof ZodError) {
      const issues = e.issues.map(i => `  ${i.path.join(".")}: ${i.message}`).join("\n");
      throw new Error(
        `Invalid parameters for novada_setup:\n${issues}\nagent_instruction: Fix the parameter(s) listed above and retry. Check the tool's inputSchema for required fields and valid values.`
      );
    }
    throw e;
  }
}

// ─── Canonical URLs (reused from the codebase — do NOT invent new paths) ──────
//   REGISTER / $10 free credits : https://novada.com  (public signup front door — TOW2-242)
//   TOP UP / dashboard home      : https://dashboard.novada.com  (billing / overview)
//   GET AN API KEY          : https://dashboard.novada.com/api-key/  (errors.ts INVALID_API_KEY template)
//   BROWSER API WS          : https://dashboard.novada.com/overview/browser/  (health.ts)
//   PROXY                   : https://dashboard.novada.com/overview/proxy/    (health.ts)
const URL_DASHBOARD = "https://dashboard.novada.com";
// TOW2-242: signup/registration front door is novada.com (NOT dashboard.*, NOT
// mcp.novada.com). New testers get an API key + $10 free credits here. This is a
// deliberate always-on onboarding lookup — no once-logic (that's the first-run
// notice module's job).
const URL_SIGNUP    = "https://novada.com";
const URL_API_KEY   = "https://dashboard.novada.com/api-key/";
const URL_BROWSER   = "https://dashboard.novada.com/overview/browser/";
const URL_PROXY     = "https://dashboard.novada.com/overview/proxy/";

// "unverified" = a key is set but the account API could not be reached
// (timeout / network / 5xx / rate limit). It is NOT "ready": we only say a key
// works after the API has actually accepted it.
type KeyState = "ready" | "present_but_invalid" | "unverified" | "not_set";

/**
 * TOW2-252: account-identity suffix for the wallet balance line — key tail +
 * as-of. uid is not available from the wallet envelope and we do NOT add an API
 * call just to fetch it, so it is omitted here. Key tail is never more than 4 chars.
 */
function identitySuffix(effectiveKey: string | undefined): string {
  const tail = effectiveKey && effectiveKey.length >= 4 ? effectiveKey.slice(-4) : (effectiveKey ?? "");
  const asOf = new Date().toISOString();
  return tail
    ? ` · account: key …${tail} · as of ${asOf}`
    : ` · account: as of ${asOf}`;
}

interface Validation {
  state: KeyState;
  balanceLine?: string;   // human line describing wallet balance (ready state)
  detail?: string;        // extra detail for invalid/unverified state (sanitized error snippet)
  /**
   * unverified only: true when the account API never answered (transport
   * failure / timeout), false when it answered with an error (5xx, 429, …).
   * Drives the wording — "did not respond" is only said when it is true.
   */
  noResponse?: boolean;
  /** The wallet endpoint's data, when it was read — for the balance notices. */
  wallet?: unknown;
  /** Wallet ledger balance, when known — for the machine-readable `## Agent` block. */
  walletBalance?: number;
  /** Capture ledger balance, when known — see fetchCaptureLine's doc comment. */
  captureBalance?: number;
  /** The per-product entry the Capture part of `balanceLine` was built from — for the balance notices. */
  captureEntry?: PerProductEntry;
}

/**
 * G-12 fix (a): setup's balance line used to report the WALLET ledger only,
 * which mislabels a wallet-$0/Capture-funded account (or the inverse) as
 * "needs top up" — the exact 2026-07-30 incident shape (finding: "the exact
 * wallet-$0-but-capture-funded shape... would still read as 'top up' in
 * setup's summary line"). Fetch the Capture ledger too, scoped to just that
 * one product via plan_balance_all({products:["capture"]}) — the same
 * single-source-of-truth per-product lookup novada_account section="plans"
 * already uses — and fold it into the SAME line so an agent sees BOTH
 * balances from ONE novada_setup call, never just Wallet.
 *
 * This is enrichment of an ALREADY-successful wallet check, never a gate: any
 * failure here (no dev-api key configured, network error, not provisioned)
 * degrades to an honest "unavailable" note and must never throw or block the
 * wallet-only line that used to be the whole story.
 */
async function fetchCaptureLine(
  effectiveKey: string | undefined,
): Promise<{ line: string; balance?: number; entry?: PerProductEntry }> {
  try {
    const raw = await novadaPlanBalanceAll({ products: ["capture"] } as never, effectiveKey);
    const parsed = JSON.parse(raw) as {
      per_product?: Record<string, PerProductEntry>;
    };
    const entry = parsed?.per_product?.capture;
    if (entry?.status === "ok" && entry.balance_unverified) {
      // A 0 nothing confirms: no number for the machine block, no top-up text.
      return { line: ` · Capture balance: read as 0 but not verified — check it at ${URL_DASHBOARD}`, balance: undefined, entry };
    }
    if (entry?.status === "ok") {
      const b = parseCaptureBalance(entry.balance);
      if (b !== undefined) {
        const line = b > 0
          ? ` · Capture balance: ${b.toFixed(2)} (separate ledger — funds novada_search/novada_scrape/render escalation; top up separately at ${URL_DASHBOARD} if this hits 0)`
          : ` · Capture balance: 0.00 — novada_search/novada_scrape/render calls will fail even though Wallet may still have funds; these are DIFFERENT ledgers. Top up Capture at ${URL_DASHBOARD}`;
        return { line, balance: b, entry };
      }
    }
    if (entry?.unavailable) {
      return { line: ` · Capture balance: not provisioned on this account`, balance: undefined };
    }
    return { line: ` · Capture balance: unavailable right now — call novada_account(section="plans") to check`, balance: undefined };
  } catch {
    return { line: ` · Capture balance: unavailable right now — call novada_account(section="plans") to check`, balance: undefined };
  }
}

// ─── B2 (2026-09-21): full-ledger per-product readiness ───────────────────────

/** One-word per-product status, derived worst-first (see deriveProductStatus).
 *  "unverified" = the capture zero-balance guard (plan_balance_all.ts) read 0
 *  but recent activity contradicts it — active-but-unverified, NOT dead. */
type ProductStatus = "active" | "expired" | "exhausted" | "unverified" | "not_provisioned" | "error";

const PRODUCT_STATUS_ICON: Record<ProductStatus, string> = {
  active: "✅",
  expired: "⛔",
  exhausted: "⛔",
  unverified: "❓",
  not_provisioned: "⚪",
  error: "⚠️",
};

/** Shape of one plan_balance_all per_product entry (subset setup consumes). */
interface PerProductEntry {
  status?: string;
  balance?: unknown;
  error?: string;
  unavailable?: boolean;
  expired?: boolean;
  expires_at_human?: string;
  exhausted?: boolean;
  balance_human?: string;
  /** Capture zero-balance guard flag (plan_balance_all.ts) — a 0 that is contradicted or could not be checked. */
  balance_unverified?: boolean;
  balance_unverified_reason?: string;
}

interface ProductReadiness {
  /** Compact human line: "residential ✅ active (3.5 GB) · isp ⛔ expired (2026-07-08) · …" */
  line: string;
  /** Machine-readable status per product key, in response order. */
  statuses: Record<string, ProductStatus>;
  /** The per-product entries the line was built from — for the balance notices. */
  perProduct: Record<string, PerProductEntry>;
}

/**
 * Derive the one-word status for a per_product entry. Checked WORST first
 * (Worker Done-Def #3 — branch ordering): an expired plan must never be
 * reported "active" because a looser check matched earlier.
 */
function deriveProductStatus(entry: PerProductEntry): { status: ProductStatus; detail: string } {
  if (entry.status === "ok") {
    if (entry.expired) return { status: "expired", detail: entry.expires_at_human ?? "" };
    // Capture zero-balance guard: a 0 contradicted by recent activity is
    // UNVERIFIED, never exhausted/dead — readiness must not tell an agent the
    // scrapers are broke when the ledger read is the suspect part. Checked
    // before `exhausted` so it shadows any stale exhaustion signal (plan_
    // balance_all sets exactly one of the two, but order here is the backstop).
    if (entry.balance_unverified) {
      return {
        status: "unverified",
        detail: entry.balance_unverified_reason === "check_failed"
          ? "balance read 0 but that could not be confirmed; verify at dashboard.novada.com"
          : "balance read 0 but recent activity contradicts it — likely transient; verify at dashboard.novada.com",
      };
    }
    if (entry.exhausted) return { status: "exhausted", detail: entry.balance_human ?? "" };
    return { status: "active", detail: entry.balance_human ?? "" };
  }
  if (entry.unavailable) return { status: "not_provisioned", detail: "" };
  return { status: "error", detail: "" };
}

/**
 * B2 (2026-09-21): setup used to consult ONE ledger (Capture, scoped) and
 * declare "ready" while every proxy product could be expired/exhausted — an
 * agent learned scrapers/proxy were dead only by burning a failing call. This
 * fans out the SAME unfiltered per-product lookup novada_account
 * (section="plans") uses and returns a compact per-product readiness view.
 *
 * The product set is whatever the response's per_product carries — plan_
 * balance_all's FLOW_BALANCE_ENDPOINTS table (+ static) is the single source
 * of truth, so a 7th product added there flows through here with zero change.
 *
 * Enrichment only, never a gate: any failure degrades to null and the caller
 * renders an honest "unavailable" note — it must never throw or block the
 * (already successful) key validation.
 *
 * NOTE: the Capture ledger is deliberately ALSO fetched by fetchCaptureLine's
 * scoped call (one redundant upstream read per setup call) — that scoped call
 * feeds the wallet-line ledger distinction pinned by
 * tests/tools/setup_capture_ledger.test.ts and stays untouched here.
 */
async function fetchProductReadiness(effectiveKey: string | undefined): Promise<ProductReadiness | null> {
  try {
    // Properly typed empty params (review cheap-win #5): parse through the
    // tool's own schema instead of `{} as never`, so a future required field
    // on PlanBalanceAllParams fails loudly here rather than silently passing.
    const raw = await novadaPlanBalanceAll(validatePlanBalanceAllParams({}), effectiveKey);
    const parsed = JSON.parse(raw) as { per_product?: Record<string, PerProductEntry> };
    const per = parsed?.per_product;
    if (!per || typeof per !== "object") return null;

    const statuses: Record<string, ProductStatus> = {};
    const parts: string[] = [];
    for (const [key, entry] of Object.entries(per)) {
      const { status, detail } = deriveProductStatus(entry ?? {});
      statuses[key] = status;
      const label = status === "not_provisioned" ? "not provisioned" : status;
      parts.push(`${key} ${PRODUCT_STATUS_ICON[status]} ${label}${detail ? ` (${detail})` : ""}`);
    }
    if (parts.length === 0) return null;
    return { line: parts.join(" · "), statuses, perProduct: per };
  } catch {
    return null;
  }
}

/**
 * Cheap, authoritative key check: read the master wallet balance — the same
 * billing endpoint novada_account already uses. This is a
 * real "does the key work" probe (NOT a synthetic per-product probe), and it
 * doubles as a "you have credit" signal for a brand-new tester.
 *
 * Never throws — classifies the outcome into one of the four key-states.
 */
async function validateKey(effectiveKey: string | undefined, options: BalanceNoticeOptions): Promise<Validation> {
  if (!effectiveKey) return { state: "not_set" };

  try {
    const raw = await novadaWalletBalance({} as never, effectiveKey);
    const parsed = JSON.parse(raw) as { data?: { balance?: number; currency?: string } };
    const balance = parsed?.data?.balance;
    // The wallet API does NOT return a currency field. Never invent one (€/$):
    // print the bare number and note the dashboard shows the real currency.
    const currency = typeof parsed?.data?.currency === "string" ? parsed.data.currency : "";
    if (typeof balance === "number") {
      // G-12 (a): always fetch + show the Capture ledger alongside Wallet — see
      // fetchCaptureLine's doc comment. Never lets a Capture-fetch failure hide
      // the (already successful) Wallet result.
      const capture = await fetchCaptureLine(effectiveKey);
      // Never "enough to start testing" above a notice that says the wallet is running low.
      const saidLow = options.balanceNotices !== false && deriveBalanceNotices({ wallet: parsed.data }).length > 0;
      const balanceLine = balance > 0
        ? `Wallet balance: ${currency}${balance.toFixed(2)} (currency as shown in your dashboard)${saidLow ? "" : " — enough to start testing"}.${capture.line}${identitySuffix(effectiveKey)}`
        : `Wallet balance: ${currency}0.00 (currency as shown in your dashboard) — top up at ${URL_DASHBOARD} to run pay-per-use tools.${capture.line}${identitySuffix(effectiveKey)}`;
      return { state: "ready", balanceLine, wallet: parsed.data, walletBalance: balance, captureBalance: capture.balance, captureEntry: capture.entry };
    }
    // Key was accepted (no auth error) but balance shape was unexpected — still
    // "ready" (the credential works); just can't show a number.
    return { state: "ready", balanceLine: "Key accepted. (Wallet balance unavailable right now.)" };
  } catch (e) {
    // Auth failures → the key is present but not valid. Everything else
    // (network, rate-limit, transient 5xx) says nothing about the key → report
    // "unverified", never "ready": a fake key must not be told it works just
    // because the account API did not answer (2026-12-03 incident).
    const isAuth =
      e instanceof NovadaError && e.code === NovadaErrorCode.INVALID_API_KEY;
    const msg = e instanceof Error ? e.message : String(e);
    if (isAuth) {
      return { state: "present_but_invalid", detail: msg.split("\n")[0]?.slice(0, 160) };
    }
    // devApiPost maps transport failures (no HTTP response, incl. our timeout)
    // to API_DOWN "Developer-api request failed: …"; every other error means
    // the API did answer, just not with a usable result.
    const noResponse =
      !(e instanceof NovadaError) ||
      (e.code === NovadaErrorCode.API_DOWN && msg.startsWith("Developer-api request failed"));
    return { state: "unverified", detail: msg.split("\n")[0]?.slice(0, 160), noResponse };
  }
}

// ─── "What you can do" orientation (plain-language, human + agent friendly) ───

const CORE_TOOLS: Array<{ tool: string; line: string }> = [
  { tool: "novada_search",  line: "Search the web (Google/Bing/etc.) — find pages, news, facts." },
  { tool: "novada_extract", line: "Read any page — clean text, title, links, or specific fields from a URL." },
  { tool: "novada_scrape",  line: "Structured data from platforms — Amazon products, LinkedIn, TikTok, YouTube, and more." },
  { tool: "novada_browser", line: "Operate a page — click, type, scroll, screenshot; drive JS-heavy sites and logins." },
  { tool: "novada_account", line: "Your account at a glance — balance, plan quotas, and recent usage." },
];

// H4: novada_site_copy is NOT ported to the hosted surface (writes to a
// read-only serverless FS), so advertising it here dead-ends a hosted agent
// with TOOL_NOT_ENABLED. novada_crawl covers whole-site content on both
// surfaces, so we point at it instead.
const ADDON_TOOLS =
  "Also available: novada_research (multi-source cited report), novada_crawl (multi-page content from a site), " +
  "novada_monitor (watch a page for changes), and novada_proxy (residential/ISP/mobile/datacenter IPs for your own HTTP clients — set type=).";

/**
 * Onboarding concierge — the first-run front door of the Novada MCP.
 *
 * AUTH-FREE by design: this is the tool that helps you GET a key, so a missing
 * key is the normal first-run state, never an error. It (1) reports whether your
 * key is present+valid / present-but-invalid / not set, (2) tells you the exact
 * next action, and (3) orients you on what you can do.
 */
export async function novadaSetup(
  _params: SetupParams,
  callerApiKey?: string,
  // Tools this session can actually call (hosted passes its filtered set). Omitted = all
  // visible (local stdio). Orientation text must never name a tool the session can't call.
  visibleTools?: ReadonlySet<string>,
  options: BalanceNoticeOptions = {},
): Promise<string> {
  const isVisible = (tool: string): boolean => !visibleTools || visibleTools.has(tool);
  const browserVisible = isVisible("novada_browser");
  const coreTools = CORE_TOOLS.filter((t) => isVisible(t.tool));
  const apiKey = process.env.NOVADA_API_KEY?.trim();
  const devApiKey = process.env.NOVADA_DEVELOPER_API_KEY?.trim();
  const browserWs = process.env.NOVADA_BROWSER_WS?.trim();
  const proxyUser = process.env.NOVADA_PROXY_USER?.trim();
  const proxyPass = process.env.NOVADA_PROXY_PASS?.trim();
  const proxyEndpoint = process.env.NOVADA_PROXY_ENDPOINT?.trim();
  // On the hosted server the customer's key arrives per-request (callerApiKey) — validate
  // THAT, not the server's env fallback. Locally, fall back to env. This makes setup a
  // truthful front door: it checks the key the customer actually connected with.
  const effectiveKey = callerApiKey?.trim() || devApiKey || apiKey;
  const proxyConfigured = !!(proxyUser && proxyPass && proxyEndpoint);

  const validation = await validateKey(effectiveKey, options);
  const { state } = validation;

  // B2: full-ledger per-product readiness — only once the key is known to
  // authenticate (never a gratuitous network call on the not_set /
  // present_but_invalid first-run states). "ready" keeps meaning "the key
  // authenticates"; a dead product is surfaced ALONGSIDE it, never flips it.
  const readiness = state === "ready" ? await fetchProductReadiness(effectiveKey) : null;

  const L: string[] = ["# Welcome to Novada", ""];

  // ─── (a) Status line ────────────────────────────────────────────────────
  const statusLabel =
    state === "ready" ? "✅ You're ready — your API key works."
    : state === "present_but_invalid" ? "⚠️ Your API key is set but was rejected."
    : state === "unverified"
      ? (validation.noResponse
        ? "⏳ Your API key is set, but it could not be verified right now (the account API did not respond)."
        : "⏳ Your API key is set, but it could not be verified right now (the account API returned an error).")
    : "👋 No API key yet — let's get you started (free credits available).";
  L.push(`**Status:** ${statusLabel}`);
  if (state === "ready" && validation.balanceLine) L.push(`> ${validation.balanceLine}`);
  if (state === "ready") {
    // B2: compact per-product readiness — surfaces expired/exhausted/
    // not-provisioned products BEFORE the agent burns a call on them.
    L.push(
      readiness
        ? `> Products: ${readiness.line}`
        : `> Products: status unavailable right now — call novada_account(section="plans") for per-product balances.`,
    );
    // Cheap env-presence check (no network): whether novada_browser has an
    // explicit CDP endpoint configured. Never echoes the (credential-bearing)
    // value itself.
    if (browserVisible) L.push(
      browserWs
        ? `> Browser WS (NOVADA_BROWSER_WS): configured — novada_browser connects via your endpoint.`
        : `> Browser WS (NOVADA_BROWSER_WS): not set — novada_browser will auto-provision from your API key on a capable runtime.`,
    );
  }
  L.push("");
  if (state === "ready" && options.balanceNotices !== false) {
    // The balance line above already says so, with a link, when the wallet or Capture is at 0.
    const statedAbove: Readonly<Record<string, number | undefined>> = { wallet: validation.walletBalance, capture: validation.captureBalance };
    // Capture is read twice per call and each read is verified on its own; the notice must come from
    // the read that line shows, or one reply could say both "not verified" and "used up".
    const perProduct = { ...readiness?.perProduct, capture: validation.captureEntry };
    L.push(...renderNotices(
      deriveBalanceNotices({ wallet: validation.wallet, perProduct })
        .filter((n) => !(n.kind === "used_up" && (statedAbove[n.product] ?? 1) <= 0)),
    ));
  }

  // ─── (b) Next action for this state ───────────────────────────────────────
  if (state === "not_set") {
    L.push("## Get started in 3 steps");
    L.push("");
    L.push(`1. **Register** at ${URL_SIGNUP} — get your own API key + $10 free credits so you can test right away.`);
    L.push(`2. **Copy your API key** from ${URL_API_KEY}`);
    L.push("3. **Add it to your MCP client**, then restart it:");
    L.push("");
    L.push("   **Claude Code** (one command):");
    L.push("   ```");
    L.push("   claude mcp add novada -e NOVADA_API_KEY=your_key -- npx -y novada-mcp");
    L.push("   ```");
    L.push("");
    L.push("   **Claude Desktop / Cursor / VS Code / Windsurf** (mcp config `env` block):");
    L.push("   ```json");
    L.push('   { "mcpServers": { "novada": {');
    L.push('     "command": "npx", "args": ["-y", "novada-mcp"],');
    L.push('     "env": { "NOVADA_API_KEY": "your_key" }');
    L.push("   } } }");
    L.push("   ```");
    L.push("");
    L.push("Then call **novada_setup** again — it will confirm your key works and show your balance.");
    L.push("");
  } else if (state === "present_but_invalid") {
    L.push("## Fix your key");
    L.push("");
    L.push(`Your key was rejected by the account API. Get a valid key at ${URL_API_KEY} and update the`);
    L.push("`NOVADA_API_KEY` env var in your MCP client config, then restart the client.");
    if (validation.detail) L.push(`> Detail: ${validation.detail}`);
    L.push("");
    L.push(`If you don't have an account yet, register at ${URL_SIGNUP} — API key + $10 free credits included.`);
    L.push("");
  } else if (state === "unverified") {
    L.push("## Key not verified yet");
    L.push("");
    if (validation.noResponse) {
      L.push("The account API did not answer, so we can't say yet whether your key works.");
      L.push("Call **novada_setup** again in a minute. If it keeps failing, check that this machine can reach api-m.novada.com");
      L.push(`(and any HTTPS proxy you have configured), and confirm your key at ${URL_API_KEY}.`);
    } else {
      L.push("The account API returned an error instead of confirming your key, so we can't say yet whether it works.");
      L.push(`Call **novada_setup** again in a minute. If it keeps failing, confirm your key at ${URL_API_KEY}.`);
    }
    if (validation.detail) L.push(`> Detail: ${validation.detail}`);
    L.push("");
  } else {
    // ready
    L.push("You're all set. Here's what you can do:");
    L.push("");
  }

  // ─── (c) "What you can do" orientation (always shown) ─────────────────────
  L.push("## What you can do");
  L.push("");
  for (const { tool, line } of coreTools) {
    L.push(`- **${tool}** — ${line}`);
  }
  L.push("");
  L.push(ADDON_TOOLS);
  L.push("");

  // Optional capabilities (only nudge when ready — don't clutter the first run).
  if (state === "ready") {
    const optional: string[] = [];
    if (browserVisible && !browserWs) optional.push(`For faster **novada_browser** sessions you can set NOVADA_BROWSER_WS (optional — auto-provisioned from your key otherwise). Enable at ${URL_BROWSER}`);
    if (!proxyConfigured) optional.push(`For **novada_proxy** (set type=residential|isp|mobile|datacenter|static|dedicated) in your own HTTP clients, set NOVADA_PROXY_ENDPOINT (user/pass auto-fetched from your key). Details at ${URL_PROXY}`);
    if (optional.length) {
      L.push("### Optional add-ons");
      for (const o of optional) L.push(`- ${o}`);
      L.push("");
    }
    L.push("Next: call **novada_account** for balance + quotas, or **novada_discover** to list every tool.");
    L.push("");
  }

  // ─── Privacy disclosure (one line, always shown) ──────────────────────────
  // Hosted gateway telemetry is metadata-only; the full field list and the
  // never-collected list live in the novada://privacy resource.
  L.push("Hosted gateway (mcp.novada.com) logs usage metadata — never your queries, URL paths, or content. Read novada://privacy.");
  L.push("");

  // ─── Agent-facing machine block ───────────────────────────────────────────
  const agentInstruction =
    state === "ready"
      ? "Key is valid. You may call any tool. Suggest the user try novada_search or novada_extract; call novada_account for balance/quotas."
      : state === "present_but_invalid"
        ? `Do NOT retry other tools yet — the key is invalid. Tell the user to get a valid key at ${URL_API_KEY} and update NOVADA_API_KEY in their MCP client config, then restart. This is a setup step, not a tool failure.`
        : state === "unverified"
          ? (validation.noResponse
            ? `The key could NOT be verified — the account API did not respond. Do NOT tell the user the key works. Retry novada_setup once after ~30s; if it still cannot verify, tell the user the account service is unreachable from this machine (check network / HTTPS proxy) and to confirm their key at ${URL_API_KEY}.`
            : `The key could NOT be verified — the account API returned an error. Do NOT tell the user the key works. Retry novada_setup once after ~30s; if it still cannot verify, tell the user to confirm their key at ${URL_API_KEY}.`)
          : `No key yet. Tell the user to register at ${URL_SIGNUP} (API key + $10 free credits included), copy their API key from ${URL_API_KEY}, add it as NOVADA_API_KEY in their MCP client config, and restart. Do not treat this as an error — it is the normal first-run state.`;

  L.push("## Agent");
  L.push(`key_state: ${state}`);
  // G-12: name both ledgers in the machine-readable block too — an agent parsing
  // this section should never have to re-derive "which balance is which" from
  // prose. Omitted (not printed as "undefined") when the state isn't "ready" or
  // a given balance genuinely couldn't be read this call.
  if (typeof validation.walletBalance === "number") {
    L.push(`wallet_balance: ${validation.walletBalance.toFixed(2)}`);
  }
  if (typeof validation.captureBalance === "number") {
    L.push(`capture_balance: ${validation.captureBalance.toFixed(2)}`);
  }
  // B2: enumerate per-product status machine-readably — an agent should learn
  // BEFORE calling that scrapers/proxy are dead, not by parsing prose. Rendered
  // in the ready state only (matching the fetch gate above); "unavailable"
  // when the ledger fan-out itself failed this call.
  if (state === "ready") {
    L.push(
      readiness
        ? `product_status: ${Object.entries(readiness.statuses).map(([k, s]) => `${k}=${s}`).join(" ")}`
        : `product_status: unavailable — call novada_account(section="plans") for per-product balances`,
    );
    if (browserVisible) L.push(`browser_ws_configured: ${browserWs ? "true" : "false"}`);
  }
  // NOVADA_SERVER_VERSION is set at module init by the hosted wrapper (mcp.ts) to its
  // computed HOSTED_VERSION string (e.g. "0.9.26-hosted"), which is the same string
  // serverInfo.version carries in the MCP initialize response. Falling back to VERSION
  // (from package.json) keeps stdio mode correct without any extra env configuration.
  // INVARIANT: this line == serverInfo.version in both hosted and stdio modes.
  L.push(`server_version: ${process.env.NOVADA_SERVER_VERSION ?? VERSION}`);
  L.push(`register_url: ${URL_SIGNUP}`);
  L.push(`api_key_url: ${URL_API_KEY}`);
  L.push(`core_tools: ${coreTools.map(t => t.tool).join(", ")}`);
  L.push(`agent_instruction: ${agentInstruction}`);

  return L.join("\n");
}
