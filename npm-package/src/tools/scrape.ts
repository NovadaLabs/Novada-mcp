import axios, { AxiosError } from "axios";
import { createHash } from "node:crypto";
import { SCRAPER_API_BASE, SCRAPER_DOWNLOAD_BASE, HOSTED_SAFE_CEILING_MS, RUNTIME, TIMEOUTS, toolCallDeadline } from "../config.js";
import { formatAsMarkdown, formatAsCsv, formatAsXlsx, formatAsHtml } from "../utils/format.js";
import { saveOutput } from "../utils/output.js";
import { telemetryHeaders } from "../utils/http.js";
import { NovadaError, NovadaErrorCode, classifyBusinessCode, classifyError, makeNovadaError, sanitizeServerMsg, serpCaptureFailedHint } from "../_core/errors.js";
import { withSingleTransientRetry, submitRetryBudget } from "../_core/submit-retry.js";
import type { ScrapeParams, ScrapeParamsFullType } from "./types.js";
import { CATALOG_BY_DOMAIN, CATALOG_DOMAINS, type CatalogOp } from "../data/scraper_catalog.js";
import { findKnownBrokenParamValue } from "../data/known_broken_param_values.js";
import { devApiPost } from "../_core/developer_api.js";
import { extractRawTaskStatus, type RawTaskStatusResp } from "./scraper_status.js";
import { wrapUntrusted } from "../utils/untrusted.js";
import { resolveGoogleLinksInPlace } from "../utils/google_redirect.js";
import { serpResultUrl } from "../utils/url.js";

const SCRAPE_ENDPOINT = `${SCRAPER_API_BASE}/request`;

// How long the SYNC novada_scrape path will poll before returning a structured
// (non-error) "still processing" result. 0.9.5: raised from 14s → 45s so slow
// platforms (Amazon, Walmart, LinkedIn) COMPLETE inside one synchronous call —
// the hosted function has a ~56s wall-clock, and staying at/under
// HOSTED_SAFE_CEILING_MS (50s) keeps us clear of the Vercel 504 kill while giving
// slow scrapers the time they actually need. For the rare task that runs longer
// than 45s, we return a CLEAN status (isError:false) telling the caller to retry —
// NOT a hard error — because a slow-but-valid task is not a failure.
const SYNC_POLL_CEILING_MS = 45_000;
// Guard: never exceed the hosted safe ceiling (50s). If the constant above is ever
// bumped past the ceiling, clamp so the tool always returns before the 504 kill.
const POLL_TIMEOUT_MS = Math.min(SYNC_POLL_CEILING_MS, HOSTED_SAFE_CEILING_MS);
const POLL_INTERVAL_MS = 2_000;

// TOW2-257 Phase 1: on HOSTED/SERVERLESS (RUNTIME.kind !== "local" — see config.ts), keep the
// FIRST synchronous poll SHORT so novada_scrape hands back a task_id + processing
// envelope in ~10s instead of riding the full 45s ceiling. This models the
// Bright-Data-style "202 + snapshot_id" shape onto our existing task_id/
// status:processing envelope: hosted callers get the task_id fast and are expected
// to resume (which is now itself instant — see fastTaskStatus below — rather than
// re-entering another ~45s block). LOCAL npx (stdio, no serverless wall-clock kill)
// keeps the existing 45s ceiling unchanged — there is no function-timeout pressure
// locally, and a longer sync wait is a better one-shot UX there.
const HOSTED_FIRST_TRY_CEILING_MS = 10_000;

/** The sync poll ceiling to use for THIS call: short on hosted, unchanged on local. */
function syncPollCeilingMs(): number {
  return RUNTIME.kind !== "local" ? HOSTED_FIRST_TRY_CEILING_MS : POLL_TIMEOUT_MS;
}

interface SubmitApiResponse {
  code: number;
  msg?: string;
  data: unknown;
  timestamp?: number;
}

type DownloadResultItem =
  | { spider_code: 200; rest: Record<string, unknown> }
  | { error: string; error_code?: number };

// 0.9.5 (NOV-697): the upstream /request response can resolve in three ways.
// submitScrapeTask returns a discriminated union so novadaScrape can skip the
// poll round-trip when results are already inline, and treat "empty serp" as a
// graceful no-results (NOT an error).
//   - "inline": data.data.json[0].rest holds the records — no poll needed.
//   - "empty":  data.data.code === 400 / msg "serp returns empty" / data === null
//               — the query legitimately returned nothing.
//   - "task":   data.data.task_id only (slow platforms like Amazon) — must poll.
type SubmitOutcome =
  | { kind: "inline"; items: DownloadResultItem[] }
  | { kind: "empty"; message: string }
  | { kind: "task"; taskId: string };

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ─── Locale default table (TOW2-372 / audit F1) ──────────────────────────────
// Locale default applied ONLY when the caller supplied no locale at all.
// Verified live 2026-08-04 (TOW2-372 / audit F1): the backend routes locale-less
// google_search through a non-US proxy whose SERP is genuinely empty for English
// long-tail queries. Extend op-by-op ONLY after live-verifying the op reproduces
// (candidates listed in TOW2-372): new coverage = new ROW, never a new branch.
//
// Evidence (live-verified against scraper.novada.com/request, TOW2-257-audit F1):
// the identical query returns 0 organic results without `country` (backend
// genuinely attempts the search — cost_time ~3.9s, not a fast param-validation
// reject — then comes back `code:400`/"serp returns empty") and ~2000-3000 real
// results with `country=us`. `hl=en` ALONE does NOT fix it (tested, still empty) —
// `country` is what selects the proxy region. This reproduced golden-v1's
// `scrape-google-web-search` FATAL 1:1 with the documented wire contract, no
// client-side malformed payload involved. Only fires when the caller hasn't
// specified a region via either `country` or Google's own `gl` param name — never
// overrides an explicit choice, including an explicit empty/whitespace-only
// string, which counts as "no choice" (see isLocaleValueAbsent below, aligned
// with preflightScrape's `String(v).trim().length === 0` convention at ~line 1144).
const LOCALE_DEFAULT_ON_MISSING: Record<string, Record<string, string>> = {
  "google.com": { "google_search": "us" },
};

/** True when a locale value counts as ABSENT — undefined/null/empty/whitespace-only. */
function isLocaleValueAbsent(v: unknown): boolean {
  return v === undefined || v === null || String(v).trim().length === 0;
}

/**
 * Returns the locale value to apply for (scraperName, scraperId), or undefined
 * when no default is configured OR the caller already supplied a usable
 * country/gl. Single source of truth shared by submitScrapeTask (applies the
 * default on the wire) and novadaScrape (discloses it to the agent) — both stay
 * in lockstep on the same emptiness semantics, they can never disagree on what
 * was actually sent.
 */
function resolveLocaleDefault(
  scraperName: string,
  scraperId: string,
  opParams: Record<string, unknown>,
): string | undefined {
  const def = LOCALE_DEFAULT_ON_MISSING[scraperName]?.[scraperId];
  if (!def) return undefined;
  const callerSuppliedLocale =
    !isLocaleValueAbsent(opParams["country"]) || !isLocaleValueAbsent(opParams["gl"]);
  return callerSuppliedLocale ? undefined : def;
}

/**
 * Round 3 item 1 (S1-connector, live-verified 2026-10-13): classify an AxiosError
 * raised by one of the two raw HTTP calls in this file (submit's axios.post,
 * poll's axios.get) that carries NO HTTP response — a client-side timeout or a
 * lower-level network failure (DNS, ECONNREFUSED, socket hang up). Before this
 * fix, both catch blocks built `${status}`/`JSON.stringify(body)` directly from
 * `error.response?.status`/`.data` with NO guard for this exact case — both are
 * undefined when there is no response at all, producing the literal substring
 * "undefined" in the agent-facing message ("Scraper API error (HTTP undefined):
 * undefined") with no error code attached. ONE function, reused by both catch
 * sites below (class fix, not two copies of the same classification logic for
 * two instances of the same bug).
 *
 * Only for the NO-response case. When an HTTP response exists, the status is
 * well-defined and classifyScraperHttpError (below) classifies it instead — it
 * delegates to classifyError() so the specific mapping (429→RATE_LIMITED,
 * 402→PRODUCT_UNAVAILABLE, … — see _core/errors.ts) is kept rather than
 * flattened into this function's blanket API_DOWN/TIMEOUT.
 *
 * - `phase` names which HTTP call failed, so the message is honest about WHICH
 *   timeout fired and for how long: submit uses axios's fixed 60s `timeout`
 *   (line ~193's `axios.post(..., { timeout: 60000 })`); poll uses
 *   pollForResult's per-request 30s `timeout` (its `axios.get(url, { timeout:
 *   30000 })`) — reaching the OVERALL poll ceiling is a separate, non-throwing
 *   `{kind:"pending"}` outcome handled elsewhere, never an AxiosError.
 * - `taskId`, when known, drives the resume guidance ("resume with this
 *   task_id, no new charge") vs the submit-phase case (no task created yet, so
 *   nothing was charged — safe to simply retry). The no-taskId wording
 *   deliberately avoids the literal substring "task_id" (unlike the has-taskId
 *   branch) so a submit-phase timeout is never mistaken for a successful
 *   task_id round-trip by anything pattern-matching on that substring (e.g.
 *   scripts/acceptance/classify.mjs's ACCEPT_PATTERNS).
 */
function classifyScraperTimeoutOrNetworkError(
  error: AxiosError & { response?: undefined },
  phase: "submit" | "poll",
  taskId: string | undefined,
): NovadaError {
  const waitedS = phase === "submit" ? 60 : 30;
  const verb = phase === "submit" ? "submit" : "poll";
  const resumeNote = taskId
    ? `Resume with task_id="${taskId}" instead of re-submitting — this does not incur a new charge.`
    : `Nothing was created or charged yet — this is safe to retry immediately.`;

  const isTimeout = error.code === "ECONNABORTED" || /timeout/i.test(error.message);
  if (isTimeout) {
    return makeNovadaError(
      NovadaErrorCode.TIMEOUT,
      `Scraper ${verb} request timed out after ${waitedS}s waiting for a response. ${resumeNote}`,
      `${phase}_timeout`,
    );
  }
  return makeNovadaError(
    NovadaErrorCode.API_DOWN,
    `Scraper ${verb} request failed — no response from the server (network error: ${sanitizeServerMsg(error.message)}). ${resumeNote}`,
    `${phase}_network_error`,
  );
}

// ─── Scrape-local business code 11007 ("Scene error") ────────────────────────
//
// Live 2026-11-25 (direct POST scraper.novada.com/request): youtube_product-videoid,
// perplexity_answer_searchterm and yandex (yandex_domain=yandex.ru) return HTTP 400
// + {"code":11007,"data":null,"msg":"Scene error"} in ~0.5s. The meaning is NOT yet
// confirmed by the backend team: either the scene is not enabled for this account,
// or the scraper_id was changed/retired. Both are permanent + non-retryable.
// SCRAPE-LOCAL on purpose (like 11008): it is deliberately absent from the global
// BUSINESS_CODE_MAP (_core/errors.ts) — it has only been observed on this
// endpoint, and a global row would also reclassify novada_search (which must keep
// racing its other engines on an unknown submit code) and browser_flow.
// The message states the (unconfirmed) cause; the agent_instruction says what to
// do — neither repeats the other.
const SCENE_ERROR_CODE = 11007;
/** `detail` marker of a sceneError() — lets novadaScrape's catch pass it through untouched. */
const SCENE_ERROR_DETAIL = `code ${SCENE_ERROR_CODE}`;
const SCENE_ERROR_INSTRUCTION =
  `Do NOT retry the same call — code ${SCENE_ERROR_CODE} will fail the same way. ` +
  `Use a different operation or tool instead: e.g. novada_extract on the target URL, or novada_search for a web query. ` +
  `Need this exact operation? Contact support@novada.com with error code ${SCENE_ERROR_CODE} and the operation name.`;

function sceneError(upstreamMsg: string | undefined): NovadaError {
  return new NovadaError({
    code: NovadaErrorCode.PRODUCT_UNAVAILABLE,
    message:
      `Scraper error (code ${SCENE_ERROR_CODE}): ${sanitizeServerMsg(upstreamMsg?.trim() || "Scene error")} — ` +
      `the scraper rejected this scraper scene. Unconfirmed cause: (1) this scene/operation is not enabled for this account, ` +
      `or (2) this scraper_id was changed or retired upstream.`,
    agent_instruction: SCENE_ERROR_INSTRUCTION,
    retryable: false,
    detail: SCENE_ERROR_DETAIL,
    businessCode: SCENE_ERROR_CODE,
  });
}

/**
 * The status-based half of classifyScraperHttpError: what the HTTP status ALONE
 * says, before any response-body lookup.
 */
function classifyScraperHttpStatus(error: AxiosError, taskId: string | undefined): NovadaError {
  const status = error.response?.status;
  // M1, shared by submit AND poll (2026-10-26: previously special-cased at the
  // submit site only, so a poll-time 403 fell through to classifyError as a
  // permanent UNKNOWN). 401 is a real, permanent auth failure (bad/missing key).
  // 403 at a scraper edge is frequently transient — geo/WAF/rate shielding —
  // NOT proof the key is invalid. classifyError() cannot tell these apart from
  // axios's bare "Request failed with status code N" text, so decide here.
  if (status === 401) {
    return makeNovadaError(
      NovadaErrorCode.INVALID_API_KEY,
      "Invalid or missing NOVADA_API_KEY for platform scrapers.",
      "HTTP 401",
    );
  }
  if (status === 403) {
    return makeNovadaError(
      NovadaErrorCode.API_DOWN,
      taskId
        ? "Scraper result request was blocked (HTTP 403) — often a transient geo/WAF/rate block at the scraper edge rather than an invalid key. If it persists on every call, verify the key has scraper permission via novada_account(section=\"summary\")."
        : "Scraper request was blocked (HTTP 403) — often a transient geo/WAF/rate block at the scraper edge rather than an invalid key. Retry once; if it persists on every call, verify the key has scraper permission via novada_account(section=\"summary\").",
      "HTTP 403",
    );
  }
  return classifyError(error);
}

/** Which scraper call a non-2xx body came from — present only for the SUBMIT call (scraper /request). */
export interface ScraperSubmitContext {
  scraperName: string;
  scraperId: string;
  /** 0.9.59 I13: the operation params sent, so a code-10000 hint can follow e.g. yandex_domain. */
  params?: Readonly<Record<string, unknown>>;
}

/** HTTP statuses whose class is decided by the status alone — a body never overrides them. */
const STATUS_DECIDED_HTTP = new Set([401, 403, 429]);
/** Max chars of an untrusted upstream `msg` echoed into an error message. */
const MAX_UPSTREAM_MSG_CHARS = 300;

/** The envelope `code` of an untrusted non-2xx body: a non-zero integer (or all-digit string), else null. */
function nonOkEnvelopeCode(data: unknown): number | null {
  if (typeof data !== "object" || data === null) return null;
  const raw = (data as { code?: unknown }).code;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d{1,9}$/.test(raw) ? Number(raw) : NaN;
  return Number.isInteger(n) && n !== 0 ? n : null;
}

/**
 * THE single non-2xx scraper response-BODY lookup, shared by
 * classifyScraperHttpError (novadaScrape submit + poll) and scraper_submit.ts
 * (the novadaScraperSubmit() library export). axios throws on a non-2xx status
 * before submitScrapeTask's envelope checks run, so a body like
 * {"code":11007,"msg":"Scene error"} or bing's 502 {"code":10000,"msg":"serp
 * capture failed"} was never read.
 *
 * SUBMIT context (0.9.53 lane S — `submitCtx` given): an envelope code is read
 * through the SAME table as the HTTP-200 envelope (scraperEnvelopeError), and
 * the code always reaches the agent (businessCode + detail "code N"). Class rule:
 *   - 401/403/429: the status decides, body ignored (returns null).
 *   - a KNOWN code (a table row): the row decides class + retryable whatever
 *     the status — 502 + {code:11000} is a permanent invalid key, never "retry"
 *     (round 2, review F1).
 *   - an UNKNOWN code: the status keeps its class (5xx → API_DOWN retryable,
 *     400 → UNKNOWN); the code + msg are surfaced in message/detail/businessCode.
 * POLL context (no `submitCtx`): download-endpoint codes mean other things
 * (10000 there = "result data not exist"), so only B's scrape-local 11007 is
 * mapped, and only when the status alone yields UNKNOWN (unchanged since B).
 * A body without an envelope code returns null everywhere (today's behaviour).
 */
export function scrapeLocalHttpBodyError(
  error: AxiosError,
  statusClassified: NovadaError = classifyScraperHttpStatus(error, undefined),
  submitCtx?: ScraperSubmitContext,
): NovadaError | null {
  const data = error.response?.data;
  const code = nonOkEnvelopeCode(data);
  if (code === null) return null;
  const rawMsg = (data as { msg?: unknown }).msg;
  const upstreamMsg = typeof rawMsg === "string" ? rawMsg : undefined;

  if (!submitCtx) {
    // POLL: only B's 11007, read through the table's own 11007 row (which also
    // applies the msg cap); that row does not use the scraper name/id.
    return statusClassified.code === NovadaErrorCode.UNKNOWN && code === SCENE_ERROR_CODE
      ? (scraperEnvelopeError(code, upstreamMsg, "", "") as NovadaError)
      : null;
  }
  if (STATUS_DECIDED_HTTP.has(error.response?.status ?? 0)) return null;

  const fromTable = scraperEnvelopeError(code, upstreamMsg, submitCtx.scraperName, submitCtx.scraperId, submitCtx.params);
  if (fromTable instanceof NovadaError) return fromTable;
  return new NovadaError({
    code: statusClassified.code,
    message: fromTable.message,
    agent_instruction: statusClassified.agent_instruction,
    retryable: statusClassified.retryable,
    detail: `code ${code}`,
    businessCode: code,
  });
}

