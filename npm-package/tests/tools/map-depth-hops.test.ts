/**
 * I-01 (2026-12-07 test program): novada_map BFS treated max_depth (link HOPS) as a
 * PATH-SEGMENT depth filter, and its per-prefix diversity cap DROPPED in-scope URLs.
 * On books.toscrape.com (every content link is 3–5 path segments deep, all under
 * /catalogue) a limit:30 map returned only "/" and "/index.html" and then claimed
 * "Site has fewer crawlable links than requested".
 *
 * Rule under test: in the BFS branch a URL is counted against `limit` only if it will
 * be returned. The only thing that removes a URL is scope (host + the seed's path
 * prefix), applied at admission; max_depth is enforced once, as hops, inside the crawl;
 * the per-prefix diversity cap defers URLs (fills remaining slots later), never drops them.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import axios from "axios";
import { novadaMap } from "../../src/tools/map.js";

vi.mock("axios");
const mockedAxios = vi.mocked(axios);

beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { vi.restoreAllMocks(); });

function page(hrefs: string[]): string {
  return `<html><body><p>${"word ".repeat(30)}</p>${hrefs.map(h => `<a href="${h}">link</a>`).join("")}</body></html>`;
}

/** Serve `site[pathname]` for page fetches; every robots/sitemap probe is a 404 (forces BFS). */
function serveSite(site: Record<string, string[]>): void {
  mockedAxios.get.mockImplementation(async (url: unknown) => {
    const u = new URL(String(url));
    if (/robots\.txt$|sitemap/i.test(u.pathname)) throw new Error("404");
    const hrefs = site[u.pathname] ?? site[u.pathname.replace(/\/$/, "")];
    if (!hrefs) throw new Error("404");
    return { data: page(hrefs), status: 200, headers: { "content-type": "text/html" }, config: {} as never, statusText: "OK" };
  });
}

function fetchedPaths(): string[] {
  return mockedAxios.get.mock.calls.map(c => new URL(String(c[0])).pathname);
}

function listed(result: string): string[] {
  return (result.match(/^\d+\. (\S+)$/gm) ?? []).map(l => l.replace(/^\d+\. /, ""));
}

/** books.toscrape.com-shaped home page: 73 same-host links, all but one under /catalogue,
 *  content links 3–5 path segments deep (same relative-href shape as the real site). */
const BOOKS_HOME = [
  "index.html",
  "catalogue/category/books_1/index.html",
  ...Array.from({ length: 50 }, (_, i) => `catalogue/category/books/genre-${i}_${i + 2}/index.html`),
  ...Array.from({ length: 20 }, (_, i) => `catalogue/book-title-${i}_${1000 - i}/index.html`),
  "catalogue/page-2.html",
];

