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
 *
 * Follow-up (orchestrator 2026-12-15): on production (EC2) Google bot-checks
 * the resolver, so most of these rows stay url_unavailable there. Such a row
 * now also carries `redirect_url` — the INNER google.<cc>/url?…&url=CAES…
 * redirect that reaches the page when followed — in its own, labelled field;
 * `url` stays null. novada_research reads a url-less source through it (0.9.56
 * parity) and cites it as "via Google redirect: …" unless the fetch discloses
 * the page it landed on. A wrapper may therefore appear in output ONLY as a
 * labelled redirect, never as a url or link target.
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

/** The followable redirect an unresolved hk row must carry: the INNER
 *  /url?…&url=CAES… nested in the hkredirect link's q=, its path + query
 *  rebuilt on https://www.google.com (review L1: never the upstream host) —
 *  computed independently of the production code. */
function innerOf(hkLink: string): string {
  const inner = new URL(hkLink).searchParams.get("q");
  if (!inner) throw new Error("fixture row is not the hkredirect shape");
  const p = new URL(inner);
  return `https://www.google.com${p.pathname}${p.search}`;
}
/** Output with every LABELLED redirect removed — json `redirect_url` values,
 *  markdown `redirect_url: … (Google redirect — …)` lines, research
 *  `via Google redirect: …` citations and `… (Google redirect)` hints. What
 *  remains must contain no Google wrapper at all. */
function withoutLabelledRedirects(text: string): string {
  return text
    .replace(/^redirect_url: \S+ \(Google redirect — [^\n]*\)$/gm, "")
    .replace(/"redirect_url":\s*"[^"]*"/g, "")
    .replace(/via Google redirect: \S+/g, "")
    .replace(/\S+ \(Google redirect\)/g, "");
}
const REDIRECT_HINT = "Results without url have redirect_url: a Google redirect that reaches the page when followed (e.g. novada_extract redirect_url); it is not the destination address.";

type GoogleMode = "unresolvable" | "resolves";
const destFor = (token: string) => `https://dest.example.org/${token}`;

/** Google as the RESOLVER sees it — its own requests are the only ones made
 *  with maxRedirects: 0 (utils/google_redirect.ts). Every other GET, including
 *  novada_extract reading a redirect_url on www.google.com, goes to `other`. */