/**
 * Classify an AxiosError raised by one of the two raw HTTP calls in this file
 * (submit's axios.post, poll's axios.get) that DOES carry a real HTTP response
 * (status is well-defined) — the sibling of classifyScraperTimeoutOrNetworkError
 * above, which handles the NO-response case. Delegates the actual classification
 * to classifyError() (_core/errors.ts): its prose matching already turns 429 into
 * RATE_LIMITED, 402/11006 into PRODUCT_UNAVAILABLE, 5xx into API_DOWN, etc. — this
 * function's only job is to enrich the agent-facing message with the SAME
 * resume-vs-retry guidance classifyScraperTimeoutOrNetworkError already gives for
 * the no-response case, WITHOUT inventing a second classification scheme.
 *
 * 2026-10-26 fix (nightly canary INVARIANT_3[scrape] regression): this call site
 * used to leave the AxiosError wrapped in a plain, unclassified `Error` on the
 * (correct, still-verified-by-test) assumption that "classifyError's downstream
 * prose-based matching... still applies" — true for the npm-package STDIO
 * dispatch (index.ts's CallToolRequestSchema catch calls classifyError() on
 * EVERY thrown error), but FALSE for the HOSTED gateway (hosted-server/vercel/
 * api/mcp.ts), whose catch-all only special-cases `instanceof NovadaError` and
 * otherwise degrades to a raw, truncated "Tool error: <message>" string with no
 * code/agent_instruction/retry guidance — exactly what the nightly canary
 * observed for a 429 from the result-retrieval (poll) step: "Tool error: Failed
 * to retrieve scraper results: Request failed with status code 429", is_error=
 * True, no obvious upstream signal. Classifying AT THE THROW SITE (same
 * classifyError() function, just invoked earlier) makes the result deployment-
 * surface-independent: both dispatch layers already have an `instanceof
 * NovadaError` fast path that preserves the structured agent_instruction, so
 * this is a no-op for stdio and the real fix for hosted.
 *
 * `taskId`, when known (poll phase only — submit has no task_id yet) AND the
 * classification is retryable, appends the SAME resume note
 * classifyScraperTimeoutOrNetworkError uses, so a RATE_LIMITED/API_DOWN/TIMEOUT
 * response at poll-time never tells the agent to blindly "retry this tool
 * call" (which would re-submit and incur a NEW billable task) when resuming
 * with the existing task_id is free and correct. Gated on `retryable` so a
 * PERMANENT classification (e.g. PRODUCT_UNAVAILABLE/INSUFFICIENT_BALANCE from
 * a 402 at poll-time) never gets an appended note that could read as "retrying
 * will help" — for those, classifyError()'s own agent_instruction (not
 * "resume") is the correct and only action.
 */
function classifyScraperHttpError(
  error: AxiosError,
  taskId: string | undefined,
  submitCtx?: ScraperSubmitContext,
): NovadaError {
  const statusClassified = classifyScraperHttpStatus(error, taskId);
  const classified = scrapeLocalHttpBodyError(error, statusClassified, submitCtx) ?? statusClassified;
  if (!taskId || !classified.retryable) return classified;
  return new NovadaError({
    code: classified.code,
    message: `${classified.message} Resume with task_id="${taskId}" instead of re-submitting — this does not incur a new charge.`,
    agent_instruction: classified.agent_instruction,
    retryable: classified.retryable,
    detail: classified.detail,
    businessCode: classified.businessCode,
  });
}

/**
 * THE scraper /request envelope-code table: maps a non-zero submit envelope
 * `code` to the error submitScrapeTask throws for it. Rows return a typed
 * NovadaError; an unmapped code returns a plain Error (the dispatch layer's
 * classifyError prose pass still applies to it — unchanged since B1).
 *
 * One table for BOTH wire shapes (0.9.53 lane S): the HTTP-200 envelope
 * (submitScrapeTask below) and an envelope carried on a non-2xx response
 * (scrapeLocalHttpBodyError, submit context only) — the code means the same
 * thing whatever the HTTP status. Extend by adding a row here, never a second
 * lookup elsewhere.
 */
function scraperEnvelopeError(
  code: number,
  rawUpstreamMsg: string | undefined,
  scraper_name: string,
  scraper_id: string,
  requestParams?: Readonly<Record<string, unknown>>,
): Error {
  // Round 2 (review F3): THE one place an untrusted upstream msg is capped —
  // every wire shape (HTTP 200, non-2xx submit, poll 11007) passes through here.
  const upstreamMsg = rawUpstreamMsg?.slice(0, MAX_UPSTREAM_MSG_CHARS);
  // Every row carries its code (businessCode + detail "code N") so the code
  // always reaches the agent (round 2, review F2).
  // Auth error codes (returned as HTTP 200 with a non-zero body code)
  if (code === 50001 || code === 50002 || code === 50003) {
    return makeNovadaError(NovadaErrorCode.INVALID_API_KEY, `Scraper API auth error (code: ${code})`, `code ${code}`, code);
  }
  if (code === 500) {
    return makeNovadaError(NovadaErrorCode.API_DOWN, `Scraper API server error (code 500)`, "code 500", 500);
  }
  // H5: typed NovadaError for 11006/11008 — no brittle string matching needed at catch site
  if (code === 11006) {
    return makeNovadaError(
      NovadaErrorCode.PRODUCT_UNAVAILABLE,
      `Scraper returned code 11006 for operation '${scraper_id}'. This means either: (1) the operation ID is invalid or unsupported for this account, or (2) Scraper API access is not activated. Verify the operation ID against novada://scraper-platforms before assuming it is an account issue.`,
      "code 11006",
      11006,
    );
  }
  // 2026-11-26: scrape-local 11007 ("Scene error") — see sceneError's doc
  // comment above; never routed through the global BUSINESS_CODE_MAP.
  if (code === SCENE_ERROR_CODE) {
    return sceneError(upstreamMsg);
  }
  if (code === 11008) {
    return makeNovadaError(
      NovadaErrorCode.INVALID_PARAMS,
      `Unknown platform '${scraper_name}'. Use the exact domain (e.g. 'amazon.com', 'walmart.com'). To find valid operation IDs: read the novada://scraper-platforms resource — operation names are exact and cannot be guessed.`,
      "code 11008",
      11008,
    );
  }
  const errorMessages: Record<number, string> = {
    10001: "Missing required parameters. Check platform and operation fields.",
    11000: "Invalid API key.",
  };
  const msg = errorMessages[code] ?? upstreamMsg ?? "Unknown scraper error";
  // Round 3 item 3 (S1-connector, live-verified 2026-10-13): code 10000 ("serp
  // capture failed" for search engines; "result data not exist" for other
  // platforms) is NOT in BUSINESS_CODE_MAP because its right agent_instruction
  // is per-PLATFORM, not a single flat message — see serpCaptureFailedHint's
  // doc comment (_core/errors.ts) for the class rule. Checked BEFORE the
  // generic classifyBusinessCode fallback so this specific, more actionable
  // message wins over the plain-Error fallback every unmapped code would
  // otherwise get.
  if (code === 10000) {
    return makeNovadaError(
      NovadaErrorCode.API_DOWN,
      `Scraper error (code 10000): ${sanitizeServerMsg(msg)} — ${serpCaptureFailedHint(scraper_name, requestParams)}.`,
      "code 10000",
      10000,
    );
  }
  // B1 (2026-09-21): classify the envelope code through the ONE shared
  // BUSINESS_CODE_MAP (errors.ts) before falling back to a plain Error.
  // 11004 ("Insufficient balance") previously fell through here to
  // classifyError → UNKNOWN/"contact support" — now it throws the typed
  // INSUFFICIENT_BALANCE (permanent, no-retry, top-up instruction), matching
  // the proxy preflight's reference shape. Unmapped codes keep the existing
  // plain-Error path unchanged so the dispatch layer's classifyError prose
  // pass still applies to them.
  const mapped = classifyBusinessCode(code, upstreamMsg);
  if (mapped !== NovadaErrorCode.UNKNOWN) {
    return makeNovadaError(
      mapped,
      `Scraper error (code ${code}): ${sanitizeServerMsg(msg)}`,
      `code ${code}`,
      code,
    );
  }
  return new Error(`Scraper error (code ${code}): ${sanitizeServerMsg(msg)}`);
}

/**
 * Submit a scraper task. Returns a discriminated SubmitOutcome:
 *   - inline records (skip poll), empty serp (graceful no-results), or a task_id to poll.
 * 0.9.5 (NOV-697): previously returned only a task_id and ALWAYS polled; that both
 * wasted a round-trip on inline-result platforms and threw isError on empty serps.
 */
export async function submitScrapeTask(
  apiKey: string,
  scraper_name: string,
  scraper_id: string,
  params: Record<string, unknown>,
  // scrape-transient-2026-10-21: per-attempt axios timeout, overridable so the
  // budget-aware retry (withSingleTransientRetry, _core/submit-retry.ts) can cap
  // this call on hosted. Defaults to the ORIGINAL hardcoded value for the two
  // direct (non-retry-wrapped) callers of this function (scraper_submit.ts and
  // the business-code-classification test) — their behavior is unchanged.
  timeoutMs: number = TIMEOUTS.SUBMIT_TIMEOUT_LOCAL,
): Promise<SubmitOutcome> {
  const file_name = `novada_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const form = new URLSearchParams();
  form.append("scraper_name", scraper_name);
  form.append("scraper_id", scraper_id);
  form.append("scraper_errors", "true");
  form.append("is_auto_push", "false");
  form.append("file_name", file_name);

  // Two param formats exist in the Novada Scraper API:
  //   A) "flat"   — flat form fields + json=1, used by search-engine-style ops.
  //   B) "params" — scraper_params=[{...}] JSON array, used by all other ops.
  //
  // Format is now looked up per-operation from CATALOG_BY_DOMAIN (the single source
  // of truth, verified 2026-07-13). Fallback for unknown ops: platform-level heuristic
  // (search-engine domains → flat; everything else → params).
  //
  // WHY per-op: google_map-details_*, google_comment_url, google_shopping_keywords
  // are google.com ops that 11009 when sent flat — they require Format B.
  // The old platform-level SEARCH_ENGINES set caused all google ops to be sent flat,
  // breaking those 6 ops in every release before 0.9.18.
  const RESERVED = new Set(["scraper_name", "scraper_id", "apikey", "api_key", "authorization",
    "scraper_errors", "is_auto_push"]);

  // H-4: Block prototype-pollution keys from flowing to form/JSON
  const BLOCKED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const opParams: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && !RESERVED.has(k.toLowerCase()) && !BLOCKED_KEYS.has(k)) {
      opParams[k] = v;
    }
  }

  // Per-op format lookup: catalog wins; fall back to platform-level heuristic for
  // unknown ops (ops not yet in the catalog defer to the backend's own handling).
  const SEARCH_ENGINE_DOMAINS = new Set(["google.com", "bing.com", "duckduckgo.com", "yandex.com"]);
  const catalogOp = CATALOG_BY_DOMAIN.get(scraper_name)?.get(scraper_id);
  const useFlat = catalogOp
    ? catalogOp.format === "flat"
    : SEARCH_ENGINE_DOMAINS.has(scraper_name); // fallback: old platform-level heuristic

  if (useFlat) {
    // Format A: flat form fields for search-engine-style ops
    if (!("json" in opParams)) opParams["json"] = 1; // request JSON output format
    // F1 fix (TOW2-372): apply the class-level LOCALE_DEFAULT_ON_MISSING table
    // (see above) — REPLACES an absent/empty country value, never overrides an
    // explicit one. See resolveLocaleDefault for the full evidence/rationale.
    const localeDefault = resolveLocaleDefault(scraper_name, scraper_id, opParams);
    if (localeDefault) {
      opParams["country"] = localeDefault;
    }
    for (const [k, v] of Object.entries(opParams)) {
      form.append(k, String(v));
    }
  } else {
    // Format B: scraper_params array — all other ops including Format-B google ops
    // Always include scraper_params even when empty — backend requires this field
    form.append("scraper_params", JSON.stringify([opParams]));
  }

  const resp = await axios.post(SCRAPE_ENDPOINT, form, {
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
      ...telemetryHeaders("scrape"), // NOV-321: mark this as MCP-originated so the backend can log it (covers local + hosted)
    },
    timeout: timeoutMs,
  });

  const body = resp.data as SubmitApiResponse;

  if (body.code !== 0) {
    throw scraperEnvelopeError(body.code, body.msg, scraper_name, scraper_id, params);
  }

  // Real upstream shapes (verified live 2026-07-04 against scraper.novada.com/request):
  //   Normal search : body.data = { code:200, msg:"success", data:{ json:[{spider_code:200, rest:{...}}], task_id:"..." } }
  //   Empty serp    : body.data = { code:400, msg:"serp returns empty", data:null }
  //   Slow platform : body.data = { code:200, msg:"success", data:{ task_id:"..." } }  (no json)
  const inner = body.data as Record<string, unknown> | null;
  const innerData = inner?.data as Record<string, unknown> | null | undefined;

  // (1) Empty serp / no-results — inner.code 400 with msg "serp returns empty",
  //     or a null inner.data payload. This is a GRACEFUL outcome, not an error.
  const innerCode = inner?.code;
  const innerMsg = typeof inner?.msg === "string" ? (inner.msg as string) : "";
  const isEmptySerp =
    innerCode === 400 ||
    /serp\s+returns?\s+empty|empty\s+serp|no\s+results?/i.test(innerMsg);
  if (isEmptySerp || (inner != null && "data" in inner && innerData == null)) {
    return { kind: "empty", message: innerMsg || "serp returns empty" };
  }

  // (2) Inline results — data.data.json is a non-empty array of result items.
  //     Skip the poll round-trip entirely and use these records directly.
  const inlineJson = innerData?.json;
  if (Array.isArray(inlineJson) && inlineJson.length > 0) {
    return { kind: "inline", items: inlineJson as DownloadResultItem[] };
  }

  // (3) task_id only (slow platforms) — poll the download endpoint.
  //     Accept both flat { data:{task_id} } and legacy nested shapes.
  const taskId = (
    (inner?.task_id as string | undefined) ??
    (innerData?.task_id as string | undefined)
  );
  if (taskId) {
    return { kind: "task", taskId };
  }

  // No inline json, no task_id, not an empty serp → treat as graceful no-results
  // rather than a hard error. Some platforms legitimately return an empty payload
  // for a valid-but-unmatched query; surfacing isError:true here misleads agents.
  return { kind: "empty", message: innerMsg || "no results returned" };
}

// 0.9.5: poll can end in "done" (records) or "pending" (still running after the
// sync ceiling). Pending is a CLEAN status, not an error — the caller renders a
// non-error "still processing" message so slow-but-valid tasks never set isError.
type PollOutcome =
  | { kind: "done"; items: DownloadResultItem[] }
  | { kind: "pending"; taskId: string };

// Record keys extractRecords() (below) treats as "this object wraps a records
// array". Single source of truth: pollForResult's TOW2-382 html-page guard
// reuses this SAME list (fix-round-2 HIGH#2) so "does this download response
// have real records under some other key" can never diverge from what
// extractRecords() itself would actually pull out.
const RECORD_ARRAY_KEYS = ["organic_results", "organic", "results", "items", "records", "data", "products", "posts"] as const;

/**
 * True when the caller's submit params explicitly requested an HTML-inclusive
 * scraper response (json=2 "JSON+HTML" or json=3 "HTML" — see submitScrapeTask's
 * flat-format branch, ~line 173). `json` is an unvalidated pass-through param,
 * so arbitrary callers may send it as a number or a string — accept both.
 * Fix-round-2 HIGH#1: when true, a {filename,html} download body is NOT the
 * TOW2-382 bug — it is exactly what the caller asked for — so pollForResult
 * must not classify it as API_DOWN/download_html_page.
 */
function isHtmlRequested(opParams: Record<string, unknown> | undefined): boolean {
  const j = opParams?.["json"];
  return j === 2 || j === 3 || j === "2" || j === "3";
}

/**
 * Poll the download endpoint until the task completes or `timeoutMs` elapses.
 * TOW2-257 Phase 1: `timeoutMs` defaults to POLL_TIMEOUT_MS (unchanged local
 * behavior) but callers pass `syncPollCeilingMs()` so hosted gets the short
 * ~10s first-try ceiling instead of always riding the full 45s.
 * Fix-round-2 (TOW2-382 HIGH#1): `htmlRequested` tells the TOW2-382 html-page
 * guard below whether the caller explicitly asked for HTML — see
 * isHtmlRequested(). Defaults to false so every other existing call site
 * behavior (there is only one — novadaScrape) is unaffected unless it opts in.
 */
export async function pollForResult(
  apiKey: string,
  taskId: string,
  timeoutMs: number = POLL_TIMEOUT_MS,
  htmlRequested: boolean = false,
): Promise<PollOutcome> {
  // scrape-transient-review2-2026-10-21 MEDIUM #2: `timeoutMs` is now
  // `min(syncPollCeilingMs(), remaining-of-the-shared-toolCallDeadline)` (see
  // novadaScrape's call site) and CAN legitimately be 0 or negative — a slow
  // submit(+retry) consumed the whole shared budget before polling even
  // started. Short-circuit BEFORE the first network round-trip in that case:
  // the `while` loop below would already exit immediately (its own `Date.now()
  // < deadline` check), but an explicit guard makes the zero-time-left case a
  // deterministic, zero-network-call "pending" outcome rather than relying on
  // a same-millisecond clock race — and it's the SAME clean non-error outcome
  // (0.9.5: "a slow-but-valid task is not a failure") the loop's own
  // natural-timeout fallthrough below already returns.
  if (timeoutMs <= 0) {
    return { kind: "pending", taskId };
  }
  const url = `${SCRAPER_DOWNLOAD_BASE}/scraper_download?task_id=${encodeURIComponent(taskId)}&file_type=json&apikey=${encodeURIComponent(apiKey)}`;
  // H3: safe version of URL for error messages — strips the apikey value to prevent key exposure
  const safeUrl = url.replace(/apikey=[^&]+/, "apikey=***");
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const resp = await axios.get(url, { timeout: 30000, headers: telemetryHeaders("scrape") });
    const body = resp.data;

    // Pending: { code: 27202, data: null, msg: "" }
    if (
      body !== null &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      (body as Record<string, unknown>).code === 27202
    ) {
      await sleep(POLL_INTERVAL_MS);
      continue;
    }

    // Complete: array of result items
    if (Array.isArray(body)) {
      return { kind: "done", items: body as DownloadResultItem[] };
    }

    // Known error codes from the download endpoint
    if (
      body !== null &&
      typeof body === "object" &&
      !Array.isArray(body)
    ) {
      const bErr = body as Record<string, unknown>;
      const errCode = bErr.code as number | undefined;
      const errMsg = (bErr.msg as string | undefined) ?? "";
      if (errCode === 10001) {
        // M2: at DOWNLOAD time, 10001 ("invalid file type") comes from THIS tool's
        // own file_type=json download request (see pollForResult URL) — this
        // operation can't return JSON server-side. It is NOT a bad platform/
        // operation from the caller (submit-time 10001 is separately mapped to
        // "missing parameters"), so do not steer the agent to change the operation.
        throw makeNovadaError(
          NovadaErrorCode.API_DOWN,
          `Scraper download error 10001: this operation cannot return its result as JSON server-side. This is a result-format limitation, not a bad platform/operation. Retry once; if it persists, this operation may not support JSON download.`,
          "download_code:10001",
        );
      }
      if (errCode === 10002 || errCode === 10003) {
        // API_DOWN (transient) so the customer gets a retryable envelope AND the
        // hosted dispatch catch treats it as upstream weather (breadcrumb, not alert)
        // rather than an UNKNOWN permanent bug.
        throw makeNovadaError(
          NovadaErrorCode.API_DOWN,
          `Scraper task error (code ${errCode}): ${errMsg || "Task failed on the server side."} Retry once; if it persists, this is a Novada-side backend issue (under maintenance) — not your request or parameters.`,
          `error_code:${errCode}`,
        );
      }
      if (errCode === 27203) {
        throw makeNovadaError(
          NovadaErrorCode.API_DOWN,
          `Scraper task failed (code 27203): Server-side task execution error. ${errMsg}. Retry once; if it persists, this is a Novada-side backend issue under maintenance — not your request.`,
          "error_code:27203",
        );
      }
      // code 10000 from the legacy proxy download endpoint means "result not yet available"
      // (equivalent to 27202 from task_status). Continue polling — do NOT throw.
      // Only throw if we've already seen 27202 confirmed Ready from task_status.
      if (errCode === 10000) {
        await sleep(POLL_INTERVAL_MS);
        continue;
      }
      // Direct result object — Google SERP and similar formats return organic/search_metadata at top level
      if ("organic_results" in bErr || "organic" in bErr || "search_metadata" in bErr) {
        return { kind: "done", items: [{ spider_code: 200 as const, rest: bErr }] };
      }
      // TOW2-382 / Sentry NOVADA-MCP-HOSTED-4 (live in prod 0.9.34, 141x since
      // 2026-07-03): the download endpoint sometimes serves a raw HTML page —
      // { filename, html } — instead of structured records, because the target
      // platform returned a challenge/consent/interstitial page (e.g. Perplexity,
      // or any JS-heavy/anti-bot-gated platform) rather than the requested
      // content. Class fix: this triggers on the RESPONSE SHAPE (html + filename
      // present, no usable records elsewhere in the body), not on any single
      // platform or operation. The original bare `Error` below would skip
      // makeNovadaError entirely, so the hosted dispatch logged it as an
      // error-level Sentry ALERT instead of retryable upstream weather (a
      // breadcrumb) — and the agent received a raw-HTML dump instead of an
      // actionable message. Map to API_DOWN (transient/retryable), matching the
      // 10001/10002/10003/27203 precedent above; never echo the HTML itself.
      const hasHtmlPage =
        typeof bErr.html === "string" && bErr.html.length > 0 &&
        typeof bErr.filename === "string" && bErr.filename.length > 0;
      // Fix-round-2 HIGH#2: "has records" means a non-empty array under ANY key
      // extractRecords() recognizes (RECORD_ARRAY_KEYS above), not just `data`.
      // A present-but-empty array does NOT count (LOW item, folded in here) —
      // an empty `data: []` alongside an html page is still the TOW2-382 bug.
      const hasUsableRecords = RECORD_ARRAY_KEYS.some(key => {
        const v = bErr[key];
        return Array.isArray(v) && v.length > 0;
      });
      // Fix-round-2 HIGH#1: never fire when the caller explicitly requested an
      // HTML-inclusive response (json=2/3) — that's the caller getting exactly
      // what they asked for, not the TOW2-382 bug. Preserve prior behavior
      // exactly in that case (fall through to the bare-Error catch-all below).
      // A proper json=2/3 HTML-return path is a separate follow-up.
      if (hasHtmlPage && !hasUsableRecords && !htmlRequested) {
        throw makeNovadaError(
          NovadaErrorCode.API_DOWN,
          `Scraper backend returned an HTML page instead of structured data for this operation — the target platform likely served a challenge/consent/interstitial page rather than the requested content. Retry once; if it persists, this is a Novada-side extraction gap for this platform — not your request or parameters.`,
          "download_html_page",
        );
      }
      // B1 (2026-09-21): the download endpoint can also surface account-level
      // envelope codes (e.g. 11004 "Insufficient balance"). Classify through
      // the SAME shared BUSINESS_CODE_MAP as the submit fallback so a balance
      // error is permanent/no-retry with a top-up instruction no matter which
      // leg of the scrape pipeline surfaced it. Unmapped codes keep the
      // existing plain-Error path unchanged. Endpoint-specific download codes
      // (27202/10000/10001/10002/10003/27203) are all handled ABOVE and never
      // reach this table.
      //
      // Review cheap-win #3: `errCode` is `bErr.code as number | undefined` off
      // RAW upstream JSON — the cast is not a runtime guarantee, so coerce
      // before classifying: a string "11004" must land in the same class.
      // Number(undefined)=NaN and Number(garbage)=NaN both fail isFinite and
      // fall through to the unchanged plain-Error path.
      const numericErrCode = Number(errCode);
      if (Number.isFinite(numericErrCode)) {
        const mappedDownload = classifyBusinessCode(numericErrCode, errMsg);
        if (mappedDownload !== NovadaErrorCode.UNKNOWN) {
          throw makeNovadaError(
            mappedDownload,
            `Scraper download error (code ${numericErrCode}): ${sanitizeServerMsg(errMsg || "no upstream message")}`,
            `download_code:${numericErrCode}`,
            numericErrCode,
          );
        }
      }
      throw new Error(`Unexpected download response (code ${errCode ?? "?"}): ${sanitizeServerMsg(errMsg || JSON.stringify(bErr).slice(0, 150))}`);
    }
    throw new Error(`Unexpected download response: ${sanitizeServerMsg(JSON.stringify(body).slice(0, 200))}`);
  }

  // 0.9.5: sync ceiling elapsed and the task is still running server-side. This is
  // NOT an error — return a clean "pending" outcome so novadaScrape renders a
  // non-error status. The task continues server-side; the caller should simply
  // retry novada_scrape shortly (the download is idempotent by task_id, so no
  // duplicate work is triggered on the completed side).
  return { kind: "pending", taskId };
}