describe("I-01: map BFS — max_depth is hops, not path-segment depth", () => {
  it("books.toscrape.com-shaped site: limit 30 returns 30 in-scope URLs, no false 'fewer links' notice", async () => {
    serveSite({ "/": BOOKS_HOME, "/index.html": BOOKS_HOME });
    const result = await novadaMap({ url: "https://books.toscrape.com", limit: 30 });
    const urls = listed(result);
    expect(urls).toHaveLength(30);
    expect(result).toContain("urls:30");
    expect(result).not.toContain("fewer crawlable links");
    // Deep content links (3–5 segments) are present, not filtered as "too deep".
    const deep = urls.filter(u => new URL(u).pathname.split("/").filter(Boolean).length >= 3);
    expect(deep.length).toBeGreaterThanOrEqual(25);
    // Every listed URL is the seed or one of the home page's own links (nothing invented).
    const known = new Set(["https://books.toscrape.com/", ...BOOKS_HOME.map(h => new URL(h, "https://books.toscrape.com/").href)]);
    expect(urls.filter(u => !known.has(u))).toEqual([]);
    expect(urls.every(u => new URL(u).hostname === "books.toscrape.com")).toBe(true);
    expect(new Set(urls).size).toBe(urls.length);
  });

  it("same shape with search:'genre' (50 of 73 links match) finds deep category URLs", async () => {
    serveSite({ "/": BOOKS_HOME, "/index.html": BOOKS_HOME });
    const result = await novadaMap({ url: "https://books.toscrape.com", limit: 10, search: "genre" });
    expect(result).not.toContain("No URLs found");
    expect(listed(result).some(u => u.includes("/catalogue/category/books/genre-"))).toBe(true);
  });

  it("mirror: 'fewer links' notice stays when the site really has fewer links than requested", async () => {
    const home = Array.from({ length: 5 }, (_, i) => `catalogue/category/books/genre-${i}_${i + 2}/index.html`);
    serveSite({ "/": home });
    const result = await novadaMap({ url: "https://books.toscrape.com", limit: 30 });
    expect(listed(result)).toHaveLength(6); // seed + 5 deep links — everything the site has
    expect(result).toContain("reason: Site has fewer crawlable links than requested.");
    expect(result).toContain("requested: 30 | returned: 6 | shortfall: 24");
  });

  // Chain of deep pages: / → p1 → p2 → p3, each 4 path segments deep.
  const CHAIN = {
    "/": ["/a/b/c/p1"],
    "/a/b/c/p1": ["/a/b/c/p2"],
    "/a/b/c/p2": ["/a/b/c/p3"],
    "/a/b/c/p3": [],
  };

  it("mirror: max_depth=1 bounds BFS to one hop (hop-1 URL listed, hop-2 absent, hop-1 page not fetched)", async () => {
    serveSite(CHAIN);
    const result = await novadaMap({ url: "https://deep.example.com", limit: 20, max_depth: 1 });
    expect(result).toContain("https://deep.example.com/a/b/c/p1");
    expect(result).not.toContain("/a/b/c/p2");
    expect(fetchedPaths()).not.toContain("/a/b/c/p1");
  });

  it("mirror: max_depth=2 bounds BFS to two hops (hop-3 URL absent, hop-2 page not fetched)", async () => {
    serveSite(CHAIN);
    const result = await novadaMap({ url: "https://deep.example.com", limit: 20, max_depth: 2 });
    expect(result).toContain("https://deep.example.com/a/b/c/p1");
    expect(result).toContain("https://deep.example.com/a/b/c/p2");
    expect(result).not.toContain("/a/b/c/p3");
    expect(fetchedPaths()).toContain("/a/b/c/p1");
    expect(fetchedPaths()).not.toContain("/a/b/c/p2");
  });

  it("mirror: per-prefix diversity is kept — a small prefix after a big one still makes the cut", async () => {
    const home = [
      ...Array.from({ length: 20 }, (_, i) => `/blog/2026/post-${i}`),
      "/docs/guide/intro", "/docs/guide/setup", "/docs/api/ref",
    ];
    serveSite({ "/": home });
    const result = await novadaMap({ url: "https://mixed.example.com", limit: 10, max_depth: 1 });
    const urls = listed(result);
    expect(urls).toHaveLength(10);
    for (const p of ["/docs/guide/intro", "/docs/guide/setup", "/docs/api/ref"]) {
      expect(urls).toContain(`https://mixed.example.com${p}`);
    }
    expect(result).not.toContain("fewer crawlable links");
  });
});

