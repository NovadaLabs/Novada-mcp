// ─── Surface-aware description rendering ────────────────────────────────────
// Round 4 (S1-connector, F1 — CLASS fix, independent judge 2026-10-13).
//
// Problem: a tool description can legitimately reference a SIBLING tool (e.g.
// novada_crawl's "for a whole site, use novada_site_copy instead") that exists
// on npm-package's local/stdio surface but is NOT on the hosted
// (mcp.novada.com) surface — HOSTED_HIDDEN tools like novada_site_copy are
// never ported there (writes to a read-only serverless FS). A hosted customer
// reading that description sees a recommendation for a tool they can never
// call — Directory review correctly flags this as an inaccurate description.
//
// Fix (ONE choke point, not per-tool hand edits): author sibling-only spans in
// the SOURCE description text as `{{sibling:toolName}}...{{/sibling}}`. This
// module's ONE render function is the only place that markup is interpreted,
// called at exactly two sites — npm-package's own TOOLS export (core.ts,
// rendered against REGISTERED_TOOL_NAMES — npm hides nothing, so every span
// resolves present, output is byte-identical to the un-rendered text) and
// hosted's ListTools assembly (mcp.ts, rendered against ITS OWN hosted-visible
// name set — spans referencing a hosted-hidden tool are stripped). Adding a
// 2nd/3rd sibling-only mention anywhere in the future needs ZERO new render
// logic, only the same markup convention at the new call site.
//
// Scope note: per Round 4's explicit (strict) decision, this mechanism is for
// SIBLING-TOOL mentions only (a real, structurally-defined tool that may or may
// not be visible on a given surface). It is NOT used for backward-compat ALIAS
// names (novada_wallet_balance, novada_unblock, etc.) — those must never
// appear in a model-facing description on EITHER surface at all (removed at
// the source instead; see novada_account's description + its own comment).

import { NovadaError, NovadaErrorCode } from "./errors.js";
import {
  TOOL_AVAILABILITY_FLAGS,
  AVAILABILITY_FLAG_STALE_AFTER_DAYS,
  AVAILABILITY_FLAG_MIN_FAILURES_OF_5,
  type ToolAvailabilityFlag,
} from "../data/scraper_catalog.js";

const SIBLING_SPAN_RE = /\{\{sibling:(novada_[a-z_]+)\}\}([\s\S]*?)\{\{\/sibling\}\}/g;

// ─── Runtime-only text (2026-11-12, OpenAI plugin review round 2) ───────────
// Some description text is true on only ONE runtime: "every extraction is
// written to ~/Downloads/..." and "Self-host: set NOVADA_PROXY_USER/PASS" hold
// for the local npm server, but the hosted endpoint never writes to disk and
// has no env to configure. Shown on hosted, that text is inaccurate — and the
// OpenAI review read the auto-save line as a user-visible side effect on a
// readOnlyHint tool. Same choke point as sibling spans: author such text as
// `{{local}}...{{/local}}` (or `{{hosted}}...{{/hosted}}`); the span keeps its
// inner text on the matching runtime and is removed on the other.
export type ServingRuntime = "local" | "hosted";
const RUNTIME_SPAN_RE = /\{\{(local|hosted)\}\}([\s\S]*?)\{\{\/\1\}\}/g;

/**
 * Input-schema properties that do nothing on the hosted runtime, so hosted does
 * not advertise them. One row per parameter; `tools: "*"` = every tool that has
 * it. The schemas still ACCEPT these keys (a client sending one is not
 * rejected) — they are only left out of the listed inputSchema.
 */
export const HOSTED_INERT_PARAMS: ReadonlyArray<{ param: string; tools: "*" | readonly string[]; reason: string }> = [
  // project is also part of novada_search's cache key; that changes caching only, never the returned content.
  { param: "project", tools: "*", reason: "groups saved output files into a subfolder; hosted never writes output files" },
  { param: "verify", tools: ["novada_proxy"], reason: "the live IP-echo check runs on local/stdio only; hosted skips it" },
];

function isHostedInert(toolName: string, param: string): boolean {
  return HOSTED_INERT_PARAMS.some((r) => r.param === param && (r.tools === "*" || r.tools.includes(toolName)));
}

/**
 * Render a tool's inputSchema for `runtime`: runtime/sibling spans in every
 * property description are resolved exactly like the tool description, and on
 * hosted the HOSTED_INERT_PARAMS rows are removed (from `properties` and
 * `required`). Never mutates the input.
 */
