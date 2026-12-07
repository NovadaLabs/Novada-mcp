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
import { describe, it, expect, vi, beforeEach } from "vitest";
import axios from "axios";
import { novadaMap } from "../../src/tools/map.js";

vi.mock("axios");
const mockedAxios = vi.mocked(axios);

beforeEach(() => { vi.clearAllMocks(); });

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

  it("same shape with search:'genre' finds matching deep category URLs (021 reproduction)", async () => {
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
