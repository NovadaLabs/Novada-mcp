/**
 * 0.9.57 lane A (2026-12-14 test program, P1 #1 + Q NEW-2):
 * novada_scrape_google web_search keeps every row and FLAGS the ones without a
 * usable link — a Google redirect wrapper on any country domain (resolved, or
 * url_unavailable) and a row upstream sent with `"link": ""` (url_unavailable
 * + url_unavailable_reason "no_link", the novada_search names). Direct links
 * and non-SERP records (no link field) are untouched.
 *
 * Fixture rows: tests/fixtures/0957/google-redirect-0957.json (real
 * 2026-12-14 production outputs: Q 088 www.google.com.hk/url wrapper, Q 069
 * direct URL). All network is mocked; Google's /goto and /url answer without a
 * destination unless a test says otherwise.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import axios from "axios";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

vi.mock("axios");
const mockedAxios = vi.mocked(axios);
const { novadaScrapeGoogle, validateScrapeGoogleParams } = await import("../../src/tools/scrape_google.js");

const API_KEY = "test-key-0957-lane-a";

const here = path.dirname(fileURLToPath(import.meta.url));
interface FixtureRow { title: string; link: string; description: string }
const fixture = JSON.parse(
  readFileSync(path.join(here, "../fixtures/0957/google-redirect-0957.json"), "utf8"),
) as { samples: Record<string, { rows: FixtureRow[] }> };
const sample = (name: string) => structuredClone(fixture.samples[name]);

// A fresh clock per test (see google-redirect-consumers-0957.test.ts): the
// resolver's token cache never carries one test's mocked Google answer over.
const realNow = Date.now.bind(Date);
let clockShift = 0;
let nowSpy: MockInstance | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  clockShift += 11 * 60_000;
  const shift = clockShift;
  nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + shift);
});
afterEach(() => {
  nowSpy?.mockRestore();
});

const WRAPPER_IN_TEXT = /https?:\/\/(?:www\.)?google\.(?:com|[a-z]{2}|(?:com|co)\.[a-z]{2})\/(?:url|goto)\b/gi;

/** Follow-up (2026-12-15): an unresolved row carries the INNER redirect of its
 *  hkredirect link in `redirect_url` (computed here independently). */
function innerOf(hkLink: string): string {
  const inner = new URL(hkLink).searchParams.get("q");
  if (!inner) throw new Error("fixture row is not the hkredirect shape");
  const p = new URL(inner); // review L1: rebuilt on https://www.google.com
  return `https://www.google.com${p.pathname}${p.search}`;
}
const withoutRedirectUrlValues = (text: string) => text.replace(/"redirect_url":\s*"[^"]*"/g, "");
const REDIRECT_HINT_1 = "- 1 result(s) without url have redirect_url: a Google redirect that reaches the page when followed (e.g. novada_extract redirect_url); it is not the destination address.";

type GoogleMode = "unresolvable" | "resolves";
function mockGoogle(mode: GoogleMode, other: (url: string) => unknown) {
  mockedAxios.get.mockImplementation(async (url: string) => {
    if (url.startsWith("https://www.google.com/goto?url=") && mode === "resolves") {
      return { status: 302, headers: { location: `https://dest.example.org/${url.slice("https://www.google.com/goto?url=".length)}` }, data: "" };
    }
    if (url.startsWith("https://www.google.com/")) return { status: 200, headers: {}, data: "<html>no destination</html>" };
    return other(url);
  });
}

const SUBMIT_OK = {
  data: { code: 0, data: { code: 200, data: { task_id: "google-task-0957" }, msg: "success" }, msg: "success" },
  status: 200,
  headers: {},
  config: {} as never,
  statusText: "OK",
};

function mockScrapeGoogle(records: unknown[], mode: GoogleMode) {
  mockedAxios.post.mockResolvedValue(SUBMIT_OK);
  mockGoogle(mode, () => ({
    data: [{ spider_code: 200, rest: { results: records } }],
    status: 200,
    headers: {},
    config: {} as never,
    statusText: "OK",
  }));
}

function jsonRecords(out: string): Array<Record<string, unknown>> {
  const m = /```json\n([\s\S]*?)\n```/.exec(out);
  if (!m) throw new Error("no json block in scrape output");
  return JSON.parse(m[1]) as Array<Record<string, unknown>>;
}