export function renderInputSchemaForSurface(
  toolName: string,
  inputSchema: Record<string, unknown>,
  availableToolNames: ReadonlySet<string>,
  runtime: ServingRuntime,
): Record<string, unknown> {
  const props = inputSchema.properties as Record<string, Record<string, unknown>> | undefined;
  if (!props) return inputSchema;
  const outProps: Record<string, Record<string, unknown>> = {};
  for (const [name, prop] of Object.entries(props)) {
    if (runtime === "hosted" && isHostedInert(toolName, name)) continue;
    outProps[name] = typeof prop.description === "string"
      ? { ...prop, description: renderDescriptionForSurface(prop.description, availableToolNames, runtime) }
      : prop;
  }
  const out: Record<string, unknown> = { ...inputSchema, properties: outProps };
  if (Array.isArray(inputSchema.required)) {
    out.required = (inputSchema.required as string[]).filter((n) => n in outProps);
  }
  return out;
}

/**
 * Render `description`'s `{{sibling:toolName}}...{{/sibling}}` spans against
 * `availableToolNames` — the exact, real tool-name set the SERVING surface
 * actually lists. A span whose tool IS available keeps its inner text as-is
 * (indistinguishable from never having been marked up); a span whose tool is
 * NOT available is removed entirely (not replaced with a placeholder — the
 * surrounding sentence must still read as a complete, accurate claim without
 * it). `{{local}}`/`{{hosted}}` spans are kept only on the matching `runtime`.
 * Cosmetic whitespace/punctuation cleanup follows so a fully-stripped
 * sentence or bullet doesn't leave a dangling double-space, empty
 * parenthetical, or stray leading comma behind.
 */
export function renderDescriptionForSurface(
  description: string,
  availableToolNames: ReadonlySet<string>,
  runtime: ServingRuntime,
): string {
  let out = description
    .replace(SIBLING_SPAN_RE, (_full, toolName: string, inner: string) =>
      availableToolNames.has(toolName) ? inner : "",
    )
    .replace(RUNTIME_SPAN_RE, (_full, spanRuntime: string, inner: string) =>
      spanRuntime === runtime ? inner : "",
    );
  // Cosmetic-only cleanup of artifacts a fully-removed span can leave behind.
  // Order matters: collapse empty parens/doubled-separator pairs BEFORE the
  // generic whitespace collapse, so e.g. "(novada_site_copy)" -> "()" -> ""
  // fully disappears rather than leaving stray "()" or "( , )" behind.
  out = out
    .replace(/\(\s*\)/g, "")
    .replace(/,\s*\)/g, ")")
    .replace(/\(\s*,/g, "(")
    .replace(/ {2,}/g, " ")
    .replace(/[ \t]+([.,);])/g, "$1")
    .replace(/[ \t]+\n/g, "\n");
  return out;
}

/** Every `novada_[a-z_]+`-shaped token appearing in `text` (duplicates included,
 *  order preserved) — used by tests to prove the surface-rendered output never
 *  names a tool absent from that surface's own list. */
export function extractToolNameTokens(text: string): string[] {
  return [...text.matchAll(/\bnovada_[a-z_]+\b/g)].map((m) => m[0]);
}

// ─── Tool availability flags (D4, 2026-12-21) ───────────────────────────────
// Renders data/scraper_catalog.ts's TOOL_AVAILABILITY_FLAGS — the listed-but-
// flagged state. Same choke points as the sibling/runtime spans above: core.ts's
// buildToolsForSurface (description, both runtimes) and core.ts's dispatch
// (failure agent_instruction, both runtimes). Registration and listing are
// never touched here: a flagged tool keeps its name, schema and handler.

export type AvailabilityFlagState = "active" | "stale" | "future" | "invalid";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

/** UTC calendar date (YYYY-MM-DD) of `now`. */
export function utcDateString(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** Whole UTC day number of a strict YYYY-MM-DD date; null when malformed or not a real date (e.g. 2026-02-30). */
function utcDayNumber(date: string): number | null {
  if (!ISO_DATE_RE.test(date)) return null;
  const ms = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== date) return null;
  return ms / DAY_MS;
}

/**
 * How a flag row reads on `today` (YYYY-MM-DD, UTC):
 *   stale   — older than AVAILABILITY_FLAG_STALE_AFTER_DAYS: still shown, worded "not re-checked since";
 *   active  — dated today or up to that many days ago: shown as "temporarily unavailable";
 *   future  — dated after today: a data error, never shown;
 *   invalid — `since` or `today` is not a real YYYY-MM-DD date: never shown.
 */
