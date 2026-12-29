/**
 * Behavior telemetry for the Novada hosted MCP gateway.
 *
 * Principles (owner-decided, non-negotiable):
 *   1. METADATA ONLY — arg NAMES (Object.keys), never arg values. The 4-key
 *      `operation` allowlist below (operation/platform/render/format) is the
 *      ONE owner-signed exception (2026-07-23) — closed enum tokens only,
 *      never keyword/url/other free text. See extractOperation().
 *   2. FAIL-OPEN — any error is swallowed; requests are never affected.
 *   3. SIMPLE — one INSERT per event via Supabase REST, no queue.
 *
 * Env vars (dedicated names, never in SERVER_CONSUMPTION_ENV_VARS):
 *   TELEMETRY_SUPABASE_URL — REST endpoint, e.g. https://xxxx.supabase.co
 *   TELEMETRY_SUPABASE_KEY — service_role key (or anon key with INSERT policy)
 *   NOVADA_LOG_IDENTITY_AES_KEY — base64, 32 raw bytes (AES-256). Absent →
 *     hq_identity/key_version are null and the request continues unaffected.
 * If TELEMETRY_SUPABASE_URL/KEY are unset, all calls are no-ops and zero
 * network activity occurs.
 */

import { PLATFORM_SCRAPER_TOOLS } from "../vendor/novada-mcp/tools/platform_scrapers.js";
import { NovadaErrorCode, isToolFailure, getToolFailureReason } from "../vendor/novada-mcp/_core/errors.js";
import type { FailureClass } from "../vendor/novada-mcp/_core/errors.js";

// NOTE ON FILE STRUCTURE: the governed product-map / status-bucket / failure-class
// helpers below deliberately live IN THIS FILE rather than as separate sibling
// modules. This repo's tests import "../api/_telemetry.ts" directly via Node's
// built-in TypeScript type-stripping (`node --test`, no bundler) — Node's runtime
// module resolver does NOT remap a "./sibling.js" specifier to a sibling
// "sibling.ts" source file the way the Vercel/esbuild build step does, so a
// cross-.ts-file relative import here would resolve at build time but fail at
// `node --test` time. Every other file in api/ that's directly test-imported
// (_plan.ts, _oauth.ts) follows the same rule: relative imports only reach
// already-compiled vendor `.js` files, never a sibling `.ts` source. Keeping
// these helpers as clearly-delimited sections in one file (rather than actually
// separate modules) preserves that constraint while still keeping each concern
// single-purpose and independently readable.

export type StatusBucket = "success" | "blocked" | "failed" | "pending" | "not_applicable";
// "cap_blocked" was removed 2026-10-29 along with the monthly free-call cap —
// no code path can produce it anymore. statusBucket()/hqStatusBucket() below
// still tolerate it as a raw string value (never typed here) for any
// historical row still carrying it, but no new row will ever set it.
export type RejectionStage = "pre_auth" | "rate_limited" | "tool_filtered" | "dispatched";
export type AuthMethod = "path" | "query" | "bearer";
/**
 * Why a request was refused at the auth gate — written as `reject_reason` on EVERY
 * MISSING_TOKEN / INVALID_TOKEN row (and only those), 0.9.59:
 *   missing           — no Authorization: Bearer credential at all
 *   placeholder       — a documentation placeholder / unexpanded variable / masked key
 *                       (caught locally by _oauth.ts inspectPresentedCredential, BEFORE
 *                       any upstream key verification)
 *   malformed         — not key-shaped (format check, doubled "Bearer", quotes, <…>)
 *   upstream_rejected — well-formed, but the Novada account API refused it
 *   oauth_unknown     — OAuth-shaped (nvo_at_/nvo_rt_/nvo_ac_) but not a live access token for
 *                       this endpoint (unknown/expired, or a sign-in made for another endpoint)
 * SAME five values, in the same order, as the CHECK in
 * migrations/2026-12-21-mcp-events-reject-reason.sql (a test compares the two).
 */
/** clientInfo.version is client-controlled; the initialize row is live since 0.9.59 → cap it like client_name. */
export const CLIENT_VERSION_MAX_CHARS = 64;

export const AUTH_REJECT_REASONS = ["missing", "placeholder", "malformed", "upstream_rejected", "oauth_unknown"] as const;
export type AuthRejectReason = (typeof AUTH_REJECT_REASONS)[number];
/**
 * pending — never yet attempted (or attempted and result unknown).
 * pushed  — delivered to HQ, confirmed (code 0).
 * failed  — a TRANSIENT push failure (network error, HQ 5xx/code 10000) — the
 *   reconciler's undelivered-backlog query re-selects these every tick.
 * dead    — a PERMANENT push failure (HQ code 10001, "our payload is malformed").
 *   Retrying resends the identical bad payload forever, so `dead` rows are
 *   DELIBERATELY excluded from the reconciler's `push_status=in.(pending,failed)`
 *   query (see reconcile-core.ts's buildUndeliveredQuery) — they are a signal to
 *   fix buildHqPayload()/the row shape, not a queue to keep draining.
 */
export type PushStatus = "pending" | "pushed" | "failed" | "dead";

