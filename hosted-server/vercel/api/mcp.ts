/**
 * Novada MCP — Vercel Edge Function (Streamable HTTP transport)
 *
 * Ported from the Cloudflare Worker at ../worker/src/index.ts.
 * Runs on the Vercel Edge Runtime — same Web APIs as CF Workers
 * (fetch, Request, Response, crypto.subtle). KV is provided by
 * Vercel KV (Upstash Redis under the hood) via @vercel/kv.
 *
 * Auth (Claude Directory connector review — URL credentials removed 2026-10):
 *   1. Authorization: Bearer YOUR_NOVADA_API_KEY  (header only — the ONLY static-credential form)
 *   2. OAuth 2.1 access token (nvo_at_*), also sent via the Authorization: Bearer header
 *      and resolved to the caller's underlying Novada key below (see resolveAccessToken).
 * No credential is ever read from the URL (path segment, ?apikey=, ?api_key=, ?token=
 * were all accepted before this change and are now REJECTED — see extractToken below).
 * Anthropic's connector auth rules prohibit URL-carried tokens: "Never accept it in the
 * URL... URLs end up in server logs, proxies, and browser history." The `/:key/mcp`
 * rewrite in vercel.json is left in place for ROUTING only (so a pre-existing bookmarked
 * URL still reaches this handler) — the path segment is no longer read as a credential,
 * so such a request falls through to the same MISSING_TOKEN 401 as a bare `/mcp` call.
 *
 * Billing: no gateway-side quota. Every call is billed upstream to the
 * caller's own Novada account (owner decision 2026-10-29 — the monthly
 * free-call cap that used to live here was removed entirely; see
 * npm-package/CHANGELOG.md). Per-IP rate limiting (429 on 60 req/min, see
 * rateLimitExceeded below) is separate and unaffected by this change.
 */

// 🔴 RUNTIME POLYFILLS — must be the VERY FIRST import (side-effect only).
// See ./_polyfills.js for why. ESM hoists imports but resolves them in source
// order; listing this first ensures DOMMatrix/ImageData/Path2D stubs are in
// place before pdfjs-dist (transitively imported via pdf-parse) runs its
// module-init code.
import "./_polyfills.js";

// ─── Error monitoring (Sentry) ────────────────────────────────────────────────
// Captures all unhandled errors + tool-call failures so we can see what's
// breaking for customers and improve. Set SENTRY_DSN in Vercel env vars.
// Free tier: 5,000 errors/month — enough for monitoring hosted MCP usage.
import * as Sentry from "@sentry/node";

// ─── Behavior telemetry (metadata-only, fail-open — see ./_telemetry.ts) ─────
import { waitUntil } from "@vercel/functions";
import {
  buildToolCallEvent,
  buildInitializeEvent,
  emitEvent,
  encryptHqIdentity,
  classifyDispatchOutcome,
  resolveSentryEnvironment,
  resolveTelemetryRegion,
} from "./_telemetry.js";
import type { RejectionStage, AuthMethod, McpEventRow, AuthRejectReason } from "./_telemetry.js";
// HQ log-ingest push (Leo's /mcp/log/create contract) — see ./_hq_push.ts. Fail-safe
// (no-op without NOVADA_HQ_LOG_URL) and fail-silent (never throws); chained after
// emitEvent below so our own backup insert is always scheduled regardless of push outcome.
import { pushToHq } from "./_hq_push.js";

if (process.env.SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    tracesSampleRate: 0,  // errors only, no performance overhead
    environment: resolveSentryEnvironment(process.env),
    // Explicit (connector-review hardening, 2026-10): never let Sentry's default
    // instrumentation attach IP address / cookies / other PII-shaped request data
    // beyond what sentryBeforeSend/sentryBeforeBreadcrumb below explicitly keep.
    // This is belt-and-suspenders — those two callbacks are the real gate — but
    // stating it explicitly means a future SDK default flip can't silently widen
    // what leaves this process.
    sendDefaultPii: false,
    // sentryBeforeSend/sentryBeforeBreadcrumb (defined later in this file, hoisted —
    // see their doc comments) are the ONLY place a captured error or breadcrumb is
    // allowed to leave this process: every request field is either dropped
    // (cookies, raw body, all headers but a tiny allowlist) or passed through
    // redactHostedSecrets()/redactDeep(), the SAME scrubber the hosted error-response
    // path already uses. Without this, @sentry/node's default http instrumentation
    // can attach the raw request URL (and therefore a pre-connector-review client's
    // `?apikey=`/`/:key/mcp` credential, still sent even though the server no longer
    // authenticates with it) to a captured exception or breadcrumb — a URL credential
    // leaving this process via Sentry (a third party) is exactly as bad as one
    // reaching our own console logs, which the auth rewrite above already guards.
    beforeSend: sentryBeforeSend,
    beforeBreadcrumb: sentryBeforeBreadcrumb,
  });
}

/** Flush Sentry buffer — must be awaited before returning from a serverless handler. */
async function sentryFlush(): Promise<void> {
  if (process.env.SENTRY_DSN) {
    await Sentry.flush(2000).catch(() => { /* best-effort */ });
  }
}

// ─── Sentry alert gating (noise reduction) ────────────────────────────────────
// Every dispatch error is already handled:true (the catch returns a clean isError
// response). Firing captureException for ALL of them pages the owner for upstream
// weather (SERP flaked, scraper parse-fail) and user/input mistakes (bad op id,
// invalid params, bad customer key) — none of which are our bug.
//
// This allowlist holds the transient-upstream + user/input NovadaError codes: for
// those (and any ZodError) we record a forensic breadcrumb instead of an alert.
// Everything else still alerts: non-NovadaError (TypeError etc.) and NovadaError
// with code UNKNOWN — i.e. the buckets that may hide a real bug. Flip this set to
// empty to instantly restore the old alert-on-everything behavior.
const SENTRY_SUPPRESS_CODES: ReadonlySet<string> = new Set<string>([
  // Class A — transient upstream (retry usually works, not our bug)
  NovadaErrorCode.API_DOWN,
  NovadaErrorCode.URL_UNREACHABLE,
  NovadaErrorCode.TASK_PENDING,
  NovadaErrorCode.RATE_LIMITED,
  // Class B — user / input / customer config (agent's or caller's job to fix)
  NovadaErrorCode.INVALID_PARAMS,
  NovadaErrorCode.PRODUCT_UNAVAILABLE,
  NovadaErrorCode.INVALID_API_KEY,
  NovadaErrorCode.INSUFFICIENT_BALANCE,
  NovadaErrorCode.PROXY_AUTH_FAILURE,
]);

/**
 * Whether a handled dispatch error warrants a Sentry error-alert (vs a breadcrumb).
 * Returns false for handled transient/user errors (breadcrumb only); true for
 * everything that may be a real bug (non-NovadaError, or NovadaError UNKNOWN).
 */
function shouldAlertSentry(error: unknown): boolean {
  if (error instanceof ZodError) return false;             // user input — never alert
  if (error instanceof NovadaError) return !SENTRY_SUPPRESS_CODES.has(error.code);
  return true;                                             // unclassified → real bug → alert
}

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  McpError,
  ErrorCode,
} from "@modelcontextprotocol/sdk/types.js";
import { ZodError } from "zod";
import { kv, kvConfigured, kvReadinessCheck } from "./_kv.js";
// OAuth 2.1 Authorization Server (RFC 8414/9728/7591/6749/7636) — _oauth.ts is
// import-free by design (unit-tested side-effect-free in test/oauth.test.mjs);
// mcp.ts is the ONLY place that wires its real dependencies (Vercel KV,
// validateToken, OAUTH_ENC_KEY) — see buildOAuthDeps below.
import {
  isOAuthPath,
  handleOAuthRequest,
  resolveAccessTokenRecord,
  KvUnavailableError,
  lookupClientRedirectUris,
  deriveIssuer,
  isSurfaceOAuthPath,
  inspectPresentedCredential,
  isOAuthTokenShape,
  KEY_REJECTION_TEXT,
  KEY_FROM,
} from "./_oauth.js";
import {
  SURFACE_POLICIES,
  applyAnnotationRules,
  resolveClientSurface,
  surfaceForPath,
  SURFACE_PATH_RULES,
  APP_LABEL_HOST_RULES,
} from "./_surface.js";
import type { HostedSurface, SurfacePolicy, ToolPresentation } from "./_surface.js";
// Per-request fetch policy (AsyncLocalStorage) enforced at the vendored fetch
// layer — the SAME module instance core.dispatch's tools import.
import { withFetchPolicy, DIRECT_FETCH_POLICY, FetchPolicyViolation } from "../vendor/novada-mcp/utils/fetch-policy.js";
import type { OAuthDeps } from "./_oauth.js";

// Public "well-known static text" domain-verification routes (OpenAI Apps
// submission, etc.) — _wellknown.ts is import-free by design (unit-tested
// side-effect-free in test/wellknown-domain-verification.test.mjs); mcp.ts is
// the ONLY place that wires its real dependency (process.env) via getEnv.
import { handleWellKnownStaticText } from "./_wellknown.js";

// ─── Shared catalog + dispatch from vendored core (single source of truth) ────
// core.ts is side-effect-free: no server construction, no stdio boot, no process.exit.
// It exports HIDDEN_ALIASES (19 npm-alias names: 9 backward-compat account/unblock
// aliases + 6 proxy type variants + 4 scraper stubs), TOOLS (the npm-registered tool
// catalog — name/description/inputSchema/annotations, already schema-built) and
// dispatch() which THROWS on error and returns a bare string — all hosted transport
// wrappers (quota, redaction, wall-clock, ALS) stay in this file.
//
// The hosted TOOLS array (below) is DERIVED from core's TOOLS — no hand-curated
// duplicate listing. This is what makes the platform-scraper family (novada_scrape_amazon
// and its 15 siblings, spread into core's catalog via PLATFORM_SCRAPER_DEFS) show up on
// hosted automatically: adding a tool to npm-package's registry is enough, nothing in
// this file needs editing for a name to appear (HOSTED_HIDDEN below is the only
// exception list).
import {
  HIDDEN_ALIASES as NPM_HIDDEN_ALIASES,
  TOOLS as CORE_TOOLS,
  buildToolsForSurface,
  dispatch,
  coerceToolArgs,
} from "../vendor/novada-mcp/core.js";
// Platform-scraper family metadata (name + source platform domain) — same aggregator
// npm-package's own src/index.ts imports for its NOVADA_GROUPS "scrape"/"scraper"
// derivation (see tests/tools/scrape-group-derivation.test.ts there). Used below to
// derive SCRAPE_TOOLS (resume-hint wall-clock messaging) without hand-listing names.
import { PLATFORM_SCRAPER_TOOLS } from "../vendor/novada-mcp/tools/platform_scrapers.js";
import { startLowCreditNotice, CLAIM_SECONDS } from "../vendor/novada-mcp/tools/low_credit_notice.js";
import {
  // novada_setup: auth-free pre-quota handler stays in mcp.ts (not routed via dispatch)
  novadaSetup,
  validateSetupParams,
  // novada_discover: hosted-specific override (scopes catalog to visibleToolNames)
  novadaDiscover,
  validateDiscoverParams,
} from "../vendor/novada-mcp/tools/index.js";
// B6 (#44, 2026-11-18): HOSTED_HIDDEN below used to be an independently-
// maintained array that merely MIRRORED this list (two files, a comment
// saying "keep in sync", no compiler-enforced link). Import the canonical
// list directly instead — one source, not two hand-synced copies.
import { HOSTED_HIDDEN_TOOLS } from "../vendor/novada-mcp/tools/discover.js";
import vendorPkg from "../vendor/novada-mcp/package.json" with { type: "json" };
import { NovadaError, NovadaErrorCode, classifyError, isToolFailure, stripToolFailureMark } from "../vendor/novada-mcp/_core/errors.js";
// Real upstream key verification for validateToken — same wallet-balance probe
// novada_setup already uses to confirm "does this key actually work".
import { devApiPost } from "../vendor/novada-mcp/_core/developer_api.js";
// L3 unified-key: populate the request-scoped credential store with the caller's key so
// store-reading resolvers (getWebUnblockerKey → store.apiKey, resolveProxyCredentials,
// resolveBrowserWs) use the CALLER's key on hosted instead of falling back to server env.
import { withCredentials, resolveBrowserWs } from "../vendor/novada-mcp/utils/credentials.js";
// F1 (2026-11-18): read-only lookup into the SAME domain registry extract.ts consults
// internally, so this dispatch layer can tell WITHOUT re-implementing extract.ts's
// escalation ladder whether a given novada_extract call will resolve to the browser
// tier under render="auto" (a registry "browser" hint) — needed to decide whether the
// caller-key browser-credential pre-resolution below is worth its latency cost.
import { lookupDomain } from "../vendor/novada-mcp/utils/domains.js";
// MCP prompts (tool-selection decision trees) — same module the npm server uses (1:1 parity). Static, safe on serverless.
import { listPrompts, getPrompt } from "../vendor/novada-mcp/prompts/index.js";
// MCP resources (catalog data: scraper platforms, search engines, countries, etc.)
// Same module the npm stdio server uses — pure functions, safe on serverless.
// Resources consume ZERO quota: self-diagnosis/catalog data must never be gated.
import { listResources, readResource } from "../vendor/novada-mcp/resources/index.js";
// Cap-exempt meta tool classification (OWNER DECISION 2026-10-29: the monthly
// free-call gateway cap this module used to gate was removed entirely — see
// ./_plan.ts's header comment). CAP_EXEMPT_TOOLS now drives only the gateway
// status footer's "no charge" vs "billed" line — see buildStatusFooter below.
import { CAP_EXEMPT_TOOLS } from "./_plan.js";
import { appendGatewayFooter } from "./_footer.js";

// Hosted server version = `<vendored npm version>.<server build tag>-hosted`.
//   • The npm-version part is DERIVED from the vendored package — NEVER hardcoded.
//     (A hardcoded "0.8.2-hosted" once silently drifted two releases behind the
//     vendored 0.8.4; deriving guarantees this part always tracks the shipped tools.)
//   • HOSTED_BUILD tags a server-ONLY deploy that ships no npm change — e.g. this
//     version-derive fix lives only in hosted-server/, so npm stays 0.8.4 while
//     the hosted build is "t1". Bump it per server-only deploy; reset to "t1" (or "")
//     whenever the vendored package version changes.
const HOSTED_BUILD = "";
const HOSTED_VERSION = HOSTED_BUILD
  ? `${vendorPkg.version}.${HOSTED_BUILD}-hosted`
  : `${vendorPkg.version}-hosted`;

// ─── Single version source — propagate to all reporting surfaces ─────────────
// HOSTED_VERSION is the ONE canonical version string for this process.  Setting it
// in process.env at module-init time means every tool that outputs a "server_version"
// field (setup.ts, discover.ts) reads the SAME string that serverInfo.version carries
// in the MCP initialize response, so the invariant
//   novada_setup output == novada_discover output == serverInfo.version
// holds without any per-tool coupling.  The vendored config.js VERSION constant is
// NOT used here — its relative-path resolution can silently drift when the vendor
// layout changes, and is kept only as a stdio fallback (npm run novada-mcp has no
// NOVADA_SERVER_VERSION set, so tools fall back to VERSION from package.json).
process.env.NOVADA_SERVER_VERSION = HOSTED_VERSION;

// ─── Vercel Function runtime (Node.js serverless) ───────────────────────────
// NOTE: we use Node.js runtime (NOT Edge) because the underlying novada-mcp
// tool implementations depend on Node-only modules: axios, cheerio,
// playwright-core, exceljs, pdf-parse, and the MCP SDK uses EventEmitter.
// Trade-off vs Edge: ~200ms cold start (vs ~50ms) + single-region (vs global edge),
// but in exchange the full core-derived tool surface works without porting.
// TOW2-257 (partial): raised from 60 → 300 on Pro plan (team org).
// Pro Vercel allows up to 800s; 300s is a practical safe ceiling for MCP streaming.
// This gives novada_research (deep mode ~30-45s) and novada_scrape (slow platforms
// that used to exceed the 56s cap) much more headroom without the 45s internal poll
// ceiling ever being the bottleneck.
const FUNCTION_MAX_DURATION_S = 300;
export const config = {
  runtime: "nodejs",
  maxDuration: 300, // MUST be a literal — Vercel statically parses this `config` export and cannot resolve an identifier (keep in sync with FUNCTION_MAX_DURATION_S above)
};

// #5: per-tool wall-clock budget, set a few seconds UNDER maxDuration. If a tool
// somehow runs past this (a primitive that ignored its own ceiling, an upstream
// stall), we throw a structured NovadaError the catch turns into a JSON-RPC error
// envelope — the client NEVER sees the bare HTTP 504 Vercel emits on a hard kill,
// which is not valid JSON-RPC and breaks MCP clients. The tool-level config.ts
// ceilings (≤50s) are the primary guard; this is defense in depth.
const TOOL_WALL_CLOCK_MS = (FUNCTION_MAX_DURATION_S - 4) * 1000; // ~296s after TOW2-257 raise

// Scrape-specific cap: novada_scrape's internal POLL_TIMEOUT_MS (45s) + submit overhead
// normally completes well under the function wall-clock. This guard fires only if the
// upstream stalls past all tool-level ceilings. The message is scrape-aware: it mentions
// task_id resume so the caller does NOT lose the in-flight task and can resume for free.
// The platform-scraper family (novada_scrape_amazon and its siblings) shares scrape.ts's
// same submit/poll engine, so they get the same resume-hint — derived from
// PLATFORM_SCRAPER_TOOLS (not hand-listed) so a new platform config is covered with zero
// edits here, mirroring npm-package's src/index.ts SCRAPE_GROUP derivation.
const PLATFORM_SCRAPER_NAMES: ReadonlySet<string> = new Set(PLATFORM_SCRAPER_TOOLS.map((t) => t.toolDefinition.name));
const SCRAPE_TOOLS = new Set([
  "novada_scrape",
  "novada_scraper_submit",
  ...PLATFORM_SCRAPER_NAMES,
]);

/**
 * Marks NovadaError instances thrown by withWallClock's OWN ceiling timeout
 * (below) — as opposed to a genuine upstream TASK_PENDING (scrape poll still
 * running). Both share NovadaErrorCode.TASK_PENDING (a structural defect noted
 * in the roundtable doc §6, #15/#16 — fixing it properly is WS-B/npm-package
 * work), so this WeakSet is the WS-A-only signal telemetry uses to tell them
 * apart: see gateway_ceiling_hit in scheduleToolEvent below.
 */
const GATEWAY_CEILING_ERRORS = new WeakSet<object>();

/**
 * Race a tool promise against the wall-clock budget. On timeout, reject with a
 * structured NovadaError (TASK_PENDING — transient + retryable) so the call still
 * returns a JSON-RPC error envelope instead of being hard-killed into a bare 504.
 * For scrape tools: include task_id resume hint and no-recharge reminder.
 */
function withWallClock<T>(toolName: string, p: Promise<T>, policy: SurfacePolicy): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const isScrape = SCRAPE_TOOLS.has(toolName);
      // A platform scraper resumes on itself (each has its own task_id param);
      // novada_scrape and its legacy submit alias resume on novada_scrape.
      const resumeTool = PLATFORM_SCRAPER_NAMES.has(toolName) ? toolName : "novada_scrape";
      const agent_instruction = isScrape
        ? `The scrape task was still running when the hosted endpoint hit its wall-clock budget. ` +
          `If the tool returned a task_id before this error, re-call ${resumeTool} with that task_id ` +
          `(no new charge — it skips re-submit and goes straight to polling). ` +
          `If no task_id was returned, retry the call.` +
          (policy.mentionLocalServer
            ? ` For operations that reliably exceed the hosted cap, use the local MCP server ` +
              `(\`npx novada-mcp\`) which has no per-call wall-clock limit.`
            : "")
        : policy.directFetch
          // Direct-fetch surfaces list no render param: name only the params they list.
          ? `The hosted endpoint wall-clock budget (${TOOL_WALL_CLOCK_MS / 1000}s) was reached. ` +
            `Retry with a narrower request (fewer URLs, or a smaller max_pages / limit / max_depth).`
          : `The hosted endpoint wall-clock budget (${TOOL_WALL_CLOCK_MS / 1000}s) was reached. ` +
          `Retry with a narrower request (fewer URLs, render="static", a smaller depth/limit)` +
          (policy.mentionLocalServer
            ? `, or run the local MCP server (\`npx novada-mcp\`) which has no per-call wall-clock cap.`
            : ".");
      const ceilingError = new NovadaError({
        code: NovadaErrorCode.TASK_PENDING,
        message: `${toolName} exceeded the hosted ${TOOL_WALL_CLOCK_MS / 1000}s time budget and was stopped before the function timed out.`,
        agent_instruction,
        retryable: true,
      });
      GATEWAY_CEILING_ERRORS.add(ceilingError);
      reject(ceilingError);
    }, TOOL_WALL_CLOCK_MS);
  });
  return Promise.race([p, guard]).finally(() => clearTimeout(timer)) as Promise<T>;
}