describe("I-01: map BFS — path-prefix scope (seed sub-path) still applies", () => {
  it("sub-path seed: deep in-prefix links kept, out-of-prefix links excluded", async () => {
    serveSite({ "/docs": ["/docs/v2/guide/install", "/blog/post-1", "/docs/v2/api/ref", "/pricing"] });
    const result = await novadaMap({ url: "https://site.example.com/docs", limit: 20, max_depth: 1 });
    expect(result).toContain("https://site.example.com/docs/v2/guide/install");
    expect(result).toContain("https://site.example.com/docs/v2/api/ref");
    expect(result).not.toContain("/blog/post-1");
    expect(result).not.toContain("/pricing");
  });

  it("sub-path seed: out-of-prefix links do not use up the limit (no false 'fewer links')", async () => {
    const hrefs = [
      ...Array.from({ length: 10 }, (_, i) => `/blog/post-${i}`),
      ...Array.from({ length: 6 }, (_, i) => `/docs/guide/chapter-${i}`),
    ];
    serveSite({ "/docs": hrefs });
    const result = await novadaMap({ url: "https://site.example.com/docs", limit: 5, max_depth: 1 });
    const urls = listed(result);
    expect(urls).toHaveLength(5);
    expect(urls.every(u => new URL(u).pathname.startsWith("/docs"))).toBe(true);
    expect(result).not.toContain("fewer crawlable links");
  });
});

// Mirror tests on SHALLOW paths: behaviour that must be identical before and after the I-01
// fix (these pass on origin/main f1f4ef0 too — they pin what the fix must not change).
describe("I-01 mirrors (unchanged behaviour, shallow paths)", () => {
  const SHALLOW_CHAIN = { "/": ["/p1"], "/p1": ["/p2"], "/p2": ["/p3"], "/p3": [] };

  it("max_depth=1: hop-1 listed, hop-2 absent, hop-1 page never fetched", async () => {
    serveSite(SHALLOW_CHAIN);
    const result = await novadaMap({ url: "https://flat.example.com", limit: 20, max_depth: 1 });
    expect(result).toContain("https://flat.example.com/p1");
    expect(result).not.toContain("/p2");
    expect(fetchedPaths()).not.toContain("/p1");
  });

  it("max_depth=2: hop-2 listed, hop-3 absent, hop-2 page never fetched", async () => {
    serveSite(SHALLOW_CHAIN);
    const result = await novadaMap({ url: "https://flat.example.com", limit: 20, max_depth: 2 });
    expect(result).toContain("https://flat.example.com/p2");
    expect(result).not.toContain("/p3");
    expect(fetchedPaths()).not.toContain("/p2");
  });

  it("sub-path seed excludes out-of-prefix links", async () => {
    serveSite({ "/docs": ["/docs/a", "/blog/b", "/pricing"] });
    const result = await novadaMap({ url: "https://site.example.com/docs", limit: 20 });
    expect(result).toContain("https://site.example.com/docs/a");
    expect(result).not.toContain("/blog/b");
    expect(result).not.toContain("/pricing");
  });

  it("'fewer links' notice when the site really has fewer links", async () => {
    serveSite({ "/": Array.from({ length: 5 }, (_, i) => `/p-${i}`) });
    const result = await novadaMap({ url: "https://flat.example.com", limit: 30 });
    expect(listed(result)).toHaveLength(6);
    expect(result).toContain("reason: Site has fewer crawlable links than requested.");
  });

  it("per-prefix diversity: a small prefix listed after a big one still makes the cut", async () => {
    serveSite({ "/": [...Array.from({ length: 20 }, (_, i) => `/blog/post-${i}`), "/docs/intro", "/docs/setup", "/docs/ref"] });
    const result = await novadaMap({ url: "https://mixed.example.com", limit: 10 });
    for (const p of ["/docs/intro", "/docs/setup", "/docs/ref"]) expect(result).toContain(`https://mixed.example.com${p}`);
  });
});

// ─── Round 2 (independent review 2026-12-07, M2-review.md) ──────────────────────────────

