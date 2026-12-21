/**
 * 0.9.59 integration fix I1 (12-14 #U-03, T-worker.md finding 4): a tool flagged
 * "temporarily unavailable" (TOOL_AVAILABILITY_FLAGS, data/scraper_catalog.ts) must not
 * also claim, in its own description or its own errors, that something is
 * "verified working". Before this fix:
 *   - every flagged dedicated scraper's description kept "**Ops:** N verified-working …"
 *     under the new "⚠️ Temporarily unavailable since …" notice;
 *   - novada_scrape_yandex's code-10000 message said to retry with yandex.ru / yandex.com.tr,
 *     "both verified working", while its flag row says web_search on yandex.ru failed 5 of 5;
 *   - its pre-flight rejection of yandex_domain="yandex.com" said the alternatives are
 *     "live-verified working" (evidence from 2026-10-13, contradicted on 2026-12-21).
 * Mirrors: unflagged tools keep their wording; the description rewrite follows the flag
 * state (shown = active or stale), not the tool name.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import axios from "axios";

vi.mock("axios");
const mockedAxios = vi.mocked(axios);

const { buildToolsForSurface, dispatch } = await import("../../src/core.js");
const { REGISTERED_TOOL_NAMES } = await import("../../src/tools/registry.js");
const { TOOL_AVAILABILITY_FLAGS } = await import("../../src/data/scraper_catalog.js");
const { renderAvailabilityNotice, availabilityFlagState, utcDateString } = await import("../../src/_core/description_surface.js");
const { serpCaptureFailedHint } = await import("../../src/_core/errors.js");

const VERIFIED_CLAIM = /verified[- ]working/i;
const TODAY = utcDateString();
const SHOWN = TOOL_AVAILABILITY_FLAGS.filter((f) => {
  const s = availabilityFlagState(f, TODAY);
  return s === "active" || s === "stale";
});
const FLAGGED = new Set(SHOWN.map((f) => f.tool));

function axiosOk(data: unknown) {
  return { data, status: 200, headers: {}, config: {} as never, statusText: "OK" };
}

function errorText(e: unknown): string {
  const err = e as { message?: string; agent_instruction?: string };
  return `${err.message ?? ""}\n${err.agent_instruction ?? ""}`;
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("I1: a flagged tool's description makes no 'verified working' claim", () => {
  it("the committed flag table has at least one shown row today (else this suite proves nothing)", () => {
    expect(SHOWN.length).toBeGreaterThan(0);
    expect(FLAGGED.has("novada_scrape_yandex")).toBe(true);
  });

  for (const runtime of ["local", "hosted"] as const) {
    it(`${runtime}: every flagged tool's rendered description has the notice and no 'verified working' claim`, () => {
      const tools = buildToolsForSurface(REGISTERED_TOOL_NAMES, runtime);
      for (const name of FLAGGED) {
        const t = tools.find((x) => x.name === name);
        expect(t, name).toBeDefined();
        expect(t!.description, name).toMatch(/[Tt]emporarily unavailable (?:since|on) \d{4}-\d{2}-\d{2}/); // active or stale wording (I6)
        expect(t!.description, name).not.toMatch(VERIFIED_CLAIM);
      }
    });

    it(`${runtime} mirror: every UNflagged dedicated scraper keeps its 'verified-working' operations note`, () => {
      const tools = buildToolsForSurface(REGISTERED_TOOL_NAMES, runtime);
      const unflagged = tools.filter((t) => t.name.startsWith("novada_scrape_") && !FLAGGED.has(t.name));
      expect(unflagged.length).toBeGreaterThan(0);
      for (const t of unflagged) expect(t.description, t.name).toMatch(/\*\*Ops:\*\* \d+ verified-working /);
    });
  }

  it("mirror: the rewrite follows the flag STATE — no row / a future row leaves the description byte-identical; a stale row rewrites it", () => {
    const desc = "Core.\n**Ops:** 1 verified-working Yandex operation (web search).";
    const row = SHOWN.find((f) => f.tool === "novada_scrape_yandex")!;
    expect(renderAvailabilityNotice("novada_scrape_yandex", desc, TODAY, [])).toBe(desc);
    expect(renderAvailabilityNotice("novada_scrape_yandex", desc, "2026-12-01", [{ ...row, since: "2026-12-21" }])).toBe(desc); // future → not shown
    const stale = renderAvailabilityNotice("novada_scrape_yandex", desc, "2027-02-15", [{ ...row, since: "2026-12-21" }]);
    expect(stale).toMatch(/Not re-checked since/);
    expect(stale).not.toMatch(VERIFIED_CLAIM);
    expect(stale).toContain("**Ops:** 1 Yandex operation (web search).");
  });
});

describe("I1: novada_scrape_yandex's own errors make no 'verified working' claim", () => {
  it("pre-flight rejection of yandex_domain='yandex.com' names the alternatives with their check date, no present-tense 'verified working', no network call", async () => {
    let thrown: unknown;
    try {
      await dispatch("novada_scrape_yandex", { operation: "web_search", params: { q: "test", yandex_domain: "yandex.com" } }, "fake-test-key-not-real");
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeDefined();
    expect(mockedAxios.post).not.toHaveBeenCalled();
    const text = errorText(thrown);
    expect(text).toContain("yandex.ru");
    expect(text).toContain("yandex.com.tr");
    expect(text).toContain("2026-10-13");
    expect(text).not.toMatch(VERIFIED_CLAIM);
  });

  it("code 10000 on a regional domain: the message no longer calls yandex.ru 'verified working'; the flag sentence is appended", async () => {
    mockedAxios.post.mockResolvedValue(axiosOk({ code: 10000, data: null, msg: "serp capture failed" }));
    let thrown: unknown;
    try {
      await dispatch("novada_scrape_yandex", { operation: "web_search", params: { q: "test", yandex_domain: "yandex.ru" } }, "fake-test-key-not-real");
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeDefined();
    const text = errorText(thrown);
    expect(text).toContain("serp capture failed");
    expect(text).toMatch(/novada_scrape_yandex (?:is|was) flagged temporarily unavailable/); // active or stale wording (I6)
    expect(text).not.toMatch(VERIFIED_CLAIM);
  });

  it("mirror: the other engines' code-10000 hints are unchanged (pinned text)", () => {
    expect(serpCaptureFailedHint("google.com")).toBe("retry once; if it persists, try a different country param — this is usually a transient regional capture issue, not a bad query");
    expect(serpCaptureFailedHint("bing.com")).toBe("retry once; if it persists, try a different country param");
    expect(serpCaptureFailedHint("duckduckgo.com")).toBe("retry once; if it persists, try a different region (kl) param");
    expect(serpCaptureFailedHint("yandex.com")).toContain("yandex.ru");
    expect(serpCaptureFailedHint("yandex.com")).toContain("yandex.com.tr");
  });

  it("mirror: an unflagged dedicated scraper's code-10000 error carries no flag sentence", async () => {
    mockedAxios.post.mockResolvedValue(axiosOk({ code: 10000, data: null, msg: "serp capture failed" }));
    let thrown: unknown;
    try {
      await dispatch("novada_scrape_google", { operation: "web_search", params: { q: "test" } }, "fake-test-key-not-real");
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeDefined();
    const text = errorText(thrown);
    expect(FLAGGED.has("novada_scrape_google")).toBe(false);
    expect(text).toContain("serp capture failed");
    expect(text).not.toContain("flagged temporarily unavailable");
  });
});
