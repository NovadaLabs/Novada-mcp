/**
 * 0.9.57 lane A (2026-12-14 test program, P1 #1 / Q NEW-1): every consumer of
 * Google SERP links — novada_search, novada_research citations and
 * novada_ai_monitor sources (novada_scrape_google: scrape-google-links-0957)
 * — either resolves a Google redirect wrapper to its real destination or keeps
 * the row FLAGGED (url_unavailable / goto_links_unresolved). A wrapper is never
 * shown as if it were the destination.
 *
 * Fixture: tests/fixtures/0957/google-redirect-0957.json — rows rebuilt from
 * the real 2026-12-14 production (0.9.56) outputs: C raw/run1/S1-novada.json
 * (10 www.google.com.hk/url?…pref=hkredirect wrappers) and Q 088/089/090/010
 * (search), 023 (research), 027 (ai_monitor), 008/069 (direct-URL mirrors).
 * All network is mocked: the Scraper API submit returns the fixture rows, and
 * Google's own /goto and /url endpoints answer without a destination (the
 * production condition behind url_unavailable) unless a test says otherwise.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import axios from "axios";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { novadaSearch } from "../../src/tools/search.js";
import { novadaResearch } from "../../src/tools/research.js";
import { novadaAiMonitor } from "../../src/tools/ai_monitor.js";

vi.mock("axios");
const mockedAxios = vi.mocked(axios);

const API_KEY = "test-key-0957-lane-a";

const here = path.dirname(fileURLToPath(import.meta.url));
interface FixtureRow { title: string; link: string; description: string }
const fixture = JSON.parse(
  readFileSync(path.join(here, "../fixtures/0957/google-redirect-0957.json"), "utf8"),
) as { samples: Record<string, { args: Record<string, unknown>; rows: FixtureRow[] }> };
const sample = (name: string) => structuredClone(fixture.samples[name]);

// Each test runs on a clock 11 minutes after the previous one so the resolver's
// per-process token cache and novada_search's result cache never carry a
// previous test's mocked Google answer into the next (real time still flows).
const realNow = Date.now.bind(Date);
let clockShift = 0;
let nowSpy: MockInstance | undefined;
let uniq = 0;
const q = (base: string) => `${base} 0957a-${++uniq}`;

beforeEach(() => {
  vi.clearAllMocks();
  clockShift += 11 * 60_000;
  const shift = clockShift;
  nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + shift);
});
afterEach(() => {
  nowSpy?.mockRestore();
});

/** Any google.<public suffix> (com, <cc>, com.<cc>, co.<cc>; optional www.)
 *  /url or /goto link anywhere in a text — independent of production code. */
const WRAPPER_IN_TEXT = /https?:\/\/(?:www\.)?google\.(?:com|[a-z]{2}|(?:com|co)\.[a-z]{2})\/(?:url|goto)\b/gi;
function looksLikeGoogleWrapper(u: unknown): boolean {
  if (typeof u !== "string" || u === "") return false;
  try {
    const p = new URL(u);
    return /^(?:www\.)?google\.(?:com|[a-z]{2}|(?:com|co)\.[a-z]{2})$/.test(p.hostname) && (p.pathname === "/url" || p.pathname === "/goto");
  } catch {
    return false;
  }
}

type GoogleMode = "unresolvable" | "resolves";
const destFor = (token: string) => `https://dest.example.org/${token}`;

function mockGoogle(mode: GoogleMode, other?: (url: string) => unknown) {
  mockedAxios.get.mockImplementation(async (url: string) => {
    if (url.startsWith("https://www.google.com/goto?url=") && mode === "resolves") {
      return { status: 302, headers: { location: destFor(url.slice("https://www.google.com/goto?url=".length)) }, data: "" };
    }
    if (url.startsWith("https://www.google.com/")) return { status: 200, headers: {}, data: "<html>no destination</html>" };
    if (other) return other(url);
    throw new Error(`unexpected axios.get(${url})`);
  });
}

/** Scraper API search submit → inline organic rows (the live google shape). */
function mockSearchUpstream(rows: FixtureRow[]) {
  mockedAxios.post.mockResolvedValue({
    data: { code: 0, data: { data: { json: [{ rest: { organic: rows } }] } } },
    status: 200,
    headers: {},
    config: {} as never,
    statusText: "OK",
  });
}

