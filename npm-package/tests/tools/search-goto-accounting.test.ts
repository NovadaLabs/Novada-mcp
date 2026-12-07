/**
 * G3 (2026-12-07 patch, Q-quality I-02): novada_search must account for EVERY
 * upstream row in its header — returned (incl. kept-and-flagged url_unavailable
 * rows) + dropped-with-reason — never report "No results found" when upstream
 * returned rows, and never hint an engine that was already tried.
 *
 * Fixtures are REDACTED live captures from 2026-12-07 (see the fixture's _note):
 *   q089_week_no_organic      — time_range:week, upstream returned NO organic rows (068's shape)
 *   q068_week_news_one_row    — time_range:week + source_type:news, upstream returned 1 row (089's "5→1")
 *   q088_nofilter_9rows_7goto — no filters, 9 upstream rows, 7 of them /goto, num:5
 *   q008_nofilter_4rows_2goto — no filters, 4 upstream rows, 2 of them /goto, num:5
 * Google's /goto and /url endpoints are mocked as unresolvable (200, no
 * destination) — the production condition behind "url: unavailable".
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import axios from "axios";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { novadaSearch } from "../../src/tools/search.js";

vi.mock("axios");
const mockedAxios = vi.mocked(axios);
const API_KEY = "test-key-g3-accounting";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(path.join(here, "../fixtures/google-serp-goto-accounting-2026-12-07.json"), "utf8"),
) as { samples: Record<string, { rest: Record<string, unknown> }> };
const rest = (name: string) => structuredClone(fixture.samples[name].rest);

let uniq = 0;
const q = (base: string) => `${base} g3-${++uniq}-${Date.now()}`; // defeat the 60s search cache

/** Inline submit when the rest carries organic rows (the common google shape);
 *  otherwise submit → task_id → download, exactly like the live 089a capture
 *  (inline json present but no organic array, so the fast path is skipped). */
function mockUpstream(r: Record<string, unknown>) {
  const hasOrganic = Array.isArray(r.organic) || Array.isArray(r.organic_results);
  mockedAxios.post.mockResolvedValue({
    data: hasOrganic
      ? { code: 0, data: { data: { json: [{ rest: r }] } } }
      : { code: 0, data: { task_id: "task-g3", data: { json: [{ rest: r }] } } },
  });
  mockedAxios.get.mockImplementation(async (url: string) => {
    if (url.includes("scraper_download")) return { data: [{ rest: r }] };
    if (url.startsWith("https://www.google.com/")) return { status: 200, headers: {}, data: "<html>no destination</html>" };
    throw new Error(`unexpected axios.get(${url})`);
  });
}