// ─── §7: governed TOOL -> PRODUCT static map ──────────────────────────────────
// SINGLE authoritative place a tool name resolves to a product. Deliberately NOT
// a regex/prefix guess against the tool name — a new tool added to the registry
// without a corresponding entry here resolves to `null`, never a silently-wrong
// guess (roundtable doc §2.3 "product": "绝不让下游 regex `tool` 反推（新工具会静默错分）").
//
// Sourced from npm-package/src/tools/registry.ts's TOOL_REGISTRY + core.ts's
// HIDDEN_ALIASES (backward-compat names) — re-grouped into the product taxonomy
// the roundtable defined (Search / Scraper / Unblocker / Browser / Proxy / Meta),
// a DIFFERENT axis than TOOL_REGISTRY's ToolCategory.
//
// D1 (owner-approved 2026-07-23): novada_extract -> Unblocker (not Scraper) — it
// shares Web Unblocker's engine and novada_unblock already maps there.
export type Product = "Search" | "Scraper" | "Unblocker" | "Browser" | "Proxy";

const BASE_TOOL_TO_PRODUCT: Record<string, Product | null> = {
  // ─── Search ───────────────────────────────────────────────────────────────
  novada_search: "Search",
  novada_search_feedback: "Search",
  novada_research: "Search",
  // PENDING owner — §7 待定 (2026-07-23): may split into its own product line;
  // rows tagged Search until decided.
  novada_verify: "Search",

  // ─── Scraper ──────────────────────────────────────────────────────────────
  // (the 15 novada_scrape_<platform> tools are added below, derived from
  // PLATFORM_SCRAPER_TOOLS — not hand-listed here.)
  novada_scrape: "Scraper",
  novada_crawl: "Scraper",
  novada_map: "Scraper",
  novada_site_copy: "Scraper",
  novada_monitor: "Scraper",
  novada_ai_monitor: "Scraper",
  novada_scraper_submit: "Scraper",
  novada_scraper_status: "Scraper",
  novada_scraper_result: "Scraper",
  novada_scraper_task_mgmt: "Scraper",

  // ─── Unblocker (D1) ───────────────────────────────────────────────────────
  novada_extract: "Unblocker",
  novada_unblock: "Unblocker",

  // ─── Browser ──────────────────────────────────────────────────────────────
  novada_browser: "Browser",
  novada_browser_flow: "Browser",

  // ─── Proxy ────────────────────────────────────────────────────────────────
  novada_proxy: "Proxy",
  novada_proxy_residential: "Proxy",
  novada_proxy_isp: "Proxy",
  novada_proxy_datacenter: "Proxy",
  novada_proxy_mobile: "Proxy",
  novada_proxy_static: "Proxy",
  novada_proxy_dedicated: "Proxy",
  novada_proxy_account_create: "Proxy",
  novada_proxy_account_list: "Proxy",
  novada_ip_whitelist: "Proxy",
  novada_static_ip_mgmt: "Proxy",

  // ─── Meta / null — never a single product's usage signal ─────────────────
  novada_account: null,
  novada_health: null,
  novada_health_all: null,
  novada_wallet_balance: null,
  novada_wallet_usage_record: null,
  novada_traffic_daily: null,
  novada_plan_balance_all: null,
  novada_capture_logs: null,
  novada_account_summary: null,
  novada_discover: null,
  novada_setup: null,
  novada_session_stats: null,
  novada_capture_apikey: null,
};

/** All novada_scrape_<platform> tools -> Scraper, derived (never hand-listed) —
 *  a newly added platform config in platform_scrapers.ts needs zero edits here. */
const TOOL_TO_PRODUCT: Record<string, Product | null> = { ...BASE_TOOL_TO_PRODUCT };
for (const t of PLATFORM_SCRAPER_TOOLS) {
  TOOL_TO_PRODUCT[t.toolDefinition.name] = "Scraper";
}

/** Pure lookup — null for any tool absent from the map (never guesses). */
export function resolveProduct(tool: string | null): Product | null {
  if (tool === null) return null;
  return TOOL_TO_PRODUCT[tool] ?? null;
}

// ─── §6: governed status_bucket + failure_class derivation ───────────────────
// SINGLE authoritative place that maps a tool_call `outcome` string (the raw
// internal enum already used throughout mcp.ts — "ok" | a NovadaErrorCode value
// | "TIMEOUT" | "TOOL_NOT_ENABLED" | "NOT_AVAILABLE_ON_HOSTED" |
// "MISSING_TOKEN" | "INVALID_TOKEN" | "GATEWAY_RATE_LIMITED" | "error" | the
// future WS-B "TARGET_BLOCKED") down to the 5-bucket customer-facing status
// domain, and the (non-exported) npm-package error->failure_class table.
// ("cap_blocked" was a possible outcome before 2026-10-29's gateway-cap
// removal — statusBucket()'s default branch below still classifies it as
// "failed" if it ever appears in old data, but no new row produces it.)

/**
 * KEEP IN SYNC with npm-package/src/_core/errors.ts's internal (NOT exported)
 * `FAILURE_CLASS` table. That table is intentionally not exported (a private
 * implementation detail of NovadaError.toAgentString()), so this hosted-server
 * copy exists for the same reason mcp.ts already duplicates FIRST_RUN_NOTICE and
 * redactSecrets() locally: the vendor dir is regenerated at deploy time and is
 * stale between deploys, so importing a would-be export would break the local
 * tsc gate against a stale vendor snapshot.
 */