// ─── Env shape (read from process.env on Vercel) ─────────────────────────────
// Required env vars:
//   KV_REST_API_URL           ← auto-injected when KV store is linked
//   KV_REST_API_TOKEN         ← auto-injected when KV store is linked
//   STUB_AUTH_WARNING_ACCEPTED ← "true" to unlock the worker (stub gate)
//   RATE_LIMIT_PER_MIN        ← per-IP rate limit (default 60)
//   LOG_LEVEL                 ← "info" | "silent"
//   NOVADA_API_BASE           ← https://api.novada.com (informational)
// FREE_PLAN_MONTHLY_QUOTA is OBSOLETE (owner decision 2026-10-29: the monthly
// free-call cap was removed entirely) — no longer read; safe to delete from
// Vercel's env vars whenever convenient.
interface Env {
  NOVADA_API_BASE: string;
  LOG_LEVEL: string;
  STUB_AUTH_WARNING_ACCEPTED?: string;
  RATE_LIMIT_PER_MIN?: string;
  /** Base64 (std) 32-byte AES-256-GCM key for at-rest encryption of the caller's
   *  Novada API key inside OAuth code/token KV records — see api/_oauth.ts. */
  OAUTH_ENC_KEY?: string;
}

function readEnv(): Env {
  return {
    NOVADA_API_BASE: process.env.NOVADA_API_BASE || "https://api.novada.com",
    LOG_LEVEL: process.env.LOG_LEVEL || "info",
    STUB_AUTH_WARNING_ACCEPTED: process.env.STUB_AUTH_WARNING_ACCEPTED,
    RATE_LIMIT_PER_MIN: process.env.RATE_LIMIT_PER_MIN,
    OAUTH_ENC_KEY: process.env.OAUTH_ENC_KEY,
  };
}

// ─── OAuth deps wiring (mcp.ts is the DI root for api/_oauth.ts) ─────────────
/**
 * Wire _oauth.ts's OAuthDeps to the real Vercel KV client and the existing
 * validateToken wallet-probe (same verification /mcp auth already performs) —
 * _oauth.ts stays import-free and unit-testable; this is its ONLY real caller.
 */
function buildOAuthDeps(env: Env): OAuthDeps {
  return {
    kvGet: (key) => kv.get(key),
    kvSet: (key, value, opts) => kv.set(key, value, opts),
    kvGetDel: (key) => kv.getdel(key),
    kvIncr: (key) => kv.incr(key),
    kvExpire: (key, seconds) => kv.expire(key, seconds),
    verifyKey: (apiKey) => validateToken(apiKey, env),
    encKeyB64: env.OAUTH_ENC_KEY,
    issuerOverride: process.env.OAUTH_ISSUER,
    surfaceResourcePaths: SURFACE_RESOURCE_PATHS,
    appHostRules: APP_LABEL_HOST_RULES,
  };
}

// ─── Server-key neutralization (TOW2-249) ────────────────────────────────────
// OWNER DECISION: on the hosted endpoint the customer pays for their OWN Novada
// consumption from their OWN key (the URL ?token= / Bearer). The server account
// must NEVER fund a caller's upstream calls.
//
// The vendored tool logic resolves upstream credentials through a chain that
// falls back to server env vars when the request-scoped caller key is absent:
//   • _core/developer_api.getDeveloperApiKey()  → NOVADA_DEVELOPER_API_KEY ?? NOVADA_API_KEY
//   • utils/credentials.getWebUnblockerKey()     → … ?? NOVADA_WEB_UNBLOCKER_KEY ?? NOVADA_API_KEY
//   • utils/credentials.resolveProxyCredentials()→ NOVADA_PROXY_* (env creds even take PRIORITY)
//   • utils/credentials.resolveBrowserWs()       → … ?? NOVADA_API_KEY  (does NOT read store.apiKey)
// A hosted dispatch that dropped the caller key (novada_browser / novada_proxy —
// core.dispatch calls them without the apiKey arg) would otherwise silently bill
// the SERVER account through one of these fallbacks.
//
// Rather than fork tool logic (it has one home — npm-package/src), we make the
// server-owned consumption creds physically unreachable IN THIS PROCESS: strip
// them from process.env once at module load so the ONLY key any resolver can find
// is the caller's, carried via the AsyncLocalStorage store (withCredentials) and
// the explicit dispatch arg. Idempotent (same server value every request) and
// serverless-isolate-safe. Ops/transport vars (KV_*, SENTRY_*, RATE_LIMIT_*,
// STUB_AUTH_*, FREE_PLAN_*) are untouched.
//
// NOVADA_BROWSER_WS is captured first so the error-path redactor keeps its
// exact-string scrub (the generic user:pass@host + *.novada.com rules still apply
// regardless). To re-introduce a deliberate server-funded free tier, do it via a
// NEW explicitly-named var — never by restoring these consumption fallbacks.
const SERVER_BROWSER_WS_SNAPSHOT = process.env.NOVADA_BROWSER_WS?.trim() || "";
const SERVER_CONSUMPTION_ENV_VARS = [
  "NOVADA_API_KEY",
  "NOVADA_DEVELOPER_API_KEY",
  "NOVADA_WEB_UNBLOCKER_KEY",
  "NOVADA_BROWSER_WS",
  "NOVADA_PROXY_USER",
  "NOVADA_PROXY_PASS",
  "NOVADA_PROXY_ENDPOINT",
  "NOVADA_RESIDENTIAL_PROXY_USER",
  "NOVADA_RESIDENTIAL_PROXY_PASS",
  "NOVADA_RESIDENTIAL_PROXY_ENDPOINT",
  // proxy_static.js / proxy_dedicated.js read these directly from process.env — each
  // holds IP:PORT:USER:PASS lines. Neither is set on hosted today (no live leak), but
  // an operator setting one later would silently reopen a server-funded + credential-
  // disclosure path, so strip them to honor "server consumption creds unreachable".
  "NOVADA_STATIC_PROXY_LIST",
  "NOVADA_DEDICATED_PROXY_LIST",
  "NOVADA_AUTH_USER",
  "NOVADA_AUTH_PASS",
] as const;

function stripServerConsumptionCreds(): void {
  for (const name of SERVER_CONSUMPTION_ENV_VARS) {
    if (name in process.env) delete process.env[name];
  }
}
// Run once at cold start — before any request resolves a tool credential.
stripServerConsumptionCreds();

// ─── Tool catalog — DERIVED from core's single source of truth ───────────────
// Every tool hosted exposes (name/description/inputSchema/annotations) comes straight
// from CORE_TOOLS (npm-package/src/core.ts's `TOOLS`, itself filtered from
// `_TOOL_DEFINITIONS` down to the registered/visible set — see that file's docstring).
// No hand-curated duplicate listing: the platform-scraper family (novada_scrape_amazon
// and its 15 siblings) is included automatically because core spreads
// PLATFORM_SCRAPER_DEFS into `_TOOL_DEFINITIONS`. HOSTED_HIDDEN (below) is the ONLY
// deliberate exclusion — every other core tool is visible on hosted by default.
//
// `title` is MCP-optional display metadata core doesn't carry (core.ts's shape is
// name/description/inputSchema/annotations only) — preserve the hand-picked titles
// customers already see for the original 15 tools, and derive a readable title for
// every other tool (the newly-visible platform scrapers, primarily) from its name so
// nothing ships titleless.
const TOOL_TITLES: Record<string, string> = {
  novada_search: "Web Search",
  novada_extract: "Content Extractor",
  novada_crawl: "Site Crawler",
  novada_research: "Deep Research",
  novada_map: "URL Mapper",
  novada_scrape: "Platform Scraper",
  novada_browser: "Browser Automation",
  novada_proxy: "Proxy Credentials",
  novada_discover: "Tool Discovery",
  novada_ai_monitor: "AI Brand Monitor",
  novada_monitor: "Page Change Monitor",
  novada_setup: "Setup & Configuration",
  novada_account: "Account & Billing",
  novada_proxy_account_list: "Proxy Account List",
  novada_proxy_account_create: "Proxy Account Create",
};

// Brand names whose correct capitalization isn't plain Titlecase-per-word — used by
// deriveTitle below so the 15 platform-scraper tools ("novada_scrape_<platform>")
// get correctly-branded titles instead of "Duckduckgo" / "Youtube" / "Github" /
// "Linkedin" / "Tiktok". Keyed by the lowercase platform segment (the tool name
// with the "novada_scrape_" prefix stripped).
const TITLE_BRAND_MAP: Record<string, string> = {
  amazon: "Amazon",
  google: "Google",
  bing: "Bing",
  duckduckgo: "DuckDuckGo",
  yandex: "Yandex",
  youtube: "YouTube",
  instagram: "Instagram",
  facebook: "Facebook",
  tiktok: "TikTok",
  x: "X",
  walmart: "Walmart",
  shein: "SHEIN",
  linkedin: "LinkedIn",
  github: "GitHub",
  perplexity: "Perplexity",
};

/** e.g. "novada_scrape_amazon" -> "Scrape Amazon", "novada_scrape_duckduckgo" ->
 *  "Scrape DuckDuckGo". Fallback for any tool without a hand-picked title above —
 *  used today by the 15 platform-scraper tools. Brand words use TITLE_BRAND_MAP's
 *  correct capitalization instead of plain per-word Titlecase. */
function deriveTitle(name: string): string {
  return name
    .replace(/^novada_/, "")
    .split("_")
    .map((w) => {
      const lower = w.toLowerCase();
      if (TITLE_BRAND_MAP[lower]) return TITLE_BRAND_MAP[lower];
      return w.length ? w[0].toUpperCase() + w.slice(1) : w;
    })
    .join(" ");
}

// ─── Hosted-hidden tools ──────────────────────────────────────────────────────
// Tools present in core's catalog that are deliberately NOT surfaced on hosted —
// either architecturally impossible on Vercel's serverless isolates, or WRITE /
// destructive / meaningless-when-stateless and never ported to hosted:
//   - novada_browser_flow  — keeps a persistent WS session across MULTIPLE tool
//     calls, which a per-request serverless isolate cannot hold.
//   - novada_browser — CORRECTION (connector-review live-verify, 2026-10):
//     this comment previously claimed "novada_browser itself IS enabled: one-shot
//     CDP to Novada's remote cloud browser works — verified 2026-07-03." That was
//     true before the 2026-09-21 runtime-capability guard shipped (src/utils/
//     runtime.ts's isBrowserAvailableOnRuntime() / src/tools/browser.ts:116's
//     `if (isHostedEnvironment() && DEPLOYMENT_SUPPORTS_WS !== "true") return
//     browserUnavailableOnRuntimeMessage();`). On THIS runtime (Vercel serverless,
//     DEPLOYMENT_SUPPORTS_WS unset), every real browser action (anything but the
//     two local bookkeeping actions close_session/list_sessions, which need no
//     connection) now unconditionally returns "## Browser Mode Unavailable" —
//     live-reconfirmed against mcp.novada.com. A tool that can never succeed with
//     valid input fails Anthropic's connector review ("every tool must return a
//     successful response when called with valid parameters"), so it moved here,
//     alongside novada_browser_flow (its CDP-session sibling with the identical
//     architectural limitation). Re-enabling either requires deploying this
//     endpoint on a runtime whose RUNTIME.kind is "hosted" (config.ts, round 8) —
//     a long-lived Node server that declares NOVADA_RUNTIME_KIND=hosted, like
//     EC2's server.mts — not a code change here.
//   - novada_site_copy     — writes files to disk; Vercel's function FS is read-only.
//   - novada_ip_whitelist, novada_capture_apikey — WRITE/destructive account-mutation
//     actions (whitelist edits, API-key rotation) never ported to the hosted gateway.
//   - novada_session_stats, novada_search_feedback — in-memory, per-process state
//     that resets on every serverless invocation; exposing them on hosted would be
//     misleading (always reports empty/zero).
//   - novada_verify — never surfaced on the hosted default tool listing historically;
//     still fully dispatchable by name (see HOSTED_ROUTABLE_ALIASES below).
// This is now the ONLY exclusion list — TOOLS derives from core, so anything NOT
// listed here that core registers is visible on hosted by default.
//
// novada_static_ip_mgmt was REMOVED from this set 2026-11-01 (owner decision,
// option A): its plain read-only actions ("list"/"export", masked
// credentials) are served on hosted exactly like any other tool. Its two
// billable WRITE actions, "open" and "renew", are STILL refused on hosted,
// and so — per a 2026-11-01 FOLLOW-UP, FINAL owner decision — is
// "reveal_credentials": real dial credentials need a human-in-the-loop
// confirmation (MCP elicitation) the stateless hosted endpoint cannot
// perform (see the dispatch-call comment below), and an agent-carried
// approval_token alone is not an acceptable substitute, so it is refused
// outright rather than served with a weaker guarantee than the local server
// gives. All three are refused at the ACTION level, inside npm-package/src/
// tools/static_ip_mgmt.ts's own assertActionAvailableOnRuntime() (thrown as a
// NovadaError, caught by the generic `error instanceof NovadaError` branch
// below — no mcp.ts fork of tool behavior), not via this whole-tool hiding
// mechanism. See that function's doc comment for the full rationale.
//
// NOTE: novada_scraper_task_mgmt is NOT listed here even though it's also
// never-ported — it's already invisible in raw TOOLS (npm core hides it as one
// of its OWN HIDDEN_ALIASES, unrelated to hosted policy), so it would never be a
// real member of the CORE_TOOLS-minus-HOSTED_HIDDEN derivation this Set's size is
// pinned against elsewhere (test/tool-catalog-derivation.test.mjs). Its
// exclusion from HOSTED_ROUTABLE_ALIASES is handled by
// HOSTED_NEVER_ROUTABLE_NPM_ALIASES below instead.
// B6 (#44): the 8 names themselves now live in EXACTLY ONE place —
// discover.ts's `HOSTED_HIDDEN_TOOLS` (imported above) — not here AND there.
// Before this fix, npm-package's own `novada_discover` listing (which needs
// to know hosted's hidden set to render its "hosted vs local" note, since it
// has no access to this file) carried an independently-maintained mirror of
// this exact array with a comment saying "keep in sync" and no
// compiler-enforced link; a future addition here with no matching edit there
// (or vice versa) would silently drift. `new Set(...)` is the only
// hosted-specific thing left — a Set, not an array, for O(1) `.has()` checks
// at every site below.
const HOSTED_HIDDEN = new Set(HOSTED_HIDDEN_TOOLS);

// Round 4 (S1-connector, F1 — CLASS fix, independent judge 2026-10-13): the
// REAL set of tool names this hosted deployment lists — used ONLY to resolve
// each description's `{{sibling:toolName}}...{{/sibling}}` spans (see
// npm-package's _core/description_surface.ts) so a description never
// recommends a sibling tool (e.g. novada_crawl recommending novada_site_copy)
// that hosted can't actually list/dispatch. Deliberately the STRICT hosted-
// visible set (CORE_TOOLS names minus HOSTED_HIDDEN) — NOT unioned with
// HOSTED_ROUTABLE_ALIASES below: a dispatch-only alias (e.g. novada_verify)
// is not a real entry in hosted's OWN tools/list either, so a sibling mention
// of it would be exactly as inaccurate as mentioning a fully-unported tool.
const HOSTED_AVAILABLE_FOR_SIBLING_MENTIONS: ReadonlySet<string> = new Set(
  CORE_TOOLS.map((t) => t.name).filter((n) => !HOSTED_HIDDEN.has(n)),
);
// Re-renders every description against HOSTED's own availability (CORE_TOOLS's
// descriptions were already rendered once for npm's OWN surface — see core.ts's
// `export const TOOLS = buildToolsForSurface(REGISTERED_TOOL_NAMES)` — so hosted
// calls buildToolsForSurface() a SECOND, independent time here rather than
// re-parsing CORE_TOOLS's already-resolved text, which no longer carries the
// `{{sibling:}}` markup to re-resolve).
const CORE_TOOLS_FOR_HOSTED = buildToolsForSurface(HOSTED_AVAILABLE_FOR_SIBLING_MENTIONS, "hosted");

const TOOLS = CORE_TOOLS_FOR_HOSTED.map((t) => ({
  name: t.name,
  title: TOOL_TITLES[t.name] ?? deriveTitle(t.name),
  description: t.description,
  inputSchema: t.inputSchema,
  annotations: t.annotations,
}));

// ─── Hidden-alias allowlist (fail-safe — explicit opt-in) ────────────────────
// Backward-compat ALIASES that must route silently on hosted = fold-targets +
// the proxy/verify/scraper names hosted hides but still serves. NOT every tool
// core can dispatch — the never-ported tools above (site_copy, ip_whitelist,
// static_ip_mgmt, capture_apikey, scraper_task_mgmt, session_stats,
// search_feedback) stay refused-by-default. A NEW core tool is refused until
// explicitly opted in here (fail-safe direction). Some of the excluded names are
// billable/mutating WRITE actions (static_ip_mgmt spends money, ip_whitelist
// mutates the account) and site_copy writes to the read-only serverless FS —
// auto-exposing them would be a security/billing regression.
// NPM_HIDDEN_ALIASES is npm core's own "dispatched-but-unlisted" set (health*,
// wallet*, plan, traffic, capture_logs, account_summary, unblock, 6 proxy type
// variants, 4 scraper stubs — 19 total) — a classification about npm's OWN
// ListTools output, independent of hosted's never-ported policy above. One of
// those 4 scraper stubs, novada_scraper_task_mgmt, is ALSO one of the
// never-ported tools named in the comment above — spreading NPM_HIDDEN_ALIASES
// unfiltered let it ride through as routable (TOW2-349: canary run 31300731838
// caught it dispatching instead of refusing with TOOL_NOT_ENABLED). Enumerate
// any such overlaps here — one row per name, a table not a branch — so a
// future npm hidden alias that also belongs to hosted's never-ported set is
// excluded the same way instead of leaking through again.
const HOSTED_NEVER_ROUTABLE_NPM_ALIASES = new Set(["novada_scraper_task_mgmt"]);
const HOSTED_ROUTABLE_ALIASES = new Set<string>([
  ...[...NPM_HIDDEN_ALIASES].filter((n) => !HOSTED_NEVER_ROUTABLE_NPM_ALIASES.has(n)),
  "novada_verify",
]);
// NOTE: base this on the hosted-VISIBLE set (TOOLS minus HOSTED_HIDDEN), NOT raw
// TOOLS. TOOLS is core's full 37-tool catalog (unfiltered) — a tool that is BOTH
// in HOSTED_ROUTABLE_ALIASES and a real core tool (novada_verify: routable +
// HOSTED_HIDDEN) is still present in raw TOOLS, so filtering against raw TOOLS
// would wrongly conclude it's "already visible" and drop it from this set —
// making a direct CallTool("novada_verify") fall through to the
// hidden/unwired-on-hosted guard below and get refused with TOOL_NOT_ENABLED.
const listedOnHosted = new Set(TOOLS.filter((t) => !HOSTED_HIDDEN.has(t.name)).map((t) => t.name));
const HOSTED_HIDDEN_ALIASES: ReadonlySet<string> = new Set(
  [...HOSTED_ROUTABLE_ALIASES].filter((n) => !listedOnHosted.has(n)),
);