export function availabilityFlagState(flag: Pick<ToolAvailabilityFlag, "since">, today: string): AvailabilityFlagState {
  const since = utcDayNumber(flag.since);
  const now = utcDayNumber(today);
  if (since === null || now === null) return "invalid";
  const ageDays = now - since;
  // Highest threshold first.
  return ageDays > AVAILABILITY_FLAG_STALE_AFTER_DAYS
    ? "stale"
    : ageDays >= 0
      ? "active"
      : "future";
}

/** The row for `toolName` when it is shown on `today` (active or stale); undefined otherwise. */
function shownAvailabilityFlag(
  toolName: string,
  today: string,
  flags: readonly ToolAvailabilityFlag[],
): { flag: ToolAvailabilityFlag; state: "active" | "stale" } | undefined {
  const flag = flags.find((f) => f.tool === toolName);
  if (!flag) return undefined;
  const state = availabilityFlagState(flag, today);
  return state === "active" || state === "stale" ? { flag, state } : undefined;
}

/**
 * 0.9.59 (I1): a present-tense "verified working" claim, e.g. the dedicated scrapers'
 * "**Ops:** N verified-working ... operations". A shown flag says the opposite, so the
 * claim is dropped from that tool's description ("N ... operations"); unflagged tools keep it.
 */
const VERIFIED_WORKING_CLAIM_RE = /\s?\bverified[- ]working\b/gi;

/** 0.9.59 I13: the API_DOWN instruction's retry line (errors.ts INSTRUCTIONS), dropped under an active flag. */
const RETRY_ONCE_LINE_RE = /^Action: Retry ONCE\.[^\n]*\n?/m;

function fallbackPhrase(flag: ToolAvailabilityFlag): string {
  return flag.fallback_hint ? `${flag.fallback_tool} ${flag.fallback_hint}` : flag.fallback_tool;
}

/**
 * Prefix `description` with the tool's availability notice, when it has a shown
 * flag. The fallback mention is a `{{sibling:<fallback>}}` span, so
 * renderDescriptionForSurface (always applied after this) drops it on any
 * surface that does not list the fallback tool. Unflagged tools: unchanged.
 */
export function renderAvailabilityNotice(
  toolName: string,
  description: string,
  today: string,
  flags: readonly ToolAvailabilityFlag[] = TOOL_AVAILABILITY_FLAGS,
): string {
  const shown = shownAvailabilityFlag(toolName, today, flags);
  if (!shown) return description;
  const { flag, state } = shown;
  const head = state === "active"
    ? `⚠️ Temporarily unavailable since ${flag.since}: ${flag.reason}.`
    : `⚠️ Flagged temporarily unavailable on ${flag.since}: ${flag.reason}. Not re-checked since, so it may work again.`;
  const alt = `{{sibling:${flag.fallback_tool}}} Working alternative: ${fallbackPhrase(flag)}.{{/sibling}}`;
  return `${head}${alt}\n\n${description.replace(VERIFIED_WORKING_CLAIM_RE, "")}`;
}

/**
 * 0.9.59 I12 (RV-review R2-2): the status cell a catalog listing (novada_discover)
 * shows for a tool with a shown flag: "⚠️ flagged since D" while active,
 * "⚠️ flagged on D, not re-checked" once stale. Undefined when the tool has no
 * shown flag (unflagged, future-dated or unparseable row): the caller keeps its own cell.
 */
export function availabilityStatusLabel(
  toolName: string,
  today: string,
  flags: readonly ToolAvailabilityFlag[] = TOOL_AVAILABILITY_FLAGS,
): string | undefined {
  const shown = shownAvailabilityFlag(toolName, today, flags);
  if (!shown) return undefined;
  return shown.state === "active"
    ? `⚠️ flagged since ${shown.flag.since}`
    : `⚠️ flagged on ${shown.flag.since}, not re-checked`;
}

/**
 * 0.9.59 I12: the same "verified working" claim removal as renderAvailabilityNotice (I1),
 * for surfaces that show a description without the notice. Unflagged tools: unchanged.
 */
export function stripVerifiedWorkingClaim(
  toolName: string,
  description: string,
  today: string,
  flags: readonly ToolAvailabilityFlag[] = TOOL_AVAILABILITY_FLAGS,
): string {
  return shownAvailabilityFlag(toolName, today, flags)
    ? description.replace(VERIFIED_WORKING_CLAIM_RE, "")
    : description;
}

/**
 * The sentence appended to a flagged tool's failure agent_instruction, or
 * undefined when the tool has no shown flag. Names the fallback only when it is
 * visible on the calling surface (`visibleTools` undefined = every tool visible,
 * as on local stdio).
 */