const FAILURE_CLASS_MIRROR: Record<NovadaErrorCode, FailureClass> = {
  [NovadaErrorCode.INVALID_API_KEY]:     "auth",
  [NovadaErrorCode.RATE_LIMITED]:        "quota",
  [NovadaErrorCode.URL_UNREACHABLE]:     "transient",
  [NovadaErrorCode.SPA_NO_URLS_FOUND]:   "permanent",
  [NovadaErrorCode.API_DOWN]:            "transient",
  [NovadaErrorCode.WRONG_TARGET]:        "permanent",
  [NovadaErrorCode.INVALID_PARAMS]:      "permanent",
  [NovadaErrorCode.INSUFFICIENT_BALANCE]: "permanent",
  [NovadaErrorCode.PARSE_FAILED]:        "permanent",
  [NovadaErrorCode.PRODUCT_UNAVAILABLE]: "permanent",
  [NovadaErrorCode.TASK_NOT_FOUND]:      "permanent",
  [NovadaErrorCode.TASK_PENDING]:        "transient",
  [NovadaErrorCode.SESSION_EXPIRED]:     "permanent",
  [NovadaErrorCode.PROXY_AUTH_FAILURE]:  "auth",
  // S1-connector Round 3 (2026-10-13): npm-package added NovadaErrorCode.TIMEOUT
  // (a client-side timeout/no-response transport error, distinct from API_DOWN —
  // an explicit error response WAS received — see npm-package/src/_core/errors.ts's
  // doc comment on the enum member). Mirrors that file's FAILURE_CLASS entry
  // exactly ("transient"). NOTE: this is UNRELATED to the pre-existing raw
  // outcome string "TIMEOUT" used elsewhere in this file for extractSingle's own
  // wall-clock ceiling — that case sets `outcome` but never `error_code` (which
  // stays null), so it never reaches this lookup; only a genuine
  // NovadaErrorCode.TIMEOUT value does.
  [NovadaErrorCode.TIMEOUT]:             "transient",
  [NovadaErrorCode.UNKNOWN]:             "permanent",
};

/** Pure lookup — null for any code not in the mirror (never throws). */
export function resolveFailureClass(code: NovadaErrorCode | null): FailureClass | null {
  if (code === null) return null;
  return FAILURE_CLASS_MIRROR[code] ?? null;
}

/**
 * Governed outcome -> status_bucket mapping (§6 of the roundtable doc).
 *
 * `gatewayCeilingHit` disambiguates the §6 "structural defect #15/#16": a
 * withWallClock timeout throws the SAME NovadaErrorCode.TASK_PENDING as a
 * genuine scrape poll-pending result, but the two belong in different buckets
 * (gateway timeout = failed; real poll-pending = pending). WS-B (npm-package) is
 * expected to eventually split these into distinct error codes; this flag is the
 * WS-A-only stopgap so the two are never conflated in the meantime.
 *
 * `TARGET_BLOCKED` is WS-B (npm-package) work, not yet emitted by any code path
 * today — included here (owner decision: add 'blocked' as an allowed value,
 * leave unpopulated) so this governed function needs ZERO further edits once
 * npm-package starts throwing it.
 */
export function statusBucket(input: { outcome: string | null; gatewayCeilingHit?: boolean }): StatusBucket {
  const o = input.outcome;
  if (o === "ok") return "success";
  if (o === "TARGET_BLOCKED") return "blocked";
  // TOOL_NOT_ENABLED is a governed extension of §6 (not itself a §6 outcome) —
  // the caller's own ?tools=/?groups= URL filter, distinguished from the
  // architectural NOT_AVAILABLE_ON_HOSTED case via `is_hosted_limitation`.
  if (o === "TOOL_NOT_ENABLED" || o === "NOT_AVAILABLE_ON_HOSTED") return "not_applicable";
  if (o === NovadaErrorCode.TASK_PENDING) return input.gatewayCeilingHit ? "failed" : "pending";
  // Everything else — every other NovadaErrorCode value, "cap_blocked",
  // "GATEWAY_RATE_LIMITED", "MISSING_TOKEN", "INVALID_TOKEN", "TIMEOUT",
  // "INVALID_PARAMS", and a generic "error" — is a customer-visible failure.
  return "failed";
}

/**
 * Round 7 (review HIGH, class fix): classifies the dispatch() RESULT on the
 * success (non-throw) path into a scheduleToolEvent outcome string. Extracted
 * into a pure, directly-testable function — mcp.ts's own success-path handler
 * used to inline `result.startsWith("## Extraction Error")`, which went
 * permanently false the moment toolFailure() started prepending an invisible
 * marker ahead of that text, so EVERY toolFailure()-marked string reaching
 * this success path (not just a ceiling timeout) was telemetered as "ok".
 *
 * Structural, never text-based: isToolFailure() is the general failure
 * signal; getToolFailureReason() carries the SPECIFIC "ceiling_timeout" tag
 * extract.ts attaches at its own point of origin (_core/errors.ts) — no
 * heading text is ever inspected here.
 */
