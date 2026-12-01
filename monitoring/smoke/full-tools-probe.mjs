#!/usr/bin/env node
/**
 * monitoring/smoke/full-tools-probe.mjs
 *
 * Layer D of the synthetic monitor for the live Novada hosted MCP
 * (https://mcp.novada.com) — see monitoring/README.md. Unlike Layer B
 * (all-tools-smoke.mjs, cheap/free calls every 6h), this is the DAILY "test
 * every hosted tool for real" probe: one representative, safe, read-only (or
 * dry-run) call per tool, including every billable per-platform scraper.
 * Dependency-free Node >=20 script; run directly with `node`.
 *
 * A companion OFFLINE self-test lives at
 * monitoring/smoke/full-tools-probe.selftest.mjs — it imports this module's
 * exported pipeline (runAllProbes/classifyFailure/etc.), injects a stub
 * callTool/listTools (no network, no key needed), and asserts every canned
 * scenario classifies correctly. Run it after any change to this file:
 *   node monitoring/smoke/full-tools-probe.selftest.mjs
 *
 * Usage:
 *   NOVADA_TEST_KEY=<key> node monitoring/smoke/full-tools-probe.mjs
 *
 * Env vars:
 *   NOVADA_TEST_KEY  (required) test API key — NEVER hardcode, env only.
 *   MCP_URL          (optional) override the endpoint (see lib/mcp-client.mjs).
 *   SMOKE_SLOW_MS    (optional) threshold in ms above which a passing call is
 *                    classified "SLOW" instead of "PASS". Default 20000.
 *   SMOKE_DELAY_MS   (optional) delay between sequential probe calls, to stay
 *                    friendly to the rate limiter. Default 300.
 *   MONITOR_QUIET    (optional) "1" to suppress the per-tool table AND the
 *                    detailed `SUMMARY: {...}` line from stdout, printing only
 *                    a single non-revealing completion line instead (no tool
 *                    names, domains, backend names, or severity breakdown).
 *                    The full detail is UNAFFECTED in the JSON report file —
 *                    this only changes what a human/CI-log reader sees. This
 *                    repo's GitHub Actions logs are PUBLIC (world-readable),
 *                    so the CI workflow sets this to "1"; local/manual runs
 *                    leave it unset and get the full human-readable output.
 *
 * What it does:
 *   1. `tools/list` (live) -> single source of truth for the tool inventory.
 *      NEVER hardcodes the "does every tool exist" check against a fixed
 *      count — only cross-checks that every name in the embedded PROBES list
 *      below is present. A PROBE tool absent from the live list is a genuine
 *      regression on OUR surface (domain ①), not a backend problem, and is
 *      marked MISSING.
 *   2. STARTUP PREFLIGHT: before any network call, every PROBES entry is run
 *      through the same write-guard (assertExecutable) that will gate it at
 *      call time. A PROBES misconfiguration fails loudly at t=0, never after
 *      N live calls already happened (see preflightAssertAllProbesExecutable
 *      and the CRITICAL fix note on assertExecutable below).
 *   3. Executes ONE representative SAFE call per PROBE tool, sequentially,
 *      with `SMOKE_DELAY_MS` between calls (default 300ms). Any single
 *      network-level failure (httpStatus 0 — timeout OR a DNS/reset blip on
 *      the CI runner) gets ONE retry with a short backoff before being
 *      classified (see callToolWithNetworkRetry) — a transient runner hiccup
 *      must not misclassify as an ours-domain regression.
 *   4. `novada_proxy_account_create` is called WITHOUT `approval_token` — this
 *      returns a confirmation preview (no write, no backend hit) and counts as
 *      a PASS; `novada_static_ip_mgmt` is called with `action:"list"` only.
 *      assertExecutable is ARGS-aware via WRITE_GUARD_CARVE_OUTS (per-tool key
 *      allowlists, fail closed) and blocks every other
 *      NEVER_EXECUTE_TOOL_NAMES member unconditionally by name. Every
 *      dispatch is wrapped in a try/catch so a write-guard throw classifies
 *      just THAT probe as an ours-domain error row instead of crashing the
 *      whole run (this exact ordering bug — guard-by-name-only, thrown
 *      outside any try/catch — previously FATAL-exited the run at probe #14
 *      and dropped all 16 scrapers; fixed 2026-07-24).
 *   5. Processing→poll-AND-RESUME disambiguation (TOW2-257 Phase 4): a
 *      scraper response whose text shows `status: processing` and
 *      `records: 0` means the platform is just slow, not broken (see
 *      npm-package/src/tools/scrape.ts's `pending` outcome). This script
 *      extracts the `task_id="..."` and RESUMES up to
 *      PROCESSING_POLL_MAX_ATTEMPTS times (default 4, ~10s apart between
 *      attempts) via the generic
 *      `novada_scrape({ platform, operation: <catalog id>, task_id, format,
 *      limit })` (format/limit carried from the original call — without
 *      format:"json" a finished task renders as markdown and fails the
 *      substance gate) — free, no re-charge. An upstream throttle of the
 *      accepted task (HTTP 200 `Error [RATE_LIMITED]` + task_id, see
 *      THROTTLE_WAIT_CAP_MS) enters the same loop after waiting
 *      retry_after_ms (cap 30 s); throttled polls wait up to 30 s instead of
 *      ~10 s, so the added sleep is up to ~120 s on that path. Throttled on
 *      EVERY attempt -> ③ via classifyFailure (P2, known-flaky P3); seen
 *      processing at least once -> ASYNC like any slow task. On any attempt: `records >= 1` → SLOW (works,
 *      just needed N poll(s)); a poll that resolves to a genuine Failed
 *      outcome (isError, e.g. a Novada-side task error code) → domain
 *      ③-backend FAIL immediately, no further attempts. STILL `status:
 *      processing` after every attempt is exhausted → status `"ASYNC"`
 *      (domain "-", severity none) — this is NORMAL async behavior for a
 *      slow-but-healthy platform, NOT a failure and NOT a ③-backend finding
 *      (this is what kills the recurring false daily red on
 *      amazon/x/tiktok/perplexity: previously ANY still-processing task
 *      after just ONE poll was misclassified as a ③-backend FAIL). ASYNC
 *      rows never count toward `oursCount`/`backendCount`/the exit code,
 *      exactly like PASS/SLOW — see buildSummary and main()'s `oursP0P1`
 *      computation. UNLESS no task_id could be extracted at all, in which
 *      case this is OUR extraction/format assumption breaking, not a
 *      backend problem, so it classifies ①-mcp-code and skips polling
 *      entirely (fixed 2026-07-24 — previously silently misrouted to ③).
 *   6. Classifies every result into a fault DOMAIN (①-mcp-code / ②-gateway /
 *      ③-backend / "-" pass) and a SEVERITY (P0/P1/P2/P3/none) — see the
 *      classifyFailure() doc comment below for the exact rubric, and
 *      monitoring/README.md for the human-readable table. A genuine
 *      INVALID_API_KEY auth error (the test key itself misconfigured/
 *      unprovisioned for scraper products) classifies ②-gateway/config, not
 *      ①-mcp-code — it is not a logic bug in this repo (fixed 2026-07-24).
 *   7. Prints an aligned human table + a SUMMARY line, and writes a dated JSON
 *      report to monitoring/reports/full-<UTC timestamp>.json (gitignored,
 *      artifact-only — see the repo root .gitignore's `reports/` rule). The
 *      summary carries both `maxSeverity` (across all domains) and
 *      `maxOursSeverity` (①/② rows only) so a backend-only event never reads
 *      as "we got paged" — render-report.py's 汇总 sheet headlines the latter.
 *      `summary.byStatus` is keyed by whatever `status` string each row got
 *      (PASS/SLOW/FAIL/MISSING/ASYNC) — no separate wiring needed per status,
 *      it falls out of buildSummary's generic reduce.
 *   8. Exit code: non-zero (1) ONLY when the run found an OURS-domain (①/②)
 *      finding at severity P0 or P1, OR a PROBE tool went MISSING from the
 *      live tool list. Backend-only (③) findings — including a full-blown
 *      "≥4 backend platforms down at once" systemic event — always exit 0:
 *      they are reported for visibility, never used to page us, because we
 *      don't own the Novada Scraper API backend. ASYNC findings (a scraper
 *      task still processing after every resume attempt) are, likewise,
 *      never a failure and never affect the exit code — domain "-" puts
 *      them outside both `oursP0P1` and `backendCount` by construction.
 *   9. TEST-KEY CONFIG faults are NOT paged (2026-08-27). An INVALID_API_KEY
 *      or free-gateway-cap rejection means the shared NOVADA_TEST_KEY itself
 *      is unfunded/unprovisioned/over-cap — test-infra state, NOT a product
 *      regression (classifyFailure already labels these "not a code bug").
 *      Such rows are marked `configFault:true` and EXCLUDED from the exit-1
 *      set, the ≥4-ours escalation, and oursCount — so a dead/unfunded test
 *      key can never cry-wolf a red wall (same green-on-noise principle as the
 *      0.9.35 canary work + the reconcile-cron skip-clean). They stay LOUD in
 *      the report via summary.testKeyDegradedCount + summary.monitoringDegraded
 *      (and a non-quiet DEGRADED line) so a silently-dead key that blinds the
 *      monitor is visible, never a misleading green. A real ①-mcp-code bug, a
 *      genuine HTTP-5xx/network ②-gateway fault, or a MISSING tool STILL pages
 *      — configFault is set ONLY on the two test-key signals, never on a real
 *      server/network ②-gateway fault.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { callTool, listTools, MCP_URL, requireTestKey } from "../lib/mcp-client.mjs";
import { NEVER_EXECUTE_TOOL_NAMES, isBackendKnownFlaky, isBackendSignal } from "./tool-probes.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MONITORING_DIR = path.resolve(__dirname, "..");
const REPORTS_DIR = path.join(MONITORING_DIR, "reports");

const SLOW_MS = Number(process.env.SMOKE_SLOW_MS) > 0 ? Number(process.env.SMOKE_SLOW_MS) : 20000;
const CALL_DELAY_MS = Number(process.env.SMOKE_DELAY_MS) >= 0 ? Number(process.env.SMOKE_DELAY_MS) : 300;

// See the MONITOR_QUIET doc comment above. Read once at module load — this
// script is always a fresh `node` invocation, never long-running, so a
// module-level constant is equivalent to reading it inside main() but keeps
// every quiet-mode check below terse.
const QUIET = process.env.MONITOR_QUIET === "1";

// Short backoff before the ONE retry on a network-level failure (httpStatus
// === 0). Lives here, not in lib/mcp-client.mjs, so only this daily probe is
// affected — Layer B's all-tools-smoke.mjs is untouched. Overridable via
// runProbe/runAllProbes' deps so the offline self-test can use a tiny value.
const NETWORK_RETRY_BACKOFF_MS = 1000;

// TOW2-257 Phase 4: poll-and-resume budget for the processing→ASYNC
// disambiguation. A scraper task still `status: processing` after the
// initial submit call is normal async behavior for a slow-but-healthy
// platform (amazon/x/tiktok/perplexity et al chronically need more than one
// poll) — not a failure. Resume up to PROCESSING_POLL_MAX_ATTEMPTS times,
// sleeping PROCESSING_POLL_INTERVAL_MS between attempts (never before the
// first — the initial submit call already spent time getting to
// "processing"). This bounds this script's OWN added sleep budget to
// (PROCESSING_POLL_MAX_ATTEMPTS - 1) * PROCESSING_POLL_INTERVAL_MS ≈ 30s on
// the processing path — up to ≈120s on the upstream-throttle path (an initial
// wait plus up to 30s before each resume; see THROTTLE_WAIT_CAP_MS) — plus
// each resume call's own round-trip (bounded total ≈40-50s in the common
// processing case) — the number of network round-trips is capped at N
// regardless of how long any single one takes. Both overridable via
// runProbe/runAllProbes' deps so the offline self-test can shrink these to
// ~0 and run in milliseconds instead of tens of seconds.
const PROCESSING_POLL_MAX_ATTEMPTS = 4;
const PROCESSING_POLL_INTERVAL_MS = 10000;
// 2026-11-26: upstream throttling. When the Novada API throttles the MCP's
// task-status poll, the tool returns HTTP 200 + isError `Error [RATE_LIMITED]`
// carrying the already-accepted task_id and `retry_after_ms`. That is the
// upstream asking us to wait and resume — not a failure of our code. Wait at
// most this long before each resume while throttled.
//
// DISCRIMINATOR (review H1, 2026-11-26): HTTP 200 + `[RATE_LIMITED]` is NOT
// enough — the hosted catch-all runs classifyError() on every unstructured
// error, and its substring rule (msg includes "429", or "rate" and "limit")
// rewrites OUR OWN crashes (e.g. "reading 'rateLimit'", "limit must be <= 100")
// into the same `Error [RATE_LIMITED]` text at HTTP 200. Only a scraper error
// that STARTS with `Error [RATE_LIMITED]:` AND carries the accepted
// `task_id="…"` (classifyScraperHttpError's resume note) is an upstream
// throttle of a task we already submitted. Everything else falls through to
// the normal rules (which fail closed to ours). Our gateway limiter answers
// HTTP 429 and is unaffected.
const THROTTLE_WAIT_CAP_MS = 30000;
const UPSTREAM_THROTTLE_RE = /^Error \[RATE_LIMITED\]:/m;

// Core tools whose failure alone can legitimately be called "endpoint-wide"
// (P0), per the brief's severity rubric — everything else that fails on our
// surface (①/②) is a single-tool P1 unless the "many tools affected"
// escalation below fires.
const CORE_TOOL_NAMES = new Set([
  "novada_search",
  "novada_extract",
  "novada_scrape",
  "novada_setup",
  "novada_discover",
  "novada_account",
]);

// Any single run where >= this many OURS-domain (①/②) tools fail at once, or
// this many DISTINCT backend platforms fail at once, is treated as a shared
// root cause rather than N independent coincidences — see classifyFailure's
// doc comment and applySeverityEscalations. This threshold is an explicit
// judgment call (not sourced from the brief, which only says "many"/
// "systemic"); documented here so a future reader can tune it deliberately.
const MANY_TOOLS_THRESHOLD = 4;

// ─── PROBES: one representative, safe, read-only (or dry-run) call per tool ─
// `platform`/`operation`/`catalogOpId` are report-only metadata (report
// columns 平台/目标, operation, 后端scraper_id) — "-" where the concept doesn't
// apply (meta/content/browser/proxy tools have no platform or scraper-catalog
// operation). `isScraper` gates the processing→poll disambiguation and the
// "known-flaky backend platform" classification; `resumePlatform` is the
// domain passed to the generic `novada_scrape` dispatcher when polling a
// slow task by task_id (per-platform tools don't take a `platform` arg, so
// polling always goes through the generic dispatcher, never the originating
// per-platform tool — see scrape.ts's resume path, which only cares about
// platform/operation/task_id).
//
// Every semantic operation key → catalog scraper_id pair below was resolved
// by reading the corresponding npm-package/src/tools/scrape_<platform>.ts's
// own `*_OPERATIONS` map (single source of truth) — never guessed:
//   google  : web_search              -> google_search
//   bing    : web_search              -> bing_search
//   duckduckgo: web_search            -> duckduckgo
//   yandex  : web_search              -> yandex
//   amazon  : products_by_keywords    -> amazon_product_keywords
//   walmart : product_by_keyword      -> walmart_product_keywords
//   x       : profile_by_username     -> twitter_profile_username
//   tiktok  : profile_by_url          -> tiktok_profiles_url
//   instagram: profile_by_username    -> ins_profiles_username
//   facebook: profile_by_url          -> facebook_profile_profiles-url
//   youtube : video_by_id             -> youtube_product-videoid
//   linkedin: company_by_url          -> linkedin_company_information_url
//   github  : repository_by_url       -> github_repository_repo-url
//   perplexity: answer_by_search_term -> perplexity_answer_searchterm
const PROBES = Object.freeze([
  // ── meta / content / proxy / static-ip (free or cheap, read-only / dry-run) ──
  { name: "novada_setup", platform: "-", operation: "-", catalogOpId: "-", args: {}, timeoutMs: 30000, isScraper: false },
  { name: "novada_discover", platform: "-", operation: "-", catalogOpId: "-", args: {}, timeoutMs: 30000, isScraper: false },
  { name: "novada_account", platform: "-", operation: "-", catalogOpId: "-", args: { section: "balance" }, timeoutMs: 30000, isScraper: false },
  { name: "novada_search", platform: "-", operation: "-", catalogOpId: "-", args: { query: "anthropic", num: 1 }, timeoutMs: 45000, isScraper: false },
  { name: "novada_extract", platform: "https://example.com", operation: "-", catalogOpId: "-", args: { url: "https://example.com" }, timeoutMs: 45000, isScraper: false },
  { name: "novada_crawl", platform: "https://example.com", operation: "-", catalogOpId: "-", args: { url: "https://example.com", max_pages: 1 }, timeoutMs: 60000, isScraper: false },
  { name: "novada_map", platform: "https://example.com", operation: "-", catalogOpId: "-", args: { url: "https://example.com", limit: 5 }, timeoutMs: 45000, isScraper: false },
  { name: "novada_monitor", platform: "https://example.com", operation: "-", catalogOpId: "-", args: { url: "https://example.com" }, timeoutMs: 45000, isScraper: false },
  { name: "novada_ai_monitor", platform: "novada", operation: "-", catalogOpId: "-", args: { brand: "novada" }, timeoutMs: 60000, isScraper: false },
  { name: "novada_research", platform: "-", operation: "-", catalogOpId: "-", args: { query: "what is anthropic", depth: "quick" }, timeoutMs: 150000, isScraper: false },
  // novada_browser removed 2026-11-25: not served on hosted (mcp.ts HOSTED_HIDDEN,
  // 2026-10 connector review — see config/surfaces.json). novada_scrape_shein
  // removed likewise (tool deleted 2026-10-13, zero working ops).
  { name: "novada_proxy", platform: "-", operation: "-", catalogOpId: "-", args: {}, timeoutMs: 30000, isScraper: false },
  { name: "novada_proxy_account_list", platform: "-", operation: "-", catalogOpId: "-", args: { product: "1" }, timeoutMs: 30000, isScraper: false },
  // NO `approval_token` — this MUST stay a preview call. See
  // WRITE_GUARD_CARVE_OUTS below: only the creation fields are allowed;
  // approval_token (the real write trigger) and confirm are hard-blocked.
  { name: "novada_proxy_account_create", platform: "-", operation: "-", catalogOpId: "-", args: { product: "1", account: "probe_ro", password: "placeholder1234" }, timeoutMs: 30000, isScraper: false },
  // READ-ONLY `action:"list"` ONLY — see WRITE_GUARD_CARVE_OUTS: every other
  // action (open/renew = billable writes, reveal_credentials, export) and any
  // approval_token is hard-refused by assertExecutable.
  { name: "novada_static_ip_mgmt", platform: "-", operation: "list", catalogOpId: "-", args: { action: "list", limit: 1 }, timeoutMs: 30000, isScraper: false },

  // ── generic scrape dispatch (takes the CATALOG scraper id directly) ──────
  // V3-N1/C-2 fix (2026-09-03): every isScraper:true probe below now
  // explicitly requests `format: "json"` — see the SUBSTANCE_TABLE doc
  // comment further down for why (records>=1 alone is not enough to call a
  // scraper response a PASS; the substance gate needs to parse real
  // unflattened fields out of the response, not grep a markdown table).
  {
    name: "novada_scrape",
    platform: "google.com",
    operation: "google_search",
    catalogOpId: "google_search",
    args: { platform: "google.com", operation: "google_search", params: { q: "anthropic", num: 1 }, limit: 1, format: "json" },
    timeoutMs: 60000,
    isScraper: true,
    resumePlatform: "google.com",
  },

  // ── per-platform scrapers (semantic operation keys, resolved from source) ─
  { name: "novada_scrape_google", platform: "google.com", operation: "web_search", catalogOpId: "google_search", args: { operation: "web_search", params: { q: "anthropic claude", num: 1 }, limit: 1, format: "json" }, timeoutMs: 60000, isScraper: true, resumePlatform: "google.com" },
  { name: "novada_scrape_bing", platform: "bing.com", operation: "web_search", catalogOpId: "bing_search", args: { operation: "web_search", params: { q: "anthropic claude" }, limit: 1, format: "json" }, timeoutMs: 60000, isScraper: true, resumePlatform: "bing.com" },
  { name: "novada_scrape_duckduckgo", platform: "duckduckgo.com", operation: "web_search", catalogOpId: "duckduckgo", args: { operation: "web_search", params: { q: "anthropic claude" }, limit: 1, format: "json" }, timeoutMs: 60000, isScraper: true, resumePlatform: "duckduckgo.com" },
  { name: "novada_scrape_yandex", platform: "yandex.com", operation: "web_search", catalogOpId: "yandex", args: { operation: "web_search", params: { q: "anthropic", yandex_domain: "yandex.ru" }, limit: 1, format: "json" }, timeoutMs: 60000, isScraper: true, resumePlatform: "yandex.com" },
  { name: "novada_scrape_amazon", platform: "amazon.com", operation: "products_by_keywords", catalogOpId: "amazon_product_keywords", args: { operation: "products_by_keywords", params: { keyword: "wireless earbuds" }, limit: 1, format: "json" }, timeoutMs: 60000, isScraper: true, resumePlatform: "amazon.com" },
  { name: "novada_scrape_walmart", platform: "walmart.com", operation: "product_by_keyword", catalogOpId: "walmart_product_keywords", args: { operation: "product_by_keyword", params: { domain: "https://www.walmart.com/", keyword: "shoes" }, limit: 1, format: "json" }, timeoutMs: 60000, isScraper: true, resumePlatform: "walmart.com" },
  { name: "novada_scrape_x", platform: "x.com", operation: "profile_by_username", catalogOpId: "twitter_profile_username", args: { operation: "profile_by_username", params: { user_name: "BillGates" }, format: "json" }, timeoutMs: 60000, isScraper: true, resumePlatform: "x.com" },
  { name: "novada_scrape_tiktok", platform: "tiktok.com", operation: "profile_by_url", catalogOpId: "tiktok_profiles_url", args: { operation: "profile_by_url", params: { url: "https://www.tiktok.com/@tiktok" }, format: "json" }, timeoutMs: 60000, isScraper: true, resumePlatform: "tiktok.com" },
  { name: "novada_scrape_instagram", platform: "instagram.com", operation: "profile_by_username", catalogOpId: "ins_profiles_username", args: { operation: "profile_by_username", params: { username: "instagram" }, format: "json" }, timeoutMs: 60000, isScraper: true, resumePlatform: "instagram.com" },
  { name: "novada_scrape_facebook", platform: "facebook.com", operation: "profile_by_url", catalogOpId: "facebook_profile_profiles-url", args: { operation: "profile_by_url", params: { url: "https://www.facebook.com/facebook" }, format: "json" }, timeoutMs: 60000, isScraper: true, resumePlatform: "facebook.com" },
  { name: "novada_scrape_youtube", platform: "youtube.com", operation: "video_by_id", catalogOpId: "youtube_product-videoid", args: { operation: "video_by_id", params: { video_id: "LCAY3PGHZyw" }, format: "json" }, timeoutMs: 60000, isScraper: true, resumePlatform: "youtube.com" },
  { name: "novada_scrape_linkedin", platform: "linkedin.com", operation: "company_by_url", catalogOpId: "linkedin_company_information_url", args: { operation: "company_by_url", params: { url: "https://www.linkedin.com/company/microsoft" }, format: "json" }, timeoutMs: 60000, isScraper: true, resumePlatform: "linkedin.com" },
  { name: "novada_scrape_github", platform: "github.com", operation: "repository_by_url", catalogOpId: "github_repository_repo-url", args: { operation: "repository_by_url", params: { url: "https://github.com/gin-gonic/gin" }, format: "json" }, timeoutMs: 60000, isScraper: true, resumePlatform: "github.com" },
  { name: "novada_scrape_perplexity", platform: "perplexity.ai", operation: "answer_by_search_term", catalogOpId: "perplexity_answer_searchterm", args: { operation: "answer_by_search_term", params: { search_terms: "today's weather" }, format: "json" }, timeoutMs: 60000, isScraper: true, resumePlatform: "perplexity.ai" },
]);

// ─── V3-N1 / C-2 FIX (2026-09-03): scraper "substance" gate ─────────────────
// FINDING (novada-test-engineering ledger 2026-09-02-full-evaluation,
// findings/V3-verification-CX.md §C-2 + §V3-N1): this script's PASS
// criterion for a scraper probe was `records >= 1` ONLY (see the plain
// `if (res.ok) { status: ...PASS... }` branch in runProbe, and the poll
// loop's `pollRecords >= 1` branch). duckduckgo's `web_search` operation can
// return a "bare SERP envelope" on a broken/schema-mismatched upstream
// response — no `organic_results` array anywhere in the payload, so
// scrape.ts's own extractRecords() (RECORD_ARRAY_KEYS fallback,
// npm-package/src/tools/scrape.ts:875-892, imported/tested read-only for
// this fix, never edited — this repo's REDLINE forbids touching product
// code) wraps the WHOLE envelope object as a single synthetic "record"
// ({search_metadata, spider_parameter, search_information, related_searches,
// get_news, cache_status, code} — no title/link anywhere, confirmed against
// scrape.ts:390 and :875-892). That single synthetic record makes
// `records: 1` true, so the OLD predicate scored PASS on 3/3 live samples
// with ZERO usable organic results (evidence/C-live-transcripts.md's two
// manual DDG calls + the V3 auditor's independent 3rd sample). The monitor
// was blind to this for weeks — "PASS records:1" days were very likely the
// same empty envelope every time.
//
// FIX: PASS now requires records >= 1 AND, for every scraper-family probe,
// that the FIRST returned record carries at least one non-empty field from
// this operation's required SUBSTANCE_TABLE entry — the SAME generic
// title/price/username/link vocabulary scrape.ts's own KEY_COLUMN_PRIORITY
// uses (npm-package/src/tools/scrape.ts:916-922) to decide what a "real"
// record looks like, so this is grounded in the product's own conventions,
// not a guess. A genuine `records: 0` graceful-empty response is UNCHANGED
// by this gate — it never reaches the substance check.
//
// CLASS-NOT-INSTANCE: SUBSTANCE_TABLE has one row per `catalogOpId` this
// script's own PROBES list exercises above — 15 distinct catalog operations
// across all 16 scraper probes (the generic `novada_scrape` probe shares
// google_search's row with `novada_scrape_google`) — covering the SERP,
// product, profile, video, repository, and answer families, not just
// duckduckgo. See full-tools-probe.selftest.mjs's coverage assertion, which
// fails if a future isScraper:true PROBES entry's catalogOpId has no row
// here.
//
// A records>=1 response that FAILS its substance check classifies
// ③-backend/P2 (an upstream schema/data-quality incident, visible in every
// report and every exit-0 "backend-only" summary line) — it is NEVER
// silenced and NEVER added to BACKEND_KNOWN_FLAKY_PLATFORMS
// (monitoring/smoke/tool-probes.mjs). Adding duckduckgo to that list would
// BE the "allowlist that hides DDG" this fix exists to prevent — known-flaky
// rows are P3 and never escalate; a substance failure must stay a normal,
// always-visible P2 like any other backend incident.
//
// Every isScraper:true PROBES entry above now explicitly requests
// `format: "json"` so the substance check can parse real, unflattened
// upstream fields out of the ```json ... ``` fence (scrape.ts's json
// branch, :1687-1706, emits `JSON.stringify(cleanRecords, ...)` — the RAW
// per-record objects, already through normalizeProductRecord's price/
// availability reconciliation) instead of grep-matching a markdown table's
// flattened dot-path columns. That distinction matters: duckduckgo's own
// bare envelope has a `get_news` array whose items carry a REAL `title` key
// (news headlines) — if this fix loosely substring-matched "title" against
// a flattened markdown column list, `get_news.0.title` would false-positive
// as organic-search substance. Requiring an EXACT top-level JSON key on the
// FIRST record (not a nested/prefixed dot-path) avoids that trap entirely.

/** Generic field-name synonym groups — mirrors scrape.ts's own
 *  KEY_COLUMN_PRIORITY (npm-package/src/tools/scrape.ts:916-922), this
 *  codebase's own "what does a real record look like" vocabulary. Kept as a
 *  local copy (monitoring/** is dependency-free and runs standalone against
 *  the LIVE hosted endpoint — it cannot import from npm-package/src) but
 *  intentionally reuses the SAME field names so this monitor's idea of
 *  "substance" never silently drifts from the product's own. */
