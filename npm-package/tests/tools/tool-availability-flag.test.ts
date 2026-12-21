/**
 * D4 (2026-12-21): the listed-but-flagged tool state (TOOL_AVAILABILITY_FLAGS in
 * src/data/scraper_catalog.ts, rendered by src/_core/description_surface.ts).
 *
 * Proves: flagged rows render into the description (both runtimes) and into the
 * failure agent_instruction; registration/listing is untouched; the 4-of-5 rule
 * and its mirror (1-3 of 5 never flagged); a future-dated row and a row older
 * than AVAILABILITY_FLAG_STALE_AFTER_DAYS are handled explicitly; the error path
 * through the real dispatch() choke point.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { ZodError } from "zod";

// A plain async stub (not a vi.fn spy) stands in for the scraper engine: the
// handler under test receives exactly what the real engine would throw.
const scrapeStub = vi.hoisted(() => ({ calls: 0, fail: null as null | (() => Error) }));
vi.mock("../../src/tools/scrape.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/tools/scrape.js")>();
  return {
    ...actual,
    novadaScrape: async () => {
      scrapeStub.calls += 1;
      if (scrapeStub.fail) throw scrapeStub.fail();
      return "## Scrape Results";
    },
  };
});

import { TOOLS, buildToolsForSurface, dispatch } from "../../src/core.js";
import { REGISTERED_TOOL_NAMES } from "../../src/tools/registry.js";
import {
  TOOL_AVAILABILITY_FLAGS,
  AVAILABILITY_FLAG_STALE_AFTER_DAYS,
  AVAILABILITY_FLAG_MIN_FAILURES_OF_5,
  type ToolAvailabilityFlag,
} from "../../src/data/scraper_catalog.js";
import {
  availabilityFlagState,
  renderAvailabilityNotice,
  renderDescriptionForSurface,
  availabilityFallbackInstruction,
  withAvailabilityFallback,
  validateAvailabilityFlags,
  utcDateString,
} from "../../src/_core/description_surface.js";
import { NovadaError, NovadaErrorCode, makeNovadaError } from "../../src/_core/errors.js";


/** The 2026-12-21 hosted live check (recorded here; the raw run log is internal, not in this repo):
 *  failures out of 5 calls per tool with its fixed standard input. */
const LIVE_CHECK_2026_12_21: Record<string, number> = {
  novada_scrape: 5, // NOT flagged: generic multi-platform router; only amazon_product_asin was probed (see T-worker.md CHALLENGE)
  novada_scrape_amazon: 0,
  novada_scrape_google: 0,
  novada_scrape_bing: 0,
  novada_scrape_duckduckgo: 0,
  novada_scrape_yandex: 5,
  novada_scrape_youtube: 5,
  novada_scrape_instagram: 4,
  novada_scrape_facebook: 4,
  novada_scrape_tiktok: 4,
  novada_scrape_x: 2,
  novada_scrape_walmart: 0,
  novada_scrape_linkedin: 3,
  novada_scrape_github: 0,
  novada_scrape_perplexity: 5,
};

/** Tools at >= 4 of 5 that are deliberately NOT flagged (open CHALLENGE in T-worker.md, awaiting direction). */
const NOT_FLAGGED_BY_DECISION = new Set(["novada_scrape"]);

const ROW: ToolAvailabilityFlag = {
  tool: "novada_scrape_bing",
  since: "2026-12-21",
  failures_of_5: 5,
  reason: "web_search failed 5 of 5 live calls (upstream code 10000)",
  fallback_tool: "novada_search",
  fallback_hint: "for web results",
};
const FLAGS: readonly ToolAvailabilityFlag[] = [ROW];