// ─── Tool-set filtering (?tools= / ?groups=) ─────────────────────────────────
// Lets a client request a slim toolset, e.g. ?groups=search,scrape or
// ?tools=novada_search,novada_scrape. Matches BrightData's ?groups= pattern.
// Fewer tools = less token overhead in the agent's context window.
const TOOL_GROUPS: Record<string, string[]> = {
  core: ["novada_search", "novada_extract", "novada_crawl", "novada_research", "novada_map", "novada_scrape", "novada_setup", "novada_account", "novada_monitor", "novada_discover"],
  // Search engines: novada_search (SERP aggregator) + the 4 direct per-engine scrapers.
  search: ["novada_search", "novada_scrape_google", "novada_scrape_bing", "novada_scrape_duckduckgo", "novada_scrape_yandex"],
  scrape: ["novada_scrape", "novada_extract"],
  scraper: ["novada_scrape", "novada_extract"],   // alias of `scrape` — matches npm group key so NOVADA_GROUPS config is portable across surfaces
  crawl: ["novada_crawl", "novada_map"],
  research: ["novada_research", "novada_discover", "novada_ai_monitor", "novada_monitor"],
  proxy: ["novada_proxy"],
  // 0.9.9: novada_account replaces the 7 folded billing tools in this group
  account: ["novada_account", "novada_proxy_account_list", "novada_proxy_account_create"],
  // "browser" REMOVED (S1-connector round 2 / H1, independent review): both of
  // its members (novada_browser, novada_browser_flow) are HOSTED_HIDDEN, so the
  // group was a live reachability trap — a client connecting with ?groups=browser
  // got an endpoint where EVERY real tool call failed with TOOL_NOT_ENABLED
  // (resolveAllowedTools built {novada_setup, novada_browser, novada_browser_flow},
  // size 3, so the "matched nothing real -> fall back to core" guard below never
  // triggered), with nothing in the response explaining the group itself was
  // structurally dead. Deleting the key (rather than leaving an empty/dead entry)
  // means ?groups=browser now takes the SAME "name an unknown group" path any
  // other typo already takes: TOOL_GROUPS["browser"] ?? [] contributes nothing,
  // allowed.size stays <=1 (just novada_setup), and the existing fallback below
  // grants the `core` group instead of a wholly non-functional endpoint.
  // ── BD-style platform-family groups (new — slim to one vertical's tools) ────
  // The SHEIN scraper tool was REMOVED (S1-connector Round 3, 2026-10-13): SHEIN's
  // 5/5 catalog ops are now backend_broken, so that tool is no longer
  // registered (platform_scraper.ts's empty-working-op-set exclusion). Unlike H1's
  // browser group, this was never a reachability trap on its own (ecommerce still
  // had 2 OTHER real members, so the <=1 fallback guard never triggered) — but a
  // TOOL_GROUPS entry naming a tool that doesn't exist is the same class of dead
  // reference, caught by tool-catalog-derivation.test.mjs's "every TOOL_GROUPS
  // member is a real CORE_TOOLS entry (no ghost name)" test.
  ecommerce: ["novada_scrape_amazon", "novada_scrape_walmart"],
  // LinkedIn wasn't in the SOP's suggested split; grouped under `social` here (Bright
  // Data itself files LinkedIn under social-media datasets, not a separate bucket).
  social: ["novada_scrape_instagram", "novada_scrape_facebook", "novada_scrape_tiktok", "novada_scrape_x", "novada_scrape_youtube", "novada_scrape_linkedin"],
  dev: ["novada_scrape_github"],
  ai: ["novada_scrape_perplexity", "novada_ai_monitor"],
  // ── F-1/F-7 audit (W-B1) — canonical 4-way registry partition (core/scrapers/
  // account/meta), mirroring npm-package's src/tools/registry.ts GROUP_TOOL_NAMES.
  // Added ADDITIVELY: "core" and "account" ABOVE already exist with a DIFFERENT,
  // pre-existing, product-curated scope (10 and 3 tools respectively) — redefining
  // either would silently change behavior for hosted customers already using
  // ?groups=core/?groups=account, so this audit deliberately does NOT touch them.
  // Only the two NEW, non-colliding keys below are added:
  //   - "scrapers" = novada_scrape + all 15 novada_scrape_<platform> siblings (the
  //     registry's full "scrapers" bucket — none are HOSTED_HIDDEN, so this exactly
  //     matches local's existing NOVADA_GROUPS="scrape"/"scraper" tool SET).
  //   - "meta" = discovery/setup tools — narrowed to the hosted-VISIBLE subset of
  //     the registry's 4-tool "meta" bucket: novada_session_stats and
  //     novada_search_feedback are HOSTED_HIDDEN (in-memory state that resets every
  //     serverless invocation — see HOSTED_HIDDEN's docstring above) and must NOT
  //     be listed in any TOOL_GROUPS array (guarded by
  //     test/tool-catalog-derivation.test.mjs's "no HOSTED_HIDDEN tool is reachable
  //     through any TOOL_GROUPS entry" test).
  scrapers: ["novada_scrape", ...PLATFORM_SCRAPER_TOOLS.map((t) => t.toolDefinition.name)],
  meta: ["novada_discover", "novada_setup"],
};
// Built from the hosted-VISIBLE set (TOOLS minus HOSTED_HIDDEN), not raw TOOLS —
// otherwise a HOSTED_HIDDEN tool name (e.g. ?tools=novada_ip_whitelist) would pass
// this validation and get added to the caller's allowed-tool set, even though it's
// never dispatchable on hosted. Tools that must stay dispatchable-by-name despite
// being hidden from listing (novada_verify) route through HOSTED_HIDDEN_ALIASES
// instead — that check is independent of ALL_TOOL_NAMES/resolveAllowedTools.
const ALL_TOOL_NAMES = new Set(TOOLS.filter((t) => !HOSTED_HIDDEN.has(t.name)).map((t) => t.name));

// ─── Per-client tool surfaces (see ./_surface.ts) ────────────────────────────
/** One tools/list entry. `annotations` holds the boolean hints, plus `title` on a surface with titleInAnnotations. */
type ListedTool = Omit<(typeof TOOLS)[number], "annotations"> & { annotations: Record<string, boolean | string> };

// A non-default surface lists a SUBSET of the hosted catalog. Its descriptions
// are re-rendered against its OWN tool set, so a sibling span naming a tool it
// does not list (novada_scrape, novada_map, …) is stripped there exactly the way
// HOSTED_HIDDEN tools are stripped on the default surface; then the surface's
// annotation rules apply. Built once at module load. A surface naming a tool the
// hosted catalog does not serve throws here, so a bad list fails the instance's
// startup (and deploy-ec2.sh's health gate rolls it back) instead of silently
// serving a shorter list.
function buildSurfaceTools(policy: SurfacePolicy): ListedTool[] {
  if (!policy.tools) return TOOLS;
  const names = policy.tools;
  const notServed = [...names].filter((n) => !ALL_TOOL_NAMES.has(n));
  if (notServed.length > 0) {
    throw new Error(`surface lists tools the hosted catalog does not serve: ${notServed.join(", ")}`);
  }
  return buildToolsForSurface(names, "hosted")
    .filter((t) => names.has(t.name))
    .map((t) => {
      const presentation = policy.toolPresentation?.[t.name];
      const title = presentation?.title ?? TOOL_TITLES[t.name] ?? deriveTitle(t.name);
      const hints = applyAnnotationRules(t.name, t.annotations, policy.annotationRules);
      return {
        name: t.name,
        title,
        description: presentation ? presentation.description : t.description,
        inputSchema: presentation ? presentSchema(t.name, t.inputSchema, presentation) : t.inputSchema,
        // One source for both places, written last: annotations.title can never differ from the top-level title.
        annotations: policy.titleInAnnotations ? { ...hints, title } : hints,
      };
    });
}

/**
 * A surface's rewrite of one tool's input schema: ONLY the params its
 * presentation lists survive (every other property — e.g. render/proxy/browser
 * modes — is dropped from the listing AND rejected at call time by
 * presentationArgError), with description/enum/default overrides applied.
 * Throws at module load when a listed param is not in the catalog schema, so a
 * stale presentation fails startup instead of advertising a param that no
 * longer exists.
 */
function presentSchema(toolName: string, schema: (typeof TOOLS)[number]["inputSchema"], presentation: ToolPresentation): (typeof TOOLS)[number]["inputSchema"] {
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const out: Record<string, Record<string, unknown>> = {};
  for (const [param, override] of Object.entries(presentation.params)) {
    const base = props[param];
    if (!base) throw new Error(`surface presentation for ${toolName} lists param '${param}' the catalog schema does not have`);
    const next: Record<string, unknown> = { ...base };
    if (override?.description !== undefined) next.description = override.description;
    if (override?.enum !== undefined) next.enum = [...override.enum];
    if (override?.default !== undefined) next.default = override.default;
    out[param] = next;
  }
  const required = Array.isArray(schema.required) ? (schema.required as string[]).filter((r) => r in out) : undefined;
  return { ...schema, properties: out, ...(required && required.length > 0 ? { required } : { required: undefined }) } as (typeof TOOLS)[number]["inputSchema"];
}

/**
 * Call-time enforcement of a surface presentation: an argument the surface
 * does not list, or an enum value outside its narrowed enum, is rejected
 * BEFORE dispatch (no upstream call). Returns the clean error text, or null.
 */
function presentationArgError(presentation: ToolPresentation, args: Record<string, unknown>): string | null {
  for (const [key, value] of Object.entries(args)) {
    if (!Object.prototype.hasOwnProperty.call(presentation.params, key)) {
      return `Error [INVALID_PARAMS]: parameter '${key}' is not accepted by this tool on this endpoint.\nagent_instruction: Use only the parameters listed in this tool's inputSchema.`;
    }
    const allowed = presentation.params[key]?.enum;
    if (allowed && value !== undefined && !allowed.includes(String(value))) {
      return `Error [INVALID_PARAMS]: parameter '${key}' must be one of: ${allowed.join(", ")}.\nagent_instruction: Use only the values listed in this tool's inputSchema.`;
    }
  }
  return null;
}

const SURFACE_TOOLS: Readonly<Record<HostedSurface, ListedTool[]>> = {
  default: TOOLS,
  openai: buildSurfaceTools(SURFACE_POLICIES.openai),
  claude: buildSurfaceTools(SURFACE_POLICIES.claude),
};
const NO_ALIASES: ReadonlySet<string> = new Set();
/** Surface MCP paths (e.g. /claude/mcp) — each is its own OAuth protected resource (see _oauth.ts). */
const SURFACE_RESOURCE_PATHS: ReadonlySet<string> = new Set(SURFACE_PATH_RULES.map((r) => r.path));

/**
 * Resolve the allowed-tool set from URL params. Returns null = no filter (all tools).
 * `tools` accepts full names (novada_search) or short names (search). `groups`
 * accepts category keys from TOOL_GROUPS. novada_setup is always allowed (auth-free helper).
 */
function resolveAllowedTools(url: URL): Set<string> | null {
  const toolsParam = url.searchParams.get("tools");
  const groupsParam = url.searchParams.get("groups");
  if (!toolsParam && !groupsParam) {
    // Default: expose ALL tools (minus HOSTED_HIDDEN, filtered in buildServer) so a first-time
    // chatbox user can discover + use every product — extract, proxy, scraper, account —
    // without knowing to pass ?groups=. Slim with ?groups=core or ?tools=…
    // when a smaller context window is preferred.
    return null;
  }
  const allowed = new Set<string>(["novada_setup"]);
  if (groupsParam) {
    const groups = groupsParam.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    // "all" = no filter, expose every tool
    if (groups.includes("all")) return null;
    for (const g of groups) {
      (TOOL_GROUPS[g] ?? []).forEach((n) => allowed.add(n));
    }
  }
  if (toolsParam) {
    for (const raw of toolsParam.split(",").map((s) => s.trim()).filter(Boolean)) {
      const full = raw.startsWith("novada_") ? raw : `novada_${raw}`;
      if (ALL_TOOL_NAMES.has(full)) allowed.add(full);
    }
  }
  // If params were given but matched nothing real, fall back to core (not all — a typo shouldn't
  // grant broader access than no params at all).
  if (allowed.size <= 1) {
    return new Set([...TOOL_GROUPS["core"], "novada_setup"]);
  }
  return allowed;
}

// ─── Token auth ───────────────────────────────────────────────────────────────
interface TokenInfo {
  valid: boolean;
}

// Root-cause incident: a misconfigured connector carried a format-valid token
// belonging to a DIFFERENT Novada account. The old format-only check accepted
// it and silently proxied every call to the wrong account — nobody noticed
// until they inspected their wallet balance. Real verification below closes
// that gap: a real upstream call, cheap/fast, that fails loudly on rejection.
const TOKEN_VERIFY_TIMEOUT_MS = 3_500;

// Hosted runs stateless-per-request (no session reuse across calls — see module
// header), so without a cache EVERY tool call from EVERY customer would pay a live
// upstream round-trip to api-m.novada.com just to re-confirm a key it already
// confirmed moments ago. This short-TTL cache reuses the last EXPLICIT upstream
// verdict (pass or explicit reject) so repeat calls from the same key skip the
// upstream call entirely and pay only a KV read (same infra already used for the
// quota/rate-limit counters below — no second caching technology introduced).
// TTL picked in the middle of the 60-120s range: long enough to absorb a hot
// key's typical per-minute call burst, short enough that a key disabled mid-session
// is re-checked well within the same working session.
const TOKEN_VERIFY_CACHE_TTL_S = 90;

interface CachedTokenVerify {
  valid: boolean;
  verified: boolean;
}

/**
 * Fail-open wrapper for a KV call on the live request path (rate-limit
 * gates). If `op` throws (Upstash/Vercel-KV network error, timeout, etc.), the
 * failure is logged and `fallback` is returned instead of propagating — the
 * SAME policy every other KV call in this file already follows
 * (cacheTokenVerify below, validateToken's cached-verdict read,
 * maybeGetFirstRunNoticeHosted): "a KV hiccup must never crash a tool call
 * into a bare, non-compliant transport error." That bare error is exactly
 * `{"code":-32603,"message":"fetch failed"}` — the MCP SDK's own
 * handler-rejection path (no agent_instruction, no structured content),
 * which is precisely what Anthropic's "generic errors... fail review" rule
 * targets. rateLimitExceeded/perIpMinuteCapExceeded's own `kv.incr`/
 * `kv.expire` calls were the one class of KV call this guard was NOT applied
 * to (S1-connector round 2 / C1 — traced by an independent review from the
 * 2026-10 golden-baseline capture, which caught every billable tool
 * returning that bare error when KV was unreachable in the capturing
 * environment; the quota counter this historically also guarded,
 * decrementQuota, was removed 2026-10-29 along with the monthly free-call cap).
 */
async function kvFailOpen<T>(evt: string, fallback: T, op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (err) {
    console.error(JSON.stringify({
      evt,
      msg: "KV call failed on the request path — failing open (never block a legitimate call on our own infra hiccup)",
      error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
    }));
    return fallback;
  }
}

/** Best-effort cache write — a KV hiccup here must never block the auth decision already made. */
async function cacheTokenVerify(cacheKey: string, result: CachedTokenVerify): Promise<void> {
  try {
    await kv.set(cacheKey, result, { ex: TOKEN_VERIFY_CACHE_TTL_S });
  } catch {
    /* best-effort — a caching failure must not surface over the (already-decided) auth result */
  }
}

/**
 * Validate a Novada API key: format check, then a REAL upstream probe against
 * the wallet-balance endpoint (the same cheap "does this key work" call
 * novada_setup already uses — one lightweight read, no side effects), fronted
 * by a short-TTL cache of the last explicit verdict (see TOKEN_VERIFY_CACHE_TTL_S).
 *
 * - Format invalid → reject immediately, no upstream call, no cache read/write.
 * - Cache hit (valid TTL) → reuse the last explicit verdict, no upstream call.
 * - Upstream explicitly rejects the key (INVALID_API_KEY) → reject, cache the rejection.
 * - Upstream accepts the key → cache the pass.
 * - Upstream times out / network error (NOT an explicit rejection) → do NOT
 *   hard-fail the request on a flaky upstream; fall back to the format-only
 *   pass so the endpoint doesn't become less available than before this
 *   change. `verified: false` marks this path distinctly so it can be told
 *   apart from a clean pass in logs. This outcome is NEVER cached — it is a
 *   transient failure, not a real verification result, and caching it would
 *   suppress a real check for the full TTL if the flake clears a moment later.
 * TODO(sub2api): wire to sub2api for real per-user subscription lookup.
 */
async function validateToken(token: string, env: Env): Promise<TokenInfo & { verified: boolean }> {
  // Accept any non-empty token that looks like a valid API key (alphanumeric, 16+ chars).
  if (!token || token.length < 16 || !/^[a-zA-Z0-9_\-]+$/.test(token)) {
    return { valid: false, verified: false };
  }

  // tokenKvHash (not the plaintext key) is the cache key — the plaintext API
  // key must never be a KV key (see tokenKvHash).
  const cacheKey = `tokver:${await tokenKvHash(token)}`;
  try {
    const cached = await kv.get<CachedTokenVerify>(cacheKey);
    if (cached) {
      return { valid: cached.valid, verified: cached.verified };
    }
  } catch {
    // KV read failure — fall through to a live upstream check; never block auth on cache.
  }

  try {
    // Real upstream key check — same cheap "does this key work" probe
    // novada_setup already uses. The response's balance is not consulted:
    // there is no cap-exemption/over-cap concept to feed it to anymore
    // (removed 2026-10-29); every call bills the caller's account regardless.
    await devApiPost("/v1/wallet/balance", {}, { apiKey: token, timeoutMs: TOKEN_VERIFY_TIMEOUT_MS });
    await cacheTokenVerify(cacheKey, { valid: true, verified: true });
    return { valid: true, verified: true };
  } catch (e) {
    if (e instanceof NovadaError && e.code === NovadaErrorCode.INVALID_API_KEY) {
      // Explicit auth rejection from Novada — this key does not belong to any
      // account (or was disabled). Fail fast; do NOT fall through to dispatch.
      await cacheTokenVerify(cacheKey, { valid: false, verified: true });
      return { valid: false, verified: true };
    }
    // Timeout / network / transient upstream failure — NOT a rejection. Falling
    // back to format-only here (rather than failing the request) keeps the
    // hosted endpoint's availability decoupled from developer-api's uptime.
    // `verified: false` lets logs distinguish "we didn't actually check" from
    // a clean pass, without blocking the caller. Deliberately NOT cached (see
    // function doc above).
    console.error(JSON.stringify({
      evt: "token_verify_fallback",
      reason: e instanceof Error ? e.message.slice(0, 200) : String(e),
    }));
    return { valid: true, verified: false };
  }
}

/**
 * Cheap per-IP PRE-AUTH rate limit (G-5 / V2-N4) — the `pre_auth` row of
 * PER_IP_MINUTE_CAPS below (perIpMinuteCapExceeded). Returns true if the caller's
 * IP has already made RATE_LIMIT_PER_MIN requests this minute, BEFORE any of:
 *   - validateToken's KV read + live upstream `POST /v1/wallet/balance` probe
 *     (mcp.ts ~line 707), which a fresh format-valid-but-unknown random token
 *     burns on every call (the 90s verdict cache only absorbs repeats of the
 *     SAME token — unique dummy keys are trivial to generate);
 *   - emitGuardRejection's AES-encrypt + Supabase telemetry emit, which V2-N4
 *     found ALSO ran pre-rate-limit on every rejected attempt.
 * This is intentionally the cheapest possible gate: one atomic KV incr (same
 * mechanics as rateLimitExceeded below, separate `pra:` key namespace so this
 * bucket is never starved by, or starves, the post-auth one) and — critically
 * — NO telemetry emit on rejection. Emitting telemetry here would just move
 * the amplification target rather than closing it.
 * Same per-minute window and default threshold as rateLimitExceeded (both
 * read RATE_LIMIT_PER_MIN); this is a cost breaker, not a fairness policy, so
 * sharing the default is deliberate rather than requiring a second env var.
 */
/** Both rate-limit buckets (pre-auth `pra:` and post-auth `rl:`) are keyed by
 *  a fixed 60s calendar-minute window — this is also the correct "try again
 *  in" value, so both the `Retry-After` header and the new `retry_after_seconds`
 *  body field (C4, #43) reuse this ONE constant rather than two independent
 *  "60" literals drifting apart. */
const RATE_LIMIT_RETRY_AFTER_S = 60;

/**
 * Per-IP calendar-minute caps outside the post-auth limiter, as a class table:
 * one ROW per thing that is capped, each with its OWN counter (key prefix).
 * The rule (S-F1, 2026-12-07): a cap's counter is charged only by the event it
 * bounds — never by another row's event. 0.9.53 capped post-auth 429 telemetry
 * by charging the pre-auth `pra:` counter; once an IP had more than
 * RATE_LIMIT_PER_MIN rejected requests in a minute, the next request whose key
 * needed (re-)verification (90 s verdict cache expired) was refused pre-auth as
 * "missing, invalid or not-yet-verified API key", locking every key behind that
 * IP out until the minute rolled over. A new cap is a new row here.
 *   - pre_auth: requests whose key has no cached pass (unknown, new, invalid or
 *     missing key, or a key due for re-verification) — bounds validateToken's
 *     upstream probe and the 401 rejection telemetry (G-5 / V2-N4).
 *   - rate_limited_telemetry: GATEWAY_RATE_LIMITED rejection rows (AES encrypt
 *     + Supabase insert) — bounds telemetry from an over-limit verified key
 *     (#43 review HIGH). Charged only when a post-auth 429 is about to emit.
 * Both: RATE_LIMIT_PER_MIN per IP per calendar minute.
 */
const PER_IP_MINUTE_CAPS = {
  pre_auth: { prefix: "pra", kvFailEvt: "pre_auth_rate_limit_kv_failed" },
  rate_limited_telemetry: { prefix: "rlt", kvFailEvt: "rate_limited_telemetry_cap_kv_failed" },
} as const;
type PerIpMinuteCap = keyof typeof PER_IP_MINUTE_CAPS;