const TITLE_FIELDS = ["title", "name", "product_name", "headline", "display_name", "video_title"];
const LINK_FIELDS = ["link", "url", "redirection_link", "permalink", "href", "product_url"];
const PRICE_FIELDS = ["price", "final_price", "current_price", "initial_price"];
const USERNAME_FIELDS = ["username", "user_name", "handle", "screen_name", "profile_name", "nickname"];
const ANSWER_FIELDS = ["answer", "response", "content", "text", "answer_text"];

/**
 * Host-anchored field group (2026-12-01): satisfied only when one of `fields`
 * on the first record is an http(s) URL whose hostname IS `host` or a
 * subdomain of it. This answers "is this a real record FOR THIS PLATFORM"
 * structurally, for record shapes that carry no title/name field at all
 * (github repository_by_url returns per-file rows: url/user_name/num_stared/
 * num_fork/... — no full_name). A bare envelope (error/error_code/input
 * only) has no top-level link field and an off-platform URL is on the wrong
 * host, so both still FAIL. Declared per row in SUBSTANCE_TABLE — no
 * per-platform branch in checkScraperSubstance().
 *
 * @param {string[]} fields
 * @param {string} host lower-case registrable host, e.g. "github.com"
 */
function onHost(fields, host) {
  return Object.freeze({ fields: Object.freeze([...fields]), host });
}