export function classifyDispatchOutcome(result: unknown): "ok" | "TIMEOUT" | "error" {
  if (getToolFailureReason(result) === "ceiling_timeout") return "TIMEOUT";
  if (isToolFailure(result)) return "error";
  return "ok";
}

/** Row shape matching the mcp_events table. ts is a server default (omitted). */
export interface McpEventRow {
  event_type: "tool_call" | "initialize";
  request_id: string;
  token_hash: string | null;
  plan: string | null;
  client_name: string | null;
  client_version: string | null;
  protocol_version: string | null;
  tool: string | null;
  /** ONLY key names — never values (capped: see ARG_KEYS_MAX_COUNT/ARG_KEY_MAX_CHARS). */
  arg_keys: string[] | null;
  /** HOSTNAME ONLY of the target URL (lowercase, no leading "www.") — never path/query/port/credentials/fragment. */
  target_domain: string | null;
  outcome: string | null;
  latency_ms: number | null;
  charged: boolean | null;
  over_cap_allowed: boolean | null;
  quota_remaining: number | null;
  server_version: string | null;
  region: string | null;
  /** Restored (§2.2) — distribution/auth channel. Always "mcp" today (the only
   *  channel this gateway serves); auth-method detail lives in `auth_method`. */
  channel: string | null;
  /** Hosted tool surface (./_surface.ts) — written ONLY on rows from a surface with a
   *  telemetryTag (today: "claude"); absent on default/openai rows, so their inserts
   *  are byte-unchanged. Needs migrations/2026-12-11-mcp-events-surface.sql applied
   *  before deploy (owner gate). */
  surface?: string;
  /** Auth-gate refusal reason (see AUTH_REJECT_REASONS) — written ONLY on MISSING_TOKEN /
   *  INVALID_TOKEN rows; absent on every other row, so their inserts are byte-unchanged.
   *  Needs migrations/2026-12-21-mcp-events-reject-reason.sql applied BEFORE deploy (owner
   *  gate) — until then PostgREST refuses rows carrying it (fail-open: the 401 is unchanged,
   *  the rejection row is lost). */
  reject_reason?: AuthRejectReason;
  /** Kept by design, ALWAYS null (§2.2) — identity resolution is HQ's job, never backfilled here. */
  account_uid: string | null;
  /** Product family, write-time-fixed via the governed TOOL_TO_PRODUCT map — never re-derived downstream. */
  product: string | null;
  /** Customer-visible coarse status (§6): success | blocked | failed | pending | not_applicable. */
  status_bucket: string | null;
  /** NovadaErrorCode enum member ONLY — NEVER a raw error.message (redaction-history: NOV leak). */
  error_code: NovadaErrorCode | null;
  failure_class: FailureClass | null;
  retryable: boolean | null;
  /** pre_auth | rate_limited | tool_filtered | dispatched (see RejectionStage;
   *  older rows may still carry the retired "cap_blocked" value — column
   *  itself stays a bare string so historical data round-trips unchanged). */
  rejection_stage: string | null;
  /** True for "not applicable on hosted" (architectural), false for a caller's own ?tools=/?groups= filter. */
  is_hosted_limitation: boolean | null;
  /** Allowlisted-only capture of args.operation/args.platform/args.render/args.format — see extractOperation(). */
  operation: string | null;
  /** Truncated + control-char-stripped User-Agent header. Never raw IP alongside it. */
  user_agent: string | null;
  auth_method: string | null;
  /** AES-256-GCM(apikey), base64 `nonce:ciphertext:tag`. Null when the AES key env var is absent. */
  hq_identity: string | null;
  key_version: string | null;
  /** True when the row's outcome is our OWN wall-clock ceiling firing (withWallClock), not an upstream signal. */
  gateway_ceiling_hit: boolean | null;
  /** Push-worker-owned — always null/"pending" at INSERT time from this file; a separate worker updates these. */
  pushed_at: string | null;
  push_status: string | null;
}

/** True when both required telemetry env vars are present. */
export function telemetryEnabled(): boolean {
  return !!(process.env.TELEMETRY_SUPABASE_URL && process.env.TELEMETRY_SUPABASE_KEY);
}

/** Sentry environment tag: explicit SENTRY_ENVIRONMENT wins, legacy VERCEL_ENV is the fallback. */
export function resolveSentryEnvironment(env: Record<string, string | undefined>): string {
  return env.SENTRY_ENVIRONMENT ?? env.VERCEL_ENV ?? "development";
}

/** Telemetry `region` column: explicit NOVADA_REGION wins, legacy VERCEL_REGION is the fallback. */
export function resolveTelemetryRegion(env: Record<string, string | undefined>): string | null {
  return env.NOVADA_REGION ?? env.VERCEL_REGION ?? null;
}

// ─── Target-domain extraction (Tier 2, owner-approved) ───────────────────────

/**
 * Find the first URL-shaped candidate in a tool's args, covering the actual
 * param shapes across the URL-taking tools:
 *   • args.url         — extract / crawl / map / site_copy / monitor /
 *                        browser_flow (string; extract batch mode may pass an
 *                        array → FIRST element)
 *   • args.urls        — extract batch alias (array → FIRST element)
 *   • args.params.url  — novada_scrape url-param operations (nested params obj)
 *   • args.actions[].url — novada_browser navigate actions (first with a url)
 * novada_search and other non-URL tools match none of these → null
 * (search queries stay uncollected — Tier 3 pending).
 */