// ─── Fast, non-blocking resume status probe (TOW2-257 Phase 1) ──────────────
// Models the Bright-Data-style "202 + snapshot_id" pattern onto our existing
// task_id/status:processing envelope: RESUME must be INSTANT, not a re-entry
// into pollForResult's ~45s blocking download-poll loop. This reuses the SAME
// endpoint scraper_status.ts's checkTaskExists()/novadaScraperStatus() call
// (POST /v1/scraper/task_status on api-m.novada.com via devApiPost) — fast and
// non-blocking, returning {task_id,status,msg} with status ∈
// Pending|Running|Ready|Failed. The raw response is parsed via the shared
// extractRawTaskStatus() helper from scraper_status.ts (the single source of
// truth for this endpoint's response shape — see that file). The status
// vocabulary below is a smaller local mapping: we only need to branch on
// ready / pending-or-running / failed / unknown, not the full richer status
// vocabulary novada_scraper_status's own response shape handles.
// V2-N2: "not_found" is now DISTINCT from "unknown". A successful probe response that
// simply carries no status entry for this task_id (empty list / empty status field) means
// the backend genuinely does not recognize the id — reliable enough to act on directly
// (mirrors checkTaskExists()'s identical distinction for this SAME endpoint, in
// scraper_status.ts). "unknown" is now reserved for true ambiguity: a network/auth error
// on the probe call itself, where we truly cannot tell and must preserve the historical
// fall-through-to-poll behavior rather than invent a false negative.
type FastTaskStatus = "pending" | "running" | "ready" | "failed" | "not_found" | "unknown";

/**
 * Lightweight, non-blocking probe of a task's current status. Never throws — a
 * network/auth error on the probe itself resolves to "unknown" so the RESUME caller can
 * safely fall through to today's existing poll behavior rather than fail the whole resume
 * on a transient status-endpoint hiccup. A CLEAN response with no status data resolves to
 * "not_found" (see the FastTaskStatus comment above) so the caller can reject the resume
 * immediately instead of polling a task_id that will never resolve (V2-N2).
 */
async function fastTaskStatus(apiKey: string, taskId: string): Promise<{ status: FastTaskStatus; msg?: string }> {
  try {
    const resp = await devApiPost<RawTaskStatusResp>(
      "/v1/scraper/task_status",
      { task_ids: taskId },
      { apiKey, timeoutMs: 10_000 },
    );
    // The LIVE API returns { list: [{ task_id, status }] } (verified 2026-08-03:
    // {"list":[{"status":"Running","task_id":"…"}]}). Older callers assumed a flat
    // top-level { status }. extractRawTaskStatus() is the single shared parser for
    // this response shape (see scraper_status.ts) — it accepts BOTH shapes and
    // prefers the list item matching our task_id.
    const { status: raw, msg } = extractRawTaskStatus(resp, taskId);
    // V2-N2: the probe call SUCCEEDED but returned no status entry for this task_id — the
    // backend reached us and reports it doesn't know this id. Distinct from the catch
    // block below (a network/auth error on the probe itself, which stays "unknown" and
    // falls through unchanged) — a clean "no such task" response is reliable enough to
    // act on directly.
    if (!raw) return { status: "not_found" };
    const s = raw.toLowerCase();
    if (s === "ready" || s === "complete" || s === "completed" || s === "success" || s === "done") {
      return { status: "ready" };
    }
    if (s === "failed" || s === "error" || s === "failure") return { status: "failed", msg };
    if (s === "running" || s === "processing" || s === "in_progress") return { status: "running" };
    if (s === "pending" || s === "waiting") return { status: "pending" };
    return { status: "unknown" };
  } catch {
    // Network/auth error on the fast probe itself — genuine ambiguity, NOT a confirmed
    // not_found. Never fail the resume because of this optional fast path; fall through
    // to today's existing poll behavior.
    return { status: "unknown" };
  }
}

// ─── Resume task metadata: limit persistence (C-6) + age tracking (C-12/V2-N2) ────────
//
// In-memory, per-process store keyed by task_id. Populated the moment a task_id first
// becomes known within THIS process — either a fresh submit's task_id (the common case),
// or — if this process never saw the original submit (e.g. it restarted, or a resume
// arrives for a task_id from a different session) — the FIRST resume call against an id
// this process doesn't recognize yet. In that fallback case `submittedAt` is necessarily
// an underestimate (the clock starts from now): safe by construction, since a LOWER
// age_s can only make the escalation LESS aggressive, never trigger the give-up
// instruction prematurely.
//
// Bounded (MAX_TASK_META_ENTRIES) with simple FIFO eviction so a very long-lived local
// stdio server process can't grow this unboundedly.
interface TaskMeta {
  /** The `limit` that was in effect the moment THIS task_id was first recorded — the
   *  original submit's limit (C-6), or (fallback case above) the first resume's limit. */
  limit: number;
  /** epoch ms when this task_id was first recorded — used to compute age_s (C-12). */
  submittedAt: number;
  /** F10 (battery 2026-09-10, P1-5 class): number of "status: processing" envelopes THIS
   *  server process has rendered for this task_id. Incremented by processingEnvelope()
   *  itself (the one shared render site) so every poll/resume response visibly advances.
   *  Per-process best-effort by construction: on serverless hosting a resume may land on
   *  a fresh instance and restart at 1 — the envelope discloses exactly that and tells
   *  the agent to keep its own attempt count too. */
  pollCount: number;
}
const MAX_TASK_META_ENTRIES = 500;
const TASK_META_STORE = new Map<string, TaskMeta>();

/**
 * Idempotently record task metadata: returns the EXISTING entry if one is already
 * present (never overwrites — the original submit's limit/timestamp must survive
 * repeated resumes), otherwise creates one stamped with `Date.now()`.
 */
function recordTaskMeta(taskId: string, limit: number): TaskMeta {
  const existing = TASK_META_STORE.get(taskId);
  if (existing) return existing;
  if (TASK_META_STORE.size >= MAX_TASK_META_ENTRIES) {
    const oldestKey = TASK_META_STORE.keys().next().value;
    if (oldestKey !== undefined) TASK_META_STORE.delete(oldestKey);
  }
  const meta: TaskMeta = { limit, submittedAt: Date.now(), pollCount: 0 };
  TASK_META_STORE.set(taskId, meta);
  return meta;
}

// ─── Processing-envelope age escalation (C-12 / V2-N2) ────────────────────────────────
// Boundaries in SECONDS since the task was originally submitted. Checked HIGHEST
// threshold FIRST (Worker Done-Def #3 — ternary/branch ordering) so a task that has been
// running for e.g. 20 minutes is never caught by an earlier, looser "still fresh" check.
const AGE_BUCKET_SLOW_S = 120; // 2 minutes
const AGE_BUCKET_STALE_S = 900; // 15 minutes

/**
 * Escalating resume guidance keyed to how long ago the task was originally submitted.
 * Pure (no I/O, no wall-clock read) so tests can assert exact boundary behavior with a
 * synthetic age_s instead of faking real timers through the whole submit→poll→resume
 * pipeline. Exported for direct unit coverage; also used by processingEnvelope() below.
 */
export function ageBucketInstruction(ageS: number): string {
  if (ageS >= AGE_BUCKET_STALE_S) {
    return "Task exceeded 15 min — treat as failed upstream. Do NOT keep polling. Resubmit once (a new billable task) or report this task_id as stuck.";
  }
  if (ageS >= AGE_BUCKET_SLOW_S) {
    return "Upstream is slow — retry in 2-5 min.";
  }
  return "Retry in 10-20s.";
}

/**
 * Build the "status: processing" envelope for a still-running task. Shared by
 * two call sites (TOW2-257 Phase 1):
 *   - The synchronous poll ceiling elapses (fresh submit, or a resumed task
 *     whose fast probe said ready/unknown but the download endpoint itself is
 *     still pending) — `waitedMs` is the actual ceiling used this call (short
 *     on hosted, unchanged 45s on local).
 *   - A RESUME whose fast task_status probe reports Pending/Running — no wait
 *     happened this call at all (instant), so `waitedMs` is omitted.
 * Text is unchanged from the original inline block except the elapsed clause
 * is now the REAL ceiling used (was previously always the 45s constant, which
 * was already wrong once hosted got a shorter ceiling) plus one appended
 * poll-cadence hint line.
 *
 * C-12 / V2-N2: also carries `submitted_at` + `age_s` (when known — see TaskMeta
 * above) and swaps the old fixed "retry every ~10-20s forever" cadence line for an
 * age-escalating `agent_instruction` (ageBucketInstruction) so an agent polling a
 * task that has been running for 20+ minutes is told to stop and resubmit/report
 * instead of being invited to keep polling indefinitely.
 *
 * F10 (battery 2026-09-10, P1-5 class — CONFIRMED byte-identical processing reply on a
 * github resume round-trip; previously amazon/x/tiktok): every processing response now
 * carries visible PROGRESS SEMANTICS so an agent can distinguish progress from a stall:
 *   - checked_at         — ISO timestamp of THIS poll.
 *   - poll_count         — TaskMeta.pollCount, incremented HERE (the one shared render
 *                          site) — consecutive polls can never be byte-identical again.
 *   - upstream_status    — the upstream-reported task state: "pending"/"running" from
 *                          the fast task_status probe, or "processing" when only the
 *                          download endpoint was consulted (its 27202 does not
 *                          distinguish pending from running).
 *   - state_fingerprint  — sha256(task_id | upstream_status), first 12 hex chars.
 * CHOSEN MECHANISM for "changed-vs-last-poll" (the server is stateless per call on
 * hosted, so a server-side diff is impossible): state_fingerprint is a content hash of
 * the upstream-visible state — the AGENT compares it across its own polls (same value =
 * no upstream-visible change yet; different = the task state advanced, e.g.
 * pending → running), and checked_at/age_s give it the fields to compute the time delta
 * itself. The envelope's Agent Hints state this explicitly, including that poll_count is
 * per-server-process and may reset on serverless hosting.
 */
function processingEnvelope(
  platform: string,
  displayOperation: string,
  taskId: string,
  upstreamStatus: "pending" | "running" | "processing",
  waitedMs?: number,
  submittedAt?: number,
): string {
  const elapsedClause = waitedMs !== undefined ? ` after ${Math.round(waitedMs / 1000)}s` : "";
  const ageS = submittedAt !== undefined
    ? Math.max(0, Math.round((Date.now() - submittedAt) / 1000))
    : undefined;
  const instruction = ageS !== undefined
    ? ageBucketInstruction(ageS)
    : "Retry with task_id every ~10-20s until it completes.";
  // F10 progress bookkeeping — meta exists at both call sites (recorded on fresh submit
  // and on resume before this renders); the optional-chaining guard only covers the
  // FIFO-eviction edge on a very long-lived process.
  const meta = TASK_META_STORE.get(taskId);
  const pollCount = meta ? ++meta.pollCount : undefined;
  const fingerprint = createHash("sha256").update(`${taskId}|${upstreamStatus}`).digest("hex").slice(0, 12);
  return [
    `## Scrape Results`,
    `platform: ${platform} | operation: ${displayOperation} | records: 0 | source: live`,
    ``,
    `status: processing`,
    `upstream_status: ${upstreamStatus}`,
    ...(ageS !== undefined ? [`submitted_at: ${new Date(submittedAt as number).toISOString()}`, `age_s: ${ageS}`] : []),
    `checked_at: ${new Date().toISOString()}`,
    ...(pollCount !== undefined ? [`poll_count: ${pollCount}`] : []),
    `state_fingerprint: ${fingerprint}`,
    `⏳ Task still running (task_id="${taskId}")${elapsedClause}.`,
    `To fetch the result WITHOUT re-charging, call novada_scrape again with task_id="${taskId}" (skips re-submit).`,
    `A plain retry with the same params starts a NEW billable task.`,
    ``,
    `---`,
    `## Agent Hints`,
    `- Pass task_id="${taskId}" to novada_scrape to resume for free.`,
    `- platform and operation are still required when resuming (used for display only).`,
    `- Progress check (stateless server — compute the delta yourself): compare state_fingerprint with your previous poll. The SAME value means no upstream-visible change yet; a DIFFERENT value means the task state advanced (e.g. pending → running). Use checked_at and age_s to measure elapsed time between your own polls.`,
    `- poll_count counts the processing responses served for this task_id by THIS server instance; on serverless hosting it can reset between calls — keep your own attempt count as well.`,
    `agent_instruction: ${instruction}`,
  ].join("\n");
}

// ─── Shared empty-result honesty guard (F9 — battery 2026-09-10, P1-3 class) ──────────
// CONFIRMED live on hosted 0.9.37: instagram/facebook/walmart returned 0 records as a
// plain "status: ok" / isError:false (previously youtube/linkedin — per-instance fixes
// kept missing members of the class). Class fix in the ONE shared path every scraper
// tool funnels through (novadaScrape, this file): a 0-record outcome is CLASSIFIED as
// `status: empty_result` — never plain ok — with an agent_instruction naming BOTH
// hypotheses: (a) the target genuinely has no matching data, (b) the upstream returned
// nothing (an extraction failure surfaced as an empty payload), weighted by the upstream
// signal where one exists. All 15 platform-scraper tools + generic novada_scrape inherit
// this automatically; tests/tools/scrape-empty-honesty-sweep.test.ts sweeps the whole
// family from PLATFORM_SCRAPER_TOOLS so a future scraper config is covered by
// construction (new coverage = new ROW, never a new branch).
//
// INVARIANT: a 0-records response must never surface as plain status:ok. It stays
// isError:false — an empty result is a graceful outcome, not a failure — but the status
// marker and instruction must make the ambiguity visible instead of asserting success.
type EmptyResultSignal =
  /** Submit response said so explicitly: inner code 400 / "serp returns empty" / null data. */
  | "upstream_explicit_empty"
  /** Download endpoint completed but returned a LITERALLY EMPTY items array — no signal. */
  | "empty_download"
  /** Items were present but contained no recognizable record fields. */
  | "no_records_extracted"
  /** B5 (2026-11-18): records were present and had SOME field values, but every
   *  one of them is just an echo of a request param (id/username/asin/url/...)
   *  — e.g. a private/restricted-profile stub. No content was actually extracted. */
  | "all_fields_empty";