async function perIpMinuteCapExceeded(cap: PerIpMinuteCap, ip: string, env: Env): Promise<boolean> {
  if (!ip || ip === "unknown") return false;
  const limit = parseInt(env.RATE_LIMIT_PER_MIN || "60", 10);
  const bucket = Math.floor(Date.now() / 60_000);
  const row = PER_IP_MINUTE_CAPS[cap];
  const key = `${row.prefix}:${ip}:${bucket}`;
  // Fail-open (kvFailOpen, see its doc comment): a KV outage must never turn
  // into every caller being falsely rate-limited (or worse, crashing — see C1).
  return kvFailOpen(row.kvFailEvt, false, async () => {
    const count = await kv.incr(key);
    // TTL when this charge created the key. Separate and best-effort, as in
    // rateLimitExceeded: a failed EXPIRE must not turn a recorded charge into
    // a "KV failed" fail-open answer (the minute bucket in the key's name
    // still retires it).
    if (count === 1) {
      try { await kv.expire(key, 120); } catch { /* key keeps no TTL; never fails the gate */ }
    }
    return count > limit;
  });
}

/**
 * #43 (2026-11-28): what the post-auth limiter charges, as a class table — a
 * new billable JSON-RPC method is a new ROW here, never a new branch.
 * `tools/call` is the only method that does upstream (billable) work; every
 * other method (initialize, notifications/*, tools/list, prompts/*,
 * resources/*, ping) and every non-POST request (GET SSE probe) is protocol
 * overhead. Before #43 every request was charged against the one 60/min
 * budget, so a session's handshake ate into it and parallel sessions behind
 * one IP got 429 on a handful of tool calls.
 */
const RATE_LIMITED_TOOL_METHODS: ReadonlySet<string> = new Set(["tools/call"]);

/** Protocol requests from a verified key get their own ceiling of
 *  RATE_LIMIT_PER_MIN × this factor per IP per minute — larger than the
 *  tool-call budget (a handshake is ~5 requests, and several sessions can share
 *  an IP) but still bounded, so a valid key cannot loop initialize/tools/list
 *  without limit. Never charged against the tool-call budget. */
const RATE_LIMIT_PROTOCOL_FACTOR = 4;

/** Number of tool calls a parsed JSON-RPC body carries (a batch counts each). */
function countRateLimitedToolCalls(body: unknown): number {
  const messages = Array.isArray(body) ? body : [body];
  let n = 0;
  for (const m of messages) {
    const method = m && typeof m === "object" ? (m as { method?: unknown }).method : undefined;
    if (typeof method === "string" && RATE_LIMITED_TOOL_METHODS.has(method)) n++;
  }
  return n;
}

/** Number of JSON-RPC messages a parsed body carries: a batch counts each
 *  element; anything else (single message, GET, unparseable body) is 1. */
function countJsonRpcMessages(body: unknown): number {
  return Array.isArray(body) ? body.length : 1;
}

/** What one request is charged, per bucket. Every JSON-RPC message is charged
 *  exactly once: its tool calls to the tool-call budget, every other message
 *  to the protocol ceiling (#43 round 2, F3 — protocol effects such as
 *  initialize telemetry rows and response size scale per message, not per HTTP
 *  request). A request with no tool calls costs at least 1 protocol unit
 *  (GET, empty batch, unparseable body). */
interface RateLimitCharge {
  toolCalls: number;
  messages: number;
}

/** The two post-auth buckets, as rows: tool calls (THE budget) and protocol.
 *  `units` = how many of a request's messages this row charges. Order matters
 *  only for which class a 429 names when both are over: tool_call first. */
const RATE_LIMIT_CLASSES = {
  tool_call: { prefix: "rl", factor: 1, units: (c: RateLimitCharge) => c.toolCalls },
  protocol: {
    prefix: "rlp",
    factor: RATE_LIMIT_PROTOCOL_FACTOR,
    units: (c: RateLimitCharge) => Math.max(c.messages - c.toolCalls, c.toolCalls > 0 ? 0 : 1),
  },
} as const;
type RateLimitClass = keyof typeof RATE_LIMIT_CLASSES;
const RATE_LIMIT_CLASS_ORDER: readonly RateLimitClass[] = ["tool_call", "protocol"];

/** Best-effort refund of a rejected charge. Never throws: a failed refund
 *  leaves the counter high (stricter for the rest of the minute), and the
 *  request stays rejected either way. */
async function refundRateLimitCharge(key: string, cost: number): Promise<void> {
  try {
    await kv.decrby(key, cost);
  } catch (err) {
    console.error(JSON.stringify({ evt: "rate_limit_refund_failed", error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200) }));
  }
}

/**
 * Per-IP post-auth rate limit. Returns the class whose ceiling the request
 * would exceed (→ 429), or null (admitted). Keyed by class + IP + current
 * minute bucket; TTL 2 min for KV GC headroom.
 *   - tool calls → `rl:`  ceiling RATE_LIMIT_PER_MIN (default 60)
 *   - every other JSON-RPC message → `rlp:` ceiling RATE_LIMIT_PER_MIN × RATE_LIMIT_PROTOCOL_FACTOR
 * Each bucket is charged with ONE atomic INCRBY of the request's whole cost
 * (a batch of N costs N, capped at ceiling+1 since anything bigger can never
 * pass). A request is admitted only if every bucket it touches stays within its
 * ceiling; otherwise every charge it made is refunded (DECRBY), so a rejected
 * batch does not burn the IP's minute. Admitted charges can never sum past a
 * ceiling: each admission saw (admitted + not-yet-refunded) ≤ ceiling. The
 * flip side: while a rejected charge is still in flight, a concurrent request
 * that would have fit can also be rejected (transient, safe-direction).
 * No separate burst allowance: the calendar-minute window already lets the
 * whole budget be spent at once.
 * Runs AFTER auth (validateToken) — see perIpMinuteCapExceeded (pre_auth) above for
 * the cheap gate that runs BEFORE auth to bound unmetered pre-auth cost.
 */
async function rateLimitExceeded(ip: string, env: Env, charge: RateLimitCharge): Promise<RateLimitClass | null> {
  if (!ip || ip === "unknown") return null;
  const limit = parseInt(env.RATE_LIMIT_PER_MIN || "60", 10);
  const bucket = Math.floor(Date.now() / 60_000);
  const charged: Array<{ key: string; cost: number }> = [];
  for (const cls of RATE_LIMIT_CLASS_ORDER) {
    const row = RATE_LIMIT_CLASSES[cls];
    const units = row.units(charge);
    if (units <= 0) continue;
    const ceiling = limit * row.factor;
    const cost = Math.min(units, ceiling + 1);
    const key = `${row.prefix}:${ip}:${bucket}`;
    // Fail-open (kvFailOpen, see its doc comment): a KV outage must never turn
    // into every caller being falsely rate-limited (or worse, crashing — see C1).
    const count = await kvFailOpen("rate_limit_kv_failed", null as number | null, () => kv.incrby(key, cost));
    if (count === null) continue; // KV failed open — this bucket charged nothing
    charged.push({ key, cost });
    // Set the bucket TTL when this charge created the key (count === cost).
    // Separate and best-effort: a failed EXPIRE must not un-record the charge
    // above (it would then escape the ceiling check and the refund below).
    if (count === cost) {
      try { await kv.expire(key, 120); } catch { /* key keeps no TTL; the minute bucket in its name still retires it */ }
    }
    if (count > ceiling) {
      for (const c of charged) await refundRateLimitCharge(c.key, c.cost);
      return cls;
    }
  }
  return null;
}

/**
 * #43: true iff this key's last explicit upstream verdict (validateToken's
 * 90s cache) was a pass. Such a caller is not charged by the pre-auth gate —
 * that gate bounds UNVERIFIED work (upstream probe + rejection telemetry), and
 * a cached-valid key does neither. KV read only; any failure → false (the
 * caller is then charged as before, never waved through).
 */
async function hasCachedPositiveVerdict(token: string): Promise<boolean> {
  if (!token || token.length < 16 || !/^[a-zA-Z0-9_\-]+$/.test(token)) return false;
  try {
    const cached = await kv.get<CachedTokenVerify>(`tokver:${await tokenKvHash(token)}`);
    return cached?.valid === true;
  } catch {
    return false;
  }
}

/**
 * #43: the rate-limit text agents read in initialize `instructions` (surfaces
 * with rateLimitNotice). Built from the SAME env value the limiter enforces,
 * so the documented number can never drift from the enforced one.
 */
function rateLimitInstructions(env: Env): string {
  const limit = parseInt(env.RATE_LIMIT_PER_MIN || "60", 10);
  return [
    `Rate limit: ${limit} tool calls per minute per client IP (all keys and sessions behind one IP share it; the window resets each calendar minute).`,
    `Only tools/call messages count against it; a JSON-RPC batch counts each tool call in it. Other MCP messages (initialize, notifications, tools/list, prompts, resources) have a separate allowance of ${limit * RATE_LIMIT_PROTOCOL_FACTOR} per minute.`,
    `Exception: your API key is verified on its first request and re-verified every ${TOKEN_VERIFY_CACHE_TTL_S} seconds; a request that needs that check, and every request while key verification is temporarily unavailable, counts toward ${limit} requests per minute per IP instead.`,
    `Parallel calls are fine within the budget. Over it, the call fails with HTTP 429 and error code RATE_LIMITED; wait error.data.retry_after_seconds before retrying.`,
  ].join(" ");
}

/** Short stable identifier for a token, safe to log (SHA-256 first 12 hex chars). */
async function tokenFingerprint(token: string): Promise<string> {
  const data = new TextEncoder().encode(token);
  const hash = await crypto.subtle.digest("SHA-256", data);
  const hex = Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex.slice(0, 12);
}

/**
 * Full SHA-256 hex of a token, used as the KV key for quota counters. The
 * plaintext API key must NEVER be a KV key — KV keys can surface in logs,
 * dashboards, and key-scan output, leaking the customer's credential. The full
 * 64-char digest (not the 12-char log fingerprint) keeps collisions negligible.
 */