export function availabilityFallbackInstruction(
  toolName: string,
  today: string,
  visibleTools?: ReadonlySet<string>,
  flags: readonly ToolAvailabilityFlag[] = TOOL_AVAILABILITY_FLAGS,
): string | undefined {
  const shown = shownAvailabilityFlag(toolName, today, flags);
  if (!shown) return undefined;
  const { flag, state } = shown;
  const fallbackVisible = !visibleTools || visibleTools.has(flag.fallback_tool);
  const use = fallbackVisible ? ` use ${fallbackPhrase(flag)} for comparable data` : "";
  return state === "active"
    ? `${toolName} is flagged temporarily unavailable since ${flag.since}: ${flag.reason}. Do not keep retrying it${use ? ";" + use : ""}.`
    : `${toolName} was flagged temporarily unavailable on ${flag.since}: ${flag.reason}. It has not been re-checked since. If it keeps failing,${use || " stop retrying it"}.`;
}

/**
 * Failure path of a flagged tool: returns a copy of `error` whose
 * agent_instruction ends with availabilityFallbackInstruction's sentence.
 * Returned unchanged: non-NovadaError errors (ZodError and plain errors keep
 * their own formatting at the stdio/hosted choke points), INVALID_PARAMS (the
 * caller's input is wrong — switching tools would not help), and every
 * unflagged tool.
 */
export function withAvailabilityFallback(
  toolName: string,
  error: unknown,
  opts: { today?: string; visibleTools?: ReadonlySet<string>; flags?: readonly ToolAvailabilityFlag[] } = {},
): unknown {
  if (!(error instanceof NovadaError)) return error;
  if (error.code === NovadaErrorCode.INVALID_PARAMS) return error;
  const today = opts.today ?? utcDateString();
  const extra = availabilityFallbackInstruction(toolName, today, opts.visibleTools, opts.flags);
  if (!extra) return error;
  // 0.9.59 I13 (RV-review R2-3): while the row is active the appended sentence says
  // "Do not keep retrying it", so the API_DOWN "Action: Retry ONCE. …" line would be a
  // second, contradicting instruction — drop that one line. A stale row ("may work
  // again") keeps it.
  const active = shownAvailabilityFlag(toolName, today, opts.flags ?? TOOL_AVAILABILITY_FLAGS)?.state === "active";
  const base = active ? error.agent_instruction.replace(RETRY_ONCE_LINE_RE, "") : error.agent_instruction;
  const wrapped = new NovadaError({
    code: error.code,
    message: error.message,
    agent_instruction: `${base} ${extra}`,
    retryable: error.retryable,
    detail: error.detail,
    businessCode: error.businessCode,
  });
  wrapped.stack = error.stack;
  return wrapped;
}

/**
 * Data checks for the flag table (used by tests): every row names a registered
 * tool once, carries a real, non-future date, a reason and a failure count at
 * or above the 4-of-5 threshold, and points at a registered fallback that is
 * neither itself nor flagged.
 */
export function validateAvailabilityFlags(
  flags: readonly ToolAvailabilityFlag[],
  registeredToolNames: ReadonlySet<string>,
  today: string,
): string[] {
  const problems: string[] = [];
  const flagged = new Set<string>();
  for (const f of flags) {
    if (!registeredToolNames.has(f.tool)) problems.push(`${f.tool}: not a registered tool`);
    if (flagged.has(f.tool)) problems.push(`${f.tool}: more than one row`);
    flagged.add(f.tool);
    const state = availabilityFlagState(f, today);
    if (state === "invalid") problems.push(`${f.tool}: since "${f.since}" is not a real YYYY-MM-DD date`);
    if (state === "future") problems.push(`${f.tool}: since ${f.since} is after today ${today}`);
    if (!f.reason.trim()) problems.push(`${f.tool}: empty reason`);
    if (!Number.isInteger(f.failures_of_5) || f.failures_of_5 > 5 || f.failures_of_5 < AVAILABILITY_FLAG_MIN_FAILURES_OF_5) {
      problems.push(`${f.tool}: failures_of_5=${f.failures_of_5} is below the ${AVAILABILITY_FLAG_MIN_FAILURES_OF_5}-of-5 threshold (or not 0-5)`);
    }
    if (!registeredToolNames.has(f.fallback_tool)) problems.push(`${f.tool}: fallback ${f.fallback_tool} is not a registered tool`);
    if (f.fallback_tool === f.tool) problems.push(`${f.tool}: fallback is the tool itself`);
  }
  for (const f of flags) {
    if (flagged.has(f.fallback_tool)) problems.push(`${f.tool}: fallback ${f.fallback_tool} is itself flagged`);
  }
  return problems;
}