describe("I-01 round 2: deferred links — promotion keeps hop accounting", () => {
  // One prefix (/docs) over the cap (limit 10 → MAX_PER_PREFIX 3): p3–p7 are deferred, then
  // promoted. /docs/p7 is the only page with onward links.
  const PROMO = {
    "/": Array.from({ length: 8 }, (_, i) => `/docs/p${i}`),
    "/docs/p7": ["/docs/deep", "/z/q"],
  };

  it("max_depth 2: a promoted hop-1 link is crawled and its hop-2 links are listed", async () => {
    serveSite(PROMO);
    const result = await novadaMap({ url: "https://promo.example.com", limit: 10, max_depth: 2 });
    expect(fetchedPaths()).toContain("/docs/p7");
    expect(result).toContain("https://promo.example.com/z/q");
  });

  it("max_depth 1: a promoted hop-1 link is not crawled and nothing at hop 2 is listed", async () => {
    serveSite(PROMO);
    const result = await novadaMap({ url: "https://promo.example.com", limit: 10, max_depth: 1 });
    expect(fetchedPaths()).not.toContain("/docs/p7");
    expect(result).not.toContain("/docs/deep");
    expect(result).not.toContain("/z/q");
  });
});

describe("I-01 round 2: a crawl that stopped at the limit is partial, not complete", () => {
  it("books-shaped site, limit 30: map_partial reason:limit_reached, never map_complete", async () => {
    serveSite({ "/": BOOKS_HOME, "/index.html": BOOKS_HOME });
    const result = await novadaMap({ url: "https://books.toscrape.com", limit: 30 });
    expect(listed(result)).toHaveLength(30);
    expect(result).toContain("agent_instruction: map_partial urls:30 reason:limit_reached");
    expect(result).not.toContain("map_complete");
  });

  it("mirror: a site that really has fewer links than the limit is still map_complete", async () => {
    serveSite({ "/": Array.from({ length: 5 }, (_, i) => `/p-${i}`) });
    const result = await novadaMap({ url: "https://flat.example.com", limit: 30 });
    expect(result).toContain("agent_instruction: map_complete urls:6");
    expect(result).not.toContain("map_partial");
  });
});

/** BOOKS_HOME with the 22nd genre renamed "poetry" (the real site's poetry_23 sits ~25th). */
const BOOKS_HOME_POETRY = BOOKS_HOME.map(h =>
  h === "catalogue/category/books/genre-21_23/index.html" ? "catalogue/category/books/poetry_23/index.html" : h);

describe("I-01 round 2: search picks from the whole pool, then trims to the limit", () => {
  it("BFS: a match beyond the first `limit` links is found (search 'poetry', limit 10)", async () => {
    serveSite({ "/": BOOKS_HOME_POETRY, "/index.html": BOOKS_HOME_POETRY });
    const result = await novadaMap({ url: "https://books.toscrape.com", limit: 10, search: "poetry" });
    expect(result).not.toContain("No URLs found");
    expect(listed(result)).toEqual(["https://books.toscrape.com/catalogue/category/books/poetry_23/index.html"]);
  });

  it("BFS: more matches than the limit → exactly `limit` returned, map_partial with the match count", async () => {
    serveSite({ "/": BOOKS_HOME, "/index.html": BOOKS_HOME });
    const result = await novadaMap({ url: "https://books.toscrape.com", limit: 10, search: "genre" });
    expect(listed(result)).toHaveLength(10);
    expect(result).toContain("urls:10 (filtered by \"genre\"");
    // Round 3 (orchestrator decision): the crawl now stops at `limit` matches, so the result is
    // labelled by the early stop instead of "50 crawled URLs match" (it no longer sees all 50).
    expect(result).toMatch(/map_partial urls:10 reason:limit_reached \| crawl stopped once 10 URLs matching "genre" were found/);
    expect(result).not.toContain("Under-delivery");
  });

  it("BFS: pool cap full and few matches → honest 'more matches may exist', not 'site has fewer'", async () => {
    // 150 links, distinct prefixes; "promo" at positions 3 and 51 (inside the 100-URL pool) and
    // 141 (outside it). 2 matches < limit 10, but the pool was full → more may exist.
    const home = Array.from({ length: 150 }, (_, i) => `/item-${i}`);
    home.splice(2, 0, "/promo-a"); home.splice(50, 0, "/promo-b"); home.splice(140, 0, "/promo-c");
    serveSite({ "/": home });
    const result = await novadaMap({ url: "https://big.example.com", limit: 10, search: "promo" });
    expect(listed(result)).toEqual(["https://big.example.com/promo-a", "https://big.example.com/promo-b"]);
    expect(result).toContain("more matches may exist");
    expect(result).not.toContain("Site has fewer crawlable links");
    expect(result).toContain("map_partial");
    expect(result).not.toContain("map_complete");
  });

  it("BFS: pool cap full and zero matches → the hint says only the pool was searched", async () => {
    serveSite({ "/": [...Array.from({ length: 150 }, (_, i) => `/item-${i}`), "/special-offer"] });
    const result = await novadaMap({ url: "https://big.example.com", limit: 10, search: "special" });
    expect(result).toContain("No URLs found");
    expect(result).toContain("Only the first 100 crawled URLs were searched");
  });

  it("sitemap: a match past the first `limit` entries is found", async () => {
    const urls = [...Array.from({ length: 40 }, (_, i) => `https://sm.example.com/page-${i}`), "https://sm.example.com/docs/poetry"];
    const xml = `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map(u => `<url><loc>${u}</loc></url>`).join("")}</urlset>`;
    mockedAxios.get.mockImplementation(async (url: unknown) => {
      const u = new URL(String(url));
      if (u.pathname === "/sitemap.xml") return { data: xml, status: 200, headers: {}, config: {} as never, statusText: "OK" };
      throw new Error("404");
    });
    const result = await novadaMap({ url: "https://sm.example.com", limit: 10, search: "poetry" });
    expect(listed(result)).toEqual(["https://sm.example.com/docs/poetry"]);
  });
});