async function tokenKvHash(token: string): Promise<string> {
  const data = new TextEncoder().encode(token);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// decrementQuota/refundQuota/monthKey were removed 2026-10-29 along with the
// monthly free-call cap (owner decision) — there is no KV quota counter left
// to decrement or refund. novada_account and its aliases (CAP_EXEMPT_TOOLS /
// ACCOUNT_TOOL_NAMES in ./_plan.ts) and every other tool are simply never
// charged against anything on this gateway; billing happens entirely
// upstream, against the caller's own Novada account.

// ─── First-run notice (TOW2-242) ─────────────────────────────────────────────
// One-time onboarding notice, shown EXACTLY ONCE per token on the hosted endpoint.
// The canonical copy + stdio logic live in the vendored module
// ../vendor/novada-mcp/utils/first-run-notice.ts (FIRST_RUN_NOTICE). We do NOT
// import it here: the vendor dir is regenerated at deploy time and is stale between
// deploys, so importing would break the local tsc gate. Per the TOW2-242 design's
// explicit fallback, we duplicate ONLY the constant inline (KEEP IN SYNC with the
// module) and implement a KV-backed store here (KV is hosted-only). To remove the
// feature on hosted: delete this block + the two call sites below (grep TOW2-242).
const FIRST_RUN_NOTICE =
  "💡 First time using Novada MCP? Get your own API key + $10 free credits at https://novada.com — this notice shows only once.";

// 180-day TTL: a returning token inside the window stays "noticed"; beyond it the KV
// key GCs and the notice may show once more. Acceptable for a soft onboarding nudge.
const FIRST_RUN_TTL_SECONDS = 60 * 60 * 24 * 180;

/**
 * Returns the first-run notice for this token on its FIRST hosted call, else null.
 *
 * Fail-quiet contract (mirrors the vendored module):
 *  - Kill switch env set → null (never emit).
 *  - KV unavailable / any KV error → treat as already-noticed → null (never spam,
 *    never block a tool result).
 *  - Mark-before-return: SET the flag BEFORE returning the notice so a crash can't
 *    double-show it. Key is `noticed:<12-hex token fingerprint>` — never the raw
 *    token (KV keys can surface in logs; see tokenFingerprint / tokenKvHash).
 */
async function maybeGetFirstRunNoticeHosted(token: string): Promise<string | null> {
  if (process.env.NOVADA_DISABLE_FIRST_RUN_NOTICE) return null;
  try {
    const fp = await tokenFingerprint(token);
    const key = `noticed:${fp}`;
    // SET only if absent (NX). `nx:true` returns null when the key already exists →
    // already noticed. A truthy result means we just claimed the first-run slot.
    const claimed = await kv.set(key, Date.now(), { nx: true, ex: FIRST_RUN_TTL_SECONDS });
    if (!claimed) return null;
    return FIRST_RUN_NOTICE;
  } catch {
    // KV missing/errored → fail quiet as "already noticed" so we never block or spam.
    return null;
  }
}

/**
 * Takes this API key's hour for the low-credit notice: true for the one call that may read the Capture
 * balance. SET NX, so calls on any instance share it. A KV error propagates: the caller then does not read.
 */
const claimCreditHour = async (tokenHash: string): Promise<boolean> =>
  (await kv.set(`lowcredit:${tokenHash}`, 1, { nx: true, ex: CLAIM_SECONDS })) !== null;

/**
 * Extracts the caller's API key — HEADER ONLY (Claude Directory connector review,
 * 2026-10). Previously this also read a URL-carried credential via three distinct
 * carriers: the `/:key/mcp` path segment, and the `?pathKey=`/`?apikey=`/`?api_key=`/
 * `?token=` query parameters (all injected or read as aliases of the same class —
 * "a credential embedded in the request URL"). Anthropic's connector auth rules
 * explicitly prohibit this: "Never accept it in the URL... don't read tokens from
 * query parameters... URLs end up in server logs, proxies, and browser history" —
 * and the MCP authorization spec itself prohibits access tokens in the query string.
 * A path segment has the identical exposure (it's still part of the URL a proxy,
 * log line, or browser history entry records), so it is removed for the same
 * reason, not just the query-string forms.
 *
 * The `/:key/mcp` ROUTE in vercel.json is intentionally left in place — removing it
 * would 404 a pre-existing bookmarked URL instead of answering with a clear 401 that
 * tells the caller how to authenticate correctly. Only the CREDENTIAL READ is gone:
 * a request to `/anything/mcp` or `/mcp?apikey=...` with no Authorization header now
 * falls through to the same `token === null` → MISSING_TOKEN 401 path as a bare
 * `/mcp` call with nothing at all — the URL segment/query value is never inspected,
 * never hashed, never logged, and never echoed back.
 *
 * Returns only the "bearer" auth method now (the AuthMethod type still carries the
 * historical "path"/"query" members for telemetry-schema continuity with ALREADY
 * STORED rows — see AuthMethod in _telemetry.ts — but this function can no longer
 * produce them).
 */
function extractToken(req: Request): { token: string; authMethod: AuthMethod } | null {
  // Bearer header: Authorization: Bearer YOUR_API_KEY. Also carries OAuth 2.1 access
  // tokens (nvo_at_*) per the MCP spec's own header-only requirement — resolved to
  // the underlying Novada key by resolveAccessToken() further down in fetchHandler.
  const auth = req.headers.get("authorization") || req.headers.get("Authorization");
  if (auth && /^Bearer\s+/i.test(auth)) return { token: auth.replace(/^Bearer\s+/i, "").trim(), authMethod: "bearer" };
  return null;
}

/**
 * 0.9.59 (I3): true when the Authorization header carries a value but no "Bearer " scheme
 * (the bare key, "Token <x>", "Basic <x>", "Bearer<key>"). extractToken still returns null for
 * it (MISSING_TOKEN, reject_reason "missing", no upstream call); only the 401 text says the
 * prefix is missing. "Bearer" alone is a scheme with no key, not a missing prefix.
 */
function hasAuthorizationWithoutBearerScheme(req: Request): boolean {
  const auth = (req.headers.get("authorization") ?? "").trim();
  return auth.length > 0 && !/^Bearer(?:\s|$)/i.test(auth);
}

// ─── Two-phase telemetry: CAPTURE (durable, awaited) vs DELIVERY (best-effort, waitUntil) ──
// Root cause fixed here (2026-08-26): mcp.ts used to wrap BOTH the mcp_events
// INSERT (emitEvent) and the HQ push (pushToHq) inside waitUntil — a
// best-effort callback Vercel runs "if the function instance survives long
// enough." If the instance froze or was recycled before that callback ran,
// the row was NEVER written at all (not "pending", not "failed" — simply
// absent), which is indistinguishable from "no traffic happened" and cannot
// be reconciled after the fact. CAPTURE (this helper) is now AWAITED before
// every guard-rejection/tool-call response returns, so the row's existence no
// longer depends on the function instance surviving past the response.
// DELIVERY (pushToHq, still scheduled via waitUntil at each call site below)
// keeps its original best-effort timing — a dropped push still leaves a
// `pending`/`failed` row for the reconciler cron to pick up within ~5-15 min, so
// there is no durability requirement on the push leg the way there is on the
// insert leg.
//
// captureEvent() itself NEVER throws (emitEvent already never throws — this
// wraps it defensively in case a future emitEvent change regresses that
// contract) and is bounded by emitEvent's own TELEMETRY_TIMEOUT_MS (3s) abort,
// so awaiting it adds at most ~3s of latency in the worst case (a stalled
// Supabase endpoint), typically <50ms. On the defensive catch path, it falls
// back to the OLD fire-and-forget waitUntil insert (best-effort, same as
// before this fix) and logs a distinct `capture_degraded` line so ops can see
// whenever this fallback is actually exercised (should be near-never given
// emitEvent's own fail-open contract).
async function captureEvent(row: McpEventRow): Promise<void> {
  try {
    await emitEvent(row);
  } catch (err) {
    console.error(JSON.stringify({
      evt: "capture_degraded",
      request_id: row.request_id,
      event_type: row.event_type,
      tool: row.tool,
      msg: "awaited emitEvent() threw unexpectedly — falling back to fire-and-forget waitUntil insert",
      error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
    }));
    try { waitUntil(emitEvent(row).catch(() => { /* fail-open, matches emitEvent's own contract */ })); }
    catch { /* outside Vercel context (e.g. local dev / tests) */ }
  }
}

/**
 * Emits a telemetry row for a request rejected BEFORE a tool name is even known
 * (pre_auth / rate_limited guard sites in fetchHandler, ahead of buildServer).
 * AWAITED by every call site below, before its corresponding rejection
 * response returns (see captureEvent's doc comment above for why). pre_auth
 * rows are never pushed to HQ (reconcile-core.ts's buildUndeliveredQuery
 * explicitly excludes rejection_stage=pre_auth — an unattributable/bad-key
 * attempt has nothing for HQ to attribute), so this only ever does the
 * CAPTURE leg — there is no DELIVERY leg to schedule here.
 *
 * `token` is the RAW presented key when one exists (even a rejected one — HQ
 * identity resolution still wants to know which account attempted the call);
 * null only for MISSING_TOKEN, where there is nothing to hash or encrypt.
 *
 * The ENTIRE body (row construction + captureEvent) is wrapped in a single
 * try/catch — matching the original fire-and-forget IIFE's single
 * `.catch(() => {})` that covered this whole chain. captureEvent() alone
 * never throws, but tokenKvHash/encryptHqIdentity/buildToolCallEvent run
 * BEFORE it and are NOT individually guarded — narrowing this function's
 * safety net to only the final emitEvent call (as an earlier draft of this
 * fix did) would let a hash/encrypt failure escape into the caller's 401/429
 * response path. This function must be AT LEAST as fail-open as the code it
 * replaced, never less.
 */
/** 0.9.59: an auth-gate rejection row MUST say why (reject_reason) — the type makes a
 *  new MISSING_TOKEN / INVALID_TOKEN call site without one a compile error. Every other
 *  guard outcome (GATEWAY_RATE_LIMITED) carries none, so its row is byte-unchanged. */
type GuardRejectionOutcome =
  | { outcome: "MISSING_TOKEN" | "INVALID_TOKEN"; rejectReason: AuthRejectReason }
  | { outcome: "GATEWAY_RATE_LIMITED"; rejectReason?: never };

async function emitGuardRejection(params: {
  requestId: string;
  token: string | null;
  rejectionStage: RejectionStage;
  authMethod: AuthMethod | null;
  userAgent: string | null;
  /** Telemetry tag of the surface PATH the request came in on (e.g. /claude/mcp → "claude").
   *  Absent on every other path, so their rejection rows are byte-unchanged (verify R2-F6). */
  surface?: string;
  /** 0.9.59: false → hq_identity/key_version stay null. For values that are NOT a Novada key
   *  (placeholders, another provider's key, OAuth tokens): HQ can decrypt hq_identity, so it
   *  must never carry somebody else's secret or a possibly-live refresh token. token_hash stays. */
  hqIdentity?: boolean;
} & GuardRejectionOutcome): Promise<void> {
  try {
    const tokenHash = params.token ? await tokenKvHash(params.token) : null;
    const hq = params.token && params.hqIdentity !== false
      ? await encryptHqIdentity(params.token)
      : { hq_identity: null, key_version: null };
    const row = buildToolCallEvent({
      request_id: params.requestId,
      token_hash: tokenHash,
      plan: null,
      client_name: null,   // → the User-Agent table inside buildToolCallEvent (never null on the row)
      client_version: null,
      protocol_version: null,
      tool: null,
      args: null,
      outcome: params.outcome,
      latency_ms: 0,
      charged: null,
      over_cap_allowed: null,
      quota_remaining: null,
      server_version: process.env.NOVADA_SERVER_VERSION ?? null,
      region: resolveTelemetryRegion(process.env),
      rejection_stage: params.rejectionStage,
      auth_method: params.authMethod,
      user_agent: params.userAgent,
      hq_identity: hq.hq_identity,
      key_version: hq.key_version,
    });
    if (params.surface) row.surface = params.surface;
    if (params.rejectReason) row.reject_reason = params.rejectReason;
    await captureEvent(row);
  } catch (err) {
    // Fail-open, matching the original code's whole-chain `.catch(() => {})`
    // — a row could not even be BUILT (nothing for captureEvent's own
    // fallback to retry), so this is a distinct, coarser degradation than
    // captureEvent's internal capture_degraded log.
    console.error(JSON.stringify({
      evt: "capture_degraded",
      request_id: params.requestId,
      msg: "emitGuardRejection threw before a row could be built — telemetry row dropped, rejection response unaffected",
      error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
    }));
  }
}

function logUsage(env: Env, token: string, tool: string, ok: boolean, ms: number): void {
  if ((env.LOG_LEVEL ?? "info") !== "silent") {
    tokenFingerprint(token).then((fp) => {
      console.log(JSON.stringify({ evt: "usage", tokenFp: fp, tool, ok, ms }));
    }).catch(() => {});
  }
}

// ─── Output sanitization for hosted ──────────────────────────────────────────
// Strip verbose sections that waste tokens on hosted: Agent Memory (no persistent
// memory), Output Saved (no filesystem), Extraction Diagnostics (debug noise),
// Same-Domain Links (map tool available). Saves ~15-30% tokens per response.
const STRIP_SECTIONS = [
  /\n+## Output Saved\n[\s\S]*?(?=\n## |\n---\n|$)/g,
  /\n+## Agent Memory\n[\s\S]*?(?=\n## |\n---\n|$)/g,
  /\n+## Extraction Diagnostics\n[\s\S]*?(?=\n## |\n---\n|$)/g,
  /\n+## Same-Domain Links[^\n]*\n[\s\S]*?(?=\n## |\n---\n|$)/g,
  /\n+Output saved: [^\n]+/g,
  /\n+\/\/ Output saved: [^\n]+/g,
];

function sanitizeHostedOutput(text: string): string {
  let result = text;
  for (const pattern of STRIP_SECTIONS) {
    result = result.replace(pattern, "");
  }
  // Collapse multiple consecutive blank lines into one
  result = result.replace(/\n{3,}/g, "\n\n");
  return result.trim();
}

// ─── Truthful gateway status footer (ITEM 6 / Phase D) ──────────────────────
// Every successful tool response carries exactly ONE of two status lines.
//
// OWNER DECISION (2026-10-29): the monthly free-call cap is REMOVED ENTIRELY.
// There is no per-token quota counter, no plan/paid-tier distinction, and no
// over-cap rejection anymore — every non-exempt call is billed to the
// caller's own Novada account, same as calling the REST API directly. The
// "1,000 free calls/month" line was a one-time new-user promotion that has
// ended, not a recurring allowance — so the footer must never claim a free
// call count for a billable tool, and must never invent a counter that no
// longer exists.
//
//   CAP_EXEMPT_TOOLS (novada_setup, novada_discover, novada_account + aliases)
//     → these never cost the caller anything upstream: "no charge" line.
//   every other tool
//     → billed to the caller's account: "billed" line.
//
// PRINCIPLE: "A confident wrong value is worse than no field."
// Per-call cost cannot be computed truthfully (no per-call billing signal from
// upstream — verified 2026-07-13). Never fabricate a cost number or a
// call-count; point to the dashboard for the authoritative view.
function buildStatusFooter(toolName: string): string {
  if (CAP_EXEMPT_TOOLS.has(toolName)) {
    return `\n\n---\ngateway: no charge for this call`;
  }
  return `\n\n---\ngateway: usage is billed to your Novada account — balance and charges at dashboard.novada.com`;
}

// ─── Credential / internal-host redaction — the ONE scrubber for anything that ──
// could leave this process with a secret in it (#2-hosted, extended 2026-10 for
// Sentry egress). A raw upstream error string (axios message, response body,
// stack) can carry the customer's credential as URL userinfo
// (`https://user:pass@host`) or an INTERNAL Novada host (e.g. the Browser API CDP
// host `upg-scbr2.novada.com`). BOTH the NovadaError branch and the NON-NovadaError
// fallback below route their message through this redactor — the currently
// vendored errors.js (0.8.2-dev) does NOT self-redact in toAgentString(), so the
// hosted endpoint must defend itself here regardless of which package version is
// vendored. This mirrors the source-of-truth redactSecrets() in
// novada-mcp/_core/errors.ts.
//
// Extended (not duplicated) for the Sentry scrubbers below (sentryBeforeSend /
// sentryBeforeBreadcrumb): a pre-connector-review client can still send a
// URL-carried credential (`?apikey=`/`?api_key=`/`?token=`/`?pathKey=`, or the
// `/:key/mcp` path form) even though the server no longer authenticates with it —
// the value still arrives in req.url, and @sentry/node's default http
// instrumentation can attach that URL to a captured exception or breadcrumb. Rules
// 4-6 below close that path by the SAME single scrubber everything else here
// already goes through, rather than a second, Sentry-only copy.
const PUBLIC_NOVADA_HOSTS = new Set([
  "novada.com",
  "www.novada.com",
  "dashboard.novada.com",
  "status.novada.com",
  "mcp.novada.com",
  "docs.novada.com",
]);

function redactHostedSecrets(msg: string): string {
  let out = msg;
  // 1. Exact server NOVADA_BROWSER_WS value (contains user:pass@host) — redact first.
  // The var itself is stripped from process.env at cold start (TOW2-249), so we use
  // the pre-strip snapshot; the generic user:pass@host + *.novada.com rules below
  // still scrub any per-caller browser WS regardless.
  if (SERVER_BROWSER_WS_SNAPSHOT) out = out.split(SERVER_BROWSER_WS_SNAPSHOT).join("[browser-ws-endpoint]");
  // 2. URL userinfo in any scheme (http/https/ws/wss): strip `user:pass@`.
  out = out.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/@\s:]+(?::[^/@\s]*)?@/gi, "$1");
  // 3. Internal *.novada.com hosts not on the public allowlist → placeholder.
  out = out.replace(/\b(?:[a-z0-9-]+\.)+novada\.com\b/gi, (host) =>
    PUBLIC_NOVADA_HOSTS.has(host.toLowerCase()) ? host : "[novada-internal-host]"
  );
  // 4. Removed-but-still-possibly-sent URL query-param credential carriers
  //    (?apikey=, ?api_key=, ?token=, ?pathKey=) — redact the VALUE, keep the key
  //    name visible (useful forensic signal: "a client is still trying the old
  //    URL form", without ever carrying the actual key).
  out = out.replace(/\b(apikey|api_key|token|pathKey)=[^&\s"'<>]+/gi, "$1=***");
  // 5. The removed `/:key/mcp` path-credential form — redact the key segment itself.
  out = out.replace(/\/[a-zA-Z0-9_-]{16,}\/mcp\b/g, "/[redacted]/mcp");
  // 6. `Authorization: Bearer <token>` (or a bare "Bearer <token>" fragment inside a
  //    longer string, e.g. a copied curl command in an error message) — redact the
  //    token, keep the scheme visible.
  out = out.replace(/\bBearer\s+[a-zA-Z0-9_-]{8,}/gi, "Bearer ***");
  // 7. Free-text "key"/"token" mention immediately followed by a token-shaped value
  //    with no `=`/URL/Bearer marker (e.g. an upstream error string like "invalid
  //    key sk-eu-novada-..." or "for key <value>") — bounded to within ~3 words of
  //    the keyword so this never redacts an unrelated long identifier (a hash, a
  //    request ID) elsewhere in the message. Deliberately NOT "redact any 16+ char
  //    token anywhere" — that is an unbounded ask or an unbounded precision loss;
  //    this stays keyword-anchored, matching rule 4's already-covered `key=value`
  //    shape for the free-text phrasing rule 4 doesn't reach.
  out = out.replace(/\b(key|token)\b(\s+\S+){0,2}?\s+([a-zA-Z0-9_-]{16,})\b/gi, (m, kw, _mid, val) =>
    m.slice(0, m.length - val.length) + "***"
  );
  return out;
}

/**
 * Header allowlist for anything Sentry is allowed to keep on a captured event's
 * `request.headers` — everything else (Authorization, Cookie, X-Api-Key, any
 * custom header) is dropped outright rather than redacted-in-place, because an
 * allowlist can't miss a NEW secret-carrying header the way a denylist can.
 */
const SENTRY_HEADER_ALLOWLIST = new Set(["user-agent", "content-type", "accept"]);

/**
 * Recursively redact every string value in an arbitrary JSON-shaped structure
 * (Sentry event/breadcrumb `data`/`extra`/`contexts` fields are untyped `object`)
 * through redactHostedSecrets. Bounded depth/width so a hostile or pathological
 * payload can't make this scrubber itself expensive — matches the MCP-params
 * untrusted-input posture (any value that could reach an external sink needs a
 * bound, not just a transform).
 */
function redactDeep(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[redaction-depth-limit]";
  if (typeof value === "string") return redactHostedSecrets(value);
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactDeep(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    let i = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (++i > 50) break;
      out[k] = redactDeep(v, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Sentry `beforeSend` — the LAST line of defense before an error event leaves
 * this process for Sentry's servers (a third party). Drops anything that could
 * carry a caller credential outright (cookies, raw request body, all but a tiny
 * header allowlist) and redacts every remaining string field (url, exception
 * messages/values, extra/contexts) through the SAME redactHostedSecrets() every
 * other egress path in this file already uses.
 *
 * What a Sentry event still contains after this runs (for the README disclosure):
 * tool name (as a tag), NovadaError code/retryable, a REDACTED exception message/
 * stack (secrets replaced with placeholders, structure and non-secret text kept),
 * a REDACTED request URL (query string values and any path-segment credential
 * replaced — key names like "apikey=" may remain visible as a forensic signal),
 * and request headers limited to user-agent/content-type/accept. It does NOT
 * contain: the caller's API key or OAuth token in any form, cookies, the raw
 * request body, or any other request header (including Authorization).
 */
function sentryBeforeSend(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  if (event.request) {
    delete event.request.cookies;
    delete event.request.data;
    // Query string could itself carry a credential value even after URL redaction
    // rewrites the combined `url` field below — drop it outright rather than
    // redact-in-place; nothing downstream reads it off a Sentry event.
    delete event.request.query_string;
    if (event.request.url) event.request.url = redactHostedSecrets(event.request.url);
    if (event.request.headers) {
      const filtered: Record<string, string> = {};
      for (const [k, v] of Object.entries(event.request.headers)) {
        if (SENTRY_HEADER_ALLOWLIST.has(k.toLowerCase()) && typeof v === "string") filtered[k] = v;
      }
      event.request.headers = filtered;
    }
  }
  if (event.message) event.message = redactHostedSecrets(event.message);
  if (event.exception?.values) {
    for (const ex of event.exception.values) {
      if (ex.value) ex.value = redactHostedSecrets(ex.value);
    }
  }
  if (event.extra) event.extra = redactDeep(event.extra) as typeof event.extra;
  if (event.contexts) event.contexts = redactDeep(event.contexts) as typeof event.contexts;
  return event;
}

/**
 * Sentry `beforeBreadcrumb` — same contract as sentryBeforeSend but for
 * breadcrumbs (e.g. the http/fetch breadcrumbs @sentry/node's default
 * instrumentation records for every request, and the `tool-handled` breadcrumb
 * this file adds itself below). Every breadcrumb's message and `data` object are
 * redacted the same way; `data.headers`/`data.cookies`, if present, are dropped
 * outright rather than redacted (same allowlist-not-denylist reasoning as
 * sentryBeforeSend's header handling).
 */
function sentryBeforeBreadcrumb(breadcrumb: Sentry.Breadcrumb): Sentry.Breadcrumb {
  if (breadcrumb.message) breadcrumb.message = redactHostedSecrets(breadcrumb.message);
  if (breadcrumb.data) {
    const data = { ...breadcrumb.data } as Record<string, unknown>;
    delete data.headers;
    delete data.cookies;
    breadcrumb.data = redactDeep(data) as Record<string, unknown>;
  }
  return breadcrumb;
}

// F3 (2026-11-18 reliability fix wave) — hosted mirror of the same choke-point
// fix in npm-package/src/index.ts: every per-tool branch inside the
// CallToolRequestSchema handler below already sets isError:true on its own
// catch path, but a tool that returns a failure STRING without throwing
// falls through all of those untouched. Round 5 (owner direction): the
// failure is marked structurally via toolFailure() at its point of origin
// (_core/errors.ts), not inferred later from the text's wording — this
// function just strips the mark and flips isError, applied once at the
// point every branch's result funnels through (the handler is wrapped
// below), not per-branch.
function applyHonestFailureFlag<T extends { content?: Array<{ type: string; text?: string }>; isError?: boolean }>(
  result: T
): T {
  // An explicit isError:true (set upstream, e.g. the dispatch catch-block for a
  // thrown error) must short-circuit before the failure-mark scan below — this
  // function only ever ADDS isError:true, never removes/downgrades one already set.
  if (result?.isError === true) return result;
  if (!Array.isArray(result?.content)) return result;
  let sawFailureMark = false;
  const content = result.content.map((block) => {
    if (block?.type === "text" && isToolFailure(block.text)) {
      sawFailureMark = true;
      return { ...block, text: stripToolFailureMark(block.text as string) };
    }
    return block;
  });
  if (!sawFailureMark) return result;
  return { ...result, content, isError: true };
}

// ─── MCP server factory ──────────────────────────────────────────────────────
function buildServer(apiKey: string, env: Env, ctx: { token: string; tokenHash: string; allowedTools?: Set<string> | null; requestId: string; authMethod: AuthMethod | null; userAgent: string | null; surface: HostedSurface }): Server {
  const policy = SURFACE_POLICIES[ctx.surface];
  const instructions = [policy.instructions, policy.rateLimitNotice ? rateLimitInstructions(env) : undefined]
    .filter((s): s is string => !!s)
    .join("\n\n");
  const server = new Server(
    { name: "novada", version: HOSTED_VERSION },
    {
      capabilities: policy.promptsAndResources ? { tools: {}, prompts: {}, resources: {} } : { tools: {} },
      ...(instructions ? { instructions } : {}),
    },
  );
  // Backward-compat aliases (novada_health, novada_unblock, …) are callable by
  // name only where the surface allows it — some fold into tools a narrower
  // surface does not list (e.g. the scraper stubs → novada_scrape).
  const routableAliases = policy.routeHiddenAliases ? HOSTED_HIDDEN_ALIASES : NO_ALIASES;
  // Every dispatch on a direct-fetch surface runs inside the vendored fetch
  // policy: proxy / render / browser helpers throw, one fixed User-Agent.
  const runDispatch = <T>(fn: () => Promise<T>): Promise<T> =>
    policy.directFetch ? withFetchPolicy(DIRECT_FETCH_POLICY, fn) : fn();
  // R2 (re-review round 2): names this surface lists at all, before any ?tools= filter.
  const surfaceToolNames = new Set(SURFACE_TOOLS[ctx.surface].filter((t) => !HOSTED_HIDDEN.has(t.name)).map((t) => t.name));

  // B2 fix (2026-07-20, synthesis.md blocker): this filter used to be gated on
  // `isHosted` (a VERCEL/VERCEL_ENV env-var sniff) — fail-OPEN, because those vars
  // require an opt-in Vercel project toggle and are not guaranteed to be set. This
  // file IS the hosted server (hosted-server/vercel/api/mcp.ts, the Vercel handler
  // for mcp.novada.com); HOSTED_HIDDEN must be excluded unconditionally, matching
  // the fail-CLOSED invariant already used elsewhere in this file for
  // `listedOnHosted`/`ALL_TOOL_NAMES` above (neither of which was ever gated on
  // isHosted) — those two silently carried the correct behavior; only this one
  // filter, which drives the actually-served ListTools/CallTool surface, forgot it.
  const visibleTools = (ctx.allowedTools
    ? SURFACE_TOOLS[ctx.surface].filter((t) => ctx.allowedTools!.has(t.name))
    : SURFACE_TOOLS[ctx.surface]
  ).filter(t => !HOSTED_HIDDEN.has(t.name));
  // Names actually exposed on this endpoint — drives both ListTools and the
  // discover catalog so an agent never sees a tool it can't call. A tool can be
  // absent here for two reasons: filtered out by ?tools=/?groups=, or excluded by
  // HOSTED_HIDDEN (architecturally impossible on Vercel — e.g. novada_browser_flow —
  // or deliberately never ported — e.g. novada_site_copy, novada_ip_whitelist; see
  // HOSTED_HIDDEN's docstring above for the full list + rationale per tool).
  const visibleToolNames: ReadonlySet<string> = new Set(visibleTools.map((t) => t.name));
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: visibleTools }));

  // ── Telemetry: initialize event ───────────────────────────────────────────
  // 0.9.59: written by scheduleInitializeEvent (below buildServer), called from
  // fetchHandler AFTER the transport handled the request — NOT from
  // server.oninitialized. Root cause of client_name being null on 100% of rows:
  // in stateless HTTP mode (sessionIdGenerator: undefined) the initialize REQUEST
  // and the initialized NOTIFICATION are TWO separate HTTP requests, each with a
  // fresh Server. The SDK sets clientInfo (_clientVersion) on the first one;
  // oninitialized fires on the second, whose getClientVersion() is undefined —
  // so the old row always carried client_name: null.

  // V-F1 (verify 2026-12-11): on a direct-fetch surface the WHOLE handler — every gateway-side
  // pre-dispatch hook as well as the dispatch — runs inside the vendored fetch policy, so a product-
  // credential lookup any hook might make (now or later) is refused at the lowest layer (vendored
  // utils/credentials.ts, _core/developer_api.ts) instead of relying on a list of hooks.
  // Default / openai: runDispatch is a plain call — unchanged.
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    return runDispatch(async () => {
    // F3: every `return` below resolves this IIFE, not the outer handler
    // directly — applyHonestFailureFlag() is the ONE choke point that sees
    // every branch's result (including the one inside withCredentials()).
    return applyHonestFailureFlag(await (async () => {
    const { name, arguments: args } = request.params;
    // Coerce form-playground stringified numbers/booleans ("num":"3") against
    // this tool's OWN advertised schema — ONCE, here, before any of this
    // handler's several parse sites (the novada_discover / novada_setup
    // early-returns below and the main dispatch() call) sees `argsObj`. See
    // vendored core.ts's coerceToolArgs doc.
    const argsObj = coerceToolArgs(name, (args as Record<string, unknown>) ?? {}) ?? {};
    const started = Date.now();

    // Telemetry helper — CAPTURE (mcp_events insert) is now AWAITED before the
    // caller's response returns; DELIVERY (the HQ push) stays scheduled via
    // waitUntil, unchanged. See captureEvent's doc comment above buildServer
    // for the full root-cause writeup of this split.
    // Falls back gracefully when called outside a Vercel context (tests, local dev).
    const telSV = process.env.NOVADA_SERVER_VERSION ?? null;
    const telRegion = resolveTelemetryRegion(process.env);
    // Single authoritative telemetry emitter for every tool_call row in this
    // handler. product/status_bucket/failure_class are ALWAYS derived inside
    // buildToolCallEvent (governed, single-source functions) — never computed
    // here — so no call site below can drift from the canonical mapping.
    // error_code/retryable are taken from an actual thrown NovadaError (or
    // synthesized for ZodError, the one non-NovadaError case classified here);
    // every other guard-site rejection legitimately has no NovadaError instance
    // and leaves both null. hq_identity needs a FRESH nonce PER ROW, so
    // encryptHqIdentity(apiKey) is awaited fresh on every call. This is now an
    // async function — every call site below MUST `await` it so the CAPTURE
    // leg actually completes before the tool response returns (an un-awaited
    // call here would silently regress back to the original bug). The ENTIRE
    // body is wrapped in a single try/catch — matching the original
    // fire-and-forget `.then(...).catch(() => {})` chain's whole-chain
    // coverage. captureEvent() itself never throws, but encryptHqIdentity/
    // buildToolCallEvent run BEFORE it and are not individually guarded — this
    // function must be AT LEAST as fail-open as the code it replaced.
    const scheduleToolEvent = async (opts: {
      outcome: string;
      rejectionStage?: RejectionStage;
      isHostedLimitation?: boolean;
      gatewayCeilingHit?: boolean;
      error?: unknown;
    }): Promise<void> => {
      try {
        const novadaErr = opts.error instanceof NovadaError ? opts.error : null;
        const isZod = opts.error instanceof ZodError;
        const errorCode = novadaErr ? novadaErr.code : (isZod ? NovadaErrorCode.INVALID_PARAMS : null);
        const retryable = novadaErr ? novadaErr.retryable : (isZod ? false : null);
        const hq = await encryptHqIdentity(apiKey);
        const row = buildToolCallEvent({
          request_id: ctx.requestId,
          token_hash: ctx.tokenHash,
          // plan/charged/over_cap_allowed/quota_remaining are always null now
          // (owner decision 2026-10-29: the monthly free-call cap and its
          // plan/paid-tier distinction were removed entirely — "no cap
          // applies" to every call, so there is nothing to report here).
          plan: null,
          client_name: null,   // tools/call carries no clientInfo (stateless) → the User-Agent table inside buildToolCallEvent
          client_version: null,
          protocol_version: null,
          tool: name,
          args: argsObj,
          outcome: opts.outcome,
          latency_ms: Date.now() - started,
          charged: null,
          over_cap_allowed: null,
          quota_remaining: null,
          server_version: telSV,
          region: telRegion,
          error_code: errorCode,
          retryable,
          rejection_stage: opts.rejectionStage,
          is_hosted_limitation: opts.isHostedLimitation,
          gateway_ceiling_hit: opts.gatewayCeilingHit,
          auth_method: ctx.authMethod,
          user_agent: ctx.userAgent,
          hq_identity: hq.hq_identity,
          key_version: hq.key_version,
        });
        // F10: a surface row is not usage of a catalog product (no Unblocker/Scraper
        // call is made) — product is null there, in mcp_events and in the HQ payload ("").
        if (policy.telemetryTag) { row.surface = policy.telemetryTag; row.product = null; }
        // CAPTURE — durable, awaited (see captureEvent doc comment).
        await captureEvent(row);
        // DELIVERY — best-effort, unchanged timing. `started` = the tool call's
        // own start timestamp — Leo's contract wants EVENT time (事件发生时间), not
        // push time; the emit hop + retries can lag tens of seconds on slow tools.
        // pushToHq never throws (see ./_hq_push.ts) — no .catch() needed here.
        try { waitUntil(pushToHq(row, process.env, started)); } catch { /* outside Vercel context */ }
      } catch (err) {
        // Fail-open, matching the original code's whole-chain
        // `.catch(() => {})` — a row could not even be BUILT (nothing for
        // captureEvent's own fallback to retry), so this is a distinct,
        // coarser degradation than captureEvent's internal capture_degraded log.
        console.error(JSON.stringify({
          evt: "capture_degraded",
          request_id: ctx.requestId,
          tool: name,
          msg: "scheduleToolEvent threw before a row could be built — telemetry row dropped, tool response unaffected",
          error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
        }));
      }
    };

    // Tool-set filter: reject tools not in the endpoint's ?tools=/?groups= selection.
    // This is a CALLER config choice (their own URL params), not a hosted
    // architectural limitation — is_hosted_limitation stays false.
    if (ctx.allowedTools && !ctx.allowedTools.has(name) && !routableAliases.has(name)) {
      await scheduleToolEvent({
        outcome: "TOOL_NOT_ENABLED",
        rejectionStage: "tool_filtered",
        isHostedLimitation: false,
      });
      // R2: only for a name this surface does not list at all, and only where the surface opts in
      // (openai keeps origin/main's filter text in every case; a listed name always gets it).
      if (policy.offSurfaceNameBeatsFilter && policy.notOnSurfaceMessage && !surfaceToolNames.has(name)) {
        return { content: [{ type: "text" as const, text: policy.notOnSurfaceMessage(name) }], isError: true };
      }
      return {
        content: [{
          type: "text" as const,
          text: `Error [TOOL_NOT_ENABLED]: '${name}' is not enabled on this endpoint. It was filtered out by the ?tools=/?groups= URL parameter.\nagent_instruction: Remove the filter from the MCP URL, or add this tool/group to it, to use ${name}.`,
        }],
        isError: true,
      };
    }

    // Hidden / unwired-on-hosted guard: a tool that isn't in the visible set for this
    // endpoint (a HOSTED_HIDDEN tool such as novada_browser_flow / novada_site_copy /
    // novada_ip_whitelist, or an outright unknown name) is rejected BEFORE quota is
    // touched, with an agent_instruction pointing at the npm package where the full
    // tool surface is available. This IS a hosted architectural limitation —
    // is_hosted_limitation is true.
    if (!visibleToolNames.has(name) && !routableAliases.has(name)) {
      await scheduleToolEvent({
        outcome: "TOOL_NOT_ENABLED",
        rejectionStage: "tool_filtered",
        isHostedLimitation: true,
      });
      if (policy.notOnSurfaceMessage) {
        return { content: [{ type: "text" as const, text: policy.notOnSurfaceMessage(name) }], isError: true };
      }
      return {
        content: [{
          type: "text" as const,
          text: `Error [TOOL_NOT_ENABLED]: '${name}' is not available on the hosted Novada MCP endpoint.\nagent_instruction: Install the local MCP server to use ${name} — \`npx novada-mcp\` (npm package "novada-mcp") with your own NOVADA_API_KEY exposes the full tool surface, including browser automation and disk-writing tools. All other Novada tools (search/extract/crawl/map/research/scrape/verify/proxy/account) work on the hosted endpoint.`,
        }],
        isError: true,
      };
    }

    // Surface presentation (./_surface.ts toolPresentation): a param the surface
    // does not list, or an enum value outside its narrowed enum, never reaches dispatch.
    const presentation = policy.toolPresentation?.[name];
    const presentationError = presentation ? presentationArgError(presentation, argsObj) : null;
    if (presentationError) {
      await scheduleToolEvent({ outcome: "INVALID_PARAMS", rejectionStage: "tool_filtered" });
      return { content: [{ type: "text" as const, text: presentationError }], isError: true };
    }

    // novada_setup is auth-free and never billed (CAP_EXEMPT_TOOLS).
    if (name === "novada_setup") {
      try {
        // Pass the caller's token so setup validates the CUSTOMER's key (not the server env fallback).
        // 3rd arg = this surface's visible tool set, so setup never names a hidden tool
        // (e.g. novada_browser on hosted) — same mechanism novada_discover uses.
        const result = await novadaSetup(validateSetupParams(argsObj), ctx.token, visibleToolNames, { balanceNotices: policy.balanceNotices });
        logUsage(env, ctx.token, name, true, Date.now() - started);
        const setupFooter = buildStatusFooter(name);
        await scheduleToolEvent({ outcome: "ok" });
        return { content: appendGatewayFooter([{ type: "text" as const, text: result }], policy.gatewayFooter ? setupFooter : "") };
      } catch (e) {
        logUsage(env, ctx.token, name, false, Date.now() - started);
        await scheduleToolEvent({ outcome: "error", error: e });
        return { content: [{ type: "text" as const, text: String(e) }], isError: true };
      }
    }

    // Gateway cap REMOVED ENTIRELY (owner decision 2026-10-29) — there is no
    // monthly free-call quota, no plan/paid-tier resolution, no over-cap
    // rejection, and no refund path anymore. Every tool call below is simply
    // dispatched and billed upstream to the caller's own Novada account;
    // CAP_EXEMPT_TOOLS (checked via buildStatusFooter) is the only remaining
    // distinction, and it only affects which footer line is shown.

    // Browser caller-key billing (TOW2-249 CHALLENGE): core.dispatch calls novadaBrowser
    // WITHOUT the apiKey arg, and resolveBrowserWs reads store.browserWs / NOVADA_BROWSER_WS
    // but NOT store.apiKey — so with the server NOVADA_API_KEY stripped, an unprovisioned
    // browser call would resolve to null ("Not Configured") instead of billing the caller.
    // Pre-resolve the caller's Browser WSS here (auto-fetch via THEIR key, product=10;
    // tenant-safe per-key cache) and seed it into the store so novadaBrowser uses it. If the
    // caller has no Browser entitlement this stays undefined and the tool returns its own
    // "Not Configured" message — no server-account fallback either way.
    //
    // F1 (2026-11-18 reliability fix wave, class-not-instance): this used to gate on
    // `name === "novada_browser"` ONLY. novada_extract also consumes the browser tier
    // (its render="browser" / DOMAIN_REGISTRY "browser" hint path calls fetchViaBrowser,
    // which reads getBrowserWs() → the SAME AsyncLocalStorage store) but was never in
    // this condition — so even with DEPLOYMENT_SUPPORTS_WS=true set on EC2,
    // isBrowserAvailableOnRuntime() for an extract call would see `getBrowserWs()`
    // return undefined (store.browserWs never seeded, NOVADA_BROWSER_WS stripped by
    // stripServerConsumptionCreds()) and report browser unavailable regardless. Every
    // tool whose implementation can reach fetchViaBrowser needs this gate — grep
    // `fetchViaBrowser(` under npm-package/src/tools/ turns up exactly these two
    // (novada_browser.ts, extract.ts) — add any future one here too.
    //
    // F1: for novada_extract specifically, only pay the auto-provision round-trip
    // when this call can actually reach the browser tier — an explicit
    // render="browser", OR (render omitted/"auto", the tool's own default) a
    // DOMAIN_REGISTRY "browser" hint for this URL, same lookup extract.ts does
    // internally. Without this check, EVERY novada_extract call (including the
    // ~90% that never touch browser) would pay up to 4s of extra latency —
    // exactly the "no regression on the easy/static path" requirement this fix
    // wave is held to. novada_browser itself has no such narrowing: every call
    // to it needs the browser tier by definition.
    const extractNeedsBrowserTier = name === "novada_extract" && (
      argsObj?.render === "browser" ||
      ((argsObj?.render === undefined || argsObj?.render === "auto") &&
        typeof argsObj?.url === "string" &&
        lookupDomain(argsObj.url)?.method === "browser")
    );
    let browserWs: string | undefined;
    // V-F1 (verify 2026-12-11): every gateway-side product-credential hook is gated by the SAME
    // decision as the dispatch policy — on a direct-fetch surface none runs, for any tool or domain
    // (this prefetch is the only such hook today; the handler-wide policy refuses any future one).
    const productCredentialHooks = !policy.directFetch;
    if (productCredentialHooks && (name === "novada_browser" || extractNeedsBrowserTier)) {
      // Bound the auto-provision round-trip: it runs BEFORE the withWallClock guard,
      // so a hung management API could otherwise push total latency toward the 60s
      // Vercel function limit. Cap → null → the tool emits its own "Not Configured"
      // (novada_extract then falls back to render — never a dead wait on this call).
      //
      // #41 Round 3 (reviewer finding #2, live-verified: g2.com's first call lost
      // this race at 4s, returned "Browser Mode Unavailable" after 44.8s of render
      // fallback, then an immediate retry got mode:browser in 13.2s — the SAME
      // upstream fetch that lost the race kept running in the background and had
      // simply finished by the time the retry's own resolveBrowserWs() call landed
      // on the now-warm cache). Two independent changes:
      //  1. This timeout: 4s → 8s. Still bounded (never risks the 60s Vercel
      //     ceiling), but closer to this endpoint's observed real-world latency, so
      //     the FIRST call is more likely to actually see the real credential
      //     instead of reliably losing the race and paying a render-fallback detour
      //     for a browser tier that was about to become available seconds later.
      //  2. resolveBrowserWs()/fetchBrowserSubAccountCredentials() (utils/
      //     credentials.ts) now de-duplicates concurrent in-flight requests per key
      //     and caches a FAILURE briefly (not just a success) — so a call that DOES
      //     still lose this race no longer leaves the result to be silently
      //     discarded (the old behavior): whichever call (this one or a later one)
      //     needs the credential next reuses the same in-flight promise or the
      //     now-warm cache, instead of re-paying the full round-trip, or racing the
      //     SAME slow/failing call again, from scratch.
      browserWs = (await Promise.race([
        // A policy refusal is never swallowed into "no browser": if this hook ever runs under
        // the fetch policy, the call fails loudly (V-F1 mutation guard) instead of silently.
        resolveBrowserWs(apiKey).catch((err) => { if (err instanceof FetchPolicyViolation) throw err; return null; }),
        new Promise<null>((r) => setTimeout(() => r(null), 8000)),
      ])) ?? undefined;
    }

    // Wrap the whole dispatch so the caller's apiKey populates the AsyncLocalStorage
    // credential store for every store-reading resolver underneath (Web Unblocker / proxy /
    // browser). store.run() transparently propagates the inner return values and rejections.
    return await withCredentials({ apiKey, browserWs }, async () => {
    try {

      // ── Browser-flow explicit refusal (BEFORE dispatch) ──
      // novada_browser_flow keeps a persistent WS session across multiple tool calls;
      // Vercel serverless isolates cannot hold that state. Early-exit (NOV-578;
      // the refund this comment used to describe doesn't apply anymore — there
      // is no quota to refund, see the gateway-cap-removal note above).
      if (name === "novada_browser_flow") {
        logUsage(env, ctx.token, name, false, Date.now() - started);
        await scheduleToolEvent({
          outcome: "NOT_AVAILABLE_ON_HOSTED",
          rejectionStage: "tool_filtered",
          isHostedLimitation: true,
        });
        return {
          content: [{
            type: "text" as const,
            text: "Error [NOT_AVAILABLE_ON_HOSTED]: novada_browser_flow requires a persistent WebSocket session that Vercel serverless isolates cannot hold.\nagent_instruction: Use the local MCP server (`npx novada-mcp`) for browser-flow tasks, or use novada_scrape / novada_extract for static-content extraction on the hosted server.",
          }],
          isError: true,
        };
      }

      // ── novada_discover override — scope catalog to this endpoint's visible tools ──
      // core.dispatch calls novadaDiscover(args) without the second arg, which would list
      // core's full registered catalog. On hosted we pass visibleToolNames so the output
      // only advertises the tools the agent can actually call on this endpoint (core's
      // catalog minus HOSTED_HIDDEN, further narrowed by any ?tools=/?groups= filter).
      if (name === "novada_discover") {
        const result = await novadaDiscover(validateDiscoverParams(argsObj), visibleToolNames);
        logUsage(env, ctx.token, name, true, Date.now() - started);
        const sanitized = sanitizeHostedOutput(result);
        const discoverFooter = buildStatusFooter(name);
        // TOW2-242: first-run notice on this successful path too (separate block).
        const discoverContent = appendGatewayFooter([{ type: "text" as const, text: sanitized }], policy.gatewayFooter ? discoverFooter : "");
        const discoverNotice = policy.firstRunNotice ? await maybeGetFirstRunNoticeHosted(ctx.token) : null;
        if (discoverNotice) discoverContent.push({ type: "text" as const, text: discoverNotice });
        await scheduleToolEvent({ outcome: "ok" });
        return { content: discoverContent };
      }

      // ── Single dispatch call (replaces the old hand-maintained switch) ──
      // core.dispatch handles routing for every npm-registered tool (see CORE_TOOLS,
      // derived from core.ts's TOOLS) plus core's HIDDEN_ALIASES (backward-compat names).
      // It throws Error("Unknown tool: <name>") for anything not in its switch.
      // withWallClock races the Promise against the 56s wall-clock budget.
      const lowCreditNotice = startLowCreditNotice(name, apiKey, () => claimCreditHour(ctx.tokenHash), { balanceNotices: policy.balanceNotices });
      const result = await withWallClock(
        name,
        // TOW2-240: pass visibleToolNames so dispatch can suppress agent_instructions
        // that reference tools absent from this endpoint (e.g. novada_search_feedback).
        //
        // elicitConfirm is deliberately OMITTED (undefined) here — 2026-11-01 follow-up,
        // independent security review of novada_static_ip_mgmt's reveal_credentials.
        // This handler builds a brand-new Server + StreamableHTTPServerTransport PER
        // HTTP REQUEST (sessionIdGenerator: undefined — stateless mode, see buildServer/
        // the handler below) and closes it again in the `finally` block before this
        // function returns. A server-initiated elicitation needs the CLIENT's reply to
        // reach the SAME in-flight request handler that is still awaiting it; on this
        // endpoint there is no session to correlate a later reply to, no persistent
        // process to hold the pending Promise, and the transport is already closed by
        // the time any reply could arrive. Elicitation is therefore architecturally
        // unavailable here, not merely unimplemented — faking a capability flag would
        // make the client hang (or Vercel's own request timeout would fire) waiting for
        // a reply that can never come back. Per the 2026-11-01 FINAL owner decision,
        // "reveal_credentials" is therefore refused outright on hosted (exactly like
        // "open"/"renew") rather than left on the agent-carried approval_token
        // fallback alone — see npm-package/src/tools/static_ip_mgmt.ts's header note
        // and reports/static-ip-reveal-credentials-2026-11-01.md for the full
        // writeup. elicitConfirm stays omitted here regardless — it was never read on
        // this path even before the refusal, and no other tool consumes it.
        // F3: the surface's direct-fetch decision is passed EXPLICITLY as well as via
        // the async context (runDispatch) — core routes to the plain reader if either says so.
        runDispatch(() => dispatch(name, argsObj, apiKey, { onProgress: undefined, visibleTools: visibleToolNames, elicitConfirm: undefined, directFetch: policy.directFetch, balanceNotices: policy.balanceNotices })),
        policy,
      );

      logUsage(env, ctx.token, name, true, Date.now() - started);
      const sanitized = sanitizeHostedOutput(result);
      // Truthful status footer — every successful response carries exactly ONE line:
      //   billable tool        → "gateway: usage is billed to your Novada account — balance and charges at dashboard.novada.com"
      //   cap-exempt meta tool → "gateway: no charge for this call"
      // The footer is always present so agents and users always see their
      // access regime (cost-visibility invariant, Phase D).
      const statusFooter = buildStatusFooter(name);
      // TOW2-242: one-time first-run notice — SEPARATE content block (never
      // concatenated into the result text, which would corrupt JSON outputs),
      // ONLY on this successful path. Fails quiet → never throws.
      // Empty footer on a surface without the gateway (billing) line — see SurfacePolicy.gatewayFooter.
      const content = appendGatewayFooter([{ type: "text" as const, text: sanitized }], policy.gatewayFooter ? statusFooter : "");
      const notice = policy.firstRunNotice ? await maybeGetFirstRunNoticeHosted(ctx.token) : null;
      if (notice) content.push({ type: "text" as const, text: notice });
      // Round 7 (review HIGH, class fix): classifyDispatchOutcome() (api/
      // _telemetry.ts) replaces an inline `result.startsWith("## Extraction
      // Error")` check that went permanently false once toolFailure() started
      // prepending an invisible marker ahead of that text — EVERY
      // toolFailure()-marked string reaching this success path (not just
      // ceiling timeouts) was telemetered as outcome "ok". Extracted into a
      // pure, directly-testable function (test/telemetry.test.mjs) rather
      // than inlined, so this class of bug has an executed-call regression
      // test, not a source-text grep.
      await scheduleToolEvent({ outcome: classifyDispatchOutcome(result) });
      // Its own block, like the first-run notice. After the telemetry row, so a wait for it is not tool latency.
      const lowCredits = await lowCreditNotice(result);
      if (lowCredits) content.push({ type: "text" as const, text: lowCredits });
      return { content };
    } catch (error) {
      // Alert-gating (noise reduction): handled transient/user errors record a
      // breadcrumb for forensics; only likely-bug errors fire an actual alert.
      // The customer response, redaction, 500-char cap, and logUsage below are
      // UNCHANGED — this gates the Sentry side-effect only.
      if (shouldAlertSentry(error)) {
        Sentry.withScope(scope => {
          scope.setTag("tool", name);
          Sentry.captureException(error);
        });
        await sentryFlush();
      } else {
        const code = error instanceof NovadaError ? error.code : undefined;
        Sentry.addBreadcrumb({
          category: "tool-handled",
          level: "info",
          message: `${name}: ${code ?? (error instanceof Error ? error.name : "error")}`,
          data: {
            tool: name,
            code,
            retryable: error instanceof NovadaError ? error.retryable : undefined,
          },
        });
        // no captureException, no alert — breadcrumb rides along on the next real event
      }
      logUsage(env, ctx.token, name, false, Date.now() - started);
      // The tool failed (validation / upstream / transport) → no useful work done.
      // There is no quota to refund anymore (NOV-578's refund path was removed
      // along with the gateway cap, 2026-10-29) — a failed call simply isn't
      // billed any differently than a successful one would have been; billing
      // for the actual upstream work (if any happened) is entirely Novada's
      // own backend's concern, not this gateway's.
      // Telemetry: error outcome with the NovadaError code, or generic "error".
      // gatewayCeilingHit distinguishes withWallClock's OWN timeout from a genuine
      // upstream TASK_PENDING — both share the same NovadaErrorCode (see the
      // GATEWAY_CEILING_ERRORS WeakSet doc comment above withWallClock).
      const gatewayCeilingHit = error instanceof NovadaError && GATEWAY_CEILING_ERRORS.has(error);
      await scheduleToolEvent({
        outcome: error instanceof NovadaError ? error.code : (error instanceof ZodError ? "INVALID_PARAMS" : "error"),
        gatewayCeilingHit,
        error,
      });
      if (error instanceof ZodError) {
        const issues = error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
        return {
          content: [{ type: "text" as const, text: `Validation failed for ${name}:\n${issues}\n\nagent_instruction: Check the tool's inputSchema for required fields and valid types. Call list_tools to see the schema for ${name}.` }],
          isError: true,
        };
      }
      // NovadaError carries a tailored agent_instruction / failure_class / retry hint —
      // preserve it (npm-parity). Only fall through to the hosted substring hints
      // below for non-NovadaError errors. (NOV-571: the hosted endpoint was dropping all of
      // this and returning a bare truncated message.)
      // #2-hosted: the vendored errors.js (0.8.2-dev) does NOT redact inside
      // toAgentString(), so a NovadaError whose .message interpolates upstream text
      // (e.g. classifyError's "Domain unreachable: <raw>" on the render path) can carry
      // `user:pass@host` or an internal *.novada.com host. Route it through the hosted
      // redactor here — toAgentString()'s newline-collapse keeps the credential on one
      // line, so the userinfo/host rules still match.
      if (error instanceof NovadaError) {
        return {
          content: [{ type: "text" as const, text: redactHostedSecrets(error.toAgentString()) }],
          isError: true,
        };
      }
      // Hosted-aware error wrapping — translate internal errors to actionable guidance.
      // #2-hosted: redact credentials / internal hosts from the raw upstream message
      // BEFORE it touches any branch, so neither the substring match nor the sliced
      // fallback can leak `user:pass@host` or an internal *.novada.com host.
      const rawMsg = redactHostedSecrets(error instanceof Error ? error.message : String(error));
      let userMsg = rawMsg;

      // Common hosted failure: NOVADA_WEB_UNBLOCKER_KEY not set → extract render fails
      if (rawMsg.includes("NOVADA_WEB_UNBLOCKER_KEY") || rawMsg.includes("UNBLOCKER_NOT_CONFIGURED")) {
        userMsg = policy.mentionLocalServer
          ? `Extract JS rendering is not configured on this hosted endpoint. The tool attempted static extraction only. For JS-heavy pages, use a local MCP server with NOVADA_WEB_UNBLOCKER_KEY configured, or try novada_scrape for platform-specific data.`
          : `Extract JS rendering is not configured on this hosted endpoint. The tool attempted static extraction only.`;
      }
      // Proxy not configured
      else if (rawMsg.includes("PROXY_AUTH_FAILURE") || rawMsg.includes("proxy credentials not configured")) {
        userMsg = `Proxy credentials are not available on this hosted endpoint. For web extraction, use novada_extract or novada_crawl instead — they handle proxies internally.`;
      }
      // Browser not available
      else if (rawMsg.includes("NOT_AVAILABLE_ON_HOSTED") || rawMsg.includes("Playwright")) {
        userMsg = `This tool requires a local MCP server. Install via: npx novada-mcp`;
      }
      // 2026-10-26 fix (nightly canary INVARIANT_3[scrape] regression): every OTHER
      // branch above is a HOSTED-ONLY condition classifyError() cannot know about (an
      // env var missing on THIS deployment) — those stay exactly as written. Anything
      // else reaching this point is a genuinely classifiable product/upstream error
      // (HTTP 429/5xx, auth, timeouts, ...) that ANY tool can throw as a plain Error,
      // trusting a downstream dispatch layer to classify it. The npm-package STDIO
      // dispatch (index.ts's CallToolRequestSchema catch) already calls classifyError()
      // on every thrown error — this hosted gateway never did, degrading every such
      // error on THIS surface only into the generic, unstructured "Tool error: <raw
      // message, truncated>" below (no NovadaErrorCode, no failure_class, no retry
      // guidance, no agent_instruction). Root cause of the 2026-10-26 nightly canary's
      // "Tool error: Failed to retrieve scraper results: Request failed with status
      // code 429" — is_error=True with no obvious upstream signal. classifyError()
      // always succeeds (it has its own UNKNOWN fallback — never throws), and passes a
      // NovadaError through unchanged on its first check, so this is a strict superset
      // of the `instanceof NovadaError` branch above, applied to every OTHER error too.
      // Early-return (bypassing the 500-char cap below) for the same reason that
      // branch does: an already-structured agent_instruction should never be
      // mid-sentence truncated.
      else {
        return {
          content: [{ type: "text" as const, text: redactHostedSecrets(classifyError(error).toAgentString()) }],
          isError: true,
        };
      }
      // Defense in depth: redact again after assembly (the static templates are clean,
      // but a future edit that interpolates rawMsg shouldn't be able to leak).
      userMsg = redactHostedSecrets(userMsg);
      // Cap total length
      if (userMsg.length > 500) {
        userMsg = userMsg.slice(0, 497) + "...";
      }

      return {
        content: [{ type: "text" as const, text: userMsg }],
        isError: true,
      };
    }
    }); // end withCredentials
    })());
    }); // end runDispatch (V-F1)
  });

  // MCP prompts — list + get, delegated to the vendored prompts module (npm parity).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!policy.promptsAndResources) return server;

  server.setRequestHandler(ListPromptsRequestSchema, async () => listPrompts() as any);
  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return getPrompt(name, (args as Record<string, string>) || {}) as any;
  });

  // MCP resources — zero quota (catalog/self-diagnosis data must never be gated).
  // Reuses the vendored listResources / readResource implementations from the npm
  // package — same content the stdio server exposes, 1:1 parity.
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return listResources() as any;
  });
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const { uri } = request.params;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return readResource(uri) as any;
    } catch (err) {
      // Convert "Unknown resource URI" from readResource into a JSON-RPC error by
      // THROWING McpError — returning an error-shaped object would be serialised as a
      // successful result.  The MCP SDK only produces a JSON-RPC error response when
      // the handler throws; -32602 InvalidParams is accurate for an unknown URI.
      const msg = err instanceof Error ? err.message : String(err);
      throw new McpError(ErrorCode.InvalidParams, msg);
    }
  });

  return server;
}