function daysAfter(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

describe("availabilityFlagState — dates compared against today, never a hard-coded year", () => {
  it("same day and up to the stale limit is active", () => {
    expect(availabilityFlagState(ROW, "2026-12-21")).toBe("active");
    expect(availabilityFlagState(ROW, daysAfter("2026-12-21", AVAILABILITY_FLAG_STALE_AFTER_DAYS))).toBe("active");
  });
  it("older than the stale limit is stale (still shown, worded as not re-checked)", () => {
    expect(availabilityFlagState(ROW, daysAfter("2026-12-21", AVAILABILITY_FLAG_STALE_AFTER_DAYS + 1))).toBe("stale");
  });
  it("a row dated in the future is 'future' (a data error, never shown)", () => {
    expect(availabilityFlagState({ since: "2026-12-22" }, "2026-12-21")).toBe("future");
  });
  it("a malformed or impossible date is 'invalid'", () => {
    expect(availabilityFlagState({ since: "2026-02-30" }, "2026-12-21")).toBe("invalid");
    expect(availabilityFlagState({ since: "21.12.2026" }, "2026-12-21")).toBe("invalid");
  });
  it("utcDateString uses the UTC calendar day", () => {
    expect(utcDateString(new Date("2026-12-21T23:59:59Z"))).toBe("2026-12-21");
    expect(utcDateString(new Date("2026-12-22T00:00:00Z"))).toBe("2026-12-22");
  });
});

describe("renderAvailabilityNotice", () => {
  const desc = "Bing results.";
  it("active row: dated notice first, fallback in a sibling span, original text kept", () => {
    const out = renderAvailabilityNotice("novada_scrape_bing", desc, "2026-12-21", FLAGS);
    expect(out.startsWith("⚠️ Temporarily unavailable since 2026-12-21: web_search failed 5 of 5")).toBe(true);
    expect(out).toContain("{{sibling:novada_search}} Working alternative: novada_search for web results.{{/sibling}}");
    expect(out.endsWith("\n\nBing results.")).toBe(true);
  });
  it("stale row: still shown, says it was not re-checked", () => {
    const out = renderAvailabilityNotice("novada_scrape_bing", desc, daysAfter("2026-12-21", 45), FLAGS);
    expect(out).toContain("Flagged temporarily unavailable on 2026-12-21");
    expect(out).toContain("Not re-checked since, so it may work again.");
  });
  it("future-dated row and unflagged tool: description unchanged", () => {
    expect(renderAvailabilityNotice("novada_scrape_bing", desc, "2026-12-20", FLAGS)).toBe(desc);
    expect(renderAvailabilityNotice("novada_scrape_google", desc, "2026-12-21", FLAGS)).toBe(desc);
  });
  it("surface without the fallback tool: the alternative sentence is removed cleanly", () => {
    const out = renderDescriptionForSurface(
      renderAvailabilityNotice("novada_scrape_bing", desc, "2026-12-21", FLAGS),
      new Set(["novada_scrape_bing"]),
      "hosted",
    );
    expect(out).toBe("⚠️ Temporarily unavailable since 2026-12-21: web_search failed 5 of 5 live calls (upstream code 10000).\n\nBing results.");
  });
});

describe("the 4-of-5 rule and its mirror", () => {
  const today = "2026-12-21";
  const registered = new Set(["novada_scrape_bing", "novada_search"]);
  it.each([4, 5])("%i of 5 failures is a valid row", (n) => {
    expect(validateAvailabilityFlags([{ ...ROW, failures_of_5: n }], registered, today)).toEqual([]);
  });
  it.each([0, 1, 2, 3])("mirror: %i of 5 failures is rejected (never flagged)", (n) => {
    const problems = validateAvailabilityFlags([{ ...ROW, failures_of_5: n }], registered, today);
    expect(problems.join("\n")).toMatch(/below the 4-of-5 threshold/);
  });
  it("threshold constant is 4", () => {
    expect(AVAILABILITY_FLAG_MIN_FAILURES_OF_5).toBe(4);
  });
  it("future date, unknown tool, unknown or flagged fallback are rejected", () => {
    const problems = validateAvailabilityFlags(
      [
        { ...ROW, since: "2026-12-22" },
        { ...ROW, tool: "novada_scrape_nope", fallback_tool: "novada_scrape_bing" },
      ],
      registered,
      today,
    ).join("\n");
    expect(problems).toMatch(/after today/);
    expect(problems).toMatch(/not a registered tool/);
    expect(problems).toMatch(/is itself flagged/);
  });
});

describe("committed TOOL_AVAILABILITY_FLAGS", () => {
  const today = utcDateString();
  it("every row passes validation against today's date and the real registry", () => {
    expect(validateAvailabilityFlags(TOOL_AVAILABILITY_FLAGS, REGISTERED_TOOL_NAMES, today)).toEqual([]);
  });
  it("rows == exactly the tools that failed >= 4 of 5 in the 2026-12-21 live check (mirror: 0-3 of 5 have no row)", () => {
    const flagged = new Set(TOOL_AVAILABILITY_FLAGS.map((f) => f.tool));
    for (const [tool, failures] of Object.entries(LIVE_CHECK_2026_12_21)) {
      if (NOT_FLAGGED_BY_DECISION.has(tool)) continue;
      expect(flagged.has(tool), `${tool}: ${failures}/5`).toBe(failures >= AVAILABILITY_FLAG_MIN_FAILURES_OF_5);
    }
    // Mirror, stated directly: every 1-3 of 5 tool of this live check has no row.
    const partial = Object.entries(LIVE_CHECK_2026_12_21).filter(([, n]) => n >= 1 && n <= 3).map(([t]) => t);
    expect(partial.length).toBeGreaterThan(0);
    for (const t of partial) expect(flagged.has(t), t).toBe(false);
    for (const f of TOOL_AVAILABILITY_FLAGS) {
      expect(LIVE_CHECK_2026_12_21[f.tool], `${f.tool} has a row but no live-check result`).toBe(f.failures_of_5);
    }
  });
  it("flagged tools stay registered and listed on both runtimes", () => {
    const hostedLike = buildToolsForSurface(REGISTERED_TOOL_NAMES, "hosted").map((t) => t.name);
    for (const f of TOOL_AVAILABILITY_FLAGS) {
      expect(REGISTERED_TOOL_NAMES.has(f.tool)).toBe(true);
      expect(TOOLS.map((t) => t.name)).toContain(f.tool);
      expect(hostedLike).toContain(f.tool);
    }
  });
  it("each flagged tool's listed description starts with its dated notice and names its fallback; unflagged ones carry no notice", () => {
    const flagged = new Map(TOOL_AVAILABILITY_FLAGS.map((f) => [f.tool, f]));
    for (const t of TOOLS) {
      const f = flagged.get(t.name);
      const state = f ? availabilityFlagState(f, today) : undefined;
      if (f && state === "active") {
        expect(t.description.startsWith(`⚠️ Temporarily unavailable since ${f.since}: ${f.reason}.`)).toBe(true);
        expect(t.description).toContain(`Working alternative: ${f.fallback_tool}`);
      } else if (f && state === "stale") { // 0.9.59 I6: from day 31 the same row is still shown, worded "stale"
        expect(t.description.startsWith(`⚠️ Flagged temporarily unavailable on ${f.since}: ${f.reason}. Not re-checked since, so it may work again.`)).toBe(true);
        expect(t.description).toContain(`Working alternative: ${f.fallback_tool}`);
      } else if (!f) {
        expect(t.description).not.toMatch(/temporarily unavailable since|Flagged temporarily unavailable/);
      }
    }
  });
});

describe("failure agent_instruction (error path through dispatch)", () => {
  beforeEach(() => {
    scrapeStub.calls = 0;
    scrapeStub.fail = null;
  });

  it("withAvailabilityFallback: API_DOWN on a flagged tool gains the fallback sentence; everything else is unchanged", () => {
    const down = makeNovadaError(NovadaErrorCode.API_DOWN, "serp capture failed");
    const out = withAvailabilityFallback("novada_scrape_bing", down, { today: "2026-12-21", flags: FLAGS }) as NovadaError;
    expect(out).toBeInstanceOf(NovadaError);
    expect(out.code).toBe(NovadaErrorCode.API_DOWN);
    expect(out.message).toBe(down.message);
    expect(out.retryable).toBe(down.retryable);
    // 0.9.59 I13 (RV-review R2-3): under an ACTIVE row the API_DOWN "Action: Retry ONCE." line is
    // dropped (the appended sentence says "Do not keep retrying it"); the rest of the base is kept
    // verbatim. Expected text built by a line filter, not the production regex.
    expect(down.agent_instruction).toContain("Action: Retry ONCE.");
    const baseWithoutRetry = down.agent_instruction.split("\n").filter((l) => !l.startsWith("Action: Retry ONCE.")).join("\n");
    expect(baseWithoutRetry).not.toBe(down.agent_instruction);
    expect(out.agent_instruction).toBe(
      `${baseWithoutRetry} novada_scrape_bing is flagged temporarily unavailable since 2026-12-21: web_search failed 5 of 5 live calls (upstream code 10000). Do not keep retrying it; use novada_search for web results for comparable data.`,
    );
    // A stale row ("may work again") keeps the base, Retry ONCE line included.
    const stale = withAvailabilityFallback("novada_scrape_bing", down, { today: daysAfter("2026-12-21", 40), flags: FLAGS }) as NovadaError;
    expect(stale.agent_instruction.startsWith(`${down.agent_instruction} `)).toBe(true);
    expect(out.agent_instruction).toMatch(/novada_scrape_bing is flagged temporarily unavailable since 2026-12-21: .*Do not keep retrying it; use novada_search for web results for comparable data\.$/);
    expect(out.toAgentString()).toContain("use novada_search for web results");

    const invalid = makeNovadaError(NovadaErrorCode.INVALID_PARAMS, "bad op");
    expect(withAvailabilityFallback("novada_scrape_bing", invalid, { today: "2026-12-21", flags: FLAGS })).toBe(invalid);
    expect(withAvailabilityFallback("novada_scrape_google", down, { today: "2026-12-21", flags: FLAGS })).toBe(down);
    expect(withAvailabilityFallback("novada_scrape_bing", down, { today: "2026-12-20", flags: FLAGS })).toBe(down);
    const plain = new Error("boom");
    expect(withAvailabilityFallback("novada_scrape_bing", plain, { today: "2026-12-21", flags: FLAGS })).toBe(plain);
  });

  it("the fallback is named only when the calling surface lists it", () => {
    expect(availabilityFallbackInstruction("novada_scrape_bing", "2026-12-21", new Set(["novada_scrape_bing"]), FLAGS))
      .toBe("novada_scrape_bing is flagged temporarily unavailable since 2026-12-21: web_search failed 5 of 5 live calls (upstream code 10000). Do not keep retrying it.");
    expect(availabilityFallbackInstruction("novada_scrape_bing", daysAfter("2026-12-21", 40), undefined, FLAGS))
      .toMatch(/It has not been re-checked since\. If it keeps failing, use novada_search for web results for comparable data\.$/);
  });

  function opOf(toolName: string): string {
    const tool = TOOLS.find((t) => t.name === toolName)!;
    return (tool.inputSchema as { properties: { operation: { enum: string[] } } }).properties.operation.enum[0];
  }
  function upstreamDown(): void {
    scrapeStub.fail = () => makeNovadaError(NovadaErrorCode.API_DOWN, "upstream 5xx");
  }
  /** 0.9.59 I6: committed rows turn "stale" on day 31 (2027-01-21); expect the wording of the row's state today. */
  const isStale = (f: ToolAvailabilityFlag): boolean => availabilityFlagState(f, utcDateString()) === "stale";
  const flagLead = (f: ToolAvailabilityFlag): string => (isStale(f)
    ? `${f.tool} was flagged temporarily unavailable on ${f.since}: ${f.reason}.`
    : `${f.tool} is flagged temporarily unavailable since ${f.since}: ${f.reason}.`);

  it("dispatch(): every committed flagged tool's upstream failure carries its fallback", async () => {
    expect(TOOL_AVAILABILITY_FLAGS.length).toBeGreaterThan(0);
    upstreamDown();
    for (const f of TOOL_AVAILABILITY_FLAGS) {
      const err = await dispatch(f.tool, { operation: opOf(f.tool), params: {} }, "k").catch((e: unknown) => e);
      expect(err, f.tool).toBeInstanceOf(NovadaError);
      const ne = err as NovadaError;
      expect(ne.code).toBe(NovadaErrorCode.API_DOWN);
      expect(ne.agent_instruction).toContain(flagLead(f));
      expect(ne.agent_instruction).toContain(`use ${f.fallback_tool}${f.fallback_hint ? " " + f.fallback_hint : ""} for comparable data.`);
      expect(ne.toAgentString()).toContain(`flagged temporarily unavailable ${isStale(f) ? "on" : "since"} ${f.since}`);
    }
  });

  it("dispatch(): on a surface that does not list the fallback, no dangling recommendation", async () => {
    upstreamDown();
    const f = TOOL_AVAILABILITY_FLAGS[0];
    const err = (await dispatch(f.tool, { operation: opOf(f.tool), params: {} }, "k", { visibleTools: new Set([f.tool]) })
      .catch((e: unknown) => e)) as NovadaError;
    expect(err.agent_instruction).toContain(isStale(f) ? "If it keeps failing, stop retrying it." : "Do not keep retrying it.");
    expect(err.agent_instruction).not.toContain("for comparable data");
  });

  it("dispatch(): an unflagged tool's failure is unchanged", async () => {
    upstreamDown();
    const unflagged = TOOLS.find((t) => t.name.startsWith("novada_scrape_") && !TOOL_AVAILABILITY_FLAGS.some((x) => x.tool === t.name))!;
    const err = (await dispatch(unflagged.name, { operation: opOf(unflagged.name), params: {} }, "k").catch((e: unknown) => e)) as NovadaError;
    expect(err).toBeInstanceOf(NovadaError);
    expect(err.agent_instruction).not.toMatch(/flagged temporarily unavailable/);
  });

  it("dispatch(): a caller-input error on a flagged tool stays unchanged (schema ZodError is not wrapped)", async () => {
    const f = TOOL_AVAILABILITY_FLAGS[0];
    const err = await dispatch(f.tool, { operation: "definitely_not_an_operation" }, "k").catch((e) => e);
    expect(err).toBeInstanceOf(ZodError);
    expect(scrapeStub.calls).toBe(0);
  });
});

// ── 0.9.59 integration fix I9 (RV-review F5) ─────────────────────────────────────────────
// reports/ is gitignored, so a pointer into it dangles in the public repo. The flag table and this
// test carry a self-contained summary of the 2026-12-21 live check instead.
describe("I9: no pointer into the gitignored reports/ folder", () => {
  const NEEDLE = "reports/" + "2026-12-21-first-call-success";
  const files = [
    new URL("../../src/data/scraper_catalog.ts", import.meta.url),
    new URL("./tool-availability-flag.test.ts", import.meta.url),
  ];

  it("scraper_catalog.ts and this test cite no path into the gitignored reports/ folder for this release", async () => {
    const { readFileSync } = await import("node:fs");
    for (const f of files) expect(readFileSync(f, "utf8").includes(NEEDLE), String(f)).toBe(false);
  });

  it("mirror: the flag table still states its evidence rule and the dated live check it rests on", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(files[0], "utf8").replace(/\n\/\/ ?/g, " ");
    expect(src).toMatch(/failed at least 4 of 5 calls on the hosted endpoint/);
    expect(src).toMatch(/2026-12-21 hosted live check/);
    expect(Object.keys(LIVE_CHECK_2026_12_21)).toHaveLength(15);
  });
});

