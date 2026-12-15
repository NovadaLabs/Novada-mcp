/**
 * 0.9.57 lane C (P1 #3, 2026-12-14 test program, summary-factcheck finding 2): the extract session
 * cache stored every result — Cloudflare block pages, content_ok:false pages, Wayback copies — under
 * a key of url + render mode + format + fields only (no caller identity), so one caller's block
 * page was re-served to other wallets for 5 minutes, and a JSON cache hit still said
 * `"source": "live"` (extract.ts only rewrote the markdown string `source: live`).
 *
 * Contract pinned here:
 *  - only content_ok:true LIVE results are stored (not-ok, blocked and archive results never are);
 *  - a cache hit reports source: cache in BOTH markdown and JSON, with the original fetched_at;
 *  - caller-specific inputs (API key, request-scoped credentials) and every output-shaping input
 *    (country, max_chars, clean, wait_*, query, project) are part of the key — never shared.
 *
 * Upstream calls are counted per target URL (the proxy-credential lookup also goes through the
 * mocked axios, so a raw call count would include it). Zero network, no real keys.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import axios from "axios";
import { readFileSync } from "fs";
import { join } from "path";
import { fileURLToPath } from "url";
import { novadaExtract } from "../../src/tools/extract.js";
import { clearCache } from "../../src/_core/session-cache.js";
import * as sessionCache from "../../src/_core/session-cache.js";
import { clearRouteMemory } from "../../src/_core/route-memory.js";
import { withCredentials } from "../../src/utils/credentials.js";
import * as utilsMod from "../../src/utils/index.js";

vi.mock("axios");
const mockedAxios = vi.mocked(axios);

const FIXTURES = join(fileURLToPath(new URL(".", import.meta.url)), "..", "fixtures", "0957");
const fx = (name: string): string => readFileSync(join(FIXTURES, name), "utf-8");

const KEY_A = "test-key-caller-a";
const KEY_B = "test-key-caller-b";

const ARTICLE = `<!DOCTYPE html><html><head><title>Cache article</title></head><body><main><h1>Cache article</h1>${
  "<p>A real article with enough genuine prose to be content_ok on the static tier, repeated so the presence bar is cleared comfortably. </p>".repeat(12)
}</main></body></html>`;

function htmlResponse(data: string) {
  return { data, status: 200, headers: { "content-type": "text/html" }, config: {} as never, statusText: "OK" };
}

/** Serve `pages[url]` (archive.org URLs → pages["archive"]); count fetches per requested URL. */
function serve(pages: Record<string, string>): Map<string, number> {
  const hits = new Map<string, number>();
  mockedAxios.get.mockImplementation((async (url: string) => {
    const u = String(url);
    const key = u.includes("web.archive.org") ? "archive" : u;
    hits.set(key, (hits.get(key) ?? 0) + 1);
    return htmlResponse(pages[key] ?? "<html><body></body></html>");
  }) as never);
  return hits;
}