/** Per-signal human line + hypothesis-weighted agent_instruction. */
const EMPTY_RESULT_TEXT: Record<EmptyResultSignal, { body: (msg?: string) => string; instruction: string }> = {
  upstream_explicit_empty: {
    body: (msg) => `_No results found for this query._ (upstream: ${sanitizeServerMsg(msg || "serp returns empty")})`,
    instruction:
      "The upstream backend ran this query and EXPLICITLY reported an empty result set — most likely the target " +
      "genuinely has no data matching these params, though an upstream extraction gap that reports empty instead of " +
      "failing cannot be fully ruled out. Verify the param value (keyword/url/asin/username) is spelled correctly and " +
      "is a real, indexable target, then try a broader or differently-worded query. If you are confident matching data " +
      "exists, retry once; a second identical empty means this target/operation has no data via this scraper — report it.",
  },
  empty_download: {
    body: () => `_No records returned._ (the scraper backend completed the task but sent back zero items — no explicit "no results" signal was given)`,
    instruction:
      "Ambiguous empty: the upstream gave NO signal to distinguish (a) the target genuinely has no matching data from " +
      "(b) the upstream scraper returned nothing (an extraction failure surfaced as an empty payload). Do not treat this as confirmation " +
      "the data is absent. Verify the param value and retry once; if it is empty again and you expect data to exist, " +
      "treat it as an upstream extraction gap — try novada_extract on the target URL as an alternative and report the operation.",
  },
  no_records_extracted: {
    body: () => `_No records returned._ (the upstream payload contained no recognizable record fields)`,
    instruction:
      "Ambiguous empty: the upstream responded but its payload contained no recognizable records — either (a) the target " +
      "genuinely has no matching data, or (b) the upstream response schema changed and extraction failed. Do not treat this as confirmation " +
      "the data is absent. Retry once with format='json' to inspect the raw payload; if records are visibly present there, " +
      "report this as an extraction gap. Otherwise verify the param value or try novada_extract on the target URL.",
  },
  all_fields_empty: {
    body: () => `_No usable data returned._ (the record(s) only echo back the request's own identifier param(s) — every other field is null/empty)`,
    instruction:
      "Ambiguous empty: the upstream returned a record shaped like a stub — only the identifier(s) you passed in " +
      "(id/username/url/asin/...) came back, with every content field null. Most likely (a) the target is private, " +
      "restricted, or deactivated, or (b) the upstream extraction silently failed for this target. Do not treat this " +
      "as confirmation the target has no data. Verify the identifier is correct and publicly accessible, then retry " +
      "once; if still stub-only, treat it as (a) and report the target as inaccessible rather than empty-by-design.",
  },
};

/**
 * B5 review round 2 (MEDIUM): the small, closed table of PARAM KEY patterns
 * that identify "this param is an echoed identifier, not content" across
 * every platform-scraper op — id/url/username/asin/query-like. Deliberately
 * NOT a per-platform list (that would need a new row for every new platform);
 * these patterns are shared shapes every op's own identifying param already
 * uses (see scrape_x.ts/scrape_instagram.ts/scrape_amazon.ts/... operation
 * param docs: post_url, user_name, profile_url, asin, keyword, q, ...).
 * A param whose key does NOT match (num, country, format, limit, ...) never
 * contributes its value to the exclusion set below — a record field that
 * merely happens to coincide with a non-identifier param's value (e.g. a
 * record's own `language` field matching the caller's `country` param) is
 * never mistaken for an echoed identifier.
 */
const IDENTIFIER_PARAM_KEY_PATTERNS: readonly RegExp[] = [
  /^id$/i, /_id$/i,
  /^url$/i, /_url$/i,
  /user[_-]?name/i, /^handle$/i,
  /^asin$/i, /^domain$/i,
  /^keyword$/i, /^query$/i, /^q$/i, /^search_terms$/i,
];

function isIdentifierParamKey(key: string): boolean {
  return IDENTIFIER_PARAM_KEY_PATTERNS.some((re) => re.test(key));
}

/** The VALUES of only the identifier-shaped params in `opParams` (see
 *  IDENTIFIER_PARAM_KEY_PATTERNS) — used by the all_fields_empty discriminator
 *  below to recognize an echoed-identifier-only stub record without being
 *  fooled by a coincidental match against an unrelated (non-identifier) param. */
function identifierParamValues(opParams: Record<string, unknown> | undefined): Set<string> {
  return new Set(
    Object.entries(opParams ?? {})
      .filter(([key]) => isIdentifierParamKey(key))
      .map(([, v]) => String(v))
  );
}

/**
 * Render the shared 0-record envelope. `upstreamMessage` is only used by the
 * explicit-empty signal (the upstream's own wording, sanitized).
 */
function emptyResultEnvelope(
  platform: string,
  displayOperation: string,
  signal: EmptyResultSignal,
  upstreamMessage?: string,
): string {
  const text = EMPTY_RESULT_TEXT[signal];
  return [
    `## Scrape Results`,
    `platform: ${platform} | operation: ${displayOperation} | records: 0 | source: live`,
    ``,
    `status: empty_result`,
    `empty_signal: ${signal}`,
    text.body(upstreamMessage),
    ``,
    `---`,
    `## Agent Hints`,
    `- status is empty_result (NOT ok): zero records came back — see agent_instruction for how to interpret it.`,
    `- Verify the parameter value (keyword/url/asin) is spelled correctly and is a real, indexable target.`,
    `- Read novada://scraper-platforms to confirm the operation matches your intent.`,
    `agent_instruction: ${text.instruction}`,
  ].join("\n");
}

/** Flatten a potentially nested object for tabular display.
 *  M-1: depth limit prevents stack overflow on deeply nested server responses. */
function flattenRecord(obj: unknown, prefix = "", depth = 0): Record<string, string> {
  if (obj === null || obj === undefined) return {};
  if (typeof obj !== "object" || Array.isArray(obj)) {
    return { [prefix || "value"]: String(obj) };
  }
  if (depth > 10) {
    return { [prefix || "value"]: JSON.stringify(obj).slice(0, 200) };
  }
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      Object.assign(result, flattenRecord(v, key, depth + 1));
    } else if (Array.isArray(v)) {
      if (v.length > 0 && typeof v[0] === "object" && v[0] !== null) {
        // Array of objects — flatten first 5; add truncation hint if more exist
        const cap = 5;
        v.slice(0, cap).forEach((item, idx) => {
          Object.assign(result, flattenRecord(item, `${key}.${idx}`, depth + 1));
        });
        if (v.length > cap) result[`${key}._count`] = `${v.length} total (showing first ${cap})`;
      } else {
        // Item 5 (TOW2-241): join primitives with "; ". The upstream API may return
        // values that already contain "、" (Chinese ideographic comma) — that is
        // upstream-origin, not our separator. We use ASCII "; " for our own joins.
        // Truncate at a word boundary to avoid cutting mid-token (e.g. "In Stock"→"In").
        const joined = v.map(x => String(x ?? "")).join("; ");
        if (joined.length > 200) {
          // Find last space at or before char 197 to avoid mid-word cuts.
          const cutAt = joined.lastIndexOf(" ", 197);
          const truncAt = cutAt > 100 ? cutAt : 197; // fall back to hard cut if no space nearby
          result[key] = joined.slice(0, truncAt) + "...(truncated)";
        } else {
          result[key] = joined;
        }
      }
    } else {
      // ITEM 3: surface null as the string "null" so toon/csv/markdown output
      // distinguishes "price unknown" from "" (empty string). undefined fields
      // keep their existing "" representation.
      result[key] = v === null ? "null" : String(v ?? "");
    }
  }
  return result;
}

// ─── Product price + availability normalization (TOW2-237) ──────────────────
// Some platform scrapers (notably Amazon: amazon_product_keywords /
// amazon_product_asin) return the flat `final_price`/`initial_price` as 0 and
// `is_available: false` even when the listing is genuinely in stock with a real
// price — the real price lives in `variations[].price` and the availability is
// stated in the `availability` STRING ("In Stock"). Walmart populates the flat
// fields correctly, so this pass is a no-op there. We reconcile ONLY when the
// upstream flat field is empty/zero — never overwriting a real upstream number.
//
// This is a pure projection of the API json (no HTML re-parsing): we surface the
// price the API already returned, just from the correct nested location, and make
// `is_available` agree with the `availability` string.

interface AmazonVariation { asin?: unknown; price?: unknown }