function firstUrlCandidate(args: Record<string, unknown>): unknown {
  const url = args.url;
  if (typeof url === "string") return url;
  if (Array.isArray(url) && url.length > 0) return url[0];
  const urls = args.urls;
  if (Array.isArray(urls) && urls.length > 0) return urls[0];
  const params = args.params;
  if (params && typeof params === "object" && !Array.isArray(params)) {
    const pUrl = (params as Record<string, unknown>).url;
    if (typeof pUrl === "string") return pUrl;
  }
  const actions = args.actions;
  if (Array.isArray(actions)) {
    for (const a of actions) {
      if (a && typeof a === "object" && typeof (a as Record<string, unknown>).url === "string") {
        return (a as Record<string, unknown>).url;
      }
    }
  }
  return null;
}

/**
 * Extract the target HOSTNAME from a tool's args — pure, never throws.
 *
 * Returns the hostname ONLY: lowercase, leading "www." stripped. NEVER the
 * path, query string, port, credentials, or fragment — `new URL().hostname`
 * structurally cannot contain any of those. Batch (url/urls array): FIRST
 * URL's hostname only, by design — one domain signal per event, not a list.
 * Any parse failure, or no URL-shaped param at all → null.
 */
export function extractTargetDomain(args: Record<string, unknown> | null): string | null {
  if (!args) return null;
  const candidate = firstUrlCandidate(args);
  if (typeof candidate !== "string" || candidate.length === 0) return null;
  try {
    const hostname = new URL(candidate).hostname.toLowerCase().replace(/^www\./, "");
    return hostname || null;
  } catch {
    return null;
  }
}

// ─── arg_keys defensive caps ──────────────────────────────────────────────────
// A future tool could accept an object with attacker-controlled key names (or a
// caller could pass a huge object) — cap both dimensions so a names-only leak
// fence can't become a token-budget or storage-abuse vector.
const ARG_KEYS_MAX_COUNT = 40;
const ARG_KEY_MAX_CHARS = 64;

function safeArgKeys(args: Record<string, unknown> | null): string[] {
  if (args === null) return [];
  return Object.keys(args)
    .slice(0, ARG_KEYS_MAX_COUNT)
    .map((k) => (k.length > ARG_KEY_MAX_CHARS ? k.slice(0, ARG_KEY_MAX_CHARS) : k));
}

// ─── tool-name defensive cap ──────────────────────────────────────────────────
// `tool` comes from request.params.name (z.string with no .max() in the vendored
// MCP SDK), so an authenticated caller can supply an arbitrarily large name. Its
// sibling fields (arg_keys/operation/user_agent) are all capped; cap this one too
// so a multi-MB name can't ride into the row, the HQ payload, or the push retry
// loop (storage/egress abuse). Real tool names are ≤ ~30 chars. [audit 2026-07-31 P7]
const TOOL_MAX_CHARS = 64;
function capTool(tool: string | null): string | null {
  if (tool === null) return null;
  return tool.length > TOOL_MAX_CHARS ? tool.slice(0, TOOL_MAX_CHARS) : tool;
}

// ─── `operation` allowlist extraction (owner-signed exception, 2026-07-23) ───
// This is the ONLY place a param VALUE (not just its key name) is captured.
// Scope is deliberately narrow: exactly these 4 top-level keys, each expected to
// hold a short closed-enum token (e.g. "product_by_asin", "amazon.com", "render",
// "json") per the tool's own Zod schema — NEVER keyword/url/other free text.
// Priority order favors the most diagnostic field first when a tool call
// carries more than one (e.g. novada_scrape has both `platform` and `operation`).
const OPERATION_ALLOWLIST_KEYS = ["operation", "platform", "render", "format"] as const;
const OPERATION_MAX_CHARS = 64;
// STRICT ALLOWLIST (not a denylist): the value must FULLY match this shape —
// letters, digits, dot, underscore, hyphen only. Anything else (whitespace,
// `:` `/` `\` `<` `>` `&` quotes, or any other metacharacter) is dropped. This
// closes HTML/script-metacharacter injection into the `operation` column —
// a short enumerated denylist of "bad" characters could never enumerate every
// injection-capable character; an allowlist of "known-safe" characters can.
const OPERATION_VALUE_ALLOWLIST = /^[A-Za-z0-9._-]+$/;

/**
 * Extract ONE allowlisted categorical arg value — pure, never throws.
 * Defensive guards beyond the key allowlist itself: only a non-empty string,
 * capped length, and the value must fully match OPERATION_VALUE_ALLOWLIST — a
 * URL, free-text sentence, or any string containing a non-allowlisted
 * character (whitespace, `:`/`/`/`\`/`<`/`>`/`&`/quotes/etc.) fails this shape
 * check and is dropped (returns null / falls through to the next key), never captured.
 */