/**
 * Per-catalog-operation substance rule: `groups` is a list of field-name
 * groups; PASS requires >=1 non-empty field from EVERY group (AND across
 * groups, OR within a group) on the first parsed record. A group is either
 * a plain field-name array (presence) or an onHost(fields, host) group (the
 * value must be an http(s) URL on that host — see onHost()). `label` is used
 * in the human-readable failure note / report advice column.
 *
 * Keyed by catalogOpId (not tool name) so the shared generic `novada_scrape`
 * probe and its per-platform sibling (e.g. google_search: novada_scrape AND
 * novada_scrape_google) reuse ONE row — see the fix doc comment above.
 */
const SUBSTANCE_TABLE = Object.freeze({
  // ── SERP family (*_search / web_search): a genuine organic hit has BOTH a
  // title and a link — the exact two fields duckduckgo's bare envelope has
  // NEITHER of (see the fix doc comment above). ──────────────────────────
  google_search: { label: "organic search result", groups: [TITLE_FIELDS, LINK_FIELDS] },
  bing_search: { label: "organic search result", groups: [TITLE_FIELDS, LINK_FIELDS] },
  duckduckgo: { label: "organic search result", groups: [TITLE_FIELDS, LINK_FIELDS] },
  yandex: { label: "organic search result", groups: [TITLE_FIELDS, LINK_FIELDS] },

  // ── product family: title OR price (either is real signal — some catalog
  // ops legitimately omit one; see npm-package/src/tools/scrape.ts's own
  // normalizeProductRecord, which reconciles price onto a flat top-level
  // field before this script ever sees the record). ──────────────────────
  amazon_product_keywords: { label: "product listing", groups: [[...TITLE_FIELDS, ...PRICE_FIELDS]] },
  walmart_product_keywords: { label: "product listing", groups: [[...TITLE_FIELDS, ...PRICE_FIELDS]] },

  // ── profile family: a real profile always carries a username/handle. ───
  twitter_profile_username: { label: "profile", groups: [USERNAME_FIELDS] },
  tiktok_profiles_url: { label: "profile", groups: [USERNAME_FIELDS] },
  ins_profiles_username: { label: "profile", groups: [USERNAME_FIELDS] },
  // Facebook pages/company profiles commonly key off `name` rather than a
  // handle-style username — accept either.
  "facebook_profile_profiles-url": { label: "profile", groups: [[...USERNAME_FIELDS, ...TITLE_FIELDS]] },
  linkedin_company_information_url: { label: "company profile", groups: [TITLE_FIELDS] },

  // ── single-item lookups ─────────────────────────────────────────────────
  "youtube_product-videoid": { label: "video", groups: [TITLE_FIELDS] },
  // 2026-12-01: was [full_name|name|repo_name|repository] — never present in
  // the live repository_by_url shape (per-file rows keyed url/user_name/
  // num_stared/...), so every healthy run scored a false ③ FAIL. Now: a link
  // field on github.com (see onHost()) AND a non-empty user_name — the same
  // AND-of-two-groups pattern as the SERP rows (title AND link), so a record
  // that only echoes the probe's github.com input URL still FAILs. Live
  // 12-01 values: url on github.com 20/20, user_name "gin-gonic" 20/20.
  "github_repository_repo-url": { label: "repository", groups: [onHost(LINK_FIELDS, "github.com"), USERNAME_FIELDS] },
  perplexity_answer_searchterm: { label: "answer", groups: [ANSWER_FIELDS] },
});