/** Coerce a value to a positive finite number, or null. Accepts "$8.97"/"8.97"/8.97. */
function toPositiveNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v === "string") {
    // Strip currency symbols / thousands separators, keep digits + decimal point.
    const cleaned = v.replace(/[^0-9.]/g, "");
    if (cleaned === "") return null;
    const n = Number.parseFloat(cleaned);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

/** Truthy in-stock signal from a free-text availability string ("In Stock", "Only 3 left"). */
function availabilityStringInStock(s: unknown): boolean {
  if (typeof s !== "string") return false;
  const t = s.toLowerCase();
  // Negatives FIRST — the bare word "available" in the positive regex below would
  // otherwise match "Not available", "Pre-order available", "Available from other
  // sellers" and wrongly report in-stock. Guard those before the positive check.
  if (/out\s+of\s+stock|unavailable|currently\s+unavailable|sold\s+out/.test(t)) return false;
  if (/\bnot\s+available|\bpre.?order/i.test(t)) return false;
  return /in\s+stock|only\s+\d+\s+left|available|ships?\s|leaves?\s+warehouse|usually\s+ships/.test(t);
}

/**
 * Derive a usable LISTING price for a single product record, preferring the most
 * accurate source. Precedence:
 *   1. existing flat final_price > 0            (upstream already correct — untouched)
 *   2. existing flat initial_price > 0          (list price when final is empty)
 *   3. buybox_prices.final_price > 0
 *   4. variation whose .asin === record.asin    (exact listed-item price)
 *   5. first variation with a price > 0
 * Returns null when NO positive LISTING price is anywhere in the record.
 *
 * NOTE: buybox_prices.unit_price is deliberately NOT a source here — it is a
 * PER-UNIT price (per-cable / per-item in a multipack), not the listing price
 * a shopper pays. Promoting it (e.g. $4.33 for a 2-pack whose listing is ~$8.67)
 * misleads agents that rank by price — worse than leaving 0. The unit price is
 * surfaced separately by normalizeProductRecord on `_unit_price_only`.
 */
function derivePrice(r: Record<string, unknown>): number | null {
  const flatFinal = toPositiveNumber(r.final_price);
  if (flatFinal !== null) return flatFinal;
  const flatInitial = toPositiveNumber(r.initial_price);
  if (flatInitial !== null) return flatInitial;

  const buybox = (r.buybox_prices && typeof r.buybox_prices === "object")
    ? (r.buybox_prices as Record<string, unknown>)
    : null;
  if (buybox) {
    const bbFinal = toPositiveNumber(buybox.final_price);
    if (bbFinal !== null) return bbFinal;
  }

  const variations = Array.isArray(r.variations) ? (r.variations as AmazonVariation[]) : [];
  if (variations.length > 0) {
    const selfAsin = r.asin;
    const match = variations.find(v => v && v.asin !== undefined && v.asin === selfAsin);
    const matchPrice = match ? toPositiveNumber(match.price) : null;
    if (matchPrice !== null) return matchPrice;
    for (const v of variations) {
      const p = v ? toPositiveNumber(v.price) : null;
      if (p !== null) return p;
    }
  }

  return null;
}

/**
 * 0.9.53 lane S: a SERP record that exposes NO top-level URL (neither `link` nor
 * `url`) gets `link` from the shared SERP mapping (utils/url.ts serpResultUrl —
 * the same one novada_search uses), i.e. from `source.link`. duckduckgo (live
 * 2026-11-28) returns the URL ONLY there. Records that already carry `link` or
 * `url` are returned untouched (same reference); nothing is renamed or removed.
 */
export function recordWithSourceLink(raw: Record<string, unknown>): Record<string, unknown> {
  if (raw.link != null || raw.url != null) return raw;
  const link = serpResultUrl(raw, "link");
  return typeof link === "string" && link.length > 0 ? { ...raw, link } : raw;
}

/**
 * Reconcile price + availability on a product record in place-safe fashion
 * (returns a NEW object; never mutates the input). Fills `final_price` (and
 * `price`) from derivePrice ONLY when the flat field is currently empty/zero, and
 * makes `is_available` agree with the `availability` string when the two disagree.
 * A `_price_source` breadcrumb records where the surfaced price came from so agents
 * (and QA) can see when a value was reconciled vs passed through untouched.
 */
export function normalizeProductRecord(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  // Only touch records that actually look like product records (have at least one
  // of the price/availability fields we know how to reconcile). Search/social
  // records pass through untouched.
  const hasPriceShape =
    "final_price" in raw || "initial_price" in raw || "buybox_prices" in raw || "variations" in raw;
  const hasAvailShape = "availability" in raw || "is_available" in raw;
  if (!hasPriceShape && !hasAvailShape) return raw;

  const out: Record<string, unknown> = { ...raw };

  // ── Price ──
  const flatFinalOk = toPositiveNumber(raw.final_price) !== null;
  if (!flatFinalOk) {
    const derived = derivePrice(raw);
    if (derived !== null) {
      out.final_price = derived;
      // Keep `price` consistent when it is the empty/null the bug leaves behind.
      if (toPositiveNumber(raw.price) === null) out.price = derived;
      out._price_source = "reconciled";
    } else {
      // No real LISTING price anywhere → leave final_price as-is (do NOT invent a
      // value). If a per-unit price exists, surface it on a SEPARATE breadcrumb so
      // agents can see it without ever mistaking it for the listing price.
      const buybox = (raw.buybox_prices && typeof raw.buybox_prices === "object")
        ? (raw.buybox_prices as Record<string, unknown>)
        : null;
      const unit = buybox ? toPositiveNumber(buybox.unit_price) : null;
      if (unit !== null) out._unit_price_only = unit;
    }
  } else {
    out._price_source = "upstream";
  }

  // ── Availability ── reconcile the boolean to the human-readable string when they
  // disagree. The string is the trustworthy signal for these product scrapers.
  if (hasAvailShape) {
    const strInStock = availabilityStringInStock(raw.availability);
    if (strInStock && raw.is_available !== true) {
      out.is_available = true;
    }
  }

  // ── subcategory_rank (S3) — upstream pollution + dedup (TOW2-238) ──────────
  // Root cause: UPSTREAM. The scraper API sends polluted entries already in the
  // raw JSON (JS artifacts like `"languageCode":"en_US"`, review text, "ASIN B"
  // trailing page content). Entries are also duplicated 4–16× by the upstream
  // parser. We apply a defensive filter here — pure projection of the raw JSON:
  // keep only rows whose name looks like a real category (short, no JSON syntax,
  // no prose sentences) and deduplicate by (rank, name) pair.
  if (Array.isArray(raw.subcategory_rank) && raw.subcategory_rank.length > 0) {
    out.subcategory_rank = filterSubcategoryRank(
      raw.subcategory_rank as Array<Record<string, unknown>>,
    );
  }

  // ── description (S4) — prefer `features` when description has UI chrome ────
  // Root cause: UPSTREAM. The `description` field is a full-page text dump that
  // includes "Add to Cart", navigation text, comparison tables, FAQs etc.
  // The `features` array is the upstream's clean, structured product highlight
  // bullets. When `description` contains known UI-chrome markers, replace it with
  // the joined features bullets. If features is also empty, strip the chrome from
  // description as a last resort rather than fabricating content.
  if (typeof raw.description === "string" && descriptionHasChrome(raw.description)) {
    const features = raw.features;
    if (Array.isArray(features) && features.length > 0) {
      out.description = features
        .filter((f): f is string => typeof f === "string" && f.trim().length > 0)
        .join(" | ");
      out._description_source = "features";
    } else {
      // No clean alternative — strip known UI chrome patterns and mark it
      out.description = stripDescriptionChrome(raw.description);
      out._description_source = "stripped";
    }
  }

  // ── Null out lying-zero price fields (ITEM 3) ─────────────────────────────
  // Amazon and similar scrapers return 0 or "" for initial_price and
  // buybox_prices.{final_price,unit_price} when the upstream field is absent.
  // Principle: "unknown numeric → null, never 0 or ''". On these platforms a
  // price of exactly $0 is not semantically possible — 0 always means absent.
  //
  // initial_price: 0 / "" → null (was-zero = not populated by upstream)
  if ("initial_price" in raw) {
    const ip = raw.initial_price;
    if (ip !== null && ip !== undefined && toPositiveNumber(ip) === null) {
      out.initial_price = null;
    }
  }

  // buybox_prices: reconcile final_price when 0; null unit_price when "" / 0.
  const outBuyboxRaw = (
    raw.buybox_prices &&
    typeof raw.buybox_prices === "object" &&
    !Array.isArray(raw.buybox_prices)
  ) ? (raw.buybox_prices as Record<string, unknown>) : null;

  if (outBuyboxRaw) {
    const newBuybox: Record<string, unknown> = { ...outBuyboxRaw };

    // buybox_prices.final_price: 0/empty → reconcile from record's derived
    // listing price (same precedence: final_price > initial_price > variations);
    // else null. The derivePrice call skips the 0 buybox value automatically
    // because toPositiveNumber(0) === null.
    if (toPositiveNumber(outBuyboxRaw.final_price) === null) {
      const trustworthy = derivePrice(raw);
      newBuybox.final_price = trustworthy !== null ? trustworthy : null;
    }

    // buybox_prices.unit_price: "" / 0 → null (absent signal, not a real price)
    const rawUnit = outBuyboxRaw.unit_price;
    if (rawUnit !== null && rawUnit !== undefined && toPositiveNumber(rawUnit) === null) {
      newBuybox.unit_price = null;
    }

    out.buybox_prices = newBuybox;
  }

  return out;
}

// ── subcategory_rank helpers ────────────────────────────────────────────────

/**
 * Returns true when a subcategory_name value is clearly polluted with upstream
 * page artefacts: JSON syntax characters, long prose, review sentences, or the
 * "ASIN B..." trailing page text pattern.
 */
function isSubcategoryNamePolluted(name: string): boolean {
  if (name.length > 80) return true;               // real category names are short
  if (name.includes('":"')) return true;            // JSON fragment
  if (name.includes("languageCode")) return true;   // JS i18n artefact
  if (/ASIN\s+B[0-9A-Z]{9}/i.test(name)) return true; // trailing ASIN page text
  if (/\bASIN\b/i.test(name)) return true;          // any "ASIN" word (page leak)
  if (/Best Sellers Rank/i.test(name)) return true; // BSR label leaked into name
  // Sentence-like prose (contains typical sentence chars mid-string)
  if (/[.!?]\s+[A-Z]/.test(name)) return true;
  return false;
}

/**
 * Filter and deduplicate a raw subcategory_rank array.
 * Keeps only rows with a plausible short category name and a numeric rank.
 * Deduplicates by (rank, normalized-name) pair.
 */
export function filterSubcategoryRank(
  rows: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const seen = new Set<string>();
  const result: Array<Record<string, unknown>> = [];

  for (const row of rows) {
    const name = typeof row.subcategory_name === "string" ? row.subcategory_name.trim() : null;
    const rank = row.subcategory_rank;
    if (!name || name.length === 0) continue;
    if (isSubcategoryNamePolluted(name)) continue;
    // Rank must be a numeric string or number
    const rankStr = String(rank ?? "").trim();
    if (!rankStr || !/^\d+$/.test(rankStr)) continue;

    const key = `${rankStr}:${name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ subcategory_name: name, subcategory_rank: rankStr });
  }
  return result;
}

// ── description helpers ─────────────────────────────────────────────────────

/** UI-chrome markers that indicate the description is a full-page dump.
 *  Note: upstream sometimes concatenates navigation tokens without whitespace
 *  (e.g. "Previous pageNext page"), so we do NOT require a trailing word-boundary
 *  on multi-word phrases like "Previous page".
 */
const DESCRIPTION_CHROME_PATTERNS = [
  /\bAdd to Cart\b/i,
  /\bPrevious page/i,    // no trailing \b — upstream omits space before "Next"
  /\bNext page\b/i,
  /\bAdd to Wish List\b/i,
] as const;

/** Returns true if the description contains known UI-chrome patterns. */
export function descriptionHasChrome(description: string): boolean {
  return DESCRIPTION_CHROME_PATTERNS.some(p => p.test(description));
}

/** Strip known UI-chrome tokens from description when no clean alternative exists. */
function stripDescriptionChrome(description: string): string {
  let out = description;
  for (const p of DESCRIPTION_CHROME_PATTERNS) {
    out = out.replace(new RegExp(p.source, "gi"), "");
  }
  // Collapse whitespace left behind
  return out.replace(/\s{2,}/g, " ").trim();
}

function extractRecords(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) {
    return data.map(item =>
      typeof item === "object" && item !== null ? (item as Record<string, unknown>) : { value: item }
    );
  }
  if (data !== null && typeof data === "object") {
    const d = data as Record<string, unknown>;
    // Fix-round-2 (TOW2-382 HIGH#2): RECORD_ARRAY_KEYS is the single source of
    // truth, also reused by pollForResult's html-page guard above — never
    // hardcode a second, divergent key list here.
    for (const key of RECORD_ARRAY_KEYS) {
      if (Array.isArray(d[key])) return extractRecords(d[key]);
    }
    return [d];
  }
  return [];
}

// ─── Tabular column curation (csv / excel / html) ────────────────────────────
// Hosted QA: raw scrape records inline base64 favicon/image blobs as cell values.
// In a spreadsheet those are useless, they bloat the file, and the unescaped
// commas inside base64 make naive CSV parsers choke. For the *tabular* human
// formats (csv/excel/html) we drop base64-blob columns and lead with meaningful
// key columns. This is a display-only transform — json/toon keep the full record.

/** True when a value is a base64 data URI or a long unbroken base64-looking blob. */
function isBase64Blob(v: unknown): boolean {
  if (typeof v !== "string") return false;
  const s = v.trim();
  // data:image/png;base64,.... or data:application/...;base64,....
  if (/^data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,/i.test(s)) return true;
  // A long, unbroken token (no whitespace) made only of base64 alphabet chars.
  // 200-char floor avoids nuking normal ids/hashes (asin, sha, short tokens).
  if (s.length >= 200 && !/\s/.test(s) && /^[A-Za-z0-9+/=_-]+$/.test(s)) return true;
  return false;
}

// search-goto-links-2026-11-04 item (i): curateTabularRecords (above) already drops
// base64-blob COLUMNS for csv/excel/html, but json and markdown render the raw/
// flattened records directly — a Google SERP result's `favicon` (and nested
// `about_this_result.source.icon`) field is a `data:image/png;base64,...` blob,
// live-measured at ~19KB EACH; 5 results = ~100KB of useless image data landing in
// the agent's context on every novada_scrape_google / novada_search call. Reuses
// isBase64Blob (same detector `curateTabularRecords` already uses) so the two never
// drift on what counts as "a blob" — just a different consumer action (replace the
// value with a short marker, recursively, rather than dropping the whole column —
// json/markdown have no "column" concept and a nested field like
// about_this_result.source.icon needs a recursive walk to reach).
const BASE64_STRIPPED_MARKER = "[base64 image data stripped]";

/** Recursively replace any base64-blob STRING value (see isBase64Blob) with a short
 *  marker, walking arrays and plain objects. Never mutates the input. */
export function stripBase64Blobs<T>(value: T): T {
  if (typeof value === "string") {
    return (isBase64Blob(value) ? BASE64_STRIPPED_MARKER : value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return (value as unknown[]).map((v) => stripBase64Blobs(v)) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = stripBase64Blobs(v);
    }
    return out as unknown as T;
  }
  return value;
}

// Curated key columns that a human opening a spreadsheet actually wants, in
// priority order. Matched case-insensitively against the *leaf* of a flattened
// dot-path key (e.g. "price.value" → leaf "value" also checks the full key).
const KEY_COLUMN_PRIORITY = [
  "title", "name", "product_name", "headline",
  "price", "current_price", "price.value", "rating", "reviews", "review_count", "stars",
  "url", "link", "product_url", "permalink", "href",
  "description", "snippet", "summary", "content", "text",
  "author", "brand", "seller", "date", "published", "location", "asin", "sku", "id",
] as const;

/** Rank a column header for key-first ordering. Lower rank = earlier column. */
function columnRank(header: string): number {
  const h = header.toLowerCase();
  const leaf = h.split(".").pop() ?? h;
  for (let i = 0; i < KEY_COLUMN_PRIORITY.length; i++) {
    const k = KEY_COLUMN_PRIORITY[i];
    if (h === k || leaf === k) return i;
  }
  return KEY_COLUMN_PRIORITY.length; // unmatched → after all key columns, stable
}

/**
 * Curate flattened records for tabular display (csv / excel / html):
 *   1. Drop columns whose non-empty values are majority base64 blobs (useless + fragile).
 *   2. Reorder so curated key columns (title/price/rating/url/…) lead.
 * Returns NEW record objects with the curated column set/order — never mutates input.
 * If every column would be dropped (degenerate input) the original columns are kept,
 * so we never hand back empty rows.
 */
export function curateTabularRecords(
  records: Record<string, unknown>[],
): Record<string, unknown>[] {
  if (records.length === 0) return records;

  // Union all keys across records so heterogeneous rows don't lose columns.
  const allHeaders = new Set<string>();
  for (const r of records) Object.keys(r).forEach(k => allHeaders.add(k));

  // Drop a column if the MAJORITY (≥50%) of its non-empty values are base64 blobs.
  const kept: string[] = [];
  for (const h of allHeaders) {
    let nonEmpty = 0;
    let blobs = 0;
    for (const r of records) {
      const v = r[h];
      if (v === null || v === undefined || String(v) === "") continue;
      nonEmpty++;
      if (isBase64Blob(v)) blobs++;
    }
    const isBlobColumn = nonEmpty > 0 && blobs / nonEmpty >= 0.5;
    if (!isBlobColumn) kept.push(h);
  }

  // Degenerate guard: if curation nuked everything, fall back to original headers.
  const headers = kept.length > 0 ? kept : Array.from(allHeaders);

  // Stable key-first ordering.
  const ordered = headers
    .map((h, idx) => ({ h, idx, rank: columnRank(h) }))
    .sort((a, b) => (a.rank - b.rank) || (a.idx - b.idx))
    .map(x => x.h);

  return records.map(r => {
    const out: Record<string, unknown> = {};
    for (const h of ordered) out[h] = r[h];
    return out;
  });
}

// Aliases for stale or non-canonical operation IDs that appeared in old docs/examples.
// Maps a near-miss op ID an agent might guess → the canonical op ID the backend accepts.
// H-1: null-prototype object prevents __proto__/constructor/toString lookup pollution.
export const OPERATION_ALIASES: Record<string, string> = Object.assign(
  Object.create(null) as Record<string, string>,
  {
    "amazon_product_by-keywords": "amazon_product_keywords",
    "amazon_product_by-asin":     "amazon_product_asin",
    "google_shopping":            "google_shopping_keywords",
    "google_shopping_by-keyword": "google_shopping_keywords",
  }
);

// ─── Pre-flight platform → operation → required-param map ────────────────────
// #6: validate operation id AND required params BEFORE dispatching. A typo'd op id
// otherwise hangs ~60s → hosted 504; a missing required param burns a backend call
// for nothing.
//
// PLATFORM_OPERATIONS is derived from SCRAPER_CATALOG (the single source of truth).
// Adding a new op or platform only requires updating src/data/scraper_catalog.ts.
//
// H-1 parity: null-prototype objects prevent __proto__/constructor lookup pollution
// when an attacker-supplied platform/operation collides with Object.prototype keys.
//
// FIX 1 (2026-07-20): required-key checks come in two flavors that were previously
// conflated under a single `.some(...)` (OR) check:
//   - "any" — OR-alternates: ANY ONE of `keys` satisfies the check. Correct for
//     search-engine query-key aliases (q/keyword/query all mean the same thing).
//   - "all" — AND-required: EVERY key in `keys` is INDEPENDENTLY required. Correct
//     for catalog-derived ops with more than one required param, e.g. Amazon's
//     amazon_product-list_keywords-domain needs BOTH keyword AND domain — passing
//     just one used to sail through preflight and burn a network round-trip before
//     the backend rejected it for the other missing field.
interface RequiredKeys {
  readonly keys: readonly string[];
  readonly mode: "any" | "all";
  // B1 fix (2026-07-20): some "any" (query-alias) ops ALSO have non-query keys that
  // are AND-required IN ADDITION to the query — e.g. google_serp_web needs
  // q/keyword/query (any one) PLUS domain (must be present regardless of which
  // query alias was used). Only meaningful when mode === "any"; ignored otherwise.
  readonly extraAll?: readonly string[];
}
type OpMap = Record<string, RequiredKeys>;

// For search-engine platforms the query key varies (q / keyword); accept any of these.
const SEARCH_QUERY_KEYS = ["q", "keyword", "query"] as const;

// Special-case required keys for ops where catalog params are too broad or have
// alternate accepted query keys. Ops not in this map fall back to catalog required params.
const SEARCH_ENGINE_OP_KEYS: Record<string, readonly string[]> = {
  // google flat ops — accept q/keyword/query equivalently
  "google_search": SEARCH_QUERY_KEYS,
  "google_ai_mode": SEARCH_QUERY_KEYS,
  "google_serp_web": SEARCH_QUERY_KEYS,
  "google_serp_videos": SEARCH_QUERY_KEYS,
  "google_serp_hotels": SEARCH_QUERY_KEYS,
  "google_serp_jobs": SEARCH_QUERY_KEYS,
  // bing ops
  "bing_search": SEARCH_QUERY_KEYS,
  "bing_videos": SEARCH_QUERY_KEYS,
  "bing_news": SEARCH_QUERY_KEYS,
  "bing_shopping": SEARCH_QUERY_KEYS,
  // duckduckgo / yandex
  "duckduckgo": SEARCH_QUERY_KEYS,
  "yandex": SEARCH_QUERY_KEYS,
};

// B1 fix (2026-07-20, live-verified against scraper.novada.com): these search-engine
// ops need the query alias (q/keyword/query, checked via SEARCH_ENGINE_OP_KEYS above)
// PLUS one or more non-query keys that are catalog `required:true` AND have no known
// backend-side default — live probe confirmed code:400/data:null when omitted. Every
// key listed here must be present TOGETHER WITH a query key; the query check alone
// (SEARCH_ENGINE_OP_KEYS) is not sufficient for these ops.
//   google_search / google_ai_mode / bing_* / duckduckgo — deliberately NOT listed
//   here: live-verified to need ONLY the query, no extra AND-required key.
//
// FIX (2026-07-20, re-audit): google_serp_jobs and google_serp_videos were WRONGLY
// added here by the initial B1 pass (over-rejection). Live re-verification against
// scraper.novada.com proves both return 200 + real data with ONLY a query key and NO
// domain — the opposite of google_serp_web (which genuinely 400s/empty without
// domain, confirmed separately and KEPT below). Do not re-add jobs/videos here
// without fresh live evidence of a 400/empty response — the prior addition was
// never actually verified against a live call.
const SEARCH_ENGINE_EXTRA_REQUIRED_KEYS: Record<string, readonly string[]> = {
  "google_serp_web": ["domain"],
  "google_serp_hotels": ["domain", "check_in_date", "check_out_date"],
  "yandex": ["yandex_domain"],
};

// B1 fix (2026-07-20): ops whose catalog `required:true` key set is NOT the live
// required set, because one or more catalog-required params are synthetic
// scaffolding auto-filled by submitScrapeTask before the request ever reaches the
// backend (e.g. `json`, the output-format selector — see the
// `if (!("json" in opParams)) opParams["json"] = 1;` auto-fill a few dozen lines
// below in submitScrapeTask) and therefore never need to come from the caller.
// This is an explicit override of the AND-required key list (bypassing the
// catalog-derived reqKeys used by AND_REQUIRED_OPS below), analogous to how
// SEARCH_ENGINE_OP_KEYS overrides the OR-required list.
const CUSTOM_AND_REQUIRED_KEYS: Record<string, readonly string[]> = {
  // catalog also marks `json` required:true for this op, but json is auto-filled —
  // live-verified: only `url` is actually required.
  "google_search_url": ["url"],
};

// Hand-curated allowlist of ops whose catalog-required keys are INDEPENDENTLY
// required (AND), not alternates (OR). Seeded 2026-07-20 with the 3 Amazon ops
// verified during the Tools-v2 Amazon scaffold hardening pass — each was checked
// against novada_scrape_amazon's own operation description (which documents every
// key as mandatory) and has no known backend-side default for the missing key.
//
// Deliberately an EXPLICIT allowlist, not a blanket "op.format === 'params' has
// >1 required key" rule: trying the blanket rule first surfaced a false positive —
// google.com's `google_comment_url` also has 2 catalog-required keys (url, limit),
// but an existing, verified test proves the backend accepts a call with only `url`
// (its catalog `dflt: "30"` for `limit` reflects a real server-side default, not
// just a UI placeholder). The catalog's `required`/`dflt` fields alone can't
// reliably distinguish "genuinely mandatory" from "has a server-side default" —
// only per-op verification can. Extend this list op-by-op, only after confirming
// (via docs/tests/live behavior) that every listed key truly has no fallback, as
// each of the other 15 per-platform tools gets the same hardening pass.
const AND_REQUIRED_OPS = new Set<string>([
  "amazon_product-list_keywords-domain",   // keyword + domain
  "amazon_global-product_category-url",    // url + maximum
  "amazon_global-product_keywords-brand",  // keyword + brands + max_pages
  // Seeded 2026-07-20 during the Tools-v2 search-engine platform-scraper pass
  // (novada_scrape_google et al.): google_map-details_location is a "params"-format
  // (non-search-engine-style) op, so it is NOT short-circuited by SEARCH_ENGINE_OP_KEYS
  // above — it falls through to this catalog-derived AND/OR check. All 3 required keys
  // (country, keyword, merchant_limit) are genuinely independent selectors (not query-key
  // aliases of each other, unlike q/keyword/query), matching the same "closed-tool
  // documents every key as mandatory, no known backend-side default" rationale used for
  // the 3 Amazon ops above. Unlike google_comment_url (deliberately NOT added — see the
  // comment above this Set), there is no existing test proving a partial call succeeds.
  "google_map-details_location",           // country + keyword + merchant_limit
  // Seeded 2026-07-20 during the Tools-v2 SOCIAL/VIDEO platform-scraper pass
  // (novada_scrape_youtube/instagram/facebook/tiktok/x): ins_posts_profileurl (Instagram
  // "posts by profile") is the only op across youtube.com/instagram.com/facebook.com/
  // tiktok.com/x.com with 2+ catalog required:true keys — profileurl AND resultsLimit.
  // resultsLimit carries a catalog `dflt: "10"`, but that does NOT exempt it: the existing
  // Amazon AND-required ops above (e.g. amazon_product-list_keywords-domain's keyword/domain)
  // also carry a catalog `dflt` on their required keys and are still treated as genuinely
  // mandatory — a `dflt` is a UI form placeholder/example, not verified evidence of a
  // backend-side optional default (that distinction is reserved for google_comment_url,
  // which has an existing passing test proving a partial call succeeds — no such live
  // counter-evidence exists here).
  "ins_posts_profileurl",                  // profileurl + resultsLimit
  // Seeded 2026-07-20 during the Tools-v2 FINAL platform-scraper pass
  // (novada_scrape_walmart/shein/linkedin/github/perplexity): 3 of walmart.com's 5
  // ops carry MORE THAN ONE catalog required:true key — the only new AND-required
  // ops in this pass (SHEIN/LinkedIn/GitHub/Perplexity each have exactly one
  // required key per op, needing no entry here). Same rationale as every prior
  // entry in this Set: a catalog `dflt` on a required key does not exempt it from
  // being genuinely mandatory (walmart_product_category-url's `all`/`page_limit`
  // both carry a `dflt` and are still independently required).
  "walmart_product_keywords",              // domain + keyword
  "walmart_product_category-url",          // category_url + all + page_limit
  "walmart_product_zipcodes",              // url + zipcode
]);

/** Build an OpMap from catalog params for a single platform. */
function buildOpMapFromCatalog(domain: string): OpMap {
  const platformEntry = CATALOG_BY_DOMAIN.get(domain);
  if (!platformEntry) return Object.create(null) as OpMap;

  const obj: Record<string, RequiredKeys> = {};
  for (const [slug, op] of platformEntry) {
    if (slug in SEARCH_ENGINE_OP_KEYS) {
      // Hand-built search-engine alias keys are OR-alternates (q/keyword/query all
      // mean the same thing) — any ONE satisfies the requirement. Some of these ops
      // ALSO carry non-query keys that are AND-required in addition (B1 fix,
      // 2026-07-20) — see SEARCH_ENGINE_EXTRA_REQUIRED_KEYS above.
      const extraAll = SEARCH_ENGINE_EXTRA_REQUIRED_KEYS[slug];
      obj[slug] = extraAll
        ? { keys: SEARCH_ENGINE_OP_KEYS[slug], mode: "any", extraAll }
        : { keys: SEARCH_ENGINE_OP_KEYS[slug], mode: "any" };
      continue;
    }

    // Explicit AND-required override (bypasses catalog-derived reqKeys below) for
    // ops where the catalog's required:true flags include synthetic/auto-filled
    // params — see CUSTOM_AND_REQUIRED_KEYS above.
    if (slug in CUSTOM_AND_REQUIRED_KEYS) {
      obj[slug] = { keys: CUSTOM_AND_REQUIRED_KEYS[slug], mode: "all" };
      continue;
    }

    const reqKeys = op.params.filter(p => p.required).map(p => p.key);

    // Verified AND-required ops: the caller must supply ALL listed keys (e.g.
    // amazon_product-list_keywords-domain needs keyword AND domain). Every other
    // op keeps the original permissive OR check — unchanged behavior — until it
    // is individually verified and added to AND_REQUIRED_OPS above.
    if (AND_REQUIRED_OPS.has(slug) && reqKeys.length > 0) {
      obj[slug] = { keys: reqKeys, mode: "all" };
    } else {
      const allKeys = op.params.map(p => p.key);
      const keys = reqKeys.length > 0 ? reqKeys : (allKeys.length > 0 ? allKeys : ["url"]);
      obj[slug] = { keys, mode: "any" };
    }
  }
  return Object.assign(Object.create(null) as OpMap, obj);
}

// Round 4b: was "16 active platforms" — misleading. CATALOG_BY_DOMAIN has 16
// TOTAL catalog domains, but 2 (SHEIN, ChatGPT) are fully backend_broken (zero
// status:"ok" ops) — "active" overstated that. They stay mapped here on purpose
// (generic novada_scrape still forwards+warns per the backend_broken-op path),
// just not "active" in any sense that implies a successful call.
/** Derived from SCRAPER_CATALOG — all 16 catalog platforms (including any
 *  fully backend_broken ones, which still get a forward+warn rather than no
 *  route at all). See WORKING_PLATFORM_DOMAINS for the subset with >=1 working op. */
export const PLATFORM_OPERATIONS: Record<string, OpMap> = Object.assign(
  Object.create(null) as Record<string, OpMap>,
  Object.fromEntries(
    Array.from(CATALOG_BY_DOMAIN.keys()).map(domain => [domain, buildOpMapFromCatalog(domain)])
  )
);

// x.com is the canonical platform; twitter.com is a common alias agents try.
const PLATFORM_ALIASES: Record<string, string> = Object.assign(
  Object.create(null) as Record<string, string>,
  { "twitter.com": "x.com" }
);

/** Resolve a platform alias (twitter.com → x.com) with a pollution-safe lookup. */
function resolvePlatform(platform: string): string {
  return Object.prototype.hasOwnProperty.call(PLATFORM_ALIASES, platform)
    ? PLATFORM_ALIASES[platform]
    : platform;
}

/**
 * #6 pre-flight: reject an unknown platform, an unknown operation for a known
 * platform, or a missing required param BEFORE any backend round-trip. Returns a
 * structured NovadaError (INVALID_PARAMS) whose agent_instruction lists the valid
 * operations — so the agent self-corrects without a 60s hang → 504. Returns null
 * when the platform is not in the active map (unknown/inactive platforms fall
 * through to the existing 11006/11008 backend handling — the map only covers
 * SCRAPER_CATALOG's 16 platforms; 2 of those (SHEIN, ChatGPT) have zero
 * status:"ok" operations today, so PLATFORM_OPERATIONS[domain] still resolves
 * for them but every one of their ops routes to the backend_broken warn-and-
 * forward path, not a genuine "live" success — see PLATFORM_OPERATIONS above).
 */
export function preflightScrape(
  platform: string,
  operation: string,
  params: Record<string, unknown>,
): NovadaError | null {
  const ops = Object.prototype.hasOwnProperty.call(PLATFORM_OPERATIONS, platform)
    ? PLATFORM_OPERATIONS[platform]
    : undefined;
  // Unknown platform → defer to backend (11008). The map is the active-platform
  // allowlist, not an exhaustive domain registry, so we don't hard-reject here.
  if (!ops) return null;

  const validOps = Object.keys(ops);
  if (!Object.prototype.hasOwnProperty.call(ops, operation)) {
    const opList = validOps.join(", ");
    return new NovadaError({
      code: NovadaErrorCode.INVALID_PARAMS,
      message:
        `Unknown operation '${operation}' for platform '${platform}'. Operation IDs are exact and cannot be guessed. ` +
        `Valid operations for ${platform}: ${opList}`,
      agent_instruction:
        `Use one of the valid operations for ${platform}: ${opList}. ` +
        `Read novada://scraper-platforms for the full list with required params. Do not retry with the same operation id.`,
      retryable: false,
      detail: `preflight:unknown_operation`,
    });
  }

  // Round 4 (S1-connector, F7 — final-exam verifier, live-verified 2026-10-13):
  // the operation itself is valid, but one SPECIFIC param VALUE can be a known,
  // deterministic upstream failure (e.g. yandex_domain="yandex.com" — see
  // data/known_broken_param_values.ts's header comment for the full evidence).
  // ONE generic table lookup, checked for every param key present — no
  // per-platform/per-param if-branch; a future broken value anywhere needs a
  // new table row, never new logic here.
  for (const [paramKey, paramValue] of Object.entries(params)) {
    const broken = findKnownBrokenParamValue(platform, operation, paramKey, paramValue);
    if (broken) {
      const alternatives = broken.workingAlternatives.map((v) => `"${v}"`).join(", ");
      return new NovadaError({
        code: NovadaErrorCode.INVALID_PARAMS,
        message:
          `${broken.param}="${broken.value}" is a known-broken value for '${operation}' on '${platform}' ` +
          `(verified ${broken.verifiedOn}): ${broken.evidence}`,
        agent_instruction:
          `Use ${broken.param}=${alternatives} instead — they worked for this operation in the live check of ${broken.verifiedOn}; ` +
          `that is a dated result, not a current guarantee (check the tool description for an availability notice). ` +
          `This was rejected before any network call (no charge incurred); retrying with the same value will fail the same way every time.`,
        retryable: false,
        detail: `preflight:known_broken_param_value`,
      });
    }
  }

  // Required-param check. FIX 1: two distinct modes —
  //   "all" — every key is INDEPENDENTLY required (catalog-derived, e.g. Amazon's
  //           listings_by_keyword needs BOTH keyword AND domain); missing ANY one fails.
  //   "any" — OR-alternates (search-engine query keys); at least ONE must be present.
  const required = ops[operation];

  if (required.mode === "all") {
    const missing = required.keys.filter((k) => {
      const v = params[k];
      return v === undefined || v === null || String(v).trim().length === 0;
    });
    if (missing.length > 0) {
      const missingList = missing.map((k) => `'${k}'`).join(", ");
      const allList = required.keys.map((k) => `'${k}'`).join(", ");
      const exampleParams = required.keys.map((k) => `${k}: "<value>"`).join(", ");
      return new NovadaError({
        code: NovadaErrorCode.INVALID_PARAMS,
        message: `Operation '${operation}' on '${platform}' requires ALL of ${allList} in params; missing: ${missingList}.`,
        agent_instruction:
          `Add ${missingList} to the params object — this operation requires ALL of ${allList} together (not alternates), e.g. ` +
          `novada_scrape({ platform: "${platform}", operation: "${operation}", params: { ${exampleParams} } }). ` +
          `Read novada://scraper-platforms for the exact param shape.`,
        retryable: false,
        detail: `preflight:missing_param`,
      });
    }
    return null;
  }

  // mode === "any": at least one of the accepted keys must be present and non-empty.
  const hasOne = required.keys.some((k) => {
    const v = params[k];
    return v !== undefined && v !== null && String(v).trim().length > 0;
  });
  if (!hasOne) {
    const keyList = required.keys.length === 1 ? `'${required.keys[0]}'` : `one of ${required.keys.map((k) => `'${k}'`).join(", ")}`;
    return new NovadaError({
      code: NovadaErrorCode.INVALID_PARAMS,
      message: `Operation '${operation}' on '${platform}' requires ${keyList} in params, but none was provided.`,
      agent_instruction:
        `Add ${keyList} to the params object, e.g. novada_scrape({ platform: "${platform}", operation: "${operation}", params: { ${required.keys[0]}: "<value>" } }). ` +
        `Read novada://scraper-platforms for the exact param shape.`,
      retryable: false,
      detail: `preflight:missing_param`,
    });
  }

  // B1 fix (2026-07-20): some query-alias ops ALSO have non-query keys that are
  // AND-required in addition to the query (e.g. google_serp_web needs a query key
  // PLUS domain). The query check above only confirms ONE of the alias keys is
  // present — extraAll keys must be independently checked, every one of them.
  if (required.extraAll && required.extraAll.length > 0) {
    const missingExtra = required.extraAll.filter((k) => {
      const v = params[k];
      return v === undefined || v === null || String(v).trim().length === 0;
    });
    if (missingExtra.length > 0) {
      const missingList = missingExtra.map((k) => `'${k}'`).join(", ");
      const exampleParams = [required.keys[0], ...required.extraAll]
        .map((k) => `${k}: "<value>"`)
        .join(", ");
      return new NovadaError({
        code: NovadaErrorCode.INVALID_PARAMS,
        message: `Operation '${operation}' on '${platform}' requires ${missingList} in addition to the search query; missing: ${missingList}.`,
        agent_instruction:
          `Add ${missingList} to the params object alongside your query key — this operation requires them together, e.g. ` +
          `novada_scrape({ platform: "${platform}", operation: "${operation}", params: { ${exampleParams} } }). ` +
          `Read novada://scraper-platforms for the exact param shape.`,
        retryable: false,
        detail: `preflight:missing_param`,
      });
    }
  }

  return null;
}