export function extractOperation(args: Record<string, unknown> | null): string | null {
  if (!args) return null;
  for (const key of OPERATION_ALLOWLIST_KEYS) {
    const v = args[key];
    if (typeof v !== "string") continue;
    const trimmed = v.trim();
    if (trimmed.length === 0 || trimmed.length > OPERATION_MAX_CHARS) continue;
    if (!OPERATION_VALUE_ALLOWLIST.test(trimmed)) continue;
    return trimmed;
  }
  return null;
}

// ─── User-Agent sanitization ──────────────────────────────────────────────────
// Truncate + strip control characters. Deliberately never paired with raw IP
// (see McpEventRow.account_uid / the roundtable doc §4 privacy redline) — UA
// alone, capped and control-char-stripped, is a much lower fingerprinting/
// injection risk than UA+IP+ts together.
const USER_AGENT_MAX_CHARS = 200;

function sanitizeUserAgent(raw: string | null, maxChars: number = USER_AGENT_MAX_CHARS): string | null {
  if (!raw) return null;
  // eslint-disable-next-line no-control-regex -- deliberately stripping C0/DEL control chars
  const stripped = raw.replace(/[\x00-\x1F\x7F]/g, "").trim();
  if (stripped.length === 0) return null;
  return stripped.length > maxChars ? stripped.slice(0, maxChars) : stripped;
}