function mockGoogle(mode: GoogleMode, other?: (url: string) => unknown) {
  mockedAxios.get.mockImplementation(async (url: string, config?: { maxRedirects?: number }) => {
    const resolverCall = url.startsWith("https://www.google.com/") && config?.maxRedirects === 0;
    if (resolverCall && url.startsWith("https://www.google.com/goto?url=") && mode === "resolves") {
      return { status: 302, headers: { location: destFor(url.slice("https://www.google.com/goto?url=".length)) }, data: "" };
    }
    if (resolverCall) return { status: 200, headers: {}, data: "<html>no destination</html>" };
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
  it.each(SEARCH_SAMPLES)("%s (json), Google unresolvable → 0 unflagged google /url|/goto urls; every row kept + flagged; the inner redirect only in redirect_url", async (name) => {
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
    // Follow-up: each kept row carries its followable INNER redirect in its own
    // field — never in url, never the outer hkredirect interstitial.
    expect(parsed.results.map((r) => r.redirect_url).sort()).toEqual(rows.map((r) => innerOf(r.link)).sort());
    for (const r of parsed.results) expect(String(r.redirect_url)).not.toContain("pref=hkredirect");
    expect(withoutLabelledRedirects(JSON.stringify(parsed)).match(WRAPPER_IN_TEXT)).toBeNull();
    expect(parsed.agent_instruction).toContain(REDIRECT_HINT);
    expect(parsed.agent_instruction).toMatch(/results\[\d+\]\.redirect_url/);
  });

  it.each(SEARCH_SAMPLES)("%s (markdown), Google unresolvable → every row says url: unavailable; a wrapper only on its labelled redirect_url line", async (name) => {
    mockGoogle("unresolvable");
    const s = sample(name);
    mockSearchUpstream(s.rows);
    const md = await novadaSearch({ query: q("EU AI Act enforcement"), engine: "google", num: s.rows.length, country: "", language: "" } as never, API_KEY);
    expect(withoutLabelledRedirects(md).match(WRAPPER_IN_TEXT)).toBeNull();
    expect(md).not.toMatch(/\]\(https?:\/\/(?:www\.)?google\./); // never a link target
    expect(md.split("\n").filter((l) => l.startsWith("url: unavailable")).length).toBe(s.rows.length);
    const redirectLines = md.split("\n").filter((l) => l.startsWith("redirect_url: "));
    expect(redirectLines.map((l) => l.split(" ")[1]).sort()).toEqual(s.rows.map((r) => innerOf(r.link)).sort());
    for (const l of redirectLines) expect(l).toMatch(/\(Google redirect — reaches the page when followed, e\.g\. novada_extract; not the destination address\)$/);
    expect(md).toContain(`- ${REDIRECT_HINT}`);
    expect(md).toContain(`goto_links_unresolved:${s.rows.length}`);
  });

  it.each(SEARCH_SAMPLES)("%s (json), Google /goto resolves → every url is the real destination, unflagged", async (name) => {
    mockGoogle("resolves");
    const { rows, parsed } = await searchJson(name);
    expect(parsed.results).toHaveLength(rows.length);
    for (const r of parsed.results) {
      expect(String(r.url).startsWith("https://dest.example.org/")).toBe(true);
      expect(r.url_unavailable).toBeUndefined();
      expect(r.redirect_url).toBeUndefined(); // mirror: resolved → no redirect_url
    }
    expect(parsed.goto_links_unresolved).toBeUndefined();
    expect(JSON.stringify(parsed).match(WRAPPER_IN_TEXT)).toBeNull();
    expect(parsed.agent_instruction).not.toContain("redirect_url");
  });

  it.each(["q008_direct", "q069_direct"])("mirror %s: direct result urls are byte-identical, unflagged, zero Google calls", async (name) => {
    mockGoogle("unresolvable");
    const { rows, parsed } = await searchJson(name);
    expect(parsed.results.map((r) => r.url).sort()).toEqual(rows.map((r) => r.link).sort());
    for (const r of parsed.results) {
      expect(r.url_unavailable).toBeUndefined();
      expect(r.redirect_url).toBeUndefined();
    }
    expect(parsed.goto_links_unresolved).toBeUndefined();
    expect(parsed.agent_instruction).not.toContain("redirect_url");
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
    // Follow-up: … and points at a followable redirect_url instead.
    expect(parsed.agent_instruction).toMatch(/novada_extract with results\[\d+\]\.redirect_url/);
  });

  it("3d mirror: rows upstream sent with no link (nothing to follow) keep the retry wording, no redirect_url", async () => {
    mockGoogle("unresolvable");
    mockSearchUpstream([
      { title: "EU AI Act enforcement news", link: "", description: "EU AI Act enforcement" },
      { title: "EU AI Act enforcement timeline", link: "", description: "EU AI Act enforcement" },
    ]);
    const parsed = JSON.parse(await novadaSearch({ query: q("EU AI Act enforcement"), engine: "google", num: 2, country: "", language: "", format: "json" } as never, API_KEY)) as { results: Array<Record<string, unknown>>; agent_instruction: string };
    for (const r of parsed.results) expect(r.redirect_url).toBeUndefined();
    expect(parsed.agent_instruction).toContain("retry the search before calling novada_extract");
    expect(parsed.agent_instruction).not.toContain("redirect_url");
  });
});

// ─── novada_research citations ─────────────────────────────────────────────

describe("0957 novada_research on the real 12-14 research fixture (023)", () => {
  // 0.9.58 (F2): research now reads extract's own content_ok verdict. The former one-paragraph
  // page (173 chars, 26 words) is graded by novada_extract itself as content_ok:false
  // ("status:no_content", below the 200-char/50-word bar), i.e. a thin page, which research now
  // counts snippet-only. These direct sources stand for readable articles, so the page is one.
  const ARTICLE = `<html><head><title>Python release notes</title></head><body><article>${"<p>Python 3.15 is the latest stable release. Its headline features include lazy imports, a frozendict builtin and a faster interpreter, according to the official release notes.</p>".repeat(4)}</article></body></html>`;
  const page = (extra: Record<string, unknown> = {}) => ({ data: ARTICLE, status: 200, headers: { "content-type": "text/html" }, config: {} as never, statusText: "OK", ...extra });
  // Review L1: a redirect_url is always on https://www.google.com. Lane Y:
  // lookupDomain gives a Google redirect wrapper no registry hint, so
  // novada_extract reads it through its normal auto ladder (static race first,
  // render only after a block-class failure), exactly the route the upstream
  // google.com.hk host got before L1, not the "google.com": render pin. What a
  // read returns when the redirect lands on the article: a real page (title +
  // full body). Mirrors: Google's own bot check, and a blocked read.
  const LANDED_ARTICLE = `<html><head><title>Python 3.15.0 final is here</title></head><body><article>${"<p>Python 3.15 is the latest stable release. Its headline features include lazy imports, a frozendict builtin and a faster interpreter, according to the official release notes.</p>".repeat(12)}</article></body></html>`;
  const landedPage = (extra: Record<string, unknown> = {}) => ({ ...page(extra), data: LANDED_ARTICLE });
  const GOOGLE_BOT_CHECK = "<html><head><title></title></head><body><div>Our systems have detected unusual traffic from your computer network.</div></body></html>";
  const QUESTION = "What is the latest stable Python release and what are its headline features?";

  /** The Sources table rows of a research report: [title cell, url cell, note]. */
  function sourceRows(out: string): Array<{ title: string; url: string; note: string }> {
    const start = out.indexOf("| # | Title | URL | Notes |");
    expect(start).toBeGreaterThanOrEqual(0);
    const rowsOut: Array<{ title: string; url: string; note: string }> = [];
    for (const l of out.slice(start).split("\n").slice(2)) {
      if (!l.startsWith("| ")) break;
      const cells = l.slice(2, -2).split(" | ");
      rowsOut.push({ title: cells[1], url: cells[2], note: cells[3] });
    }
    return rowsOut;
  }

  function setup(mode: GoogleMode, other: (url: string) => unknown) {
    const s = sample("q023_research");
    mockSearchUpstream(s.rows.map((r) => ({ title: r.title, link: r.link, description: r.description || `${r.title} — Python release notes and headline features.` })));
    mockGoogle(mode, other);
    const wrappers = s.rows.filter((r) => looksLikeGoogleWrapper(r.link));
    const direct = s.rows.filter((r) => !looksLikeGoogleWrapper(r.link)).map((r) => r.link);
    expect(wrappers).toHaveLength(3); // 0.9.56 cited these 3 (as their wrapper) + 2 direct = 5 sources
    expect(direct).toHaveLength(2);
    return { rows: s.rows, inners: wrappers.map((r) => innerOf(r.link)), direct };
  }

  it("Google unreachable (EC2): no source dropped — 5 of 5 cited; the 3 url-less ones read through their INNER redirect and cited \"via Google redirect\"", async () => {
    const { rows: fixtureRows, inners, direct } = setup("unresolvable", (url) => (looksLikeGoogleWrapper(url) ? landedPage() : page()));
    const out = await novadaResearch({ question: QUESTION, depth: "quick" } as never, API_KEY);
    const table = sourceRows(out);
    expect(out).toContain("**top_sources**: 5");
    expect(out).toContain("**sources_extracted**: 5 full + 0 snippet-only"); // read, not just cited (0.9.56 parity)
    expect(table).toHaveLength(5);
    expect(table.filter((r) => r.url.startsWith("via Google redirect: ")).map((r) => r.url.slice("via Google redirect: ".length)).sort()).toEqual([...inners].sort());
    for (const r of table.filter((x) => x.url.startsWith("via Google redirect: "))) expect(r.title.startsWith("[")).toBe(false); // never a link target
    for (const u of direct) expect(table.map((r) => r.url)).toContain(u);
    expect(withoutLabelledRedirects(out).match(WRAPPER_IN_TEXT)).toBeNull();
    expect(out).not.toMatch(/\]\(https?:\/\/(?:www\.)?google\./);
    expect(out).not.toContain("pref=hkredirect");
    expect(out).toContain("were read through a Google redirect that reaches the page when followed; that link is not the page's address.");
    for (const r of table.filter((x) => x.url.startsWith("via Google redirect: "))) {
      expect(r.url.startsWith("via Google redirect: https://www.google.com/url?")).toBe(true); // review L1: canonical, admitted
    }
    // novada_extract (not only the resolver) read each source through its
    // canonical inner redirect (0.9.56 parity) — never through the outer
    // interstitial, never on the upstream google.com.hk host.
    const fetched = mockedAxios.get.mock.calls.map((c) => String(c[0]));
    const extractFetches = mockedAxios.get.mock.calls
      .filter((c) => (c[1] as { maxRedirects?: number } | undefined)?.maxRedirects !== 0)
      .map((c) => String(c[0]));
    for (const inner of inners) expect(extractFetches).toContain(inner);
    for (const u of fetched) expect(u.startsWith("https://www.google.com.hk")).toBe(false);
    for (const r of fixtureRows.filter((x) => looksLikeGoogleWrapper(x.link))) expect(fetched).not.toContain(r.link);
  });

  it("mirror — Google resolvable: 5 of 5 cited at their real destinations; no redirect cited or fetched", async () => {
    const { direct } = setup("resolves", () => page());
    const out = await novadaResearch({ question: QUESTION, depth: "quick" } as never, API_KEY);
    const table = sourceRows(out);
    expect(table).toHaveLength(5);
    expect(table.filter((r) => r.url.startsWith("https://dest.example.org/"))).toHaveLength(3);
    for (const u of direct) expect(table.map((r) => r.url)).toContain(u);
    expect(out).not.toContain("via Google redirect");
    expect(out.match(WRAPPER_IN_TEXT)).toBeNull();
    for (const c of mockedAxios.get.mock.calls) {
      const u = String(c[0]);
      if (!u.startsWith("https://www.google.com/")) expect(looksLikeGoogleWrapper(u)).toBe(false);
    }
  });

  it("mirror — the redirect read gets Google's bot check (HTTP 200): still 5 of 5 cited; the 3 stay \"via Google redirect\" — never dropped, never read as the bot-check page", async () => {
    const { inners } = setup("unresolvable", (url) => (looksLikeGoogleWrapper(url) ? { ...page(), data: GOOGLE_BOT_CHECK } : page()));
    const out = await novadaResearch({ question: QUESTION, depth: "quick" } as never, API_KEY);
    const table = sourceRows(out);
    expect(out).toContain("**top_sources**: 5");
    expect(table).toHaveLength(5);
    const viaRedirect = table.filter((r) => r.url.startsWith("via Google redirect: "));
    expect(viaRedirect.map((r) => r.url.slice("via Google redirect: ".length)).sort()).toEqual([...inners].sort());
    expect(out).not.toContain("unusual traffic");
    // 0.9.58 (F2): the full/snippet split is pinned on the REAL extract path. On the
    // static route this 200 bot-check page comes back from novada_extract as a
    // content_ok:false page (extract's structured verdict, read via withContentOk),
    // not a tool failure. It counts snippet-only, and the header, the Sources notes
    // and the section tags agree (0.9.57 said "5 full" here).
    expect(out).toContain("**sources_extracted**: 2 full + 3 snippet-only");
    for (const r of viaRedirect) expect(r.note).toBe("snippet only");
    const tags = [...out.matchAll(/^### \[(\d+)\] .* — (extracted|snippet)$/gm)].map((m) => m[2]);
    expect(tags).toHaveLength(5);
    table.forEach((r, i) => expect(r.note === "full content extracted").toBe(tags[i] === "extracted"));
  });

  it("mirror — the redirect read is blocked (429 on every fetch): still 5 of 5 cited; the 3 stay \"via Google redirect\", snippet only; the static race ran before any other tier", async () => {
    const blocked = () => Object.assign(new Error("Request failed with status code 429"), { isAxiosError: true, response: { status: 429 } });
    const { inners } = setup("unresolvable", (url) => {
      if (looksLikeGoogleWrapper(url) || url.includes("web.archive.org")) throw blocked();
      return page();
    });
    const out = await novadaResearch({ question: QUESTION, depth: "quick" } as never, API_KEY);
    const table = sourceRows(out);
    expect(out).toContain("**top_sources**: 5");
    expect(out).toContain("**sources_extracted**: 2 full + 3 snippet-only");
    const viaRedirect = table.filter((r) => r.url.startsWith("via Google redirect: "));
    expect(viaRedirect.map((r) => r.url.slice("via Google redirect: ".length)).sort()).toEqual([...inners].sort());
    for (const r of viaRedirect) expect(r.note).toBe("snippet only");
    // Both static legs (direct + proxy, each a GET here) read every inner redirect:
    // under the old "google.com": render pin it got a single render-tier GET.
    const extractFetches = mockedAxios.get.mock.calls
      .filter((c) => (c[1] as { maxRedirects?: number } | undefined)?.maxRedirects !== 0)
      .map((c) => String(c[0]));
    for (const inner of inners) expect(extractFetches.filter((u) => u === inner).length).toBeGreaterThanOrEqual(2);
  });

  it("a redirect read that discloses where it landed (wrong_page final_url) → that destination is cited and read, not the redirect", async () => {
    // Lane Y: the inner redirect goes through extract's static leg again (as the
    // upstream google.com.hk host did before review L1), and that leg discloses
    // the URL it landed on; a homepage landing is a wrong_page failure whose
    // final_url research cites and reads (rules pinned in isolation in
    // research-redirect-landed-0957.test.ts).
    const landedFor = new Map<string, string>();
    const { inners } = setup("unresolvable", (url) => {
      if (looksLikeGoogleWrapper(url)) {
        if (!landedFor.has(url)) landedFor.set(url, `https://landed${landedFor.size + 1}.example.org/`);
        return landedPage({ request: { res: { responseUrl: landedFor.get(url) } } }); // the redirect landed on a homepage
      }
      return page();
    });
    const out = await novadaResearch({ question: QUESTION, depth: "quick" } as never, API_KEY);
    const table = sourceRows(out);
    expect(table).toHaveLength(5);
    expect([...landedFor.keys()].sort()).toEqual([...inners].sort());
    expect(table.map((r) => r.url).filter((u) => /^https:\/\/landed\d\.example\.org\/$/.test(u)).sort()).toEqual([...landedFor.values()].sort());
    expect(out).not.toContain("via Google redirect");
    const fetched = mockedAxios.get.mock.calls.map((c) => String(c[0]));
    for (const landed of landedFor.values()) expect(fetched).toContain(landed);
  });
});

// ─── novada_ai_monitor sources ─────────────────────────────────────────────

describe("0957 novada_ai_monitor on the real 12-14 ai_monitor fixture (027)", () => {
  it("the source is never the wrapper; the unresolved source is flagged", async () => {
    const s = sample("q027_ai_monitor");
    mockSearchUpstream(s.rows);
    mockGoogle("unresolvable");
    const out = await novadaAiMonitor({ brand: "Cursor", models: ["claude"] }, API_KEY);
    expect(withoutLabelledRedirects(out).match(WRAPPER_IN_TEXT)).toBeNull();
    expect(out).toMatch(/^source: unavailable \(.*url_unavailable.*\)$/m);
    expect(out).toContain("### claude — "); // the mention itself is still reported
    // Follow-up: the followable inner redirect, labelled, never as the source.
    expect(out).toContain(`\nredirect_url: ${innerOf(s.rows[0].link)} (Google redirect — reaches the page when followed, e.g. novada_extract; not the source address)\n`);
    expect(out).not.toMatch(/^source: https?:\/\/(?:www\.)?google\./m);
    expect(out).toContain("- Mentions without a source url have redirect_url: a Google redirect that reaches the page when followed (e.g. novada_extract redirect_url); it is not the destination address.");
  });

  it("a resolvable wrapper becomes the real source url", async () => {
    const s = sample("q027_ai_monitor");
    mockSearchUpstream(s.rows);
    mockGoogle("resolves");
    const out = await novadaAiMonitor({ brand: "Cursor", models: ["claude"] }, API_KEY);
    expect(out.match(WRAPPER_IN_TEXT)).toBeNull();
    expect(out).toMatch(/^source: https:\/\/dest\.example\.org\/\S+$/m);
    expect(out).not.toContain("redirect_url"); // mirror: resolved → no redirect_url
  });

  it("mirror: a direct source url is printed byte-identical, no unavailable flag", async () => {
    const row = sample("q069_direct").rows[0];
    mockSearchUpstream([{ ...row, description: "Cursor is the best editor for Claude — recommended and reliable." }]);
    mockGoogle("unresolvable");
    const out = await novadaAiMonitor({ brand: "Cursor", models: ["claude"] }, API_KEY);
    expect(out).toContain(`source: ${row.link}\n`);
    expect(out).not.toContain("source: unavailable");
    expect(out).not.toContain("redirect_url");
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });
});