describe("0957 novada_scrape_google web_search flags empty and wrapper links (Q NEW-2)", () => {
  const hk = sample("q088").rows[0];
  const direct = sample("q069_direct").rows[0];

  it("a record with link \"\" and a google.com.hk wrapper record are both flagged; a direct record is untouched", async () => {
    mockScrapeGoogle([
      { title: "Best Vector Database in 2026: Open-Source & Managed ...", position: 1, source: "Cognee", link: "", description: "no link upstream" },
      { title: hk.title, position: 2, source: "EU", link: hk.link, description: hk.description },
      { title: direct.title, position: 3, source: "PostgreSQL", link: direct.link, description: direct.description },
    ], "unresolvable");
    const out = await novadaScrapeGoogle(validateScrapeGoogleParams({ operation: "web_search", params: { q: "best open source vector database", country: "us" }, format: "json" }), API_KEY);
    expect(withoutRedirectUrlValues(out).match(WRAPPER_IN_TEXT)).toBeNull(); // a wrapper only as redirect_url
    const recs = jsonRecords(out);
    expect(recs).toHaveLength(3);
    expect(recs[0]).toMatchObject({ link: "", url_unavailable: true, url_unavailable_reason: "no_link" });
    expect(recs[1]).toMatchObject({ link: "", url_unavailable: true });
    expect(recs[1].url_unavailable_reason).toBeUndefined();
    expect(recs[2].link).toBe(direct.link);
    expect(recs[2].url_unavailable).toBeUndefined();
    expect(out).toContain("1 result(s) kept without a link: their Google redirect link could not be resolved");
    expect(out).toMatch(/1 result\(s\) have no link: upstream returned none/);
    // Follow-up: the wrapper row carries its inner redirect; the others none.
    expect(recs[1].redirect_url).toBe(innerOf(hk.link));
    expect(recs[0].redirect_url).toBeUndefined();
    expect(recs[2].redirect_url).toBeUndefined();
    expect(out).toContain(REDIRECT_HINT_1);
    expect(out).not.toContain("Table cells are cut"); // json carries it in full
  });

  it("markdown: the wrapper row's link cell stays empty; redirect_url is its own labelled column; the hint says where the full value is", async () => {
    mockScrapeGoogle([
      { title: hk.title, position: 1, link: hk.link, description: hk.description },
      { title: direct.title, position: 2, link: direct.link, description: direct.description },
    ], "unresolvable");
    const out = await novadaScrapeGoogle(validateScrapeGoogleParams({ operation: "web_search", params: { q: "EU AI Act enforcement", country: "us" } }), API_KEY);
    const header = out.split("\n").find((l) => l.startsWith("| ") && l.includes(" link "));
    expect(header).toBeDefined();
    const cols = (header as string).slice(2, -2).split(" | ");
    expect(cols).toContain("redirect_url");
    const hkRow = out.split("\n").find((l) => l.startsWith("| ") && l.includes(hk.title.slice(0, 20)));
    expect(hkRow).toBeDefined();
    const cells = (hkRow as string).slice(2, -2).split(" | ");
    expect(cells[cols.indexOf("link")]).toBe("");
    expect(cells[cols.indexOf("redirect_url")].startsWith(innerOf(hk.link).slice(0, 40))).toBe(true);
    expect(out).toContain(`${REDIRECT_HINT_1} Table cells are cut at 80 characters — format='json' carries the full redirect_url.`);
  });

  it("markdown: the empty-link row is flagged too (never a silent empty link)", async () => {
    mockScrapeGoogle([
      { title: "No link row", position: 1, link: "", description: "title and snippet only" },
      { title: direct.title, position: 2, link: direct.link, description: direct.description },
    ], "unresolvable");
    const out = await novadaScrapeGoogle(validateScrapeGoogleParams({ operation: "web_search", params: { q: "postgresql 18", country: "us" } }), API_KEY);
    expect(out).toContain("url_unavailable");
    expect(out).toMatch(/1 result\(s\) have no link: upstream returned none/);
  });

  it("a resolvable google.com.hk wrapper record gets the real destination", async () => {
    mockScrapeGoogle([{ title: hk.title, position: 1, link: hk.link, description: hk.description }], "resolves");
    const out = await novadaScrapeGoogle(validateScrapeGoogleParams({ operation: "web_search", params: { q: "EU AI Act enforcement", country: "us" }, format: "json" }), API_KEY);
    const recs = jsonRecords(out);
    expect(String(recs[0].link).startsWith("https://dest.example.org/")).toBe(true);
    expect(recs[0].url_unavailable).toBeUndefined();
    expect(recs[0].redirect_url).toBeUndefined(); // mirror: resolved → no redirect_url
    expect(out).not.toContain("have redirect_url");
  });

  it("mirror: records whose links are all direct are byte-identical and carry no new hint", async () => {
    const recs0 = [
      { title: direct.title, position: 1, link: direct.link, description: direct.description },
      { title: "Node.js Releases", position: 2, link: "https://nodejs.org/en/about/previous-releases", description: "LTS" },
    ];
    mockScrapeGoogle(structuredClone(recs0), "unresolvable");
    const out = await novadaScrapeGoogle(validateScrapeGoogleParams({ operation: "web_search", params: { q: "postgresql 18", country: "us" }, format: "json" }), API_KEY);
    expect(jsonRecords(out)).toEqual(recs0);
    expect(out).not.toContain("have no link");
    expect(out).not.toContain("kept without a link");
    expect(out).not.toContain("redirect_url");
  });

  it("records of a non-SERP shape (no link field at all) are not flagged", async () => {
    mockScrapeGoogle([{ title: "AI Mode answer", answer: "Qdrant, Milvus and Weaviate are popular." }], "unresolvable");
    const out = await novadaScrapeGoogle(validateScrapeGoogleParams({ operation: "ai_mode", params: { q: "best vector db", gl: "us" }, format: "json" }), API_KEY);
    const recs = jsonRecords(out);
    expect(recs[0].url_unavailable).toBeUndefined();
    expect(out).not.toContain("have no link");
  });
});