// ─── client_name: ONE User-Agent table (0.9.59) ──────────────────────────────
// Why a UA table: the hosted endpoint is stateless — a fresh MCP Server per HTTP
// request — so only the `initialize` request carries clientInfo. A tools/call
// request carries no client identity except its User-Agent header. Remembering
// clientInfo per token/session would cost a KV write + a KV read on EVERY tool call
// (the hot path) and still be wrong when one key is used from two clients at once.
// So: the initialize row records params.clientInfo exactly (mcp.ts
// scheduleInitializeEvent); every OTHER row derives client_name here, from the
// request's own UA — zero I/O, never null. Rows are tried top-down, first match
// wins. Extending = add a row. A UA no row matches → "unknown:<ua-family>" (first
// product token, lowercased); no UA at all → "unknown:none".
// `basis` says where the row's UA string comes from. Rows marked "reported" were
// NOT observed on this gateway: the 2026-12 mcp_events daily export does not carry
// the user_agent column, so they are to be calibrated against real user_agent values.
export const CLIENT_UA_TABLE: ReadonlyArray<{ match: RegExp; client: string; basis: string }> = [
  { match: /^node$/i, client: "node", basis: "measured 2026-12-21: Node 24 global fetch (undici) sends \"node\"; the TS MCP SDK client sets no UA of its own — TS SDK, mcp-remote, most Node clients" },
  { match: /^python-httpx2?\//i, client: "python-httpx", basis: "measured 2026-12-21: Python MCP SDK mcp 2.4.0 → httpx2 2.18.1 default \"python-httpx2/2.18.1\"; older SDKs → httpx \"python-httpx/<v>\"" },
  { match: /^claude-code\//i, client: "claude-code", basis: "reported: Claude Code MCP HTTP client" },
  { match: /^claude-cli\//i, client: "claude-code", basis: "reported: Claude Code CLI UA \"claude-cli/<v> (external, cli)\"" },
  { match: /^Claude-User\b/i, client: "claude-ai", basis: "reported: Anthropic user-initiated fetches (claude.ai)" },
  { match: /^openai-mcp\//i, client: "chatgpt", basis: "reported: ChatGPT connectors" },
  { match: /^Mozilla\//, client: "browser", basis: "any browser (e.g. MCP Inspector direct mode)" },
];
const CLIENT_NAME_MAX_CHARS = 100;
const UA_FAMILY_MAX_CHARS = 32;

/** Telemetry client_name for a request with this (raw) User-Agent — never null. */
export function clientNameFromUserAgent(rawUserAgent: string | null): string {
  const ua = sanitizeUserAgent(rawUserAgent);
  if (!ua) return "unknown:none";
  const row = CLIENT_UA_TABLE.find((r) => r.match.test(ua));
  if (row) return row.client;
  const family = (ua.split(/[\/\s(;,]/, 1)[0] ?? "").toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, UA_FAMILY_MAX_CHARS);
  return `unknown:${family || "unparsed"}`;
}

/** client_name for a row: the caller-supplied name (initialize: params.clientInfo.name)
 *  when there is one, else the UA table — so no row built below can carry a null. */
function resolveClientName(clientName: string | null, rawUserAgent: string | null): string {
  return sanitizeUserAgent(clientName, CLIENT_NAME_MAX_CHARS) ?? clientNameFromUserAgent(rawUserAgent);
}

// ─── hq_identity: AES-256-GCM(apikey) ─────────────────────────────────────────

const HQ_IDENTITY_KEY_VERSION = "aes-gcm-v1";
const HQ_IDENTITY_NONCE_BYTES = 12;

async function importHqIdentityKey(rawKeyBase64: string): Promise<CryptoKey | null> {
  try {
    const raw = Buffer.from(rawKeyBase64, "base64");
    if (raw.length !== 32) return null; // AES-256-GCM requires exactly 32 key bytes
    return await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt"]);
  } catch {
    return null;
  }
}

/**
 * AES-256-GCM(apikey) -> HQ-decryptable identity blob, base64 `nonce:ciphertext:tag`.
 *
 * A FRESH random 12-byte nonce is generated for EVERY call — never reused
 * across rows, even for the same apikey — required for AES-GCM's confidentiality
 * guarantee. Key material comes ONLY from NOVADA_LOG_IDENTITY_AES_KEY (base64,
 * 32 raw bytes); it is NEVER hardcoded, logged, or returned — used purely as
 * opaque key material for one encrypt call. Absent/invalid key -> { null, null }
 * and the caller continues unaffected (fail-open, principle #2 above).
 */
export async function encryptHqIdentity(apiKey: string): Promise<{ hq_identity: string | null; key_version: string | null }> {
  const rawKeyB64 = process.env.NOVADA_LOG_IDENTITY_AES_KEY;
  if (!rawKeyB64) return { hq_identity: null, key_version: null };
  try {
    const key = await importHqIdentityKey(rawKeyB64);
    if (!key) return { hq_identity: null, key_version: null };
    const nonce = new Uint8Array(HQ_IDENTITY_NONCE_BYTES);
    crypto.getRandomValues(nonce);
    const plaintext = new TextEncoder().encode(apiKey);
    const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, plaintext));
    // WebCrypto's AES-GCM appends the 16-byte auth tag to the ciphertext output.
    const tag = encrypted.slice(encrypted.length - 16);
    const ciphertext = encrypted.slice(0, encrypted.length - 16);
    const b64 = (u8: Uint8Array) => Buffer.from(u8).toString("base64");
    return { hq_identity: `${b64(nonce)}:${b64(ciphertext)}:${b64(tag)}`, key_version: HQ_IDENTITY_KEY_VERSION };
  } catch {
    // Fail-open — telemetry must never break a customer request.
    return { hq_identity: null, key_version: null };
  }
}

/**
 * Pure builder for a tool_call event row — no I/O, fully unit-testable.
 *
 * LEAK FENCE: `args` is only used by THREE reducers — Object.keys (names, via
 * safeArgKeys), extractTargetDomain (hostname only), and extractOperation (the
 * one owner-signed 4-key allowlisted value). No other part of `args` is ever
 * read, serialised, or included in the returned row. A test in
 * telemetry.test.mjs proves this for any value shape.
 *
 * `product`, `status_bucket`, and `failure_class` are ALWAYS derived internally
 * from governed, single-authoritative functions (never caller-supplied) so no
 * call site can drift from the canonical mapping. `hq_identity`/`key_version`
 * MUST be supplied by the caller (pre-computed via encryptHqIdentity) because
 * that step is async and this builder is deliberately synchronous/pure.
 */
export function buildToolCallEvent(params: {
  request_id: string;
  token_hash: string | null;
  plan: string | null;
  client_name: string | null;
  client_version: string | null;
  protocol_version: string | null;
  tool: string | null;
  args: Record<string, unknown> | null;
  outcome: string;
  latency_ms: number;
  /** Always null since 2026-10-29 (the monthly free-call cap was removed —
   *  "no cap applies" to any call). Kept nullable rather than deleted so the
   *  column survives untouched (no DB migration) and historical rows that do
   *  carry a boolean still type-check if ever re-read through this builder. */
  charged: boolean | null;
  over_cap_allowed: boolean | null;
  quota_remaining: number | null;
  server_version: string | null;
  region: string | null;
  /** From an actual thrown NovadaError's `.code` — null for guard-site rejections
   *  that never construct one (auth/rate-limit/tool-filter gates). */
  error_code?: NovadaErrorCode | null;
  /** From an actual thrown NovadaError's `.retryable` — null when no NovadaError exists. */
  retryable?: boolean | null;
  rejection_stage?: RejectionStage | null;
  is_hosted_limitation?: boolean | null;
  gateway_ceiling_hit?: boolean | null;
  auth_method?: AuthMethod | null;
  /** Raw User-Agent header value — sanitized (truncated + control-stripped) inside this builder. */
  user_agent?: string | null;
  hq_identity?: string | null;
  key_version?: string | null;
}): McpEventRow {
  const errorCode = params.error_code ?? null;
  const cappedTool = capTool(params.tool);
  return {
    event_type: "tool_call",
    request_id: params.request_id,
    token_hash: params.token_hash,
    plan: params.plan,
    client_name: resolveClientName(params.client_name, params.user_agent ?? null),
    client_version: sanitizeUserAgent(params.client_version, CLIENT_VERSION_MAX_CHARS),
    protocol_version: params.protocol_version,
    tool: cappedTool,
    arg_keys: safeArgKeys(params.args),
    target_domain: extractTargetDomain(params.args),
    outcome: params.outcome,
    latency_ms: params.latency_ms,
    charged: params.charged,
    over_cap_allowed: params.over_cap_allowed,
    quota_remaining: params.quota_remaining,
    server_version: params.server_version,
    region: params.region,
    channel: "mcp",
    account_uid: null,
    product: resolveProduct(cappedTool),
    status_bucket: statusBucket({ outcome: params.outcome, gatewayCeilingHit: !!params.gateway_ceiling_hit }),
    error_code: errorCode,
    failure_class: resolveFailureClass(errorCode),
    retryable: params.retryable ?? null,
    rejection_stage: params.rejection_stage ?? "dispatched",
    is_hosted_limitation: !!params.is_hosted_limitation,
    operation: extractOperation(params.args),
    user_agent: sanitizeUserAgent(params.user_agent ?? null),
    auth_method: params.auth_method ?? null,
    hq_identity: params.hq_identity ?? null,
    key_version: params.key_version ?? null,
    gateway_ceiling_hit: !!params.gateway_ceiling_hit,
    pushed_at: null,
    push_status: "pending" satisfies PushStatus,
  };
}

/**
 * Pure builder for an initialize event row — emitted (mcp.ts scheduleInitializeEvent)
 * for the HTTP request that carried the `initialize` REQUEST, after the SDK handled it.
 * client_name / client_version come from that request's params.clientInfo (read back
 * via server.getClientVersion() on the SAME stateless Server instance); a missing name
 * falls back to the UA table, so client_name is never null.
 * protocol_version is unavailable via the SDK public API in stateless mode → null.
 */
export function buildInitializeEvent(params: {
  request_id: string;
  token_hash: string | null;
  plan: string | null;
  client_name: string | null;
  client_version: string | null;
  protocol_version: string | null;
  server_version: string | null;
  region: string | null;
  auth_method?: AuthMethod | null;
  user_agent?: string | null;
  hq_identity?: string | null;
  key_version?: string | null;
}): McpEventRow {
  return {
    event_type: "initialize",
    request_id: params.request_id,
    token_hash: params.token_hash,
    plan: params.plan,
    client_name: resolveClientName(params.client_name, params.user_agent ?? null),
    client_version: sanitizeUserAgent(params.client_version, CLIENT_VERSION_MAX_CHARS),
    protocol_version: params.protocol_version,
    tool: null,
    arg_keys: null,
    target_domain: null,
    outcome: null,
    latency_ms: null,
    charged: null,
    over_cap_allowed: null,
    quota_remaining: null,
    server_version: params.server_version,
    region: params.region,
    channel: "mcp",
    account_uid: null,
    product: null,
    // oninitialized only fires after a successfully-negotiated handshake — there
    // is no failure path into this builder, so this is a literal, not a lookup.
    status_bucket: "success" satisfies StatusBucket,
    error_code: null,
    failure_class: null,
    retryable: null,
    rejection_stage: null,
    is_hosted_limitation: false,
    operation: null,
    user_agent: sanitizeUserAgent(params.user_agent ?? null),
    auth_method: params.auth_method ?? null,
    hq_identity: params.hq_identity ?? null,
    key_version: params.key_version ?? null,
    gateway_ceiling_hit: false,
    pushed_at: null,
    push_status: "pending" satisfies PushStatus,
  };
}

const TELEMETRY_TIMEOUT_MS = 3_000;

/**
 * Durable-outbox Supabase INSERT — the CAPTURE half of the two-phase
 * capture/delivery split (mcp.ts's scheduleToolEvent/emitGuardRejection AWAIT
 * this directly, before the customer response returns; see those call sites'
 * doc comments). Bounded by TELEMETRY_TIMEOUT_MS so a stalled Supabase endpoint
 * can add AT MOST ~3s to a tool call's latency, never hang it.
 * - No-ops silently when telemetry is disabled (env vars absent).
 * - All errors are swallowed (logged as warn at most) — this function NEVER
 *   throws, so awaiting it can never fail the caller's tool response.
 * - `Prefer: resolution=ignore-duplicates` makes the INSERT an ON CONFLICT DO
 *   NOTHING against mcp_events' UNIQUE(request_id, event_type) constraint
 *   (hosted-server/migrations/2026-07-23-mcp-events-log-schema.sql §3.2) — a
 *   platform-level retry of this same invocation (e.g. Vercel re-running a
 *   function after a transient failure) re-POSTs the identical row instead of
 *   erroring on the duplicate key, so a retried capture is idempotent rather
 *   than a 409/23505 that would itself need handling.
 */
export async function emitEvent(row: McpEventRow): Promise<void> {
  if (!telemetryEnabled()) return;
  const url = process.env.TELEMETRY_SUPABASE_URL!;
  const key = process.env.TELEMETRY_SUPABASE_KEY!;
  try {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), TELEMETRY_TIMEOUT_MS);
    try {
      const res = await fetch(`${url}/rest/v1/mcp_events`, {
        method: "POST",
        headers: {
          "apikey": key,
          "Authorization": `Bearer ${key}`,
          "Content-Type": "application/json",
          "Prefer": "return=minimal,resolution=ignore-duplicates",
        },
        body: JSON.stringify(row),
        signal: controller.signal,
      });
      // Surface non-2xx so ops can see persistent insert failures in Vercel logs.
      // Status only — never the body (could echo row data); never throw (fail-open).
      if (!res.ok) console.warn("telemetry insert failed", res.status);
    } finally {
      clearTimeout(tid);
    }
  } catch (err) {
    // Deliberately swallowed — telemetry must never surface as a customer error.
    // Warn-only so ops can see persistent failures in Vercel logs without alarming.
    console.warn("[telemetry] emit failed:", err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120));
  }
}