function header(md: string): string {
  const line = md.split("\n").find((l) => l.startsWith("results:"));
  if (!line) throw new Error("no header line");
  return line;
}
function headerNum(h: string, key: string): number | undefined {
  const m = new RegExp(`(?:^|\\| )${key}:(\\d+)`).exec(h);
  return m ? Number(m[1]) : undefined;
}
function droppedSum(h: string): number {
  const m = /\| dropped:([^|]+)/.exec(h);
  if (!m) return 0;
  return m[1].trim().split(",").reduce((s, kv) => s + Number(kv.split("=")[1]), 0);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("G3 RED — every upstream row accounted for (088/089 shape)", () => {
  it("088: 9 upstream rows, 7 unresolvable /goto, num:5 → header = returned + dropped, goto count only counts shown rows (markdown)", async () => {
    mockUpstream(rest("q088_nofilter_9rows_7goto"));
    const md = await novadaSearch({ query: q("EU AI Act enforcement"), engine: "google", num: 5, country: "", language: "" }, API_KEY);
    const h = header(md);
    const returned = headerNum(h, "results")!;
    expect(returned).toBe(5);
    expect(headerNum(h, "upstream_rows")).toBe(9);
    expect(h).toContain("dropped:beyond_num=4");
    expect(returned + droppedSum(h)).toBe(9);
    // flagged rows are a subset of the returned rows, and every one is rendered
    const shownUnavailable = md.split("\n").filter((l) => l.startsWith("url: unavailable")).length;
    expect(headerNum(h, "goto_links_unresolved") ?? 0).toBe(shownUnavailable);
    expect(shownUnavailable).toBeLessThanOrEqual(returned);
    expect(md.match(/^## \d+\. /gm)?.length).toBe(returned);
    expect(md).not.toContain("/goto?url=");
  });

  it("088: same accounting in json (upstream_rows, dropped, goto_links_unresolved ⊆ results)", async () => {
    mockUpstream(rest("q088_nofilter_9rows_7goto"));
    const parsed = JSON.parse(await novadaSearch({ query: q("EU AI Act enforcement"), engine: "google", num: 5, country: "", language: "", format: "json" }, API_KEY));
    expect(parsed.result_count).toBe(5);
    expect(parsed.upstream_rows).toBe(9);
    expect(parsed.dropped).toEqual({ beyond_num: 4 });
    const flagged = parsed.results.filter((r: { url_unavailable?: boolean }) => r.url_unavailable).length;
    expect(parsed.goto_links_unresolved ?? 0).toBe(flagged);
  });

  it("089: upstream returned 1 row for time_range:week → header attributes the shortfall to upstream (upstream_rows:1), no drop", async () => {
    mockUpstream(rest("q068_week_news_one_row"));
    const md = await novadaSearch({ query: q("EU AI Act enforcement"), engine: "google", num: 5, time_range: "week", country: "", language: "" }, API_KEY);
    const h = header(md);
    expect(h).toContain("requested:5 returned:1");
    expect(headerNum(h, "upstream_rows")).toBe(1);
    expect(h).not.toContain("dropped:");
  });

  it("008: 4 upstream rows (2 /goto) for num:5 → upstream_rows:4, goto_links_unresolved:2, no drop", async () => {
    mockUpstream(rest("q008_nofilter_4rows_2goto"));
    const md = await novadaSearch({ query: q("Node.js current LTS version release schedule"), engine: "google", num: 5, country: "", language: "" }, API_KEY);
    const h = header(md);
    expect(headerNum(h, "results")).toBe(4);
    expect(headerNum(h, "upstream_rows")).toBe(4);
    expect(headerNum(h, "goto_links_unresolved")).toBe(2);
    expect(h).not.toContain("dropped:");
  });

  it("duplicate upstream rows are counted as dropped:duplicate, never silently", async () => {
    mockUpstream({ organic: [
      { title: "A", link: "https://a.example.com/x", description: "a" },
      { title: "A again", link: "https://A.example.com/x", description: "a2" },
      { title: "B", link: "https://b.example.com/y", description: "b" },
    ] });
    const md = await novadaSearch({ query: q("dup rows"), engine: "google", num: 10, country: "", language: "" }, API_KEY);
    const h = header(md);
    expect(headerNum(h, "upstream_rows")).toBe(3);
    expect(h).toContain("dropped:duplicate=1");
    expect(headerNum(h, "results")! + droppedSum(h)).toBe(3);
  });

  it("an upstream row with no link at all is kept and flagged, not skipped by the renderer", async () => {
    mockUpstream({ organic: [
      { title: "Has link", link: "https://ok.example.com/", description: "ok" },
      { title: "No link row", description: "title and snippet only" },
    ] });
    const md = await novadaSearch({ query: q("no link row"), engine: "google", num: 2, country: "", language: "" }, API_KEY);
    expect(headerNum(header(md), "results")).toBe(2);
    expect(md.match(/^## \d+\. /gm)?.length).toBe(2);
    expect(md).toContain("No link row");
    expect(md).toMatch(/url: unavailable \(upstream returned no link/);
  });
});

describe("G3 RED — no false 'No results found', no hint for an engine already used (068 shape)", () => {
  it("068: time_range:week + source_type:news, upstream returned NO organic rows → names the filters, never hints engine=\"google\" (markdown)", async () => {
    mockUpstream(rest("q089_week_no_organic"));
    const md = await novadaSearch({ query: q("EU AI Act enforcement"), engine: "google", num: 5, time_range: "week", source_type: "news", country: "", language: "" }, API_KEY);
    const h = header(md);
    expect(headerNum(h, "results")).toBe(0);
    expect(headerNum(h, "upstream_rows")).toBe(0);
    expect(h).toContain("time:week");
    expect(md).not.toContain('engine="google"');
    expect(md).toMatch(/engine="duckduckgo"/);
    expect(md).toMatch(/time_range/); // tells the agent to widen/drop the date filter
  });

  it("068: json empty branch carries upstream_rows:0 and never hints the engine used", async () => {
    mockUpstream(rest("q089_week_no_organic"));
    const parsed = JSON.parse(await novadaSearch({ query: q("EU AI Act enforcement"), engine: "google", num: 5, time_range: "week", source_type: "news", country: "", language: "", format: "json" }, API_KEY));
    expect(parsed.result_count).toBe(0);
    expect(parsed.upstream_rows).toBe(0);
    expect(JSON.stringify(parsed.hints)).not.toContain('engine=\\"google\\"');
    expect(JSON.stringify(parsed.hints)).toMatch(/time_range/);
  });

  it("engine=duckduckgo empty → the hint never suggests duckduckgo", async () => {
    mockUpstream({ organic: [] });
    const md = await novadaSearch({ query: q("ddg empty"), engine: "duckduckgo", num: 5, country: "", language: "" }, API_KEY);
    expect(md).toContain("No results found for:");
    expect(md).not.toContain('engine="duckduckgo"');
    expect(md).toMatch(/engine="google"/);
  });

  it("upstream returned rows but exclude_social removed all → not 'No results found'; header says why (markdown + json)", async () => {
    const social = { organic: [
      { title: "X post", link: "https://x.com/acme", description: "tweet" },
      { title: "Reddit thread", link: "https://www.reddit.com/r/acme/x", description: "thread" },
    ] };
    mockUpstream(social);
    const md = await novadaSearch({ query: q("acme all social"), engine: "google", num: 10, exclude_social: true, country: "", language: "" }, API_KEY);
    expect(md).not.toContain("No results found");
    const h = header(md);
    expect(headerNum(h, "upstream_rows")).toBe(2);
    expect(h).toContain("dropped:excluded_social=2");
    expect(md).toContain("exclude_social");

    mockUpstream(social);
    const parsed = JSON.parse(await novadaSearch({ query: q("acme all social"), engine: "google", num: 10, exclude_social: true, country: "", language: "", format: "json" }, API_KEY));
    expect(parsed.result_count).toBe(0);
    expect(parsed.upstream_rows).toBe(2);
    expect(parsed.dropped).toEqual({ excluded_social: 2 });
    expect(parsed.agent_instruction).not.toMatch(/No results found/);
  });
});

describe("G3 MIRROR — fully resolved results are unchanged", () => {
  const rows = [
    { title: "Alpha guide", link: "https://alpha.example.com/a", description: "alpha guide text" },
    { title: "Beta guide", link: "https://beta.example.com/b", description: "beta guide text" },
  ];

  it("markdown header is byte-identical in shape to f1f4ef0 when upstream rows == num and all resolved", async () => {
    mockUpstream({ organic: rows });
    const md = await novadaSearch({ query: q("guide"), engine: "google", num: 2, country: "", language: "" }, API_KEY);
    expect(header(md)).toMatch(/^results:2 \| engine:google \(via scraper-api\) \| source: live \| reranked:true \| search_id:search-\d+-\d+$/);
    expect(md).not.toContain("url: unavailable");
    expect(md).toContain("https://alpha.example.com/a");
  });

  it("json key set is unchanged when upstream rows == num and all resolved", async () => {
    mockUpstream({ organic: rows });
    const parsed = JSON.parse(await novadaSearch({ query: q("guide"), engine: "google", num: 2, country: "", language: "", format: "json" }, API_KEY));
    expect(Object.keys(parsed).filter((k) => k !== "output_saved").sort()).toEqual(
      ["agent_instruction", "engine", "query", "result_count", "results", "search_id", "source", "status"],
    );
    expect(parsed).not.toHaveProperty("upstream_rows");
    expect(parsed).not.toHaveProperty("dropped");
    expect(parsed).not.toHaveProperty("goto_links_unresolved");
    expect(parsed.results.every((r: { url_unavailable?: boolean }) => !r.url_unavailable)).toBe(true);
  });

  it("genuinely empty google SERP without filters still says 'No results found' and suggests the untried engines", async () => {
    mockUpstream({ organic: [] });
    const md = await novadaSearch({ query: q("nothing here"), engine: "google", num: 5, country: "", language: "" }, API_KEY);
    expect(md).toContain("No results found for:");
    expect(md).toMatch(/engine="duckduckgo"/);
    expect(md).toMatch(/engine="yandex"/);
    expect(md).not.toMatch(/time_range/);
  });
});