const SEARCH_SAMPLES = ["c_s1_novada_run1", "q088", "q089", "q090", "q010"] as const;

async function searchJson(name: string) {
  const s = sample(name);
  mockSearchUpstream(s.rows);
  const out = await novadaSearch(
    { query: q(String(s.args.query ?? "EU AI Act enforcement")), engine: "google", num: s.rows.length, country: "", language: "", format: "json" } as never,
    API_KEY,
  );
  return { rows: s.rows, parsed: JSON.parse(out) as { results: Array<Record<string, unknown>>; goto_links_unresolved?: number; agent_instruction: string; result_count: number } };
}

// ─── novada_search ─────────────────────────────────────────────────────────

describe("0957 novada_search on the real 12-14 wrapper fixtures", () => {
  it.each(SEARCH_SAMPLES)("%s (json), Google unresolvable → 0 unflagged google /url|/goto urls; every row kept + flagged; goto_links_unresolved = rows", async (name) => {
    mockGoogle("unresolvable");
    const { rows, parsed } = await searchJson(name);
    expect(rows.every((r) => looksLikeGoogleWrapper(r.link))).toBe(true); // before: 0.9.56 printed these as urls
    const unflagged = parsed.results.filter((r) => looksLikeGoogleWrapper(r.url) && r.url_unavailable !== true);
    expect(unflagged).toHaveLength(0);
    expect(parsed.results.filter((r) => looksLikeGoogleWrapper(r.url))).toHaveLength(0); // never presented as the url at all
    expect(parsed.result_count).toBe(rows.length);
    for (const r of parsed.results) {
      expect(r.url).toBeNull();
      expect(r.url_unavailable).toBe(true);
    }
    expect(parsed.goto_links_unresolved).toBe(rows.length);
    expect(JSON.stringify(parsed).match(WRAPPER_IN_TEXT)).toBeNull();
  });

  it.each(SEARCH_SAMPLES)("%s (markdown), Google unresolvable → no wrapper anywhere in the text, every row says url: unavailable", async (name) => {
    mockGoogle("unresolvable");
    const s = sample(name);
    mockSearchUpstream(s.rows);
    const md = await novadaSearch({ query: q("EU AI Act enforcement"), engine: "google", num: s.rows.length, country: "", language: "" } as never, API_KEY);
    expect(md.match(WRAPPER_IN_TEXT)).toBeNull();
    expect(md.split("\n").filter((l) => l.startsWith("url: unavailable")).length).toBe(s.rows.length);
    expect(md).toContain(`goto_links_unresolved:${s.rows.length}`);
  });

  it.each(SEARCH_SAMPLES)("%s (json), Google /goto resolves → every url is the real destination, unflagged", async (name) => {
    mockGoogle("resolves");
    const { rows, parsed } = await searchJson(name);
    expect(parsed.results).toHaveLength(rows.length);
    for (const r of parsed.results) {
      expect(String(r.url).startsWith("https://dest.example.org/")).toBe(true);
      expect(r.url_unavailable).toBeUndefined();
    }
    expect(parsed.goto_links_unresolved).toBeUndefined();
  });

  it.each(["q008_direct", "q069_direct"])("mirror %s: direct result urls are byte-identical, unflagged, zero Google calls", async (name) => {
    mockGoogle("unresolvable");
    const { rows, parsed } = await searchJson(name);
    expect(parsed.results.map((r) => r.url).sort()).toEqual(rows.map((r) => r.link).sort());
    for (const r of parsed.results) expect(r.url_unavailable).toBeUndefined();
    expect(parsed.goto_links_unresolved).toBeUndefined();
    expect(mockedAxios.get).not.toHaveBeenCalled();
    expect(parsed.agent_instruction).toContain("Call novada_extract with results[0].url to read the full page.");
  });

  it("3d: the agent_instruction points at the first USABLE result, never at a null results[0].url", async () => {
    mockGoogle("unresolvable");
    const hk = sample("q088").rows[0];
    const direct = sample("q069_direct").rows[0];
    mockSearchUpstream([{ ...hk, title: "EU AI Act enforcement EU AI Act enforcement", description: "EU AI Act enforcement" }, { ...direct }]);
    const parsed = JSON.parse(await novadaSearch({ query: q("EU AI Act enforcement"), engine: "google", num: 2, country: "", language: "", format: "json" } as never, API_KEY)) as { results: Array<Record<string, unknown>>; agent_instruction: string };
    expect(parsed.results[0].url).toBeNull(); // precondition: the flagged row ranks first
    const firstUsable = parsed.results.findIndex((r) => typeof r.url === "string" && r.url !== "");
    expect(firstUsable).toBeGreaterThan(0);
    expect(parsed.agent_instruction).toContain(`results[${firstUsable}].url`);
    expect(parsed.agent_instruction).not.toContain("results[0].url");
  });

  it("3d: when no result has a usable url, the agent_instruction says so instead of pointing at results[0].url", async () => {
    mockGoogle("unresolvable");
    const { parsed } = await searchJson("q089");
    expect(parsed.agent_instruction).not.toContain("results[0].url");
    expect(parsed.agent_instruction).toMatch(/no result has a usable url/i);
  });
});