describe("I-01 round 2: limit 1 is not an SPA", () => {
  it("BFS, limit 1: returns the seed, no 'JavaScript SPA' message, labelled partial", async () => {
    serveSite({ "/": BOOKS_HOME });
    const result = await novadaMap({ url: "https://books.toscrape.com", limit: 1 });
    expect(result).not.toContain("JavaScript SPA");
    expect(listed(result)).toEqual(["https://books.toscrape.com/"]);
    expect(result).toContain("map_partial urls:1 reason:limit_reached");
  });

  it("sitemap, limit 1 (home page listed first): returns one URL, no 'JavaScript SPA' message", async () => {
    const xml = `<?xml version="1.0"?><urlset>${["/", "/a", "/b", "/c"].map(p => `<url><loc>https://sm1.example.com${p}</loc></url>`).join("")}</urlset>`;
    mockedAxios.get.mockImplementation(async (url: unknown) => {
      if (new URL(String(url)).pathname === "/sitemap.xml") return { data: xml, status: 200, headers: {}, config: {} as never, statusText: "OK" };
      throw new Error("404");
    });
    const result = await novadaMap({ url: "https://sm1.example.com", limit: 1 });
    expect(result).not.toContain("JavaScript SPA");
    expect(listed(result)).toHaveLength(1);
    expect(result).not.toContain("map_complete");
  });

  it("mirror: a real SPA (no links) at the default limit is still reported as an SPA", async () => {
    serveSite({ "/": [] });
    const result = await novadaMap({ url: "https://spa.example.com" });
    expect(result).toContain("JavaScript SPA");
  });
});

// ─── Round 3 (review round 2, 2026-12-07): search stops early; deadline text; hint counts ──

/** Page fetches only (robots/sitemap probes excluded). */
function pageFetches(): number {
  return fetchedPaths().filter(p => !/robots\.txt$|sitemap/i.test(p)).length;
}