// ── 0.9.59 integration fix I12 (RV-review R2-2) ──────────────────────────────────────────
// Class rule: every surface that shows a tool's status or description reads the flag table.
// novada_discover listed the six flagged tools as "✅ active" with the "verified-working" claim.
describe("I12: novada_discover reads the flag table (status cell, no 'verified working' claim)", () => {
  async function discoverRows(): Promise<string[]> {
    const { novadaDiscover } = await import("../../src/tools/discover.js");
    const out = await novadaDiscover({} as never);
    return String(out).split("\n").filter((l) => l.startsWith("| `novada_"));
  }
  const rowOf = (rows: string[], name: string) => rows.find((l) => l.startsWith(`| \`${name}\` |`));

  it("every committed flagged tool shows its dated flag status instead of ✅ active, with no 'verified working' claim", async () => {
    const rows = await discoverRows();
    expect(TOOL_AVAILABILITY_FLAGS.length).toBeGreaterThan(0);
    for (const f of TOOL_AVAILABILITY_FLAGS) {
      const row = rowOf(rows, f.tool);
      expect(row, f.tool).toBeDefined();
      const label = availabilityFlagState(f, utcDateString()) === "stale" ? `⚠️ flagged on ${f.since}, not re-checked` : `⚠️ flagged since ${f.since}`;
      expect(row!.endsWith(`| ${label} |`), `${f.tool}: ${row}`).toBe(true);
      expect(row!).not.toContain("✅ active");
      expect(row!).not.toMatch(/verified[- ]wo/i);
    }
  });

  it("mirror: an unflagged tool's row is unchanged (✅ active, the registry description as before)", async () => {
    const rows = await discoverRows();
    const { TOOL_REGISTRY } = await import("../../src/tools/index.js");
    const meta = TOOL_REGISTRY.find((t: { name: string }) => t.name === "novada_scrape_amazon")!;
    const desc = meta.description.length > 100 ? meta.description.slice(0, 97) + "..." : meta.description;
    const row = rowOf(rows, "novada_scrape_amazon")!;
    expect(row).toContain(`| ${desc} |`);
    expect(row.endsWith("| ✅ active |")).toBe(true);
  });

  it("the status label follows the row state: active, stale; a future-dated or unparseable row shows none", async () => {
    const ds = (await import("../../src/_core/description_surface.js")) as Record<string, unknown>;
    const label = ds.availabilityStatusLabel as (tool: string, today: string, flags: readonly ToolAvailabilityFlag[]) => string | undefined;
    expect(typeof label).toBe("function");
    expect(label("novada_scrape_bing", "2026-12-21", [ROW])).toBe("⚠️ flagged since 2026-12-21");
    expect(label("novada_scrape_bing", "2027-01-21", [ROW])).toBe("⚠️ flagged on 2026-12-21, not re-checked");
    expect(label("novada_scrape_bing", "2026-12-21", [{ ...ROW, since: "2026-12-25" }])).toBeUndefined();
    expect(label("novada_scrape_bing", "2026-12-21", [{ ...ROW, since: "2026-13-40" }])).toBeUndefined();
    expect(label("novada_scrape_google", "2026-12-21", [ROW])).toBeUndefined();
  });
});