/**
 * Look up the catalog entry for a (platform, operation) pair.
 * Returns undefined for ops not in the catalog (unknown/future ops).
 */
function getCatalogOp(platform: string, operation: string): CatalogOp | undefined {
  return CATALOG_BY_DOMAIN.get(platform)?.get(operation);
}

// FIX 3 (2026-07-20): per-platform tools (novada_scrape_amazon and, later, its 15
// siblings) call through this shared engine with a friendly operation name
// ("product_by_asin") that has already been resolved to the exact catalog slug
// ("amazon_product_asin") before novadaScrape ever sees it — so without a way to
// pass the friendly name along, the "## Scrape Results" header rendered the raw
// slug, not the name the caller actually used. `displayName` is optional and
// engine-internal (NOT part of the public ScrapeParams/ScrapeParamsFullType Zod
// schema, so novada_scrape's own inputSchema is unaffected) — only per-platform
// wrapper tools set it.
type ScrapeEngineParams = (ScrapeParams | ScrapeParamsFullType) & { displayName?: string };

// ─── Identity oracle (TOW2-305) ──────────────────────────────────────────────
// Single-target YouTube video operations request ONE specific video (by id, or by a
// URL that contains the id). A 2026-07-21 independent audit caught novada_scrape_youtube
// returning a DIFFERENT video as success:true (requested dQw4w9WgXcQ, backend returned
// tSi6Dn1H36Y "Billie Jean"). Silent wrong data is worse than an error, so we verify the
// backend returned the video that was asked for. CONSERVATIVE by design: this only fires
// when an 11-char video id can be confidently extracted from the request AND it appears in
// NONE of the returned records — otherwise it is a no-op and never false-rejects a valid result.

/** YouTube scraper_ids whose record is a single video's METADATA (id/url reliably present).
 *  Deliberately scoped to metadata ops only: transcript / comments / file-download records
 *  legitimately may NOT echo the video id, so applying the oracle to them would false-reject
 *  every valid call (code-review MEDIUM, 2026-07-21). */
const IDENTITY_CHECKED_YT_OPS: ReadonlySet<string> = new Set([
  "youtube_video-post_explore", // video_by_url
  "youtube_product-videoid",    // video_by_id
]);

/** Identity-bearing field names, matched case-insensitively. */
const YT_ID_KEYS = new Set(["id", "video_id", "videoid"]);
const YT_URL_KEYS = new Set(["url", "webpage_url", "video_url", "link"]);

/** Collect id/url identity strings from a record, walking nested OBJECTS but NEVER arrays — so
 *  a wrong result can't pass by echoing the requested id in a related_videos[] entry, a
 *  description, or an echoed requested_url field (code-review MEDIUM, 2026-07-21). */
function collectYouTubeIdentityStrings(node: unknown, out: { ids: string[]; urls: string[] }, depth = 0): void {
  if (depth > 4 || node === null || typeof node !== "object" || Array.isArray(node)) return;
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    const key = k.toLowerCase();
    if (typeof v === "string") {
      if (YT_ID_KEYS.has(key)) out.ids.push(v.trim());
      else if (YT_URL_KEYS.has(key)) out.urls.push(v);
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      collectYouTubeIdentityStrings(v, out, depth + 1);
    }
  }
}

/** Extract an 11-char YouTube video id from a `video_id` param or a video URL, else null. */
export function extractYouTubeVideoId(params: Record<string, unknown> | undefined): string | null {
  if (!params) return null;
  const vid = params["video_id"];
  if (typeof vid === "string" && /^[A-Za-z0-9_-]{11}$/.test(vid.trim())) return vid.trim();
  const url = params["url"];
  if (typeof url === "string") {
    const m = url.match(/(?:youtu\.be\/|[?&]v=|\/embed\/|\/shorts\/|\/watch\/)([A-Za-z0-9_-]{11})/);
    if (m) return m[1];
  }
  return null;
}

/**
 * Throws a wrong-target NovadaError when a single-video YouTube op returns records that do
 * NOT contain the requested video id. No-op for any other platform/op, when no id can be
 * extracted, or when records are empty — so a valid result is never rejected.
 */
export function assertYouTubeIdentity(
  platform: string,
  operation: string,
  params: Record<string, unknown> | undefined,
  records: Record<string, unknown>[],
): void {
  if (platform !== "youtube.com") return;
  if (!IDENTITY_CHECKED_YT_OPS.has(operation)) return;
  if (!records || records.length === 0) return;
  const requestedId = extractYouTubeVideoId(params);
  if (!requestedId) return; // can't verify safely → never false-reject
  // Match ONLY identity fields (id/url), walking objects not arrays. A wrong result that
  // merely echoes the requested id in a description or a related_videos[] list does NOT pass.
  const acc = { ids: [] as string[], urls: [] as string[] };
  for (const r of records) collectYouTubeIdentityStrings(r, acc);
  const matched =
    acc.ids.some((id) => id === requestedId || id.includes(requestedId)) ||
    acc.urls.some((u) => u.includes(requestedId));
  if (matched) return;
  const first = records[0] as Record<string, unknown>;
  const firstLabel = first?.["title"] ?? first?.["id"] ?? first?.["url"] ?? "a different item";
  throw makeNovadaError(
    NovadaErrorCode.WRONG_TARGET,
    `Wrong target: you requested YouTube video "${requestedId}", but the backend returned different data ` +
    `(first record: ${sanitizeServerMsg(String(firstLabel))}). This is a Novada-side data-integrity issue — ` +
    `not your request. Do not use these records.`,
    `youtube_wrong_target:${requestedId}`,
  );
}