/**
 * 0.9.59: the initialize telemetry row, written for the HTTP request that CARRIED the
 * `initialize` request. fetchHandler calls this after the transport has handled the
 * request; the SDK's _oninitialize stored params.clientInfo on THIS (per-request) Server,
 * so getClientVersion() is defined iff this request was a successful initialize — every
 * other request (tools/call, tools/list, notifications/initialized, …) writes no
 * initialize row. One row per handshake, carrying the client's own name/version.
 * Never throws; best-effort DELIVERY timing exactly as before (waitUntil, not awaited).
 */
function scheduleInitializeEvent(server: Server, apiKey: string, ctx: { tokenHash: string; requestId: string; authMethod: AuthMethod | null; userAgent: string | null; surface: HostedSurface }): void {
  try {
    const cv = server.getClientVersion();
    if (!cv) return;
    const telemetryTag = SURFACE_POLICIES[ctx.surface].telemetryTag;
    // hq_identity needs a FRESH nonce per row (never reused across rows, even for
    // the same apiKey) — encryptHqIdentity is async, so it's chained here.
    const promise = encryptHqIdentity(apiKey).then((hq) => {
      const initRow = buildInitializeEvent({
        request_id: ctx.requestId,
        token_hash: ctx.tokenHash,
        plan: null,   // plan not resolved at initialize time
        client_name: typeof cv.name === "string" ? cv.name : null,   // null → UA table (builder)
        client_version: cv.version != null ? String(cv.version) : null,
        protocol_version: null,   // not accessible via SDK public API post-negotiation
        server_version: process.env.NOVADA_SERVER_VERSION ?? null,
        region: resolveTelemetryRegion(process.env),
        auth_method: ctx.authMethod,
        user_agent: ctx.userAgent,
        hq_identity: hq.hq_identity,
        key_version: hq.key_version,
      });
      if (telemetryTag) initRow.surface = telemetryTag;
      return emitEvent(initRow);
    }).catch(() => { /* fail-open */ });
    try { waitUntil(promise); } catch { /* outside Vercel context */ }
  } catch {
    /* fail-open — telemetry must never change the response */
  }
}