describe("I-01 round 3: search stops crawling once `limit` matches are found", () => {
  it("many matches ('genre', limit 10): fetches no more pages than the same call without search", async () => {
    serveSite({ "/": BOOKS_HOME, "/index.html": BOOKS_HOME });
    await novadaMap({ url: "https://books.toscrape.com", limit: 10 });
    const withoutSearch = pageFetches();
    vi.clearAllMocks();
    serveSite({ "/": BOOKS_HOME, "/index.html": BOOKS_HOME });
    const result = await novadaMap({ url: "https://books.toscrape.com", limit: 10, search: "genre" });
    expect(listed(result)).toHaveLength(10);
    expect(pageFetches()).toBeLessThanOrEqual(withoutSearch);
    expect(result).toContain("map_partial urls:10 reason:limit_reached");
    expect(result).toContain('crawl stopped once 10 URLs matching "genre" were found');
  });

  it("the seed counts as a match: seed matches the search and limit 1 → no page fetched", async () => {
    serveSite({ "/docs": ["/docs/a", "/docs/b"] });
    const result = await novadaMap({ url: "https://seed.example.com/docs", limit: 1, search: "docs" });
    expect(listed(result)).toEqual(["https://seed.example.com/docs"]);
    expect(pageFetches()).toBe(0);
  });

  it("early stop also applies while promoting held-back links (matches only among deferred links)", async () => {
    // 20 non-matching /docs links fill the per-prefix quota (crawl cap 100 → 20 per prefix);
    // the 20 matching ones are deferred. Promotion must stop after `limit` (3) matches.
    const home = [...Array.from({ length: 20 }, (_, i) => `/docs/other-${i}`), ...Array.from({ length: 20 }, (_, i) => `/docs/match-${i}`)];
    serveSite({ "/": home });
    const result = await novadaMap({ url: "https://defer.example.com", limit: 3, search: "match" });
    expect(listed(result)).toEqual([0, 1, 2].map(i => `https://defer.example.com/docs/match-${i}`));
    expect(result).toContain('urls:3 (filtered by "match" from 24 total)'); // seed + 20 + 3 promoted
    expect(pageFetches()).toBeLessThanOrEqual(24);
  });

  it("rare match ('poetry', limit 10) is still found, within the 100-URL pool", async () => {
    serveSite({ "/": BOOKS_HOME_POETRY, "/index.html": BOOKS_HOME_POETRY });
    const result = await novadaMap({ url: "https://books.toscrape.com", limit: 10, search: "poetry" });
    expect(listed(result)).toEqual(["https://books.toscrape.com/catalogue/category/books/poetry_23/index.html"]);
    expect(pageFetches()).toBeLessThan(100);
  });

  it("no match: crawl is bounded by the 100-URL pool (fetches < 100)", async () => {
    // Every page links to 10 fresh pages, so only the pool cap can stop the crawl.
    mockedAxios.get.mockImplementation(async (url: unknown) => {
      const u = new URL(String(url));
      if (/robots\.txt$|sitemap/i.test(u.pathname)) throw new Error("404");
      const base = u.pathname === "/" ? "" : u.pathname;
      const hrefs = Array.from({ length: 10 }, (_, i) => `${base}/n${i}`);
      return { data: page(hrefs), status: 200, headers: {}, config: {} as never, statusText: "OK" };
    });
    const result = await novadaMap({ url: "https://tree.example.com", limit: 10, max_depth: 5, search: "zzz" });
    expect(pageFetches()).toBeLessThan(100);
    expect(result).toContain("No URLs found");
    expect(result).toContain("Only the first 100 crawled URLs were searched");
  });

  it("no match on a slow site: the 45 s deadline stops the crawl; text says N crawled, 0 matched", async () => {
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    mockedAxios.get.mockImplementation(async (url: unknown) => {
      const u = new URL(String(url));
      if (/robots\.txt$|sitemap/i.test(u.pathname)) throw new Error("404");
      clock += 10_000; // every page fetch costs 10 s of (fake) wall-clock
      const base = u.pathname === "/" ? "" : u.pathname;
      const hrefs = Array.from({ length: 10 }, (_, i) => `${base}/n${i}`);
      return { data: page(hrefs), status: 200, headers: {}, config: {} as never, statusText: "OK" };
    });
    const result = await novadaMap({ url: "https://slow.example.com", limit: 10, max_depth: 5, search: "zzz" });
    expect(pageFetches()).toBeLessThanOrEqual(10); // seed + at most one batch of 5 before 45 s
    expect(result).toContain("discovery:crawl:partial");
    expect(result).toMatch(/partial: (\d+) crawled, 0 matched "zzz" \(stopped at time limit\)/);
    const n = Number(/partial: (\d+) crawled/.exec(result)![1]);
    expect(n).toBeGreaterThan(1);
    expect(result).not.toContain("0 URLs found");
  });

  it("mirror: deadline with nothing discovered (no search) keeps the '0 URLs found' wording", async () => {
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    mockedAxios.get.mockImplementation(async (url: unknown) => {
      const u = new URL(String(url));
      clock += 60_000; // the robots/sitemap probes alone exhaust the budget
      throw new Error(`404 ${u.pathname}`);
    });
    const result = await novadaMap({ url: "https://dead.example.com", limit: 10, search: "zzz" });
    expect(result).toContain("partial: deadline reached, 0 URLs found");
  });
});