export async function novadaScrape(params: ScrapeEngineParams, apiKey: string): Promise<string> {
  // scrape-transient-review2-2026-10-21 MEDIUM #2: ONE absolute deadline for
  // the WHOLE call (submit + retry + poll), established exactly once, here,
  // at tool entry — never recomputed mid-call. On hosted this is `now +
  // HOSTED_SAFE_CEILING_MS`; on local it's `Infinity` (no serverless kill, so
  // neither phase below is ever the binding constraint — see
  // toolCallDeadline()'s doc comment in config.ts for the full invariant).
  // Threaded into submitRetryBudget() below (submit phase) and into the poll
  // ceiling further down (poll phase), so the two phases share one budget
  // instead of each getting an independent HOSTED_SAFE_CEILING_MS allotment.
  const callDeadline = toolCallDeadline();
  // C-6: `requestedLimit` is THIS call's own limit param (defaulted to 20 if omitted).
  // On a fresh submit it IS the effective limit. On a RESUME, the effective limit is
  // resolved later from TASK_META_STORE (the ORIGINAL submit's limit) — see
  // `effectiveLimit` right before Step 3 below — so a resume that omits `limit` no
  // longer silently reverts to 20 when the original submit asked for fewer records.
  const requestedLimit = Math.max(1, Math.min(params.limit ?? 20, 100));
  const { params: opParams, format } = params;
  const platform = resolvePlatform(params.platform);
  // H-1: safe lookup — null-prototype + hasOwnProperty guard
  const hasAlias = Object.prototype.hasOwnProperty.call(OPERATION_ALIASES, params.operation);
  const operation = hasAlias ? OPERATION_ALIASES[params.operation] : params.operation;
  // displayOperation echoes the operation the CALLER passed, so the results header
  // reflects what the user actually asked for. When we auto-resolved a near-miss
  // alias we surface both forms (requested → canonical) rather than silently
  // swapping in the canonical id — transparent, not misleading. A per-platform
  // wrapper tool (e.g. novada_scrape_amazon) can instead set `displayName` to its
  // own friendly operation name, which takes priority over alias-echoing. Used
  // only in the human-facing header lines; the canonical `operation` still drives
  // the API call, preflight, source_url, and the chainable "remember" hint
  // (downstream tooling needs the exact backend id).
  const displayOperation = params.displayName
    ? params.displayName
    : (hasAlias ? `${params.operation} (→ ${operation})` : operation);

  // Broken-op warning: if the catalog marks this op as backend_broken, we still
  // forward the call (the backend may fix it any day) but prepend a warning note.
  // The call is NOT blocked — the agent needs to know it exists, even if it currently fails.
  //
  // B1 (2026-11-18): one more branch of this SAME table-driven check, not a
  // parallel mechanism — `status:"ok"` is a one-time 2026-07-13 snapshot that
  // never gets re-verified; `last_live_check_result` (scraper_catalog.ts's
  // CatalogOp, see its doc comment) is the freshness signal a future nightly
  // canary would keep current. A non-"pass" result here is narrower and more
  // recent than backend_broken — "this recently degraded," not "this has
  // always been broken" — so it gets its own, softer wording, but the SAME
  // warn-but-don't-block policy (the call is still forwarded either way).
  const catalogEntry = getCatalogOp(platform, operation);
  const brokenWarning = (catalogEntry?.status === "backend_broken")
    ? `⚠️ NOTE: operation '${operation}' is currently failing on the backend (verified 2026-07-13): ${catalogEntry.broken_reason ?? "backend failure"}. The call will be forwarded — the backend may have been fixed since last verification. If it fails, this is a known backend issue (not an MCP or credential problem).`
    : (catalogEntry?.status === "ok" && catalogEntry.last_live_check_result && catalogEntry.last_live_check_result !== "pass")
    ? `⚠️ NOTE: operation '${operation}' is marked status:"ok" from its one-time 2026-07-13 verification, but its most recent live check came back "${catalogEntry.last_live_check_result}". The call will be forwarded — this may be transient capacity/rate-limiting on the backend, not an MCP or credential problem.`
    : undefined;

  // Resume path: if task_id is provided, skip submit entirely (NOV-689).
  // No new task is submitted, no new charge is incurred — we go straight to polling.
  // platform/operation are still validated for display; preflight is skipped because
  // the task is already running server-side and the op params are irrelevant at this point.
  const resumeTaskId = (params as ScrapeParams).task_id;
  if (!resumeTaskId) {
    // #6: pre-flight validation — fail fast on a bad op id / missing required param
    // BEFORE the backend round-trip, so a typo can't hang ~60s and 504. Reuses the
    // existing 11006-style typed-error contract (NovadaError → index.ts isError:true).
    const preflightErr = preflightScrape(platform, operation, (opParams ?? {}) as Record<string, unknown>);
    if (preflightErr) throw preflightErr;
  }

  try {
  // Step 1: Submit task OR resume from a previously-returned task_id.
  //   - If task_id is provided: skip submit entirely (no billable task created).
  //   - Otherwise: submit a new task → resolves to inline records, empty-serp, or a task_id.
  let submitOutcome: SubmitOutcome;
  // TOW2-372 change 2: agent-visible disclosure — true only when THIS call
  // actually applied the locale default (a fresh submit whose caller supplied no
  // country/gl). A resume (task_id path) never fires a new submit, so it stays
  // false there. Re-derived via the SAME resolveLocaleDefault() submitScrapeTask
  // itself uses, so the two can never disagree on what was actually sent.
  let localeDefaulted = false;
  if (resumeTaskId) {
    // TOW2-257 Phase 1: RESUME must be INSTANT, not a re-entry into the ~45s
    // blocking download-poll loop. Probe the FAST, non-blocking task_status
    // endpoint FIRST (same one scraper_status.ts uses) to learn the task's
    // current state before ever touching the slow download endpoint:
    //   NotFound        → V2-N2: typed, non-retryable error IMMEDIATELY — never
    //                      masquerade as "processing" for a task_id the backend
    //                      does not recognize (the pre-fix bug: an agent with a
    //                      typo'd/hallucinated task_id looped 45s-per-call forever).
    //   Pending|Running → return the processing envelope IMMEDIATELY (no wait,
    //                      no download-endpoint call at all).
    //   Failed          → typed, retryable error — never masquerade as a
    //                      0-record success.
    //   Ready|unknown   → fall through to the existing poll/fetch path below
    //                      unchanged (Ready resolves on the first GET; unknown
    //                      preserves today's not-found/pending behavior when
    //                      the fast probe itself is genuinely ambiguous — a
    //                      network/auth error on the probe call, NOT a clean
    //                      not-found response).
    const fast = await fastTaskStatus(apiKey, resumeTaskId);
    if (fast.status === "not_found") {
      throw new NovadaError({
        code: NovadaErrorCode.TASK_NOT_FOUND,
        message: `Task not found (task_id="${resumeTaskId}"). The scraper backend does not recognize this task_id.`,
        agent_instruction:
          `This task_id is not recognized by the scraper backend — it may be mistyped, from a different account/key, ` +
          `or already expired. Do NOT keep polling with this task_id; it will never resolve. Double-check you copied ` +
          `the EXACT task_id from the original novada_scrape response, or re-submit novada_scrape with ` +
          `platform/operation/params to start a fresh task (this creates a new billable task).`,
        retryable: false,
        detail: "task_not_found",
      });
    }
    // C-6 / C-12: from here the task_id is at least recognized (or the probe was
    // ambiguous) — record/refresh metadata so limit + age survive across resume
    // calls within this server process. Idempotent: a task already recorded (the
    // common case — this process did the original submit) keeps its ORIGINAL
    // limit/submittedAt untouched.
    const meta = recordTaskMeta(resumeTaskId, requestedLimit);
    if (fast.status === "pending" || fast.status === "running") {
      // F10: the fast probe's own state ("pending"/"running") is the upstream_status —
      // its transition is exactly what state_fingerprint lets the agent detect.
      return processingEnvelope(platform, displayOperation, resumeTaskId, fast.status, undefined, meta.submittedAt);
    }
    if (fast.status === "failed") {
      throw makeNovadaError(
        NovadaErrorCode.API_DOWN,
        `Scraper task failed (task_id="${resumeTaskId}"): ${sanitizeServerMsg(fast.msg || "the task did not complete successfully")}. ` +
        `This task_id cannot be resumed further — re-submit novada_scrape with fresh params (a new billable task), or try novada_extract as an alternative.`,
        "resume_task_failed",
      );
    }
    // "ready" or "unknown" → resume: go straight to polling with the caller-supplied task_id.
    submitOutcome = { kind: "task", taskId: resumeTaskId };
  } else {
    try {
      localeDefaulted = resolveLocaleDefault(platform, operation, (opParams ?? {}) as Record<string, unknown>) !== undefined;
      // scrape-transient-2026-10-21: absorb a single transient "serp capture
      // failed" / no-task_id / upstream-5xx submit failure ourselves instead of
      // surfacing it on the first hit — mirrors novada_search's FIX B
      // (withSingleSerpRetry, search.ts) for the identical upstream failure
      // shape on the SAME Scraper API /request endpoint. Shared via
      // withSingleTransientRetry (_core/submit-retry.ts) rather than a second,
      // parallel retry policy. Scoped to the submit call only (see that
      // module's doc comment): no task_id exists yet here, so nothing has
      // been created or billed — retrying is billing-safe.
      //
      // scrape-transient-2026-10-21 follow-up (MEDIUM): pass submitRetryBudget()
      // so the retry is wall-clock aware on hosted (can skip the retry once the
      // budget can't fit it) and so submitScrapeTask's own axios timeout for
      // THIS attempt is capped by what remains of that budget, never a flat
      // 60s — see submit-retry.ts's doc comment. `undefined` keeps the default
      // inter-attempt delay (SINGLE_TRANSIENT_RETRY_DELAY_MS) while still
      // supplying the budget as the 3rd positional argument.
      //
      // review2 MEDIUM #2: pass `callDeadline` (established once at the top of
      // this function) so the submit budget's `totalMs` is derived from the
      // SAME deadline the poll phase below will clamp its own ceiling
      // against — one shared wall-clock budget for the whole call, not two
      // independent HOSTED_SAFE_CEILING_MS allotments.
      submitOutcome = await withSingleTransientRetry(
        (timeoutMs) => submitScrapeTask(apiKey, platform, operation, opParams as Record<string, unknown>, timeoutMs),
        undefined,
        submitRetryBudget(callDeadline),
      );
      // C-6 / C-12: capture the ORIGINAL submit's limit + timestamp the moment the
      // task_id first becomes known, so a later resume can honor this limit (C-6)
      // and report an accurate age_s (C-12) instead of defaulting to the resume
      // call's own params.
      if (submitOutcome.kind === "task") {
        recordTaskMeta(submitOutcome.taskId, requestedLimit);
      }
    } catch (error) {
      if (error instanceof AxiosError) {
        if (!error.response) {
          // Round 3 item 1 (live-verified 2026-10-13): no HTTP response at all —
          // a client-side timeout or a bare network failure. This is the exact
          // "undefined" bug site: `status`/`body` above are both undefined here.
          // No task_id exists yet at submit-time (that's what this very call
          // would have produced), so resume guidance is "just retry".
          throw classifyScraperTimeoutOrNetworkError(error as AxiosError & { response?: undefined }, "submit", undefined);
        }
        // A real HTTP response WAS received (status is well-defined) — classify
        // it via classifyScraperHttpError (401/403 handling + the full 2026-10-26
        // nightly-canary fix rationale live in its doc comment above). No task_id
        // exists yet at submit-time, so there is nothing to resume. The submit
        // context lets an envelope body ({code,msg}) be read via the shared
        // table (0.9.53 lane S) — classified here, OUTSIDE the transient-retry
        // wrapper, so it never adds a second submit.
        throw classifyScraperHttpError(error, undefined, { scraperName: platform, scraperId: operation, params: opParams as Record<string, unknown> });
      }
      throw error;
    }
  }

  // Empty serp / no-results → GRACEFUL outcome (isError stays false) but NEVER a plain
  // "status: ok" (F9 — see emptyResultEnvelope). The upstream explicitly reported an
  // empty result set, which is the strongest no-data signal this pipeline can observe.
  if (submitOutcome.kind === "empty") {
    return emptyResultEnvelope(platform, displayOperation, "upstream_explicit_empty", submitOutcome.message);
  }

  // Step 2: Obtain result items — inline (skip poll) or by polling the task_id.
  let resultItems: DownloadResultItem[];
  if (submitOutcome.kind === "inline") {
    // NOV-697: results were already in the submit response — no poll round-trip.
    resultItems = submitOutcome.items;
  } else {
    // TOW2-257 Phase 1: use the short hosted first-try ceiling on hosted, the
    // unchanged 45s ceiling on local (syncPollCeilingMs()) — and capture the
    // actual value used so the pending-envelope's elapsed clause is honest.
    //
    // review2 MEDIUM #2: clamp that ceiling to whatever remains of the SAME
    // `callDeadline` established at the top of this function — if submit (+
    // its one retry) already consumed most of the shared budget, poll gets
    // only what's left, never its own fresh allotment on top. On local,
    // `callDeadline` is Infinity, so `remaining` is never the binding term and
    // this is a no-op — `ceilingMs === syncPollCeilingMs()` always, byte-
    // identical to before this fix.
    const remaining = Math.max(0, callDeadline - Date.now());
    const ceilingMs = Math.min(syncPollCeilingMs(), remaining);
    // Fix-round-2 (TOW2-382 HIGH#1): tell pollForResult whether THIS caller's
    // raw submit params asked for an HTML-inclusive response (json=2/3), so a
    // {filename,html} download body in that case is never misclassified as
    // the TOW2-382 bug. opParams here is the caller's raw params (pre
    // submitScrapeTask's internal json=1 auto-fill) — see isHtmlRequested().
    const htmlRequested = isHtmlRequested(opParams as Record<string, unknown> | undefined);
    let pollOutcome: PollOutcome;
    try {
      pollOutcome = await pollForResult(apiKey, submitOutcome.taskId, ceilingMs, htmlRequested);
    } catch (error) {
      if (error instanceof AxiosError) {
        // Round 3 item 1: unlike submit-time, a task_id DOES already exist here
        // (submitOutcome.kind === "task") — reaching the OVERALL ceilingMs is a
        // separate, non-throwing {kind:"pending"} outcome (handled below, never an
        // AxiosError); an AxiosError here means one individual poll GET request
        // itself timed out (30s) or failed at the network level.
        if (!error.response) {
          throw classifyScraperTimeoutOrNetworkError(
            error as AxiosError & { response?: undefined },
            "poll",
            submitOutcome.taskId,
          );
        }
        // A real HTTP response WAS received (status is well-defined) — classify
        // via classifyScraperHttpError, which appends resume-with-task_id
        // guidance (a task_id DOES already exist here — see its doc comment
        // above for the full 2026-10-26 nightly-canary fix rationale: this is
        // the exact line the canary's "Tool error: Failed to retrieve scraper
        // results: Request failed with status code 429" reproduced).
        throw classifyScraperHttpError(error, submitOutcome.taskId);
      }
      throw error;
    }

    // Still processing after the sync ceiling → CLEAN pending status (NOT isError).
    // A slow-but-valid task is not a failure; return an honest message with the task_id
    // so the caller can resume WITHOUT re-submitting (and without a new charge).
    if (pollOutcome.kind === "pending") {
      // C-12: metadata was already recorded (fresh submit above, or the resume
      // branch's recordTaskMeta) — its submittedAt drives the age_s escalation.
      // F10: the download endpoint's 27202 does not distinguish pending from running,
      // so upstream_status is the coarser "processing" on this path.
      return processingEnvelope(
        platform, displayOperation, pollOutcome.taskId, "processing", ceilingMs,
        TASK_META_STORE.get(pollOutcome.taskId)?.submittedAt,
      );
    }

    resultItems = pollOutcome.items;
  }

  // C-6: the effective slicing limit for THIS response. A fresh submit always uses its
  // own requestedLimit (no resumeTaskId, so the lookup below is skipped entirely — behavior
  // unchanged). A RESUME honors the metadata recorded when the task_id first became known
  // to this process — the ORIGINAL submit's limit, not this resume call's own (possibly
  // reverted-to-default) limit param.
  const effectiveLimit = resumeTaskId
    ? (TASK_META_STORE.get(resumeTaskId)?.limit ?? requestedLimit)
    : requestedLimit;

  // Step 3: Extract records — handle two response formats from the download endpoint:
  //   Format A (flat): array of direct record objects, e.g. [{title:"...", error:null, success:true}, ...]
  //   Format B (wrapped): [{spider_code:200, rest:{...}}, ...] or [{error:"msg", error_code:N}]
  const firstItem = resultItems[0];
  if (!firstItem) {
    // F9: a literally empty download body carries NO signal to distinguish no-data from
    // an upstream extraction failure — classify, never plain-ok (see emptyResultEnvelope).
    return emptyResultEnvelope(platform, displayOperation, "empty_download");
  }

  const firstAsRecord = firstItem as Record<string, unknown>;
  let rawRecords: Record<string, unknown>[];

  if ("spider_code" in firstAsRecord || "rest" in firstAsRecord) {
    // Format B: wrapped envelope
    const itemError = firstAsRecord.error;
    if (typeof itemError === "string" && itemError.length > 0) {
      const errCode = (firstAsRecord.error_code as number | undefined);
      // API_DOWN (transient): scraper reached the backend but the task failed —
      // retryable envelope for the customer + suppressed from Sentry alerts.
      throw makeNovadaError(
        NovadaErrorCode.API_DOWN,
        `Scraper task failed (${errCode ?? "unknown"}): ${itemError}. Retry once or try a different operation; if it persists, this operation is temporarily under maintenance on Novada's side — not your request.`,
        `error_code:${errCode ?? "unknown"}`,
      );
    }
    rawRecords = extractRecords((firstAsRecord as { rest: Record<string, unknown> }).rest);
  } else {
    // Format A: flat array — separate successful items from error items
    const errorItems = resultItems.filter(item => {
      const err = (item as Record<string, unknown>).error;
      return typeof err === "string" && err.length > 0;
    });
    rawRecords = resultItems
      .filter(item => {
        const err = (item as Record<string, unknown>).error;
        return typeof err !== "string" || err.length === 0;
      })
      .map(item => item as unknown as Record<string, unknown>);

    // INC-190: When ALL items have errors, surface the error details instead of
    // misleading "No records returned". The underlying error_code (e.g. 300 = parse failure)
    // is the real root cause the agent needs.
    if (rawRecords.length === 0 && errorItems.length > 0) {
      const firstErr = errorItems[0] as Record<string, unknown>;
      const errCode = firstErr.error_code ?? "unknown";
      const errMsg = firstErr.error ?? "Unknown scraper error";
      // INC-190: error_code 300 = the page was reached but extraction failed
      // (parser/blocked). That is transient upstream weather, not a permanent bug —
      // classify as API_DOWN so the customer gets a retryable envelope with a hint
      // AND the hosted dispatch catch records a breadcrumb instead of paging us.
      throw makeNovadaError(
        NovadaErrorCode.API_DOWN,
        `Scraper collected ${errorItems.length} result(s) but all failed. ` +
        `error_code: ${errCode} — ${sanitizeServerMsg(String(errMsg))}. ` +
        `Novada reached the target but couldn't extract data (parser error, empty page, or access blocked). ` +
        `Retry once; if it persists, this data source is temporarily under maintenance on Novada's side (not your request) — try novada_extract on the URL meanwhile.`,
        `error_code:${errCode}`,
      );
    }
  }
  // TOW2-237: reconcile price + availability BEFORE any format derives from the
  // records, so json / markdown / csv / excel / html / toon all surface the real
  // price and a trustworthy is_available. Pure projection of the API json — no-op
  // for platforms (e.g. Walmart) whose flat fields are already populated.
  rawRecords = rawRecords.map(r => recordWithSourceLink(normalizeProductRecord(r)));

  // search-goto-links-2026-11-04: Google SERP operations (novada_scrape_google
  // web_search, etc.) can return a `link` that is a relative Google click-tracking
  // path ("/goto?url=CAES...") instead of a real URL. Resolve through the SAME
  // shared normalizer novada_search / novada_research use (utils/google_redirect.ts).
  // Only the records this response will actually return (the first
  // effectiveLimit) are resolved: an unresolvable record is kept without a link
  // rather than dropped, so there is nothing to backfill from further down the
  // list, and resolving discarded records would only spend Google requests.
  // Zero network calls for every record whose link/url is already a plain
  // absolute URL — i.e. every OTHER platform's scrape output — so this call is
  // safe unconditionally.
  const gotoResolveDeadline = Math.min(Date.now() + 8_000, callDeadline);
  const { kept: gotoResolvedRecords, dropped: unresolvedGotoLinks } =
    await resolveGoogleLinksInPlace(rawRecords.slice(0, effectiveLimit), { deadlineMs: gotoResolveDeadline });
  rawRecords = gotoResolvedRecords;

  // 0.9.57 (12-14 Q NEW-2): the novada_search G3 rule for Google SERP rows — a
  // result row (it has a title) that carries a link/url field with no usable
  // value is kept and FLAGGED (url_unavailable + url_unavailable_reason
  // "no_link", the search.ts names), never shown with a bare `"link": ""`.
  // Google only (the named tool); records with no link field at all (AI Mode
  // answers, place details) and title-less stubs are left to the emptiness
  // gates below untouched.
  let noLinkRecords = 0;
  if (platform === "google.com") {
    const usable = (v: unknown): boolean => typeof v === "string" && v.length > 0;
    rawRecords = rawRecords.map((r) => {
      if (!("link" in r) && !("url" in r)) return r;
      if (usable(r.link) || usable(r.url) || r.url_unavailable === true || !usable(r.title)) return r;
      noLinkRecords++;
      return { ...r, url_unavailable: true, url_unavailable_reason: "no_link" };
    });
  }

  const redirectRecords = rawRecords.slice(0, effectiveLimit).filter(
    (r) => r.url_unavailable === true && typeof r.redirect_url === "string" && r.redirect_url !== "",
  ).length;

  const records = rawRecords.slice(0, effectiveLimit).map(r => flattenRecord(r)) as Record<string, unknown>[];

  // Identity oracle (TOW2-305): never surface a DIFFERENT YouTube video than requested as
  // success. Runs on the raw upstream records (which carry the real id/url). No-op for
  // everything except single-target YouTube video ops with a confidently-extracted id.
  assertYouTubeIdentity(platform, operation, opParams as Record<string, unknown> | undefined, rawRecords.slice(0, effectiveLimit));

  // Round 5 (independent A/B verifier, 2026-11-18): novada_scrape_instagram
  // (same P1-3 class as the already-tracked linkedin case) returned a
  // non-empty `records` ARRAY whose entries carried no usable field values —
  // `records.length === 0` never saw it, so this fell through to the normal
  // success formatter below ("0 useful records" read as "N records, success").
  // Generalizing the F9 gate: a record contributes nothing if every one of
  // its flattened field VALUES is null/undefined/empty-string — that is true
  // regardless of platform (a genuinely sparse-but-real record always has at
  // least one populated field; an upstream placeholder/schema-drift entry has
  // none). Count only records with real signal, not just array length.
  // flattenRecord() stringifies every value — a real null becomes the literal
  // string "null" (deliberately, so toon/csv/markdown can distinguish "price
  // unknown" from an empty string — see flattenRecord's ITEM 3 comment) and
  // undefined becomes "". Both must be excluded here too, or they count as
  // "usable" simply because they're non-empty strings.
  const hasUsableRecord = records.some((r) =>
    Object.values(r).some((v) => v !== "" && v !== "null")
  );
  if (!hasUsableRecord) {
    // F9: items came back but nothing extractable was inside — ambiguous between
    // no-data and schema-drift/extraction failure; classify, never plain-ok.
    return emptyResultEnvelope(platform, displayOperation, "no_records_extracted");
  }

  // B5 (2026-11-18 reliability program): hasUsableRecord above only catches a
  // record that is COMPLETELY blank. It misses a narrower, equally real
  // upstream shape — a private/restricted-profile stub that echoes back the
  // REQUEST's own identifier param(s) (id/url/username/asin/...) with every
  // CONTENT field null, e.g. [{id:"x", username:"x", bio:null, posts:null,
  // followers:null}]. That record "has a usable value" by the check above
  // (id/username are non-empty strings) even though nothing was actually
  // extracted. Discriminator: a value only counts as real signal if it is
  // NOT simply an echo of one of the request's OWN param values. Reuses the
  // SAME EmptyResultSignal union + emptyResultEnvelope() renderer as every
  // other empty-result case above — one more table row, not a new mechanism.
  //
  // Review round 2 (MEDIUM): comparing against EVERY raw param value (not
  // just identifier-shaped ones) risked a false positive — a genuinely sparse
  // but REAL record field that merely happens to numerically/textually
  // coincide with an unrelated param (e.g. a record's `likes: 10` matching the
  // caller's `num: 10`, or a 2-letter `language` field matching a `country`
  // param) would get swallowed by the exclusion set and wrongly read as an
  // echoed identifier. Narrowed to params whose KEY is identifier-shaped —
  // the SAME small, closed set of key patterns (id/url/username/asin/
  // query-like) every platform-scraper op actually uses for its identifying
  // param, not a per-platform list (one table, not N rows).
  const requestIdentifierValues = identifierParamValues(opParams as Record<string, unknown> | undefined);
  const hasRealSignal = records.some((r) =>
    Object.values(r).some((v) => v !== "" && v !== "null" && !requestIdentifierValues.has(String(v)))
  );
  if (!hasRealSignal) {
    return emptyResultEnvelope(platform, displayOperation, "all_fields_empty");
  }

  const title = `${platform} — ${displayOperation}`;

  // For json we want clean structured records (not the flattened dot-path display version).
  // rawRecords are already sliced by effectiveLimit above via `rawRecords.slice(0, effectiveLimit)`.
  // `records` is the flattenRecord'd version used for markdown/toon tabular display.
  // search-goto-links-2026-11-04 item (i): strip base64 blobs (favicon/image data URIs)
  // recursively — json has no "column" to drop, so this is a per-value replacement,
  // not curateTabularRecords's column-drop (which stays on the ORIGINAL `records` below
  // so its csv/excel/html behavior is unchanged).
  const cleanRecords = rawRecords.slice(0, effectiveLimit).map((r) => stripBase64Blobs(r));
  // For the human tabular formats (csv/excel/html): drop base64-blob columns
  // (favicon/image data URIs — useless in a spreadsheet + fragile in CSV) and
  // lead with curated key columns (title/price/rating/url/…). Display-only.
  const tabularRecords = curateTabularRecords(records);
  // search-goto-links-2026-11-04 item (i): same stripping for markdown/toon, which
  // render `records` directly (not through curateTabularRecords's column-drop).
  // Derived SEPARATELY from `records` so `tabularRecords` above still curates from
  // the unstripped original — stripping first would turn every blob into a short
  // marker string that no longer matches isBase64Blob, silently defeating
  // curateTabularRecords's own column-drop for csv/excel/html.
  const displayRecords = records.map((r) => stripBase64Blobs(r));

  // TOW2-372 change 2: one shared disclosure line, threaded into every
  // populated-record format branch below — never rendered unless the locale
  // default actually applied on THIS call (see `localeDefaulted` above).
  const localeDefaultHint = localeDefaulted
    ? `- No country/gl specified — defaulted to country="us" (this operation returns an empty SERP without a region hint).`
    : null;

  // search-goto-links-2026-11-04: threaded into every populated-record format
  // branch alongside localeDefaultHint — never rendered unless at least one
  // result was actually dropped for an unresolvable Google redirect link.
  // 0.9.57: the no-link rows flagged above get their own line in the same slot.
  const gotoUnresolvedHint = [
    unresolvedGotoLinks > 0
      ? `- ${unresolvedGotoLinks} result(s) kept without a link: their Google redirect link could not be resolved to a real URL (title/snippet still included).`
      : null,
    noLinkRecords > 0
      ? `- ${noLinkRecords} result(s) have no link: upstream returned none for them (url_unavailable_reason: no_link; title/snippet still included).`
      : null,
    // 0.9.57 follow-up: the followable Google redirect of an unresolved row.
    redirectRecords > 0
      ? `- ${redirectRecords} result(s) without url have redirect_url: a Google redirect that reaches the page when followed (e.g. novada_extract redirect_url); it is not the destination address.` +
        (format === undefined || format === "markdown" ? ` Table cells are cut at 80 characters — format='json' carries the full redirect_url.` : "")
      : null,
  ].filter((line): line is string => line !== null).join("\n") || null;

  let output: string;
  switch (format) {
    case "json":
      // Clean JSON: surface key fields prominently. rawRecords are the upstream objects;
      // they may still have deep nesting, but agents can navigate them. We emit them as-is
      // (not flattenRecord'd), keeping structure and avoiding the 70-column flat-object problem.
      // G-2: NOT wrapUntrusted-wrapped in json/csv/html/toon — these formats are a
      // documented MACHINE-CONSUMPTION contract (M1: "return a bare, PARSEABLE JSON
      // envelope"; csv/html/toon are explicitly advertised as "paste into Excel" /
      // "standalone <table>" / spreadsheet-ready). Confirmed by running the existing
      // suite: wrapping broke JSON.parse(jsonMatch) in scrape.test.ts/scrape-item3-
      // item5.test.ts/scrape-price-normalize.test.ts/scrape-resume-audit-*.test.ts,
      // and broke the CSV/HTML header-column assertions. Corrupting a structured,
      // machine-parsed contract is a worse regression than the injection-prose risk
      // it would close (a naive text-in/text-out agent's PRIMARY read surface for
      // scrape output is the markdown table, which IS wrapped below). Only the
      // markdown (human/LLM-read) branch is wrapped.
      output = [
        `## Scrape Results`,
        `platform: ${platform} | operation: ${displayOperation} | records: ${cleanRecords.length} | source: live`,
        ``,
        "```json",
        JSON.stringify(cleanRecords, null, 2),
        "```",
        ``,
        `---`,
        `## Agent Hints`,
        localeDefaultHint,
        gotoUnresolvedHint,
        `- Increase limit (max 100) to retrieve more records.`,
        `- For human-readable output: use format='markdown'. For spreadsheets: format='csv' or format='excel'.`,
        `- Read novada://scraper-platforms resource to discover other operations on this platform.`,
      ].filter((line): line is string => line !== null).join("\n");
      break;

    case "csv": {
      // Inline CSV — header row + one row per record. Curated columns (base64 blobs
      // dropped, key fields first). formatAsCsv RFC-4180 quotes any cell with a
      // comma/quote/newline, so it round-trips in any spreadsheet or CSV parser.
      // G-2: NOT wrapped — spreadsheet-consumption contract, see the json case's comment.
      const csvText = formatAsCsv(tabularRecords);
      output = [
        `## Scrape Results`,
        `platform: ${platform} | operation: ${displayOperation} | records: ${tabularRecords.length} | source: live | format: csv`,
        ``,
        "```csv",
        csvText,
        "```",
        ``,
        `---`,
        `## Agent Hints`,
        localeDefaultHint,
        gotoUnresolvedHint,
        `- Copy the CSV block above and paste into Excel, Google Sheets, or any spreadsheet app.`,
        `- Increase limit (max 100) to retrieve more records.`,
        `- Use format='excel' to get a real .xlsx file instead.`,
      ].filter((line): line is string => line !== null).join("\n");
      break;
    }

    case "excel":
    case "xlsx": {
      // Real .xlsx via exceljs — inline base64 so no disk writes (serverless-safe).
      // Curated columns (base64 blobs dropped, key fields first) so the spreadsheet
      // opens with clean, meaningful columns instead of favicon/image data URIs.
      // G-2: NOT wrapUntrusted-wrapped — this is a base64-encoded binary .xlsx blob,
      // not text an LLM reads/follows as instructions (a wrapper would just add noise
      // around opaque base64).
      const xlsxBuf = await formatAsXlsx(tabularRecords, operation.slice(0, 31));
      const b64 = xlsxBuf.toString("base64");
      output = [
        `## Scrape Results`,
        `platform: ${platform} | operation: ${displayOperation} | records: ${tabularRecords.length} | source: live | format: excel`,
        ``,
        `**Excel file (base64-encoded .xlsx)** — ${tabularRecords.length} rows, ${Object.keys(tabularRecords[0] ?? {}).length} columns`,
        `Decode and save as \`${operation}.xlsx\` to open in Excel or Google Sheets.`,
        ``,
        "```",
        b64,
        "```",
        ``,
        `---`,
        `## Agent Hints`,
        localeDefaultHint,
        gotoUnresolvedHint,
        `- Base64 → xlsx: \`echo "<base64>" | base64 -d > data.xlsx\` or use any online base64-to-file converter.`,
        `- Increase limit (max 100) to retrieve more records.`,
        `- Use format='csv' for a smaller inline text alternative.`,
      ].filter((line): line is string => line !== null).join("\n");
      break;
    }

    case "html": {
      // Inline HTML <table> — header <th> row + one <tr> per record. Curated columns
      // (base64 blobs dropped, key fields first). Ready to drop into a page or open in a browser.
      // G-2: NOT wrapped — "standalone <table> document" contract, see the json case's comment.
      const htmlTable = formatAsHtml(tabularRecords, title);
      output = [
        `## Scrape Results`,
        `platform: ${platform} | operation: ${displayOperation} | records: ${tabularRecords.length} | source: live | format: html`,
        ``,
        htmlTable,
        ``,
        `---`,
        `## Agent Hints`,
        localeDefaultHint,
        gotoUnresolvedHint,
        `- The HTML above is a standalone <table> document — save it as .html and open in a browser, or embed the <table> element in a page.`,
        `- Increase limit (max 100) to retrieve more records.`,
        `- Use format='csv' or format='excel' for spreadsheet-ready output, format='json' for code.`,
      ].filter((line): line is string => line !== null).join("\n");
      break;
    }

    case "toon": {
      // TOON: headers declared once, then pipe-separated rows — 40-65% token savings vs JSON/markdown
      // Union all keys across records to avoid dropping columns from heterogeneous rows
      const headerSet = new Set<string>();
      for (const r of displayRecords) Object.keys(r).forEach(k => headerSet.add(k));
      const headers = Array.from(headerSet);
      const toonRows = [
        `HEADERS: ${headers.join(" | ")}`,
        ...displayRecords.map(r => headers.map(h => String(r[h] ?? "")).join(" | ")),
      ];
      // G-2: NOT wrapped — token-optimized machine format, see the json case's comment.
      output = [
        `## Scrape Results`,
        `platform: ${platform} | operation: ${displayOperation} | records: ${records.length} | source: live | format: toon`,
        ``,
        toonRows.join("\n"),
        ``,
        `---`,
        `## Agent Hints`,
        localeDefaultHint,
        gotoUnresolvedHint,
        `- TOON format: first line starts with "HEADERS:" listing columns, subsequent lines are pipe-separated values.`,
        `- Use format='json' for downstream code processing, format='markdown' for human-readable output.`,
        `- Increase limit (max 100) to retrieve more records.`,
        ``,
        `## Agent Memory`,
        `remember: ${platform}/${operation} — ${records.length} records retrieved`,
      ].filter((line): line is string => line !== null).join("\n");
      break;
    }

    case "markdown":
    default:
      output = [
        `## Scrape Results`,
        `platform: ${platform} | operation: ${displayOperation} | records: ${records.length} | source: live${records.length >= effectiveLimit ? ` (limit:${effectiveLimit})` : ""}`,
        ``,
        `---`,
        ``,
        wrapUntrusted(formatAsMarkdown(displayRecords), `${platform}/${operation}`),
        ``,
        `---`,
        `## Agent Hints`,
        localeDefaultHint,
        gotoUnresolvedHint,
        `- Use format='json' or format='csv' for downstream processing. Use format='excel' for a .xlsx spreadsheet.`,
        `- Increase limit (max 100) to retrieve more records.`,
        `- For structured scraping of other platforms, change platform and operation.`,
        `- Discover all 16 supported platforms and their operations: read novada://scraper-platforms resource.`,
        ``,
        `## Chainable Output`,
        `source_url: ${platform}/${operation}`,
        `agent_instruction: Scrape complete. To read a related URL use novada_extract. To crawl multiple pages use novada_crawl. To search for related content use novada_search.`,
        ``,
        `## Agent Memory`,
        `remember: ${platform}/${operation} — ${records.length} records retrieved`,
      ].filter((line): line is string => line !== null).join("\n");
      break;
  }

  // Wire output save — best-effort, never breaks the tool
  try {
    const domain = platform || "scrape";
    const outputResult = await saveOutput({
      tool: "scrape",
      hint: domain,
      format: format === "json" ? "json" : "csv",
      data: rawRecords.slice(0, effectiveLimit),
      project: (params as ScrapeParams).project,
    });
    output += `\n\n## Output Saved\n${outputResult.summary}`;
  } catch { /* file save is best-effort */ }

  if (brokenWarning) {
    output = brokenWarning + "\n\n" + output;
  }
  return output;
  } catch (err: unknown) {
    // ITEM 5 — split upstream 11006 into two distinct error markers:
    //   • catalogEntry !== undefined → operation IS in the active catalog;
    //     11006 means the Scraper API product is not activated on this account.
    //     detail: "not_activated"  message: directs to dashboard.novada.com
    //   • catalogEntry === undefined → operation NOT in the active catalog;
    //     11006 means an unknown/unsupported operation or inactive platform.
    //     detail: "unknown_operation"  message: names valid ops when available
    // NOTE: no custom agent_instruction added here (house rule — reserved for
    // the 5 universal API-key errors). Structured message + detail is enough.
    // H5 / H-7: Re-throw as NovadaError so index.ts sets isError: true.
    // 2026-11-26: a sceneError (scrape-local 11007) already states its own cause
    // and action — the 11006 split below would replace it with "not_activated …
    // then retry", so it skips the split and falls through unchanged (like 11008).
    if (
      err instanceof NovadaError &&
      err.code === NovadaErrorCode.PRODUCT_UNAVAILABLE &&
      err.detail !== SCENE_ERROR_DETAIL
    ) {
      // Round 2 (review F2): the rewrite keeps the upstream code — appended to
      // the message and carried as businessCode — so "the code is always
      // surfaced" holds through it too (400/504 + 11006, 402 + an unknown code…).
      const upstreamCode = err.businessCode;
      const codeNote = upstreamCode !== undefined ? ` (upstream code ${upstreamCode})` : "";
      if (catalogEntry !== undefined) {
        // Op IS in the catalog — the account just hasn't activated the product.
        throw makeNovadaError(
          NovadaErrorCode.PRODUCT_UNAVAILABLE,
          `not_activated: Scraper operation '${operation}' on '${platform}' is in the active catalog ` +
          `but the Scraper API product is not activated on this account. ` +
          `Activate at https://dashboard.novada.com/overview/products/ then retry.${codeNote}`,
          "not_activated",
          upstreamCode,
        );
      } else {
        // Op NOT in catalog (inactive platform / roadmap shell).
        // Give the agent the nearest valid operations so it can self-correct.
        const platformOps = Object.prototype.hasOwnProperty.call(PLATFORM_OPERATIONS, platform)
          ? Object.keys(PLATFORM_OPERATIONS[platform]).join(", ")
          : "";
        const hint = platformOps
          ? `Valid operations for ${platform}: ${platformOps}`
          : `Platform '${platform}' is not in the 16 active catalog platforms. Read novada://scraper-platforms for supported platforms.`;
        throw makeNovadaError(
          NovadaErrorCode.INVALID_PARAMS,
          `unknown_operation: '${operation}' for platform '${platform}' is not a recognized scraper operation. ${hint}${codeNote}`,
          "unknown_operation",
          upstreamCode,
        );
      }
    }

    // H-7: Re-throw 11008 as NovadaError so index.ts sets isError: true
    if (err instanceof NovadaError && err.code === NovadaErrorCode.INVALID_PARAMS && err.detail === "code 11008") {
      throw err;
    }

    // All other errors (network, timeout, poll failure, missing task_id): re-throw
    // index.ts will handle them via classifyError and return isError: true.
    // FIX-1: If this op is known backend_broken, prepend the broken-op notice to
    // the error so the caller sees it regardless of which failure path fires
    // (timeout, API_DOWN, code=10000 all-errors branch, etc.).
    if (brokenWarning) {
      if (err instanceof NovadaError) {
        throw new NovadaError({
          code: err.code,
          message: `${brokenWarning}\n\nOriginal error: ${err.message}`,
          agent_instruction: `${brokenWarning}\n\n${err.agent_instruction}`,
          retryable: err.retryable,
          detail: err.detail,
          businessCode: err.businessCode,
        });
      }
      if (err instanceof Error) {
        const wrapped = new Error(`${brokenWarning}\n\nOriginal error: ${err.message}`);
        wrapped.stack = err.stack;
        throw wrapped;
      }
    }
    throw err;
  }
}