// ─── HTTP entrypoint ─────────────────────────────────────────────────────────
/**
 * RFC 9728 §5.1: every 401 on the protected /mcp resource must point OAuth-aware
 * clients (Claude.ai, mcp-remote) at Protected Resource Metadata discovery via
 * `resource_metadata=` on the WWW-Authenticate challenge, so they can find the
 * Authorization Server and start the OAuth flow instead of just failing.
 */
function resourceMetadataUrl(url: URL): string {
  // A surface path (./_surface.ts SURFACE_PATH_RULES) is its own protected resource.
  const resourcePath = surfaceForPath(url.pathname) ? url.pathname : "/mcp";
  return `${deriveIssuer(url.host, process.env.OAUTH_ISSUER)}/.well-known/oauth-protected-resource${resourcePath}`;
}

/**
 * C4 (#43, 2026-11-18): an extra `data` field, merged in alongside the
 * existing `code`/`agent_instruction`. Added so a 429 can carry a numeric
 * `retry_after_seconds` IN THE TOOL-RESULT BODY — the `Retry-After` HTTP
 * header already existed (G-3), but most MCP clients hand the model only the
 * JSON-RPC error body, never the raw HTTP headers, so the agent saw prose
 * ("retry after 60 seconds") with nothing it could reliably parse.
 */
function jsonError(
  status: number,
  code: string,
  message: string,
  agentInstruction?: string,
  extraHeaders?: Record<string, string>,
  extraData?: Record<string, unknown>,
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: status,
        message,
        data: { code, agent_instruction: agentInstruction, ...extraData },
      },
      id: null,
    }),
    { status, headers: { "content-type": "application/json", ...extraHeaders } },
  );
}

/**
 * Extract the client IP for rate-limit identity. MUST use a Vercel-trusted
 * header — `x-vercel-forwarded-for` (set by Vercel's proxy) or `x-real-ip`.
 * Raw `x-forwarded-for` is client-spoofable (an attacker can forge a fresh IP
 * per request to defeat the per-IP limit), so it is NEVER trusted here.
 * Falls back to "unknown" — rate limit is then skipped.
 */
function getClientIp(request: Request): string {
  const vff = request.headers.get("x-vercel-forwarded-for");
  if (vff) {
    const first = vff.split(",")[0]?.trim();
    if (first) return first;
  }
  const xri = request.headers.get("x-real-ip");
  if (xri) return xri.trim();
  return "unknown";
}

// ─── Vercel Node runtime adapter ─────────────────────────────────────────────
// Vercel's Node.js Functions runtime invokes handlers with Node's native
// IncomingMessage / ServerResponse — NOT Fetch API Request/Response. But the
// MCP-handler code below was written against Fetch API (request.headers.get(),
// new Response(...)). To keep that body working on Node, the default export is
// a Node-style wrapper that adapts Node req/res ↔ Fetch Request/Response.
//
// If we ever switch to runtime: "edge" (or Fluid Compute's web-style handler),
// drop the adapter and rename `fetchHandler` → default export.

import type { IncomingMessage, ServerResponse } from "node:http";

interface NodeCtx {
  req: IncomingMessage;
  res: ServerResponse;
  parsedBody?: unknown;
}

// NOV-578 #10: hard ceiling on request-body buffering. 4 MB is generous for JSON-RPC /
// tool arguments and aligns with Vercel's own serverless payload limit.
const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;

async function readNodeBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const method = (req.method || "GET").toUpperCase();
  if (["GET", "HEAD"].includes(method)) return undefined;
  // NOV-578 #10: this runs BEFORE auth — without a ceiling an unauthenticated client could
  // stream an unbounded body and exhaust function memory (pre-auth memory DoS). Reject early
  // on a declared content-length, and enforce a running-total backstop against a lying/absent one.
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BODY_BYTES) {
    throw Object.assign(new Error("Request body exceeds the 4 MB limit."), { statusCode: 413 });
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > MAX_REQUEST_BODY_BYTES) {
      throw Object.assign(new Error("Request body exceeds the 4 MB limit."), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

function nodeReqToWebReq(req: IncomingMessage, rawBody: Buffer | undefined): Request {
  const host = (req.headers.host as string) || "localhost";
  const url = `https://${host}${req.url || "/"}`;
  const method = (req.method || "GET").toUpperCase();

  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) v.forEach(vv => headers.append(k, vv));
    else if (typeof v === "string") headers.set(k, v);
  }

  // Buffer is a Uint8Array under the hood; cast to satisfy BodyInit typing.
  const body = rawBody ? new Uint8Array(rawBody) : undefined;
  return new Request(url, { method, headers, body });
}

async function sendWebRes(res: ServerResponse, webRes: Response): Promise<void> {
  res.statusCode = webRes.status;
  webRes.headers.forEach((v, k) => res.setHeader(k, v));
  const text = await webRes.text();
  res.end(text);
}

export default async function nodeHandler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    // Read body once — pass to both the Fetch shim (for pre-transport logic)
    // and the MCP SDK transport (which would otherwise re-read the stream).
    const rawBody = await readNodeBody(req);
    let parsedBody: unknown;
    if (rawBody) {
      const text = rawBody.toString("utf8");
      try { parsedBody = JSON.parse(text); } catch { /* leave undefined */ }
    }

    const webReq = nodeReqToWebReq(req, rawBody);
    const webRes = await fetchHandler(webReq, { req, res, parsedBody });

    // If the MCP transport already wrote to res (Node-style dispatch), skip
    // re-sending. The transport sets res.headersSent after its first write.
    if (!res.headersSent) {
      await sendWebRes(res, webRes);
    }
  } catch (err) {
    if (!res.headersSent) {
      // NOV-578 #10: surface an oversized body as 413 (not a generic 500) so the client
      // gets an actionable signal.
      const statusCode = (err as { statusCode?: number } | null)?.statusCode;
      if (statusCode === 413) {
        res.statusCode = 413;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({
          error: "PAYLOAD_TOO_LARGE",
          message: "Request body exceeds the 4 MB limit. Reduce payload size or split large tool arguments.",
        }));
        return;
      }
      // Log full error server-side but don't leak internals to client
      Sentry.captureException(err);
      await sentryFlush();
      console.error("[nodeHandler] Internal error:", (err as Error)?.message ?? String(err));
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        error: "INTERNAL_ERROR",
        message: "An internal error occurred. Please try again or contact support.",
      }));
    }
  }
}

