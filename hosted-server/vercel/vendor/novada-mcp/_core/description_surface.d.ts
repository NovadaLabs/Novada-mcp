import { type ToolAvailabilityFlag } from "../data/scraper_catalog.js";
export type ServingRuntime = "local" | "hosted";
/**
 * Input-schema properties that do nothing on the hosted runtime, so hosted does
 * not advertise them. One row per parameter; `tools: "*"` = every tool that has
 * it. The schemas still ACCEPT these keys (a client sending one is not
 * rejected) — they are only left out of the listed inputSchema.
 */
export declare const HOSTED_INERT_PARAMS: ReadonlyArray<{
    param: string;
    tools: "*" | readonly string[];
    reason: string;
}>;
/**
 * Render a tool's inputSchema for `runtime`: runtime/sibling spans in every
 * property description are resolved exactly like the tool description, and on
 * hosted the HOSTED_INERT_PARAMS rows are removed (from `properties` and
 * `required`). Never mutates the input.
 */
export declare function renderInputSchemaForSurface(toolName: string, inputSchema: Record<string, unknown>, availableToolNames: ReadonlySet<string>, runtime: ServingRuntime): Record<string, unknown>;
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
export declare function renderDescriptionForSurface(description: string, availableToolNames: ReadonlySet<string>, runtime: ServingRuntime): string;
/** Every `novada_[a-z_]+`-shaped token appearing in `text` (duplicates included,
 *  order preserved) — used by tests to prove the surface-rendered output never
 *  names a tool absent from that surface's own list. */
export declare function extractToolNameTokens(text: string): string[];
export type AvailabilityFlagState = "active" | "stale" | "future" | "invalid";
/** UTC calendar date (YYYY-MM-DD) of `now`. */
export declare function utcDateString(now?: Date): string;
/**
 * How a flag row reads on `today` (YYYY-MM-DD, UTC):
 *   stale   — older than AVAILABILITY_FLAG_STALE_AFTER_DAYS: still shown, worded "not re-checked since";
 *   active  — dated today or up to that many days ago: shown as "temporarily unavailable";
 *   future  — dated after today: a data error, never shown;
 *   invalid — `since` or `today` is not a real YYYY-MM-DD date: never shown.
 */
export declare function availabilityFlagState(flag: Pick<ToolAvailabilityFlag, "since">, today: string): AvailabilityFlagState;
/**
 * Prefix `description` with the tool's availability notice, when it has a shown
 * flag. The fallback mention is a `{{sibling:<fallback>}}` span, so
 * renderDescriptionForSurface (always applied after this) drops it on any
 * surface that does not list the fallback tool. Unflagged tools: unchanged.
 */
export declare function renderAvailabilityNotice(toolName: string, description: string, today: string, flags?: readonly ToolAvailabilityFlag[]): string;
/**
 * 0.9.59 I12 (RV-review R2-2): the status cell a catalog listing (novada_discover)
 * shows for a tool with a shown flag: "⚠️ flagged since D" while active,
 * "⚠️ flagged on D, not re-checked" once stale. Undefined when the tool has no
 * shown flag (unflagged, future-dated or unparseable row): the caller keeps its own cell.
 */
export declare function availabilityStatusLabel(toolName: string, today: string, flags?: readonly ToolAvailabilityFlag[]): string | undefined;
/**
 * 0.9.59 I12: the same "verified working" claim removal as renderAvailabilityNotice (I1),
 * for surfaces that show a description without the notice. Unflagged tools: unchanged.
 */
export declare function stripVerifiedWorkingClaim(toolName: string, description: string, today: string, flags?: readonly ToolAvailabilityFlag[]): string;
/**
 * The sentence appended to a flagged tool's failure agent_instruction, or
 * undefined when the tool has no shown flag. Names the fallback only when it is
 * visible on the calling surface (`visibleTools` undefined = every tool visible,
 * as on local stdio).
 */
export declare function availabilityFallbackInstruction(toolName: string, today: string, visibleTools?: ReadonlySet<string>, flags?: readonly ToolAvailabilityFlag[]): string | undefined;
/**
 * Failure path of a flagged tool: returns a copy of `error` whose
 * agent_instruction ends with availabilityFallbackInstruction's sentence.
 * Returned unchanged: non-NovadaError errors (ZodError and plain errors keep
 * their own formatting at the stdio/hosted choke points), INVALID_PARAMS (the
 * caller's input is wrong — switching tools would not help), and every
 * unflagged tool.
 */
export declare function withAvailabilityFallback(toolName: string, error: unknown, opts?: {
    today?: string;
    visibleTools?: ReadonlySet<string>;
    flags?: readonly ToolAvailabilityFlag[];
}): unknown;
/**
 * Data checks for the flag table (used by tests): every row names a registered
 * tool once, carries a real, non-future date, a reason and a failure count at
 * or above the 4-of-5 threshold, and points at a registered fallback that is
 * neither itself nor flagged.
 */
export declare function validateAvailabilityFlags(flags: readonly ToolAvailabilityFlag[], registeredToolNames: ReadonlySet<string>, today: string): string[];
//# sourceMappingURL=description_surface.d.ts.map