describe("I-01 round 3: 'remove search' hints never promise more than `limit`", () => {
  it("sitemap: 41 URLs in scope, limit 10 → hint offers 10 of the 41, not all 41", async () => {
    const urls = [...Array.from({ length: 40 }, (_, i) => `https://sm.example.com/page-${i}`), "https://sm.example.com/docs/poetry"];
    const xml = `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map(u => `<url><loc>${u}</loc></url>`).join("")}</urlset>`;
    mockedAxios.get.mockImplementation(async (url: unknown) => {
      if (new URL(String(url)).pathname === "/sitemap.xml") return { data: xml, status: 200, headers: {}, config: {} as never, statusText: "OK" };
      throw new Error("404");
    });
    const result = await novadaMap({ url: "https://sm.example.com", limit: 10, search: "poetry" });
    expect(result).toContain("Remove 'search' param to see 10 of the 41 discovered URLs.");
    expect(result).not.toContain("see all 41");
  });

  it("sitemap: more matches than the limit → header and list are trimmed to the limit", async () => {
    const urls = Array.from({ length: 15 }, (_, i) => `https://sm3.example.com/api/endpoint-${i}`);
    const xml = `<?xml version="1.0"?><urlset>${urls.map(u => `<url><loc>${u}</loc></url>`).join("")}</urlset>`;
    mockedAxios.get.mockImplementation(async (url: unknown) => {
      if (new URL(String(url)).pathname === "/sitemap.xml") return { data: xml, status: 200, headers: {}, config: {} as never, statusText: "OK" };
      throw new Error("404");
    });
    const result = await novadaMap({ url: "https://sm3.example.com", limit: 3, search: "endpoint" });
    expect(listed(result)).toHaveLength(3);
    expect(result).toContain('urls:3 (filtered by "endpoint" from 15 total)');
  });

  it("mirror: pool smaller than the limit still says 'all N'", async () => {
    const urls = Array.from({ length: 12 }, (_, i) => `https://sm2.example.com/page${i}`);
    const xml = `<?xml version="1.0"?><urlset>${urls.map(u => `<url><loc>${u}</loc></url>`).join("")}</urlset>`;
    mockedAxios.get.mockImplementation(async (url: unknown) => {
      if (new URL(String(url)).pathname === "/sitemap.xml") return { data: xml, status: 200, headers: {}, config: {} as never, statusText: "OK" };
      throw new Error("404");
    });
    const result = await novadaMap({ url: "https://sm2.example.com", limit: 30, search: "nomatch" });
    expect(result).toContain("Remove the 'search' filter to see all 12 discovered URLs.");
  });
});
