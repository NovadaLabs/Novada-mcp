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

// ── 0.9.59 integration fix I13 (RV-review R2-3) ──────────────────────────────────────────
// A failed yandex.ru call was told (1) to switch to yandex.ru/yandex.com.tr "instead of
// yandex.com", (2) to "Retry ONCE", (3) "Do not keep retrying it": three instructions, the
// first not about what the caller sent. The hint now follows params.yandex_domain, and
// while the flag row is active the API_DOWN "Retry ONCE" line is dropped.
describe("I13: the code-10000 hint follows the yandex_domain the caller sent; no 'Retry ONCE' under an active flag", () => {
  const RETRY_ONCE = /Action: Retry ONCE\./;
  const TLD_SWITCH = /instead of "yandex\.com"|retry with a regional yandex_domain/;

  async function yandexError(params: Record<string, unknown>): Promise<string> {
    mockedAxios.post.mockResolvedValue(axiosOk({ code: 10000, data: null, msg: "serp capture failed" }));
    let thrown: unknown;
    try {
      await dispatch("novada_scrape_yandex", { operation: "web_search", params }, "fake-test-key-not-real");
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeDefined();
    return errorText(thrown);
  }

  for (const domain of ["yandex.ru", "yandex.com.tr"]) {
    it(`${domain}: no 'switch TLD' suggestion; one consistent instruction under the flag`, async () => {
      const text = await yandexError({ q: "test", yandex_domain: domain });
      expect(text).toContain("serp capture failed");
      expect(text).not.toMatch(TLD_SWITCH);
      const state = availabilityFlagState(TOOL_AVAILABILITY_FLAGS.find((f) => f.tool === "novada_scrape_yandex")!, TODAY);
      if (state === "active") {
        expect(text).not.toMatch(RETRY_ONCE);
        expect(text).toContain("Do not keep retrying it");
      } else {
        expect(state).toBe("stale"); // stale: "may work again", so one retry stays
        expect(text).toMatch(RETRY_ONCE);
      }
    });
  }

  it("mirror: a yandex.com call (and a call that names no yandex_domain) still gets the TLD suggestion", () => {
    expect(serpCaptureFailedHint("yandex.com", { q: "x", yandex_domain: "yandex.com" })).toMatch(TLD_SWITCH);
    expect(serpCaptureFailedHint("yandex.com", { q: "x" })).toMatch(TLD_SWITCH);
    expect(serpCaptureFailedHint("yandex.com")).toMatch(TLD_SWITCH);
  });

  it("unit: a regional yandex_domain selects the platform's other-variant text (no TLD switch, no retry advice of its own)", () => {
    for (const d of ["yandex.ru", "yandex.com.tr", " YANDEX.RU "]) {
      const hint = serpCaptureFailedHint("yandex.com", { yandex_domain: d });
      expect(hint).not.toMatch(TLD_SWITCH);
      expect(hint).not.toMatch(/retry/i);
    }
    expect(serpCaptureFailedHint("yandex.com", { yandex_domain: " Yandex.com " })).toMatch(TLD_SWITCH);
    expect(serpCaptureFailedHint("yandex.com", { yandex_domain: 42 })).toMatch(TLD_SWITCH); // not a string: platform row
    expect(serpCaptureFailedHint("google.com", { yandex_domain: "yandex.ru" })).toBe(serpCaptureFailedHint("google.com"));
  });

  it("mirror: novada_search engine=yandex (no yandex_domain param) keeps the yandex.com row", async () => {
    mockedAxios.post.mockResolvedValue(axiosOk({ code: 10000, data: null, msg: "serp capture failed" }));
    let thrown: unknown;
    try {
      await dispatch("novada_search", { query: "test", engine: "yandex" }, "fake-test-key-not-real");
    } catch (e) {
      thrown = e;
    }
    expect(errorText(thrown)).toMatch(TLD_SWITCH);
  });

  it("the 'Retry ONCE' line is dropped only while the row is active; stale keeps it; an unflagged tool keeps it", async () => {
    const { withAvailabilityFallback: fallback } = await import("../../src/_core/description_surface.js");
    const { makeNovadaError, NovadaErrorCode } = await import("../../src/_core/errors.js");
    const row = { tool: "novada_scrape_bing", since: "2026-12-21", failures_of_5: 5, reason: "web_search failed 5 of 5 live calls (upstream code 10000)", fallback_tool: "novada_search", fallback_hint: "for web results" };
    const base = makeNovadaError(NovadaErrorCode.API_DOWN, "Scraper error (code 10000): serp capture failed", "code 10000", 10000);
    expect(base.agent_instruction).toMatch(RETRY_ONCE);
    const active = fallback("novada_scrape_bing", base, { today: "2026-12-21", flags: [row] }) as typeof base;
    expect(active.agent_instruction).not.toMatch(RETRY_ONCE);
    expect(active.agent_instruction).toContain("Do not keep retrying it");
    expect(active.agent_instruction).toContain("Meanwhile:"); // only the one line goes
    const stale = fallback("novada_scrape_bing", base, { today: "2027-01-21", flags: [row] }) as typeof base;
    expect(stale.agent_instruction).toMatch(RETRY_ONCE);
    const unflagged = fallback("novada_scrape_google", base, { today: "2026-12-21", flags: [row] }) as typeof base;
    expect(unflagged).toBe(base);
  });
});