/** True when `v` is a real, non-empty substance value (not undefined/null/""/"null"). */
function nonEmptySubstanceValue(v) {
  if (v === undefined || v === null) return false;
  if (typeof v === "string") return v.trim() !== "" && v.trim().toLowerCase() !== "null";
  if (Array.isArray(v)) return v.length > 0;
  return true; // numbers (including 0), booleans, objects — presence is the signal
}

/** True when `v` is an http(s) URL string whose hostname is `host` or a subdomain of it. */
function isUrlOnHost(v, host) {
  if (typeof v !== "string") return false;
  let u;
  try {
    u = new URL(v.trim());
  } catch {
    return false;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  const h = u.hostname.toLowerCase();
  return h === host || h.endsWith(`.${host}`);
}

/** True when `record` satisfies one SUBSTANCE_TABLE group (presence array, or onHost group). */
function groupSatisfied(group, record) {
  if (Array.isArray(group)) return group.some((f) => nonEmptySubstanceValue(record?.[f]));
  return group.fields.some((f) => isUrlOnHost(record?.[f], group.host));
}

/**
 * Pull the parsed record array out of a `format: "json"` scrape response's
 * ```json ... ``` fence (scrape.ts's json branch — see the fix doc comment
 * above). Returns `null` if no fenced JSON array could be found/parsed —
 * should be UNREACHABLE in production once every scraper PROBES entry
 * requests format:"json" (scrape.ts's json branch always emits valid
 * `JSON.stringify(array)`); this only fires for a non-JSON response text,
 * e.g. an offline test stub predating this fix, or a genuine formatter
 * regression worth investigating on its own.
 *
 * @param {string} text
 * @returns {Record<string, unknown>[] | null}
 */
function extractJsonRecords(text) {
  if (typeof text !== "string") return null;
  const m = text.match(/```json\r?\n([\s\S]*?)\r?\n```/);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Substance check for a scraper-family probe result (V3-N1 / C-2 fix — see
 * the doc comment above). Only meaningful when `records >= 1` — callers must
 * not invoke this for a genuine `records: 0` graceful-empty response.
 *
 * @param {string} catalogOpId
 * @param {string} text
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
function checkScraperSubstance(catalogOpId, text) {
  const rule = SUBSTANCE_TABLE[catalogOpId];
  if (!rule) {
    // Every isScraper:true PROBES entry's catalogOpId MUST have a row (see
    // full-tools-probe.selftest.mjs's coverage assertion). Reaching this
    // means a NEW scraper probe was added without a matching SUBSTANCE_TABLE
    // row — fail loudly (①-mcp-code, our own monitoring config gap) rather
    // than silently skipping the gate for an uncovered operation.
    return { ok: false, reason: `no SUBSTANCE_TABLE row for catalogOpId "${catalogOpId}" — monitoring config gap, add one` };
  }
  const records = extractJsonRecords(text);
  if (!records || records.length === 0) {
    // Unreachable in production (see extractJsonRecords doc comment) — but
    // if it ever fires, do NOT silently pass; the caller already confirmed
    // the header claimed records>=1.
    return {
      ok: false,
      reason: "records header claimed >=1 but no parsable JSON record array found in the response (format:json fence missing/invalid)",
    };
  }
  const first = records[0];
  for (const group of rule.groups) {
    if (!groupSatisfied(group, first)) {
      const checked = Array.isArray(group) ? group.join("|") : `${group.fields.join("|")} as an http(s) URL on ${group.host}`;
      return {
        ok: false,
        reason: `records header claimed >=1 but the first record has no non-empty ${rule.label} field (checked: ${checked}) — bare/schema-mismatched upstream envelope, not a real ${rule.label}`,
      };
    }
  }
  return { ok: true };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Sortable-as-string, filesystem-safe timestamp: 2026-07-24T02-17-00-123Z */
function isoForFilename(date) {
  return date.toISOString().replace(/[:.]/g, "-");
}

/**
 * Read-only carve-outs from NEVER_EXECUTE_TOOL_NAMES, keyed by tool name.
 * `allows(args)` must return true ONLY for a verified no-write call shape.
 *   - novada_proxy_account_create: only its creation fields (product/account/
 *     password/status/remark/limit_flow) and NO approval_token => the tool
 *     returns a confirmation_required preview, no API call. Since 2026-09 the
 *     write is authorized by `approval_token` (a server-signed token the
 *     preview itself hands back), NOT by `confirm` (deprecated, ignored) —
 *     both are outside the allowlist, so neither can reach the API.
 *   - novada_static_ip_mgmt: exactly `action:"list"` (+ optional page/limit/
 *     status/region/key_word filters) and NO approval_token — open/renew are
 *     billable writes, reveal_credentials returns real credentials, export is
 *     not needed for a health probe. Unknown keys fail closed.
 */
const PROXY_ACCOUNT_PREVIEW_ALLOWED_KEYS = new Set(["product", "account", "password", "status", "remark", "limit_flow"]);
const STATIC_IP_LIST_ALLOWED_KEYS = new Set(["action", "page", "limit", "status", "region", "key_word"]);
const WRITE_GUARD_CARVE_OUTS = Object.freeze({
  novada_proxy_account_create: Object.freeze({
    why: "preview only: creation fields allowed, approval_token/confirm/unknown keys refused",
    allows: (args) => Object.keys(args).every((k) => PROXY_ACCOUNT_PREVIEW_ALLOWED_KEYS.has(k)),
  }),
  novada_static_ip_mgmt: Object.freeze({
    why: 'action:"list" only, no approval_token, no unknown keys',
    allows: (args) =>
      args.action === "list" && Object.keys(args).every((k) => STATIC_IP_LIST_ALLOWED_KEYS.has(k)),
  }),
});

/**
 * Refuse (hard throw) to execute a write-tool — UNLESS its args match that
 * tool's row in WRITE_GUARD_CARVE_OUTS (e.g. `novada_proxy_account_create`
 * WITHOUT `approval_token`, which returns a `confirmation_required` preview
 * and makes no API call — see proxy_account_create.ts's approval-token gate).
 * Those tool names are deliberately ALSO listed in NEVER_EXECUTE_TOOL_NAMES
 * (correctly — a REAL write call must always be blocked); this
 * function is what reconciles "the tool name is on the never-execute list"
 * with "this specific PROBE call is a safe read-only preview", by
 * inspecting ARGS, not just the name.
 *
 * CRITICAL FIX (code review, 2026-07-24): the previous guard threw for ANY
 * novada_proxy_account_create call by name alone, including the safe
 * dry-run PROBE, and it threw OUTSIDE any try/catch at the call site — so
 * the run FATAL-exited at probe #14 with zero results for the remaining 16
 * scrapers. This is now args-aware, AND every call site wraps it in a
 * try/catch (see runProbe / preflightAssertAllProbesExecutable) so a throw
 * here never crashes more than the one probe that triggered it.
 *
 * 2026-11-25: the carve-outs are a TABLE (WRITE_GUARD_CARVE_OUTS below), one
 * row per never-execute tool that has a verified read-only call shape —
 * extending it is a new row, never a new branch. Each row is an ALLOWLIST
 * predicate over args (fail closed: anything not explicitly allowed throws).
 *
 * @param {string} toolName
 * @param {Record<string, unknown>} [args]
 */
function assertExecutable(toolName, args = {}) {
  const carveOut = WRITE_GUARD_CARVE_OUTS[toolName];
  if (carveOut) {
    if (!carveOut.allows(args ?? {})) {
      throw new Error(`[full-tools-probe] REFUSING to execute "${toolName}" with args outside its read-only carve-out (${carveOut.why}) — this is a hard safety invariant.`);
    }
    return;
  }
  if (NEVER_EXECUTE_TOOL_NAMES.has(toolName)) {
    throw new Error(
      `[full-tools-probe] REFUSING to execute write-tool "${toolName}" — this is a hard safety invariant, not a bug in the probe list.`
    );
  }
}

/**
 * STARTUP PREFLIGHT (CRITICAL fix, code review 2026-07-24): validate every
 * PROBES entry against assertExecutable ONCE, before any network call. A
 * PROBES misconfiguration (e.g. a future edit adds a real write without
 * noticing the guard) must fail loudly at t=0 — never silently mid-run
 * after N live calls already happened. runProbe's own try/catch around
 * assertExecutable is a SEPARATE defense-in-depth layer for the case where
 * this preflight is somehow bypassed; it should be unreachable if this
 * preflight passes, since both call the same pure function on the same
 * static PROBES data.
 */
function preflightAssertAllProbesExecutable() {
  for (const probe of PROBES) {
    try {
      assertExecutable(probe.name, probe.args);
    } catch (err) {
      throw new Error(
        `[full-tools-probe] PREFLIGHT FAILED: probe "${probe.name}" would be refused by the write-guard at runtime ` +
          `(${err.message}). Fix the PROBES entry before running — this must fail at t=0, not after N live calls.`
      );
    }
  }
}

/** Normalize a callTool()/rpcRequest() error shape (string | {message} | JSON-RPC error) to plain text. */
function errorText(res) {
  const err = res?.error;
  if (err == null) return "";
  if (typeof err === "string") return err;
  if (typeof err === "object") {
    if (typeof err.message === "string") return err.message;
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

/** Extract `records: N` from a scrape-family tool's rendered markdown/json header line. */
function extractRecordsCount(text) {
  if (typeof text !== "string") return null;
  const m = text.match(/records:\s*(\d+)/i);
  return m ? Number(m[1]) : null;
}

/** Extract `task_id="..."` from the "still processing" message (scrape.ts's pending outcome). */
function extractTaskId(text) {
  if (typeof text !== "string") return null;
  const m = text.match(/task_id="([^"]+)"/);
  return m ? m[1] : null;
}

/** True when a scrape-family response is the CLEAN "still processing" outcome
 *  (scrape.ts's `pending` branch: `status: processing` + `records: 0`, ok:true,
 *  never isError). Both markers are required — "records: 0" alone can also be
 *  a graceful empty-serp PASS ("status: ok"), which must NOT trigger a poll. */
function isProcessingText(text) {
  if (typeof text !== "string") return false;
  return /status:\s*processing/i.test(text) && /records:\s*0\b/i.test(text);
}

/**
 * Upstream throttle of an ACCEPTED scraper task: HTTP 200 + isError starting
 * `Error [RATE_LIMITED]:` + `task_id="…"` (see THROTTLE_WAIT_CAP_MS). When
 * `expectTaskId` is given, the task_id must match it.
 */
function isUpstreamThrottle(res, expectTaskId = null) {
  if (!res || res.ok || res.httpStatus !== 200) return false;
  const msg = errorText(res);
  if (!UPSTREAM_THROTTLE_RE.test(msg)) return false;
  const tid = extractTaskId(msg);
  if (!tid) return false;
  return expectTaskId == null || tid === expectTaskId;
}

/** `retry_after_ms: N` from a structured error, capped; falls back to the cap. */
function throttleWaitMs(res, capMs) {
  const m = errorText(res).match(/retry_after_ms:\s*(\d+)/);
  const asked = m ? Number(m[1]) : capMs;
  return Math.max(0, Math.min(asked, capMs));
}

/** Wait before the next resume attempt: throttled → the upstream's retry_after (capped), never shorter than the normal poll interval. */
function resumeWaitMs({ lastThrottled, lastThrottleRes, processingPollIntervalMs, throttleWaitCapMs }) {
  if (!lastThrottled) return processingPollIntervalMs;
  return Math.max(processingPollIntervalMs, throttleWaitMs(lastThrottleRes, throttleWaitCapMs));
}

/**
 * Call a tool, retrying ONCE with a short backoff if the result is a
 * network-level failure (httpStatus === 0 — no HTTP response was ever
 * received). This covers BOTH a genuine client-abort timeout AND a
 * transient DNS/connection-reset blip on the CI runner — either way, one
 * retry before classifying is cheap insurance against a false ours-domain
 * page (MEDIUM fix, code review 2026-07-24). Lives HERE, not in
 * lib/mcp-client.mjs, so only this daily probe is affected — Layer B's
 * all-tools-smoke.mjs is untouched.
 *
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @param {{timeoutMs?: number}} opts
 * @param {typeof callTool} callToolFn
 * @param {number} backoffMs
 */
async function callToolWithNetworkRetry(name, args, opts, callToolFn, backoffMs) {
  const attempt = async () => {
    try {
      return await callToolFn(name, args, opts);
    } catch (err) {
      return { ok: false, httpStatus: 0, timeMs: 0, text: null, error: String(err?.message || err) };
    }
  };

  const first = await attempt();
  if (first.httpStatus !== 0) return first;

  await sleep(backoffMs);
  return attempt();
}

// Real backend auth failure — the caller's NOVADA_TEST_KEY itself is bad or
// unprovisioned for the Scraper API, not a bug in our code. NovadaError's
// toAgentString() (npm-package/src/_core/errors.ts) always renders
// `Error [${code}]: ...` — matching the STABLE enum code name is far more
// robust than matching the human-readable message wording, which can change
// independently of the code. See npm-package/src/tools/scrape.ts:1246-1252's
// `makeNovadaError(NovadaErrorCode.INVALID_API_KEY, ...)` call site.
const INVALID_API_KEY_RE = /invalid_api_key/i;

// Test key over the hosted free-gateway cap (2026-07-30 incident): the hosted
// gateway rejects an over-cap key with a markdown error starting "## Free
// Gateway Cap Reached" and an agent_instruction containing
// "free_gateway_cap_reached". On 2026-07-30 the daily probe hit this on
// EVERY tool because classifyFailure() had no pattern for it: 20 core tools
// fail-safed to ①-mcp-code P0 (false "code bug" Linear alerts, TOW2-349),
// while known-flaky platforms (youtube/github/perplexity) swallowed the SAME
// error into ③-backend (also wrong). This is a billing/test-infra state, not
// a code bug and not a backend outage — checked right after INVALID_API_KEY
// and, critically, BEFORE the isFlaky branch so a flaky platform can't
// swallow it.
const FREE_CAP_RE = /free gateway cap reached|free_gateway_cap_reached/i;

// Patterns for errors that are OURS to fix (schema/validation/logic bugs in
// this repo's tool wrappers) — checked BEFORE the generic backend-signal
// pattern, since a validation error can otherwise superficially resemble one
// (e.g. mentions "activation" or a platform name).
//
// MEDIUM FIX (code review 2026-07-24): the bare "invalid or missing"
// alternative was removed — it also matched scrape.ts:1246's genuine backend
// 401 ("Invalid or missing NOVADA_API_KEY..."), mislabeling a real auth
// failure as ①-mcp-code. INVALID_API_KEY_RE above now owns that case
// explicitly, checked with higher priority in classifyFailure.
const OURS_VALIDATION_RE =
  /unknown operation|unknown platform|requires (all|one) of|requires .* in (params|addition)|missing required param|invalid_params|preflight:/i;

// Backend/upstream signal patterns — see the brief's ③-backend rubric:
// 维护中/520/API_DOWN/"Scraper API error (HTTP undefined)"/activation, or any
// generic "under maintenance"/"temporarily" retryable-envelope wording emitted
// by npm-package/src/_core/errors.js's makeNovadaError(API_DOWN, ...) call sites.
const BACKEND_SIGNAL_RE =
  /维护中|upstream|\b520\b|api_down|api down|\bactivation\b|scraper api error \(http undefined\)|scraper task failed|under maintenance|temporarily unavailable|task failed on the server side/i;

/**
 * Classify a FAILING probe result into {domain, severity, note}.
 *
 * Priority order (first match wins) — reordered 2026-07-24 per code review:
 *   1. INVALID_API_KEY signal -> ②-gateway/config (P0/P1). Checked FIRST and
 *      unconditionally: a broken test key would surface identically on every
 *      scraper platform regardless of that platform's flakiness, and it is
 *      unambiguously OUR test-infra to fix (rotate/provision the key), never
 *      the platform's fault.
 *   2. FREE_CAP_RE signal (2026-07-30 incident) -> ②-gateway/config (P0/P1).
 *      Checked SECOND, immediately after INVALID_API_KEY and unconditionally
 *      BEFORE the isFlaky branch below: the test key being over the hosted
 *      free-gateway cap surfaces identically on every tool including
 *      known-flaky scraper platforms, and a flaky platform must not be
 *      allowed to swallow it into ③-backend — it is billing/test-infra to
 *      fix (top up the key or fix the gateway paid-exemption), never a code
 *      bug and never a backend outage.
 *   3. Known-flaky backend platform (TOW2-305) -> ③-backend, P3 — ALWAYS,
 *      including when the specific failure mode is a stuck/still-processing
 *      task after one poll (fixed 2026-07-24: previously the
 *      stillProcessingAfterPoll branch was checked first and always
 *      returned P2, even for a documented-chronic-flake platform).
 *   4. Scraper task still stuck after the one poll attempt (non-flaky
 *      platform) -> ③-backend, P2.
 *   4b. (2026-11-26) Scraper error starting `Error [RATE_LIMITED]:` that
 *      carries the accepted `task_id="…"` (and matches the expected task
 *      when one is known) -> ③-backend P2, `throttled: true` (excluded from
 *      the ≥4-platform escalation). Without the task_id it is NOT treated as
 *      upstream: the hosted catch-all's classifyError substring rule can
 *      rewrite our own crashes into the same text at HTTP 200 — falls
 *      through to the rules below (fail closed to ours).
 *   5. Our own validation/logic error text (bad op id, missing required
 *      param, etc.) -> ①-mcp-code — this is OUR schema/preflight, not theirs.
 *   6. HTTP 5xx, or ANY network-level failure (httpStatus === 0, whether or
 *      not the message says "timeout" — after callToolWithNetworkRetry's one
 *      retry, a lingering httpStatus 0 means the client never reached the
 *      server) -> ②-gateway.
 *   7. Backend/upstream signal text (BACKEND_SIGNAL_RE, or the shared
 *      isBackendSignal() from tool-probes.mjs — e.g. the scraper `50004:
 *      context deadline exceeded` timeout, reproduced 2026-07-28 via a raw
 *      curl with zero MCP involved) -> ③-backend. Checked for EVERY tool,
 *      regardless of platform — this is what keeps a bare backend outage from
 *      defaulting to ①-mcp-code at step 8 below for any platform not already
 *      on the known-flaky list.
 *   8. Anything else unclassified -> ①-mcp-code (fail-safe toward "ours until
 *      proven otherwise" — we'd rather over-investigate a real backend blip
 *      once than silently blame the backend for something we broke).
 *
 * Severity for ①/② is P0 when the failing tool is a CORE_TOOL_NAMES member,
 * else P1 (single-tool). The "many tools affected" (-> P0) and "≥4 backend
 * platforms at once" (-> P1 systemic) escalations are applied afterward, over
 * the full result set — see applySeverityEscalations.
 *
 * @param {{name: string, isScraper: boolean}} probe
 * @param {{httpStatus: number, error: unknown}} res
 * @param {{stillProcessingAfterPoll?: boolean}} [opts]
 */
function classifyFailure(probe, res, { stillProcessingAfterPoll = false, expectTaskId = null } = {}) {
  const msg = errorText(res);
  const httpStatus = res.httpStatus;
  const isCore = CORE_TOOL_NAMES.has(probe.name);
  const isFlaky = probe.isScraper && isBackendKnownFlaky(probe.name);

  if (INVALID_API_KEY_RE.test(msg)) {
    return {
      domain: "②-gateway",
      severity: isCore ? "P0" : "P1",
      // configFault: this is the shared TEST KEY being bad/unprovisioned — a
      // test-infra state, not a product regression. main()'s exit gate, the
      // ≥4-ours escalation, and buildSummary's oursCount all exclude
      // configFault rows so a dead key never cry-wolfs a red wall (see the
      // header's item 9). It stays visible via summary.testKeyDegradedCount.
      configFault: true,
      note: "test key invalid/unprovisioned for scraper products (NovadaError INVALID_API_KEY) — test-infra config, not a code bug and NOT paged (configFault)",
    };
  }

  if (FREE_CAP_RE.test(msg)) {
    return {
      domain: "②-gateway",
      severity: isCore ? "P0" : "P1",
      // configFault: see the INVALID_API_KEY branch above — the shared test
      // key being over the free-gateway cap is billing/test-infra, never a
      // code bug or a backend outage, so it must not fail the run.
      configFault: true,
      note: "test key over the hosted free-gateway cap — billing/config state (top up the key or fix the gateway paid-exemption), NOT a code bug and NOT paged (configFault)",
    };
  }

  if (isFlaky) {
    return {
      domain: "③-backend",
      severity: "P3",
      note: stillProcessingAfterPoll
        ? "scraper task still processing/unresolved after one poll on a known-flaky platform (TOW2-305) — chronic, not a fresh incident"
        : "known-flaky backend platform (TOW2-305)",
    };
  }

  if (stillProcessingAfterPoll) {
    return { domain: "③-backend", severity: "P2", note: "scraper task still processing/unresolved after one poll" };
  }

  if (probe.isScraper && isUpstreamThrottle(res, expectTaskId)) {
    return {
      domain: "③-backend",
      severity: "P2",
      throttled: true,
      note: "upstream throttled (Novada API RATE_LIMITED on an accepted task, HTTP 200) — not ours; our own gateway limiter answers HTTP 429",
    };
  }

  if (OURS_VALIDATION_RE.test(msg)) {
    return { domain: "①-mcp-code", severity: isCore ? "P0" : "P1", note: "validation/logic error we own (bad op id / missing param)" };
  }

  if (httpStatus >= 500 || httpStatus === 0) {
    const isTimeout = /timeout/i.test(msg);
    return {
      domain: "②-gateway",
      severity: isCore ? "P0" : "P1",
      note: isTimeout
        ? "client-abort timeout, no backend error surfaced"
        : httpStatus === 0
          ? "client-side network failure (no HTTP response reached after one retry), no backend error surfaced"
          : `gateway/HTTP ${httpStatus}`,
    };
  }

  if (BACKEND_SIGNAL_RE.test(msg) || isBackendSignal(msg)) {
    return { domain: "③-backend", severity: "P2", note: "upstream/backend signal in error text" };
  }

  return { domain: "①-mcp-code", severity: isCore ? "P0" : "P1", note: "unclassified failure — investigate (defaulted to ours, not backend)" };
}

/** Short, human advice for the report's "给后端的建议" column. */
function adviceFor(row) {
  if (row.status === "MISSING") {
    return "Tool vanished from live tools/list — check hosted deploy/registry.ts wiring; this is our regression, not backend.";
  }
  if (row.status === "ASYNC") {
    return `Still processing after every resume attempt (task_id="${row.taskId}") — normal async behavior for a slow platform, NOT a failure. No action; resume manually with this task_id or wait for tomorrow's run.`;
  }
  if (row.domain === "-") return "-";
  if (row.domain === "③-backend") {
    if (row.severity === "P3") return "Known-flaky platform (TOW2-305) — no action; trend-watch only.";
    // V3-N1/C-2 fix: a substance-check failure means the backend reported
    // records>=1 but the response has no usable data for this operation — a
    // schema/data-quality incident on the Novada Scraper API side, NOT a
    // stuck task and NOT an MCP bug. Distinct advice from the generic
    // "still processing" / "upstream signal" branches below so a human
    // reading the report knows exactly what to escalate (see
    // .audit-fix/reports/REPORT-W-A4.md's upstream ticket draft).
    if (typeof row.note === "string" && row.note.includes("substance check failed")) {
      const label = SUBSTANCE_TABLE[row.catalogOpId]?.label ?? "usable data";
      return `Backend reported records>=1 but returned no ${label} substance (bare/schema-mismatched envelope) — flag to Novada backend (灵匠) as a data-quality incident on catalogOpId="${row.catalogOpId}", not an MCP bug.`;
    }
    if (typeof row.note === "string" && row.note.includes("upstream throttled")) {
      return "Novada API throttled the monitoring key (RATE_LIMITED) — not an MCP bug; if it repeats daily, ask the backend for the key's rate limits.";
    }
    if (typeof row.note === "string" && row.note.includes("still processing")) {
      return "Backend task never completed after one poll — flag to Novada backend (灵匠) as a stuck/slow task, not an MCP bug.";
    }
    return "Backend/upstream signal — Novada Scraper API issue, not ours; expect auto-recovery, re-check next run.";
  }
  if (row.domain === "①-mcp-code") {
    if (typeof row.note === "string" && row.note.includes("task_id extraction failed")) {
      return `Ours — scrape.ts's "processing" wording likely diverged from extractTaskId()'s regex in this script; fix the extraction, not scrape.ts.`;
    }
    return `Ours — inspect npm-package/src/tools/ for "${row.name}" (schema/validation/dispatch bug).`;
  }
  if (row.domain === "②-gateway") {
    if (typeof row.note === "string" && row.note.includes("test key invalid/unprovisioned")) {
      return "Test key misconfigured/unprovisioned for scraper products — verify NOVADA_TEST_KEY, not a code bug.";
    }
    if (typeof row.note === "string" && row.note.includes("free-gateway cap")) {
      return "Test key over the hosted free-gateway cap — top up the key or fix the gateway paid-exemption, not a code bug.";
    }
    return "Ours — check hosted-server Vercel function health, timeout budget, and streaming behavior.";
  }
  return "-";
}

/**
 * Execute one probe (with the processing→poll disambiguation for scrapers,
 * and the network-retry wrapper for httpStatus-0 results). Never throws —
 * every failure mode (a thrown callTool, a network-level failure, an
 * isError result, a write-guard refusal) classifies into a row instead of
 * propagating.
 *
 * @param {typeof PROBES[number]} probe
 * @param {{callToolFn?: typeof callTool, delayMs?: number, networkRetryBackoffMs?: number}} [deps]
 *   Dependency injection point for the offline self-test
 *   (full-tools-probe.selftest.mjs) — defaults to the real live client.
 */
async function runProbe(
  probe,
  {
    callToolFn = callTool,
    delayMs = CALL_DELAY_MS,
    networkRetryBackoffMs = NETWORK_RETRY_BACKOFF_MS,
    processingPollMaxAttempts = PROCESSING_POLL_MAX_ATTEMPTS,
    processingPollIntervalMs = PROCESSING_POLL_INTERVAL_MS,
    throttleWaitCapMs = THROTTLE_WAIT_CAP_MS,
    sleepFn = sleep, // injectable so the selftest can assert wait durations
  } = {}
) {
  const base = {
    name: probe.name,
    platform: probe.platform,
    operation: probe.operation,
    catalogOpId: probe.catalogOpId,
    input: JSON.stringify(probe.args),
  };

  // CRITICAL FIX (code review 2026-07-24): assertExecutable is now
  // args-aware (see its doc comment) AND wrapped here in a try/catch instead
  // of being left to throw uncaught. main()'s
  // preflightAssertAllProbesExecutable() already validates every PROBES
  // entry once, up front, before any network call — so this branch should
  // be unreachable in normal operation. It exists as defense-in-depth ONLY:
  // if it somehow fires anyway (a future refactor bug reintroduces a bad
  // probe after preflight), classify THIS ONE probe as an ours-domain error
  // and keep going — a single bad probe must never zero out the other 29
  // tools' results.
  try {
    assertExecutable(probe.name, probe.args);
  } catch (err) {
    return {
      ...base,
      status: "FAIL",
      domain: "①-mcp-code",
      severity: CORE_TOOL_NAMES.has(probe.name) ? "P0" : "P1",
      httpStatus: null,
      timeMs: null,
      records: null,
      taskId: null,
      error: String(err?.message || err),
      note: "probe refused by write-guard (should be unreachable — preflight should have caught this)",
    };
  }

  const res = await callToolWithNetworkRetry(probe.name, probe.args, { timeoutMs: probe.timeoutMs }, callToolFn, networkRetryBackoffMs);

  // Processing→poll disambiguation (scrape-family only, and only on the CLEAN
  // "still processing" outcome — never on a genuine isError failure).
  // ...or the upstream-throttle shape that still carries the accepted task_id
  // (2026-11-26): resume it exactly like a processing task, after waiting.
  const throttledTaskId = probe.isScraper && isUpstreamThrottle(res) ? extractTaskId(errorText(res)) : null;
  if (probe.isScraper && ((res.ok && isProcessingText(res.text)) || throttledTaskId)) {
    const taskId = throttledTaskId ?? extractTaskId(res.text);

    if (!taskId) {
      // HIGH FIX (code review 2026-07-24): the "processing" wording is OUR
      // OWN code's wording (npm-package/src/tools/scrape.ts's pending
      // outcome, scrape.ts:1309). If it matched but we couldn't pull a
      // task_id out of it, that's OUR extraction/format assumption
      // breaking — not a backend problem — so this must NOT silently read
      // as ③-backend. Classify directly as ours and skip polling entirely
      // (there is nothing valid to poll with).
      return {
        ...base,
        status: "FAIL",
        domain: "①-mcp-code",
        severity: CORE_TOOL_NAMES.has(probe.name) ? "P0" : "P1",
        httpStatus: res.httpStatus,
        timeMs: res.timeMs,
        records: 0,
        taskId: null,
        error:
          'response text matched the "processing" pattern (status: processing / records: 0) but no task_id="..." ' +
          "could be extracted — extractTaskId()'s regex or scrape.ts's wording likely diverged",
        note: "processing text matched, task_id extraction failed — ours, not backend",
      };
    }

    // Carry the originating call's format/limit: without format:"json" the
    // resumed result renders as a markdown table and the substance gate
    // misreads it as "no parsable JSON record array" (2026-11-24/26 false ③
    // on amazon/walmart/x — verified: same finished task, json fence only
    // with format:"json").
    const pollArgs = {
      platform: probe.resumePlatform,
      operation: probe.catalogOpId,
      task_id: taskId,
      ...(probe.args?.format ? { format: probe.args.format } : {}),
      ...(probe.args?.limit ? { limit: probe.args.limit } : {}),
    };
    assertExecutable("novada_scrape", pollArgs);
    if (throttledTaskId) {
      const w = throttleWaitMs(res, throttleWaitCapMs);
      if (w > 0) await sleepFn(w);
    }
    let lastThrottled = false;
    let lastThrottleRes = throttledTaskId ? res : null;
    let throttledPolls = 0;
    // The entry response itself counts: if it was "processing" (not a
    // throttle), we have already seen the task's state (review LOW-1).
    let sawProcessing = !throttledTaskId;

    // Resume up to processingPollMaxAttempts times, ~processingPollIntervalMs
    // apart (see the PROCESSING_POLL_MAX_ATTEMPTS doc comment above). Each
    // attempt resolves to exactly one of three outcomes: records>=1 (PASS/
    // SLOW, return immediately), a genuine Failed outcome (③-backend FAIL,
    // return immediately), or still processing (loop again). Only run out
    // the clock — falling through to the ASYNC bucket below — when every
    // attempt comes back still processing.
    for (let attempt = 1; attempt <= processingPollMaxAttempts; attempt += 1) {
      if (attempt > 1) {
        const wait = resumeWaitMs({ lastThrottled, lastThrottleRes, processingPollIntervalMs, throttleWaitCapMs });
        if (wait > 0) await sleepFn(wait);
      }

      const pollRes = await callToolWithNetworkRetry("novada_scrape", pollArgs, { timeoutMs: 90000 }, callToolFn, networkRetryBackoffMs);

      if (isUpstreamThrottle(pollRes, taskId)) {
        lastThrottled = true;
        lastThrottleRes = pollRes;
        throttledPolls += 1;
        continue; // throttled again — wait and resume, never a ours-domain failure
      }
      lastThrottled = false;

      if (pollRes.ok) {
        const pollRecords = extractRecordsCount(pollRes.text);
        if (pollRecords !== null && pollRecords >= 1) {
          // V3-N1/C-2 fix: records>=1 is necessary but NOT sufficient — see
          // the SUBSTANCE_TABLE doc comment above PROBES. A resolved task
          // that "completed" with a bare/schema-mismatched envelope (the
          // duckduckgo failure mode) must classify ③-backend/P2, never SLOW.
          const substance = checkScraperSubstance(probe.catalogOpId, pollRes.text);
          if (substance.ok) {
            if (delayMs > 0) await sleepFn(delayMs);
            return {
              ...base,
              status: "SLOW",
              domain: "-",
              severity: null,
              httpStatus: res.httpStatus,
              timeMs: res.timeMs,
              records: pollRecords,
              taskId,
              error: null,
              note: `needed ${attempt} poll(s) (task_id="${taskId}") to resolve with ${pollRecords} record(s)`,
            };
          }
          if (delayMs > 0) await sleepFn(delayMs);
          return {
            ...base,
            status: "FAIL",
            domain: "③-backend",
            severity: "P2",
            configFault: false,
            httpStatus: res.httpStatus,
            timeMs: res.timeMs,
            records: pollRecords,
            taskId,
            error: substance.reason,
            note: `substance check failed after ${attempt} poll(s): ${substance.reason}`,
          };
        }
        if (isProcessingText(pollRes.text)) {
          sawProcessing = true;
          continue; // still processing — try again (or fall through to ASYNC below)
        }
        // ok, not "processing" anymore, but not enough records either (e.g.
        // the task "completed" server-side with zero usable items) — same
        // terminal ③-backend classification the single-poll code used.
        if (delayMs > 0) await sleepFn(delayMs);
        const cls = classifyFailure(probe, res, { stillProcessingAfterPoll: true });
        return {
          ...base,
          status: "FAIL",
          domain: cls.domain,
          severity: cls.severity,
          configFault: cls.configFault ?? false,
          throttled: cls.throttled ?? false,
          httpStatus: res.httpStatus,
          timeMs: res.timeMs,
          records: pollRecords ?? 0,
          taskId,
          error: `task_id="${taskId}" resolved after ${attempt} poll(s) with no usable records (${cls.note}); poll error: ${errorText(pollRes) || "none"}`,
          note: cls.note,
        };
      }

      // The resumed call itself came back isError:true — the task DID
      // resolve, just to a genuine Failed outcome (a Novada-side task error
      // code, an auth failure, a network failure, etc.), never "still
      // processing" — classify it like any other failure, immediately, no
      // more attempts.
      if (delayMs > 0) await sleepFn(delayMs);
      const cls = classifyFailure(probe, pollRes, { expectTaskId: taskId });
      return {
        ...base,
        status: "FAIL",
        domain: cls.domain,
        severity: cls.severity,
        configFault: cls.configFault ?? false,
        throttled: cls.throttled ?? false,
        httpStatus: pollRes.httpStatus,
        timeMs: pollRes.timeMs,
        records: 0,
        taskId,
        error: `task_id="${taskId}" resumed to a Failed outcome after ${attempt} poll(s) (${cls.note}): ${errorText(pollRes) || "(no error message)"}`,
        note: cls.note,
      };
    }

    // Throttled on the last resume attempt(s): we never got to read the task.
    // Upstream throttling of our monitoring key — ③-backend, not ours.
    // Review M1/M2: only when EVERY resume attempt was throttled (we never once
    // saw the task's state) is this an upstream-throttle finding; a task that was
    // seen processing and merely throttled at the end is ASYNC like any slow
    // task. Classified through classifyFailure so known-flaky stays P3.
    if (lastThrottled && !sawProcessing && throttledPolls === processingPollMaxAttempts) {
      if (delayMs > 0) await sleepFn(delayMs);
      const cls = classifyFailure(probe, lastThrottleRes, {});
      return {
        ...base,
        status: "FAIL",
        domain: cls.domain,
        severity: cls.severity,
        configFault: cls.configFault ?? false,
        throttled: true,
        httpStatus: res.httpStatus,
        timeMs: res.timeMs,
        records: 0,
        taskId,
        error: `task_id="${taskId}": upstream RATE_LIMITED on all ${throttledPolls} resume attempt(s)`,
        note: cls.note,
      };
    }

    // Every attempt came back still processing — this is NORMAL async
    // behavior for a slow-but-healthy platform, not a failure and not a
    // ③-backend finding. Report an honest ASYNC status: domain "-" (the same
    // non-fault convention PASS/SLOW use) so it can never be miscounted as an
    // ours-domain (①/②) or backend (③) failure downstream, and never fails
    // the run's exit code (see main()'s oursP0P1 computation, which only
    // inspects domain ①/②).
    if (delayMs > 0) await sleepFn(delayMs);
    return {
      ...base,
      status: "ASYNC",
      domain: "-",
      severity: null,
      httpStatus: res.httpStatus,
      timeMs: res.timeMs,
      records: 0,
      taskId,
      error: null,
      note:
        `still processing after ${processingPollMaxAttempts} resume attempt(s), ~${processingPollIntervalMs / 1000}s apart ` +
        `(task_id="${taskId}") — async in progress, not a failure; resume later with this task_id`,
    };
  }

  if (res.ok) {
    const records = extractRecordsCount(res.text);

    // V3-N1/C-2 fix: for a scraper-family probe, records>=1 is necessary but
    // NOT sufficient for PASS — see the SUBSTANCE_TABLE doc comment above
    // PROBES. A genuine `records: 0` graceful-empty response never reaches
    // this gate (unchanged, pre-existing behavior).
    if (probe.isScraper && records !== null && records >= 1) {
      const substance = checkScraperSubstance(probe.catalogOpId, res.text);
      if (!substance.ok) {
        return {
          ...base,
          status: "FAIL",
          domain: "③-backend",
          severity: "P2",
          configFault: false,
          httpStatus: res.httpStatus,
          timeMs: res.timeMs,
          records,
          taskId: null,
          error: substance.reason,
          note: `substance check failed: ${substance.reason}`,
        };
      }
    }

    return {
      ...base,
      status: res.timeMs > SLOW_MS ? "SLOW" : "PASS",
      domain: "-",
      severity: null,
      httpStatus: res.httpStatus,
      timeMs: res.timeMs,
      records,
      taskId: null,
      error: null,
      note: null,
    };
  }

  const cls = classifyFailure(probe, res, {});
  return {
    ...base,
    status: "FAIL",
    domain: cls.domain,
    severity: cls.severity,
    configFault: cls.configFault ?? false,
    throttled: cls.throttled ?? false,
    httpStatus: res.httpStatus,
    timeMs: res.timeMs,
    records: null,
    taskId: null,
    error: errorText(res) || "(no error message)",
    note: cls.note,
  };
}

/**
 * Run every probe in `probeList` sequentially. No file I/O, no
 * process.exit, no console output — main() owns all of that. Dependency-
 * injected (`callToolFn`/`listToolsFn`) so the offline self-test
 * (full-tools-probe.selftest.mjs) can exercise this exact pipeline against a
 * stub instead of the live network.
 *
 * @param {typeof PROBES} probeList
 * @param {{callToolFn?: typeof callTool, listToolsFn?: typeof listTools, delayMs?: number, networkRetryBackoffMs?: number, processingPollMaxAttempts?: number, processingPollIntervalMs?: number}} [deps]
 */
async function runAllProbes(
  probeList,
  {
    callToolFn = callTool,
    listToolsFn = listTools,
    delayMs = CALL_DELAY_MS,
    networkRetryBackoffMs = NETWORK_RETRY_BACKOFF_MS,
    processingPollMaxAttempts = PROCESSING_POLL_MAX_ATTEMPTS,
    processingPollIntervalMs = PROCESSING_POLL_INTERVAL_MS,
    throttleWaitCapMs = THROTTLE_WAIT_CAP_MS,
  } = {}
) {
  const liveTools = await listToolsFn();
  const liveNames = new Set(liveTools.map((t) => t.name));

  const results = [];
  for (const probe of probeList) {
    if (!liveNames.has(probe.name)) {
      // A PROBE tool missing from the live inventory is a regression on OUR
      // surface (deploy drift, accidental removal) — never a backend problem.
      results.push({
        name: probe.name,
        platform: probe.platform,
        operation: probe.operation,
        catalogOpId: probe.catalogOpId,
        input: JSON.stringify(probe.args),
        status: "MISSING",
        domain: "①-mcp-code",
        severity: CORE_TOOL_NAMES.has(probe.name) ? "P0" : "P1",
        httpStatus: null,
        timeMs: null,
        records: null,
        taskId: null,
        error: "tool present in this script's embedded PROBES list but absent from live tools/list",
        note: "missing-tool regression",
      });
      continue;
    }
    const row = await runProbe(probe, { callToolFn, delayMs, networkRetryBackoffMs, processingPollMaxAttempts, processingPollIntervalMs, throttleWaitCapMs });
    results.push(row);
    if (delayMs > 0) await sleep(delayMs);
  }

  return { liveTools, liveNames, results };
}

const SEVERITY_RANK = { P0: 0, P1: 1, P2: 2, P3: 3 };

/**
 * Post-processing escalations, applied over the FULL result set (mutates
 * rows in place, also returns them). Computes `advice` last, so its wording
 * always matches the FINAL (post-escalation) severity.
 */
function applySeverityEscalations(results) {
  // configFault rows (test-key unfunded/over-cap) are test-infra, not a
  // product regression — they must NOT count toward the "≥4 ours-domain
  // failures = shared root cause, escalate to P0" rule, or a single dead test
  // key (which fails EVERY tool identically) would manufacture a false P0
  // systemic page. Same exclusion the exit gate and oursCount apply.
  const oursFailingRows = results.filter(
    (r) => (r.domain === "①-mcp-code" || r.domain === "②-gateway") && !r.configFault
  );
  if (oursFailingRows.length >= MANY_TOOLS_THRESHOLD) {
    for (const r of oursFailingRows) {
      r.severity = "P0";
      r.note = `${r.note ? r.note + " " : ""}[escalated: ${oursFailingRows.length} ours-domain (①/②) failures this run — likely shared root cause, affecting many tools]`;
    }
  }

  // Throttled rows are excluded (review L1): one key-level throttle across N
  // platforms is not a "systemic outage" and must not headline as P1.
  const isEscalatableBackend = (r) => r.domain === "③-backend" && r.platform && r.platform !== "-" && !r.throttled;
  const backendFailingPlatforms = new Set(results.filter(isEscalatableBackend).map((r) => r.platform));
  if (backendFailingPlatforms.size >= MANY_TOOLS_THRESHOLD) {
    for (const r of results) {
      if (isEscalatableBackend(r)) {
        r.severity = "P1";
        r.note = `${r.note ? r.note + " " : ""}[escalated: ${backendFailingPlatforms.size} distinct backend platforms failing at once — possible systemic Novada Scraper API outage]`;
      }
    }
  }

  for (const r of results) r.advice = adviceFor(r);
  return results;
}

/**
 * Build the run summary from a (post-escalation) results array.
 *
 * LOW FIX (code review 2026-07-24): `maxSeverity` mixes domains — a P0 among
 * ①/② and a P0 among ③ look identical there. `maxOursSeverity` is scoped to
 * OURS-domain (①/②) rows only, so a fully backend-only event can never
 * misread as "we got paged" — render-report.py's 汇总 sheet headlines this
 * field, not the mixed one.
 */
function buildSummary(results) {
  const missingTools = results.filter((r) => r.status === "MISSING").map((r) => r.name);

  const byStatus = results.reduce((acc, r) => {
    acc[r.status] = (acc[r.status] || 0) + 1;
    return acc;
  }, {});
  const bySeverity = results.reduce((acc, r) => {
    // configFault (test-key) rows carry a P0/P1 severity for the per-tool
    // table's context, but must NOT inflate the aggregate product-severity
    // headline (bySeverity → maxSeverity → linear-sync's alert-vs-heartbeat
    // decision). A dead/unfunded test key is test-infra, surfaced via
    // testKeyDegradedCount/monitoringDegraded — never a product P0/P1 alert.
    // Without this, a dead key would just relocate the cry-wolf from the
    // Actions exit code (already fixed) to a daily phantom-P0 Linear alert.
    if (r.severity && !r.configFault) acc[r.severity] = (acc[r.severity] || 0) + 1;
    return acc;
  }, {});
  const maxSeverity =
    Object.keys(bySeverity).length > 0
      ? Object.keys(bySeverity).sort((a, b) => SEVERITY_RANK[a] - SEVERITY_RANK[b])[0]
      : null;

  // configFault (test-key) rows are excluded from maxOursSeverity/oursCount:
  // a dead/unfunded test key is test-infra, never an "ours-product" P0 we got
  // paged for. Its own visibility comes from testKeyDegradedCount below.
  const oursSeverities = results
    .filter((r) => (r.domain === "①-mcp-code" || r.domain === "②-gateway") && !r.configFault && r.severity)
    .map((r) => r.severity);
  const maxOursSeverity =
    oursSeverities.length > 0 ? [...oursSeverities].sort((a, b) => SEVERITY_RANK[a] - SEVERITY_RANK[b])[0] : null;

  const testKeyDegradedCount = results.filter((r) => r.configFault).length;

  return {
    maxSeverity,
    maxOursSeverity,
    byStatus,
    bySeverity,
    oursCount: results.filter((r) => (r.domain === "①-mcp-code" || r.domain === "②-gateway") && !r.configFault).length,
    backendCount: results.filter((r) => r.domain === "③-backend").length,
    // How many tools failed ONLY because the shared NOVADA_TEST_KEY is
    // unfunded/unprovisioned/over-cap (configFault). These do NOT fail the run
    // (see the header's item 9), but a non-zero count means the monitor is
    // partially/fully BLIND — surfaced loudly here + via monitoringDegraded so
    // a silently-dead key never reads as a clean green.
    testKeyDegradedCount,
    monitoringDegraded: testKeyDegradedCount > 0,
    missingTools,
  };
}

/** Print an aligned, human-readable table: status, severity, domain, ms, tool. */
function printTable(rows) {
  const headers = ["status", "severity", "domain", "ms", "tool"];
  const cells = rows.map((r) => [
    r.status,
    r.severity ?? "-",
    r.domain,
    r.timeMs != null ? String(r.timeMs) : "-",
    r.name,
  ]);
  const widths = headers.map((h, i) => Math.max(h.length, ...cells.map((row) => row[i].length)));
  const fmt = (row) => row.map((c, i) => c.padEnd(widths[i])).join("  ");
  console.log(fmt(headers));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const row of cells) console.log(fmt(row));
}

async function main() {
  preflightAssertAllProbesExecutable(); // fail loudly at t=0 on a bad PROBES entry
  requireTestKey(); // fail fast, before any network call, with a clear error

  // MCP_URL is gated too — defense-in-depth in case a future URL scheme
  // embeds a key (e.g. a `/:key/mcp` path form); QUIET must never leak
  // anything, even something that looks harmless today.
  if (!QUIET) {
    console.log(`[full-tools-probe] MCP_URL=${MCP_URL}`);
  }
  console.log(`[full-tools-probe] probing ${PROBES.length} tool(s) sequentially (delay ${CALL_DELAY_MS}ms)...\n`);

  const startedAt = new Date();
  const { liveTools, results } = await runAllProbes(PROBES, {
    callToolFn: callTool,
    listToolsFn: listTools,
    delayMs: CALL_DELAY_MS,
    networkRetryBackoffMs: NETWORK_RETRY_BACKOFF_MS,
    processingPollMaxAttempts: PROCESSING_POLL_MAX_ATTEMPTS,
    processingPollIntervalMs: PROCESSING_POLL_INTERVAL_MS,
  });
  console.log(`[full-tools-probe] live tools/list returned ${liveTools.length} tool(s)`);

  applySeverityEscalations(results);

  if (!QUIET) {
    console.log("");
    printTable(results);
  }

  const summary = buildSummary(results);
  const oursP0P1 = results.filter(
    (r) =>
      (r.domain === "①-mcp-code" || r.domain === "②-gateway") &&
      (r.severity === "P0" || r.severity === "P1") &&
      // configFault = the shared test key is unfunded/over-cap (test-infra),
      // never a product regression — excluded from the exit-1 set so a dead
      // key can't cry-wolf a red wall. Real ①/②-server faults still page.
      !r.configFault
  );

  if (!QUIET) {
    console.log("");
    console.log(`SUMMARY: ${JSON.stringify(summary)}`);
  }

  mkdirSync(REPORTS_DIR, { recursive: true });
  const finishedAt = new Date();
  const exitCode = summary.missingTools.length > 0 || oursP0P1.length > 0 ? 1 : 0;
  const reportPath = path.join(REPORTS_DIR, `full-${isoForFilename(finishedAt)}.json`);
  const report = {
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    mcpUrl: MCP_URL,
    liveToolCount: liveTools.length,
    // tier is always 1 here — unlike Layer B's budget-tiered probes, Layer D
    // runs exactly one representative call per tool every time; the field is
    // kept for report-schema parity with monitoring/smoke's tiered rows.
    results: results.map((r) => ({
      tier: 1,
      name: r.name,
      platform: r.platform,
      operation: r.operation,
      catalogOpId: r.catalogOpId,
      input: r.input,
      status: r.status,
      domain: r.domain,
      severity: r.severity,
      configFault: r.configFault ?? false,
      httpStatus: r.httpStatus,
      timeMs: r.timeMs,
      records: r.records,
      taskId: r.taskId,
      error: r.error,
      advice: r.advice,
    })),
    summary,
    exitCode,
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`[full-tools-probe] report written: ${reportPath}`);

  if (QUIET) {
    // The ONLY status line in quiet mode — deliberately non-revealing: a
    // probed count and an exit code, nothing that names a tool, domain,
    // backend, or severity. See the MONITOR_QUIET doc comment above.
    console.log(`[full-tools-probe] complete: ${results.length} probed, exit ${exitCode}`);
  } else if (exitCode !== 0) {
    console.error(
      `[full-tools-probe] OURS-DOMAIN REGRESSION (exit 1): missing=${JSON.stringify(summary.missingTools)} ` +
        `oursP0P1=${JSON.stringify(oursP0P1.map((r) => `${r.name}:${r.severity}`))}`
    );
  } else if (summary.testKeyDegradedCount > 0) {
    // Exit 0, but NOT a clean green: the shared test key is unfunded/over-cap
    // so N tools couldn't actually be exercised. Loud (non-quiet only — this
    // names no tool/backend, but is still suppressed under MONITOR_QUIET to
    // keep the public CI log to a bare probed-count + exit code; the private
    // report carries summary.testKeyDegradedCount for the CI path).
    console.warn(
      `[full-tools-probe] DEGRADED (exit 0) — no product regression, but ${summary.testKeyDegradedCount} tool(s) ` +
        `could not be tested because the shared test key is unfunded/unprovisioned/over-cap (configFault). ` +
        `Monitoring is partially/fully BLIND until the key is funded — this is NOT a clean green. ` +
        `Fix: provision/top-up NOVADA_TEST_KEY. (Real product regressions would still exit 1.)`
    );
  } else {
    console.log(
      `[full-tools-probe] OK (exit 0) — no ours-domain (①/②) P0/P1 finding and no missing tool. ` +
        `Backend-only (③) findings, if any, are reported above but never fail this run.`
    );
  }
  process.exit(exitCode);
}

// Only auto-run main() when this file is executed directly (`node
// full-tools-probe.mjs`), never when imported — the offline self-test
// (full-tools-probe.selftest.mjs) imports this module's exported pipeline
// pieces without triggering a live run (which would otherwise throw on a
// missing NOVADA_TEST_KEY or make real network calls).
const isDirectRun = (() => {
  try {
    return import.meta.url === `file://${process.argv[1]}`;
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  main().catch((err) => {
    // Defensive last resort: this should be unreachable in practice (every
    // per-probe call/poll is already try/caught above), but if `requireTestKey`
    // or `listTools` itself throws (e.g. the endpoint is completely down), still
    // write a minimal report rather than silently vanishing from CI logs.
    //
    // MONITOR_QUIET applies here too (HIGH fix, code review 2026-07-24): an
    // un-try/caught `listTools()` failure (endpoint down) used to bypass
    // quiet mode entirely, printing a raw stack trace / HTTP status /
    // upstream error text straight to this repo's PUBLIC Actions log at
    // exactly the worst moment (an outage). In quiet mode this now prints
    // ONLY the same non-revealing completion line normal quiet-mode
    // completion uses — the full error still lands in the JSON report's
    // `summary.fatalError` field below, never on stdout/stderr.
    if (QUIET) {
      console.error(`[full-tools-probe] complete: 0 probed, exit 1`);
    } else {
      console.error(`[full-tools-probe] FATAL: ${err?.stack || err}`);
    }
    try {
      mkdirSync(REPORTS_DIR, { recursive: true });
      const finishedAt = new Date();
      const report = {
        startedAt: null,
        finishedAt: finishedAt.toISOString(),
        mcpUrl: MCP_URL,
        liveToolCount: 0,
        results: [],
        summary: {
          maxSeverity: "P0",
          maxOursSeverity: "P0",
          byStatus: {},
          bySeverity: { P0: 1 },
          oursCount: 0,
          backendCount: 0,
          // Schema completeness (a total endpoint-down FATAL already pages via
          // exit 1 + P0 above; these keep the summary shape uniform so no
          // consumer reads a missing field as an implicit "not degraded").
          testKeyDegradedCount: 0,
          monitoringDegraded: false,
          missingTools: [],
          fatalError: String(err?.message || err),
        },
        exitCode: 1,
      };
      writeFileSync(path.join(REPORTS_DIR, `full-${isoForFilename(finishedAt)}.json`), JSON.stringify(report, null, 2));
    } catch {
      // best-effort only — never let the report writer mask the original fatal error
    }
    process.exit(1);
  });
}

export {
  PROBES,
  isUpstreamThrottle,
  throttleWaitMs,
  resumeWaitMs,
  THROTTLE_WAIT_CAP_MS,
  CORE_TOOL_NAMES,
  MANY_TOOLS_THRESHOLD,
  NETWORK_RETRY_BACKOFF_MS,
  SEVERITY_RANK,
  assertExecutable,
  preflightAssertAllProbesExecutable,
  errorText,
  extractRecordsCount,
  extractTaskId,
  isProcessingText,
  classifyFailure,
  adviceFor,
  // V3-N1/C-2 fix exports — see the SUBSTANCE_TABLE doc comment above PROBES.
  SUBSTANCE_TABLE,
  nonEmptySubstanceValue,
  extractJsonRecords,
  checkScraperSubstance,
  runProbe,
  runAllProbes,
  applySeverityEscalations,
  buildSummary,
};