// ─── Original Fetch-API handler (called by the Node adapter above) ───────────
async function fetchHandler(request: Request, nodeCtx?: NodeCtx): Promise<Response> {
  const env = readEnv();
  // Vercel Node.js Functions: request.url is path-only ("/mcp"). Vercel Edge:
  // absolute URL. Provide a base so URL parsing works in both runtimes.
  const base = `https://${request.headers.get("host") || "localhost"}`;
  const url = new URL(request.url, base);

  // Vercel rewrites /mcp -> /api/mcp, so both pathnames must be accepted here.
  // Path-based auth: /:key/mcp is also valid (Firecrawl pattern for Claude.ai).
  // We also expose a health probe on /health for ops.
  const pathname = url.pathname;

  if (pathname === "/") {
    return new Response(
      JSON.stringify({
        name: "Novada MCP",
        endpoint: "https://mcp.novada.com/mcp",
        documentation_url: "https://novada.com/products/novada-mcp/",
      }),
      { headers: { "content-type": "application/json" } },
    );
  }

  if (pathname === "/health" || pathname === "/api/health") {
    return new Response(JSON.stringify({ ok: true, service: "novada-mcp-hosted", endpoint: "/mcp" }), {
      headers: { "content-type": "application/json" },
    });
  }

  // KV-aware readiness gate for the ec2 deploy / rolling-restart scripts.
  // /health stays static (public monitors depend on it). This one does a real
  // KV round-trip, so it is DIRECT-LOOPBACK ONLY: nginx (the only public
  // ingress, same host) always sets X-Real-IP / X-Forwarded-For on proxied
  // requests, so any request carrying a proxy header came from the internet
  // and gets a plain 404 (no KV work, endpoint not advertised). A local
  // `curl http://127.0.0.1:300x/health/ready` has none of those headers.
  if (pathname === "/health/ready") {
    const proxied = ["x-forwarded-for", "x-real-ip", "x-vercel-forwarded-for", "forwarded"]
      .some((h) => request.headers.get(h) !== null);
    if (proxied) return new Response("Not found", { status: 404 });
    try {
      const backend = await kvReadinessCheck();
      return new Response(JSON.stringify({ ok: true, kv: backend }), {
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    } catch (err) {
      console.error(JSON.stringify({ evt: "health_ready_kv_failed", error: (err instanceof Error ? err.message : String(err)).slice(0, 200) }));
      return new Response(
        JSON.stringify({ ok: false, kv: "error", error: "KV readiness check failed — see server log (evt=health_ready_kv_failed)" }),
        { status: 503, headers: { "content-type": "application/json", "cache-control": "no-store" } },
      );
    }
  }

  // Public "well-known static text" domain-verification routes (see
  // ./_wellknown.ts — class, not instance: add a ROW there for the next
  // domain-verification challenge, never a new branch here). Routed here,
  // BEFORE the OAuth/mcp path checks, the STUB_AUTH gate, the KV check, and
  // the pre-auth rate limiter below, so a verifier's GET/HEAD is never
  // 401'd/429'd/503'd. Returns null (falls through to normal routing, and
  // eventually the existing unmatched-path 404) when pathname matches no row.
  const wellKnownResponse = handleWellKnownStaticText(pathname, request.method, (name) => process.env[name]);
  if (wellKnownResponse) {
    return wellKnownResponse;
  }

  // OAuth 2.1 endpoints (RFC 8414/9728/7591/6749/7636) — routed BEFORE the
  // /mcp path check and 404 fallback. Metadata GETs work without KV/env; the
  // grant endpoints (/register, /authorize, /token) fail closed to
  // server_error when OAUTH_ENC_KEY is absent (see _oauth.ts).
  if (isOAuthPath(pathname) || isSurfaceOAuthPath(pathname, SURFACE_RESOURCE_PATHS)) {
    return handleOAuthRequest(request, url, getClientIp(request), buildOAuthDeps(env));
  }

  // Accept /mcp, /api/mcp, or /:key/mcp (path-based auth for Claude.ai).
  // In Vercel Node runtime, req.url may show the original path even after rewrite.
  const pathMatch = pathname.match(/^\/([a-zA-Z0-9_\-]{16,})\/mcp$/);
  // A surface path (./_surface.ts SURFACE_PATH_RULES, e.g. /claude/mcp) selects
  // its surface for every auth path — it wins over the OAuth-client mapping.
  const pathSurface = surfaceForPath(pathname);
  const isMcpPath = pathname === "/mcp" || pathname === "/api/mcp" || !!pathMatch;
  const missingTokenText = pathSurface ? SURFACE_POLICIES[pathSurface].missingTokenText : undefined;
  // Verify R2-F6: the path decides the surface before auth, so a REJECTED request on a surface
  // path (401 / 429 rows below) carries the same telemetry tag as its tool calls.
  const rejectionSurface = pathSurface ? SURFACE_POLICIES[pathSurface].telemetryTag : undefined;

  if (!isMcpPath && pathSurface === null) {
    // F6: a near-miss of a surface path (e.g. /claude/mcp/) points at THAT surface's endpoint.
    const nearSurface = SURFACE_PATH_RULES.find((r) => pathname.toLowerCase().startsWith(`/${r.path.split("/")[1]}/`));
    if (nearSurface) return jsonError(404, "NOT_FOUND", `Unknown path. Send JSON-RPC requests with POST to ${nearSurface.path}.`);
    return jsonError(404, "NOT_FOUND", "Unknown path. The MCP endpoint is POST/GET /mcp.");
  }

  // 🔴 STUB AUTH GATE — operator must explicitly accept that the auth layer is a stub
  // until sub2api integration lands. See PRE_LAUNCH_CHECKLIST.md.
  // Scope: this gate covers /mcp ONLY. The OAuth AS endpoints (.well-known/*,
  // /register, /authorize, /token) route above it — metadata GETs are pure, and
  // grant endpoints fail closed to server_error while OAUTH_ENC_KEY is unset, so
  // leaving this env var off does NOT dark-launch the whole host.
  if (env.STUB_AUTH_WARNING_ACCEPTED !== "true") {
    return jsonError(503, "STUB_AUTH_UNACKED",
      "Auth system not yet activated. Contact the operator.",
      "Operator: set env STUB_AUTH_WARNING_ACCEPTED=true via `vercel env add STUB_AUTH_WARNING_ACCEPTED production` and redeploy.");
  }

  // KV connection check — must be explicit. Vercel auto-injects KV_REST_API_URL +
  // KV_REST_API_TOKEN when a KV store is connected to the project. If they're
  // missing, fail loud rather than silently bypassing rate-limit + quota.
  // REDIS_URL (local redis, EC2) is accepted as an alternative to the Upstash
  // REST pair — see api/_kv.ts.
  if (!kvConfigured()) {
    return jsonError(500, "KV_NOT_CONFIGURED",
      "No KV backend is configured. Set REDIS_URL (local redis) or both KV_REST_API_URL and KV_REST_API_TOKEN (Upstash/Vercel KV).",
      "Operator: set REDIS_URL in /etc/novada-mcp/env (EC2) — or connect a Vercel KV store (Storage → Create → KV) — then restart via hosted-server/ec2/restart-rolling.sh.");
  }

  // CORS preflight (some MCP clients probe with OPTIONS). Preflight carries no
  // auth header, so it must short-circuit before the token check below.
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        // GET dropped (#43 round 2): GET /mcp is 405 — no server-initiated stream.
        "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "content-type, authorization, mcp-session-id, mcp-protocol-version",
        "access-control-max-age": "86400",
      },
    });
  }

  // Stable per-request identifier for telemetry correlation. Generated BEFORE
  // auth so every guard-site rejection below (pre_auth / rate_limited) can be
  // emitted with the SAME request_id a successful call would have gotten.
  // Never logged in user-visible output — used only in the mcp_events sink.
  const requestId = crypto.randomUUID();
  // Raw User-Agent header — sanitized (truncated + control-stripped) inside
  // buildToolCallEvent/buildInitializeEvent, never here. Never paired with raw
  // IP in telemetry (see the roundtable doc §4 privacy redline).
  const userAgent = request.headers.get("user-agent");

  // G-5 / V2-N4: cheap per-IP PRE-AUTH gate — resolved and checked BEFORE
  // token extraction, BEFORE validateToken's KV read + live upstream probe,
  // and BEFORE every emitGuardRejection telemetry emit below. Without this, a
  // client sending unlimited unique format-valid dummy keys from one IP could
  // burn one upstream wallet-balance probe + one telemetry emit per request,
  // completely unmetered — the post-auth rateLimitExceeded() further down
  // never even sees the request because auth rejects it first. `ip` is
  // resolved here (rather than just before the post-auth limiter, as before)
  // specifically so this gate can run first; the post-auth limiter reuses the
  // same value further down instead of re-resolving it.
  const ip = getClientIp(request);
  // `token` is `let`-bound and REBOUND (never renamed) once an OAuth access
  // token resolves to the caller's real Novada key below — every downstream
  // consumer (validateToken, tokenHash, buildServer, the `apiKey` trim further
  // down) must see that real key, and caller-key.test.mjs's
  // `const apiKey = token?.trim()` fence depends on this same carrier.
  let token = extractToken(request)?.token ?? null;
  const authMethod = extractToken(request)?.authMethod ?? null;

  // OAuth access tokens (nvo_at_*, minted by POST /token) are opaque handles —
  // resolved to the underlying Novada API key here (one KV read, no upstream
  // call, no telemetry), so the pre-auth gate below can see whether the REAL
  // key is already verified (#43). A miss is only acted on (401 + telemetry)
  // AFTER the pre-auth gate. undefined = not an OAuth token.
  let oauthRecord: Awaited<ReturnType<typeof resolveAccessTokenRecord>> | undefined;
  if (token?.startsWith("nvo_at_")) {
    try {
      oauthRecord = await resolveAccessTokenRecord(token, buildOAuthDeps(env));
    } catch (err) {
      if (!(err instanceof KvUnavailableError)) throw err;
      // KV ERROR (not a miss): 503 + Retry-After, NOT 401 — a 401 makes OAuth
      // clients discard still-valid tokens and force a full re-authorization.
      console.error(JSON.stringify({ evt: "oauth_at_kv_unavailable", error: String(err.cause instanceof Error ? err.cause.message : err.message).slice(0, 200) }));
      return jsonError(503, "KV_UNAVAILABLE",
        "Token storage is temporarily unavailable, so this OAuth access token could not be checked.",
        "Retry the same request in a few seconds. Do NOT discard or refresh the token — it has not been rejected. Alternatively use a raw Novada API key as the Bearer token.",
        { "retry-after": "5" });
    }
  }

  // A sign-in made for one surface endpoint (e.g. /claude/mcp) works only there: its consent page
  // described that endpoint. Refused with the other OAuth-token rejections below.
  const oauthOtherEndpoint = oauthRecord?.surfacePath !== undefined && oauthRecord.surfacePath !== pathname;

  // #43: a key whose last upstream verdict (90s cache) was a pass does no
  // unverified work — no upstream probe, no rejection telemetry — so it is not
  // charged by the pre-auth gate; its protocol traffic and tool calls are
  // bounded by the post-auth limiter instead. Unknown/new keys are charged
  // exactly as before (still <= RATE_LIMIT_PER_MIN unverified requests per IP). A token for
  // another endpoint is always charged: it WILL be rejected, and each rejection writes a row.
  const verdictKey = oauthRecord === undefined ? token : oauthOtherEndpoint ? null : oauthRecord?.apiKey ?? null;
  const knownGoodKey = verdictKey ? await hasCachedPositiveVerdict(verdictKey) : false;
  if (!knownGoodKey && await perIpMinuteCapExceeded("pre_auth", ip, env)) {
    return jsonError(429, "RATE_LIMITED",
      `Too many requests with a missing, invalid or not-yet-verified API key from your IP. Limit is ${env.RATE_LIMIT_PER_MIN || "60"} such requests/minute.`,
      `Retry after ${RATE_LIMIT_RETRY_AFTER_S} seconds. If you need higher limits, contact sales@novada.com.`,
      { "retry-after": String(RATE_LIMIT_RETRY_AFTER_S) },
      // C4 (#43): numeric retry_after_seconds IN THE BODY, not just the HTTP
      // header most MCP clients never surface to the model.
      { retry_after_seconds: RATE_LIMIT_RETRY_AFTER_S });
  }

  // Auth — validate the token and reject with 401 before any per-key work
  // (dispatch, quota, upstream calls). Ahead of this run only constant-cost KV
  // reads (nvo_at_ record resolve, cached-verdict check — #43, accepted cost:
  // one SHA-256 + 1-2 KV reads, no upstream, no telemetry) and the cheap per-IP
  // counter; validateToken's own KV read + live upstream probe still runs after
  // it, bounded by that counter for every key without a cached pass.
  if (!token) {
    // pre_auth guard-site emit: no token at all → no tokenHash/hq_identity possible
    // (nothing to hash or encrypt) — emitGuardRejection handles that null case.
    await emitGuardRejection({ requestId, token: null, outcome: "MISSING_TOKEN", rejectReason: "missing", rejectionStage: "pre_auth", authMethod, userAgent, surface: rejectionSurface });
    // The RFC 9728 challenge header below is written INLINE at each 401 site on
    // purpose: oauth.test.mjs T28 counts the literal per site. Consolidating these
    // 401 responses into a shared helper breaks that contract test — update the
    // test first if you ever refactor this.
    // 0.9.59 (I3): a header without the "Bearer " scheme gets the prefix hint on every surface.
    const schemeText = hasAuthorizationWithoutBearerScheme(request) ? KEY_REJECTION_TEXT.bearer_scheme_missing : undefined;
    return jsonError(401, "MISSING_TOKEN",
      schemeText?.message ?? missingTokenText?.message ?? "Missing API key. Pass your own Novada API key as an Authorization: Bearer YOUR_KEY header, or sign in via OAuth — the hosted endpoint bills each call to your own Novada balance. URL query parameters and path segments are never read as credentials.",
      schemeText?.instruction ?? missingTokenText?.instruction(KEY_FROM) ?? `Add an Authorization: Bearer YOUR_KEY header to the request, with YOUR_KEY replaced by your ${KEY_FROM}, or complete the OAuth sign-in flow — discovery metadata is at /.well-known/oauth-authorization-server.`,
      { "www-authenticate": `Bearer resource_metadata="${resourceMetadataUrl(url)}"` },
      { reject_reason: "missing" });
  }

  // 0.9.59: documentation placeholders (YOUR_API_KEY, <NOVADA_API_KEY>, runs of x …),
  // unexpanded variables (${NOVADA_API_KEY}, ${env:…}, ${input:…}, "undefined"), masked
  // keys and wrappers ("Bearer Bearer …", quotes, <…>) are recognised HERE — locally,
  // after the pre-auth gate (so these rows stay bounded per IP) and BEFORE validateToken,
  // so the account API is never asked about a value that cannot be a key. Same table as the
  // consent page (_oauth.ts inspectPresentedCredential), which has its own texts.
  const presented = inspectPresentedCredential(token);
  if (presented) {
    await emitGuardRejection({ requestId, token, outcome: "INVALID_TOKEN", rejectReason: presented.reason, rejectionStage: "pre_auth", authMethod, userAgent, surface: rejectionSurface, hqIdentity: presented.mayCarryNovadaKey });
    return jsonError(401, "INVALID_TOKEN", presented.message, presented.instruction,
      { "www-authenticate": `Bearer error="invalid_token", resource_metadata="${resourceMetadataUrl(url)}"` },
      { reject_reason: presented.reason });
  }

  // OAuth access tokens (nvo_at_*, minted by POST /token) are opaque handles —
  // the record resolved above maps them to the underlying Novada API key BEFORE
  // validateToken (which only understands real Novada keys), so a raw key and a
  // resolved OAuth key take the exact same path from here on.
  // Which tool surface this caller sees (./_surface.ts). API-key callers stay on
  // "default"; an OAuth token maps through the client it was issued to.
  let surface: HostedSurface = pathSurface ?? "default";
  // (The nvo_at_ record itself was resolved above, ahead of the pre-auth gate.)
  // 0.9.59: EVERY token with this server's OAuth shape (nvo_at_ / nvo_rt_ / nvo_ac_) takes
  // this branch. Only a live access token resolves; anything else of that shape (expired or
  // unknown access token, a refresh token or code sent as Bearer) is oauth_unknown → "reconnect
  // the connector" — never the key format check / account API, and never "paste a key".
  // Shape alone decides (isOAuthTokenShape): no extra KV round-trip.
  const viaOAuth = isOAuthTokenShape(token);
  if (viaOAuth) {
    const oauthDeps = buildOAuthDeps(env);
    const record = oauthRecord;
    if (!record || oauthOtherEndpoint) {
      const text = record ? KEY_REJECTION_TEXT.oauth_other_endpoint : KEY_REJECTION_TEXT.oauth_unknown;
      await emitGuardRejection({ requestId, token, outcome: "INVALID_TOKEN", rejectReason: "oauth_unknown", rejectionStage: "pre_auth", authMethod, userAgent, surface: rejectionSurface, hqIdentity: false });
      return jsonError(401, "INVALID_TOKEN",
        text.message,
        text.instruction,
        { "www-authenticate": `Bearer error="invalid_token", resource_metadata="${resourceMetadataUrl(url)}"` },
        { reject_reason: "oauth_unknown" });
    }
    if (!pathSurface) surface = await resolveClientSurface(record.clientId, (clientId) => lookupClientRedirectUris(clientId, oauthDeps));
    const resolved = record.apiKey;
    token = resolved;
  }

  const info = await validateToken(token, env);
  if (!info.valid) {
    // `verified` distinguishes a real upstream rejection (key is well-formed but
    // Novada doesn't recognize it — e.g. wrong account, disabled key, a credential
    // that is not a Novada API key) from a bare format failure (too short / bad
    // charset), so the agent gets an accurate diagnosis. Texts + key source: ONE
    // row in _oauth.ts (KEY_REJECTION_TEXT / KEY_FROM ← NOVADA_KEY_SOURCE); the consent page has its own.
    const rejectReason = info.verified ? ("upstream_rejected" as const) : ("malformed" as const);
    // A live OAuth sign-in whose linked key is no longer accepted: the user cannot "send a key
    // as the Bearer token" from an OAuth connector — they re-authorize and enter a key there.
    const text = viaOAuth ? KEY_REJECTION_TEXT.oauth_key_rejected : KEY_REJECTION_TEXT[rejectReason];
    // pre_auth guard-site emit: token is present (even though rejected). Only an
    // upstream_rejected value is a well-formed Novada key, so only then is it encrypted
    // for HQ to resolve which account attempted the call; a malformed value (JWT, another
    // vendor's secret, a short string) is not a Novada key and stores no HQ identity
    // (0.9.59 I5, RV-review F1 — same rule as the placeholder/prefix rows above).
    await emitGuardRejection({ requestId, token, outcome: "INVALID_TOKEN", rejectReason, rejectionStage: "pre_auth", authMethod, userAgent, surface: rejectionSurface, hqIdentity: rejectReason === "upstream_rejected" });
    return jsonError(401, "INVALID_TOKEN", text.message, text.instruction,
      { "www-authenticate": `Bearer error="invalid_token", resource_metadata="${resourceMetadataUrl(url)}"` },
      { reject_reason: rejectReason });
  }

  // Per-IP rate limit — slow down abusive loops from an authenticated key.
  // `ip` was already resolved above (Vercel-trusted header, never spoofable
  // raw XFF) for the pre-auth gate; reused here rather than re-resolved.
  // #43: only tools/call messages are charged against the tool-call budget;
  // every other message against the (larger, separate) protocol ceiling.
  // nodeHandler already parsed the body once (the SAME object the MCP transport
  // dispatches, so what is counted is exactly what runs); the Fetch-API path
  // parses a clone.
  const rpcBody = nodeCtx
    ? nodeCtx.parsedBody
    : request.method === "POST" ? await request.clone().json().catch(() => undefined) : undefined;
  const limitedClass = await rateLimitExceeded(ip, env, {
    toolCalls: countRateLimitedToolCalls(rpcBody),
    messages: countJsonRpcMessages(rpcBody),
  });
  if (limitedClass) {
    // rate_limited guard-site emit. Outcome is deliberately "GATEWAY_RATE_LIMITED"
    // (NOT a NovadaErrorCode) — distinct from a target-side 429 an upstream tool
    // might raise, per the roundtable doc §6's explicit "网关429 vs target 429" split.
    // #43 review (HIGH): a cached-verified key skips the pre-auth counter, so
    // without a cap an over-limit valid key would emit one AES-encrypt +
    // Supabase insert per rejected request, unbounded. The cap has its OWN
    // counter (<= RATE_LIMIT_PER_MIN emits per IP per minute; past it the 429
    // is still returned, just not recorded). S-F1 (2026-12-07): it must never
    // charge the pre-auth `pra:` counter — that locked the IP out of key
    // re-verification (see PER_IP_MINUTE_CAPS).
    if (!(await perIpMinuteCapExceeded("rate_limited_telemetry", ip, env))) {
      await emitGuardRejection({ requestId, token, outcome: "GATEWAY_RATE_LIMITED", rejectionStage: "rate_limited", authMethod, userAgent, surface: rejectionSurface });
    }
    // G-3: Retry-After so standard HTTP clients/SDK backoff logic can act on
    // it, not just the human-readable retry guidance in the message text.
    // C4 (#43): ALSO a numeric retry_after_seconds in the body (see jsonError's
    // extraData param) — the header alone is invisible to most MCP clients'
    // model-facing surface.
    const perMin = parseInt(env.RATE_LIMIT_PER_MIN || "60", 10);
    const message = limitedClass === "tool_call"
      ? `Too many tool calls from your IP. Limit is ${perMin} tool calls/minute per client IP (initialize, notifications and tools/list are not counted).`
      : `Too many protocol messages from your IP. Limit is ${perMin * RATE_LIMIT_PROTOCOL_FACTOR} non-tool JSON-RPC messages/minute per client IP (initialize, tools/list, notifications …; a batch counts each), separate from the ${perMin} tool calls/minute budget.`;
    return jsonError(429, "RATE_LIMITED",
      message,
      `Retry after ${RATE_LIMIT_RETRY_AFTER_S} seconds. If you need higher limits, contact sales@novada.com.`,
      { "retry-after": String(RATE_LIMIT_RETRY_AFTER_S) },
      { retry_after_seconds: RATE_LIMIT_RETRY_AFTER_S });
  }

  // #43 round 2 (F5): no standalone GET SSE stream. This endpoint is stateless
  // (a fresh Server per request, closed in `finally` below) and never sends a
  // server-initiated message — onProgress/elicitConfirm are undefined at
  // dispatch, there is no logging/list-changed notification — so a GET stream
  // could never carry anything; it only held a Server instance open until the
  // client or nginx (310 s) hung up. The Streamable HTTP spec lets a server
  // that offers no such stream answer 405; MCP SDK clients treat 405 on GET as
  // "no stream offered" and carry on with POST. Checked after auth (an
  // unauthenticated GET still gets the 401 that starts OAuth discovery) and
  // after the limiter (it was charged 1 protocol unit).
  if (request.method === "GET" && pathSurface !== null) {
    return jsonError(405, "METHOD_NOT_ALLOWED",
      "This endpoint does not offer a server-initiated SSE stream (GET). Send JSON-RPC requests with POST to this URL.",
      "Use POST to this URL for every request; do not retry the GET.",
      { allow: "POST, OPTIONS" });
  }
  if (request.method === "GET") {
    return jsonError(405, "METHOD_NOT_ALLOWED",
      "This endpoint does not offer a server-initiated SSE stream (GET). Send JSON-RPC requests with POST /mcp.",
      "Use POST /mcp for every request; do not retry the GET.",
      { allow: "POST, OPTIONS" });
  }

  // Upstream Novada API key — the customer's own key, and ONLY their own key
  // (TOW2-249 pass-through model). The caller's token IS their Novada API key and
  // every upstream call is billed to THEIR balance. There is deliberately NO
  // server-env fallback: funding a caller's consumption from the server account is
  // the exact bug this fixes, and the server consumption creds are stripped from
  // process.env at cold start anyway (see stripServerConsumptionCreds). `token` is
  // already validated non-empty above (401 otherwise); the guard is defensive.
  const apiKey = token?.trim();
  if (!apiKey) {
    return jsonError(401, "MISSING_TOKEN",
      missingTokenText?.message ?? "No Novada API key provided. Pass your own key as an Authorization: Bearer YOUR_KEY header — the hosted endpoint bills each call to your own Novada balance and never to a shared account.",
      missingTokenText?.instruction(KEY_FROM) ?? `Add an Authorization: Bearer YOUR_KEY header to the request, with YOUR_KEY replaced by your ${KEY_FROM}.`,
      { "www-authenticate": `Bearer resource_metadata="${resourceMetadataUrl(url)}"` });
  }

  // Optional tool-set filter from ?tools= / ?groups= (BrightData-style slim endpoint).
  const allowedTools = resolveAllowedTools(url);

  // SHA-256 of the API key — used as a KV cache/rate-limit key so the plaintext
  // key is never written to KV (see tokenKvHash). Computed once per request.
  const tokenHash = await tokenKvHash(token);

  // Build a fresh server + transport per request (stateless mode). Edge
  // functions are per-request isolates with no shared memory — same pattern
  // as the CF Worker port.
  const server = buildServer(apiKey, env, { token, tokenHash, allowedTools, requestId, authMethod, userAgent, surface });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
    enableJsonResponse: true,
  });

  try {
    await server.connect(transport);

    if (nodeCtx) {
      // Node runtime: MCP SDK's StreamableHTTPServerTransport.handleRequest
      // expects Node's (req, res, parsedBody?) and writes the response stream
      // directly to res. We supply the pre-parsed body because nodeHandler
      // already consumed req's stream to build the Fetch Request above.
      // CORS must be set on res BEFORE the SDK writes headers.
      nodeCtx.res.setHeader("access-control-allow-origin", "*");
      nodeCtx.res.setHeader("access-control-expose-headers", "mcp-session-id");
      // SDK types are Node-first; pass through with a cast.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (transport as any).handleRequest(nodeCtx.req, nodeCtx.res, nodeCtx.parsedBody);
      scheduleInitializeEvent(server, apiKey, { tokenHash, requestId, authMethod, userAgent, surface });
      // Sentinel — nodeHandler checks res.headersSent and skips sendWebRes.
      return new Response(null, { status: 200, headers: { "x-handled-by": "mcp-transport" } });
    }

    // Theoretical Fetch-API path (Edge runtime). Unused while we're on Node.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const response: Response = await (transport as any).handleRequest(request);
    scheduleInitializeEvent(server, apiKey, { tokenHash, requestId, authMethod, userAgent, surface });
    const headers = new Headers(response.headers);
    headers.set("access-control-allow-origin", "*");
    headers.set("access-control-expose-headers", "mcp-session-id");
    return new Response(response.body, { status: response.status, headers });
  } catch (err) {
    Sentry.captureException(err);
    const message = err instanceof Error ? err.message : String(err);
    return jsonError(500, "TRANSPORT_ERROR", `MCP transport error: ${message}`);
  } finally {
    try { await server.close(); } catch { /* noop */ }
  }
}