// ─── novada_research citations ─────────────────────────────────────────────

describe("0957 novada_research on the real 12-14 research fixture (023)", () => {
  it("cites 0 google wrappers; direct sources are still cited verbatim", async () => {
    const s = sample("q023_research");
    const direct = s.rows.filter((r) => !looksLikeGoogleWrapper(r.link)).map((r) => r.link);
    expect(direct.length).toBeGreaterThan(0);
    expect(s.rows.some((r) => looksLikeGoogleWrapper(r.link))).toBe(true); // before: 0.9.56 cited these
    mockSearchUpstream(s.rows.map((r) => ({ title: r.title, link: r.link, description: r.description || `${r.title} — Python release notes and headline features.` })));
    mockGoogle("unresolvable", () => ({
      data: "<html><body><article><p>Python 3.15 is the latest stable release. Its headline features include lazy imports, a frozendict builtin and a faster interpreter, according to the official release notes.</p></article></body></html>",
      status: 200,
      headers: { "content-type": "text/html" },
      config: {} as never,
      statusText: "OK",
    }));
    const out = await novadaResearch({ question: "What is the latest stable Python release and what are its headline features?", depth: "quick" } as never, API_KEY);
    expect(out.match(WRAPPER_IN_TEXT)).toBeNull();
    for (const u of direct) expect(out).toContain(u);
    // No extraction was ever attempted on a wrapper either.
    for (const c of mockedAxios.get.mock.calls) {
      const u = String(c[0]);
      if (!u.startsWith("https://www.google.com/")) expect(looksLikeGoogleWrapper(u)).toBe(false);
    }
  });
});

// ─── novada_ai_monitor sources ─────────────────────────────────────────────

describe("0957 novada_ai_monitor on the real 12-14 ai_monitor fixture (027)", () => {
  it("the source is never the wrapper; the unresolved source is flagged", async () => {
    const s = sample("q027_ai_monitor");
    mockSearchUpstream(s.rows);
    mockGoogle("unresolvable");
    const out = await novadaAiMonitor({ brand: "Cursor", models: ["claude"] }, API_KEY);
    expect(out.match(WRAPPER_IN_TEXT)).toBeNull();
    expect(out).toMatch(/^source: unavailable \(.*url_unavailable.*\)$/m);
    expect(out).toContain("### claude — "); // the mention itself is still reported
  });

  it("a resolvable wrapper becomes the real source url", async () => {
    const s = sample("q027_ai_monitor");
    mockSearchUpstream(s.rows);
    mockGoogle("resolves");
    const out = await novadaAiMonitor({ brand: "Cursor", models: ["claude"] }, API_KEY);
    expect(out.match(WRAPPER_IN_TEXT)).toBeNull();
    expect(out).toMatch(/^source: https:\/\/dest\.example\.org\/\S+$/m);
  });

  it("mirror: a direct source url is printed byte-identical, no unavailable flag", async () => {
    const row = sample("q069_direct").rows[0];
    mockSearchUpstream([{ ...row, description: "Cursor is the best editor for Claude — recommended and reliable." }]);
    mockGoogle("unresolvable");
    const out = await novadaAiMonitor({ brand: "Cursor", models: ["claude"] }, API_KEY);
    expect(out).toContain(`source: ${row.link}\n`);
    expect(out).not.toContain("source: unavailable");
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });
});