beforeEach(() => {
  vi.clearAllMocks();
  clearCache();
  clearRouteMemory();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("0957 cache: a good live result is stored, and a JSON hit says source: cache", () => {
  it("JSON: second call is a hit — source 'cache', the ORIGINAL fetched_at, no second upstream fetch", async () => {
    const url = "https://cache-json-0957.example/article";
    const hits = serve({ [url]: ARTICLE });
    const first = JSON.parse(await novadaExtract({ url, render: "static", format: "json" }, KEY_A));
    expect(first.source).toBe("live");
    expect(first.quality.content_ok).toBe(true);
    await new Promise((r) => setTimeout(r, 5));
    const second = JSON.parse(await novadaExtract({ url, render: "static", format: "json" }, KEY_A));
    expect(hits.get(url)).toBe(1);
    expect(second.source).toBe("cache");
    expect(second.fetched_at).toBe(first.fetched_at);
    expect(second.content).toBe(first.content);
  });

  it("markdown: second call is a hit — header says source: cache, original fetched_at", async () => {
    const url = "https://cache-md-0957.example/article";
    const hits = serve({ [url]: ARTICLE });
    const first = await novadaExtract({ url, render: "static", format: "markdown" }, KEY_A);
    const second = await novadaExtract({ url, render: "static", format: "markdown" }, KEY_A);
    expect(hits.get(url)).toBe(1);
    expect(first).toMatch(/^mode: static \| source: live \|/m);
    expect(second).toMatch(/^mode: static \| source: cache \|/m);
    expect(second.match(/^fetched_at: .*$/m)?.[0]).toBe(first.match(/^fetched_at: .*$/m)?.[0]);
  });
});

describe("0957 cache: not-ok, blocked and archive results are never stored", () => {
  it("content_ok:false (the C run1/B4 challenge page) — the second call fetches again", async () => {
    const url = "https://cache-notok-0957.example/org";
    const hits = serve({ [url]: fx("cf-challenge-crunchbase-run1-B4.html") });
    const first = await novadaExtract({ url, render: "static", format: "markdown" }, KEY_A);
    expect(first).toContain("content_ok:false");
    const second = await novadaExtract({ url, render: "static", format: "markdown" }, KEY_A);
    expect(hits.get(url)).toBe(2);
    expect(second).not.toContain("source: cache");
  });

  it("content_ok:false, JSON — the second call fetches again", async () => {
    const url = "https://cache-notok-json-0957.example/org";
    const hits = serve({ [url]: fx("cf-challenge-crunchbase-run1-B4.html") });
    await novadaExtract({ url, render: "static", format: "json" }, KEY_A);
    const second = await novadaExtract({ url, render: "static", format: "json" }, KEY_A);
    expect(hits.get(url)).toBe(2);
    expect(JSON.parse(second).source).not.toBe("cache");
  });

  it("a Cloudflare block page (C run1/B1) — never stored, never re-served", async () => {
    const url = "https://cache-blocked-0957.example/reviews";
    const hits = serve({ [url]: fx("cf-block-g2-run1-B1.html") });
    await novadaExtract({ url, render: "static", format: "markdown" }, KEY_A);
    const second = await novadaExtract({ url, render: "static", format: "markdown" }, KEY_A);
    expect(hits.get(url)).toBe(2);
    expect(second).not.toContain("source: cache");
    expect(second).not.toMatch(/content_ok:true/);
  });

  it("a Wayback archive copy (C run2/B1) — never stored: archive.org is fetched again", async () => {
    const url = "https://cache-archive-0957.example/reviews";
    const hits = serve({ archive: fx("wayback-g2-run2-B1-20241224.html") });
    const first = await novadaExtract({ url, render: "static", format: "markdown" }, KEY_A);
    expect(first).toContain("source: wayback");
    const second = await novadaExtract({ url, render: "static", format: "markdown" }, KEY_A);
    expect(hits.get("archive")).toBe(2);
    expect(second).toContain("source: wayback");
    expect(second).not.toContain("source: cache");
  });
});

describe("0957 cache: caller-specific and output-shaping inputs never share an entry", () => {
  it("same caller, same inputs → one upstream fetch (the cache still works)", async () => {
    const url = "https://cache-same-0957.example/a";
    const hits = serve({ [url]: ARTICLE });
    await novadaExtract({ url, render: "static" }, KEY_A);
    await novadaExtract({ url, render: "static" }, KEY_A);
    expect(hits.get(url)).toBe(1);
  });

  it("a different API key does not get caller A's entry", async () => {
    const url = "https://cache-keys-0957.example/a";
    const hits = serve({ [url]: ARTICLE });
    await novadaExtract({ url, render: "static" }, KEY_A);
    const b = await novadaExtract({ url, render: "static" }, KEY_B);
    expect(hits.get(url)).toBe(2);
    expect(b).toContain("source: live");
  });

  it("different request-scoped credentials (withCredentials, hosted/SDK) do not share an entry", async () => {
    const url = "https://cache-scoped-0957.example/a";
    const hits = serve({ [url]: ARTICLE });
    await withCredentials({ apiKey: KEY_A }, () => novadaExtract({ url, render: "static" }));
    await withCredentials({ apiKey: KEY_B }, () => novadaExtract({ url, render: "static" }));
    expect(hits.get(url)).toBe(2);
  });

  it.each([
    ["country", { country: "de" }],
    ["max_chars", { max_chars: 1000 }],
    ["clean", { clean: true }],
    ["query", { query: "pricing" }],
    ["wait_for", { wait_for: "#main" }],
    ["wait_ms", { wait_ms: 1500 }],
    ["project", { project: "other-project" }],
  ])("a different %s does not share an entry", async (_name, extra) => {
    const url = `https://cache-opt-0957.example/${_name}`;
    const hits = serve({ [url]: ARTICLE });
    await novadaExtract({ url, render: "static" }, KEY_A);
    await novadaExtract({ url, render: "static", ...extra }, KEY_A);
    expect(hits.get(url)).toBe(2);
  });

  it("the raw API key never appears in a stored cache key (only a SHA-256 prefix of the caller scope)", async () => {
    const url = "https://cache-rawkey-0957.example/a";
    serve({ [url]: ARTICLE });
    await novadaExtract({ url, render: "static" }, KEY_A);
    const keys = (sessionCache as unknown as { __cacheKeysForTest: () => string[] }).__cacheKeysForTest();
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toContain(KEY_A);
    expect(keys[0]).toMatch(/::caller:[0-9a-f]{16}$/);
  });

  it("browser tier: the cache is keyed by caller too (no shared browser result across keys)", async () => {
    process.env.NOVADA_BROWSER_WS = "wss://fake-browser.example.com";
    const url = "https://cache-browser-0957.example/a";
    const spy = vi.spyOn(utilsMod, "fetchViaBrowser").mockResolvedValue(ARTICLE);
    await novadaExtract({ url, render: "browser" }, KEY_A);
    await novadaExtract({ url, render: "browser" }, KEY_A);
    expect(spy).toHaveBeenCalledTimes(1);
    await novadaExtract({ url, render: "browser" }, KEY_B);
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
