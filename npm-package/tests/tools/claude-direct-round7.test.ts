/**
 * Claude surface — round 7 (final re-review nits N9 / N10 + the coordinator's classifier bound):
 *  N9   the Akamai reference-id row is matched in the VISIBLE page text only: a build id of the
 *       same shape in a script URL or an inline script is not a block-page marker;
 *  N10  the fetch policy's 10 MB body cap is pinned: a caller can lower it, never raise or disable it;
 *  3    on the claude path the shared bot-check heuristics (structuralChallengeSignals,
 *       detectDefinitiveBotChallenge) read at most the first 32 KB of a body — their regexes are
 *       quadratic on unclosed tags — so a 10 MB hostile body is classified in well under 3 s.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import axios, { AxiosError, type AxiosAdapter } from "axios";
import { dispatch } from "../../src/core.js";
import { withFetchPolicy, DIRECT_FETCH_POLICY } from "../../src/utils/fetch-policy.js";
import { fetchWithRetry } from "../../src/utils/http.js";

// Every call of the shared classifiers is recorded: which one, input size, time. An input over
// REFUSE chars is NOT run, only recorded: on a hostile 10 MB body these regexes would block this
// worker for hours, and the recorded size is enough to fail the bound.
const probe = vi.hoisted(() => ({ calls: [] as Array<{ fn: string; chars: number; ms: number; refused: boolean }> }));
vi.mock("../../src/utils/http.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/utils/http.js")>();
  const REFUSE = 64 * 1024;
  const wrap = <T,>(fn: string, f: (html: string) => T, neutral: T, quadratic: boolean) => (html: string): T => {
    if (quadratic && html.length > REFUSE) { probe.calls.push({ fn, chars: html.length, ms: 0, refused: true }); return neutral; }
    const t = performance.now();
    try { return f(html); } finally { probe.calls.push({ fn, chars: html.length, ms: performance.now() - t, refused: false }); }
  };
  return {
    ...real,
    structuralChallengeSignals: wrap("structuralChallengeSignals", real.structuralChallengeSignals, 0, true),
    detectDefinitiveBotChallenge: wrap("detectDefinitiveBotChallenge", real.detectDefinitiveBotChallenge, false, true),
    // Substring scans only (linear): it may read the whole body; its time still counts.
    hasJsShellMarker: wrap("hasJsShellMarker", real.hasJsShellMarker, false, false),
  };
});

// The HTML→text extractor (cheerio) is not what section 3 measures: on a 10 MB body it parses for
// ~2 s (6–15 s under coverage), synchronously, and that starved vitest's worker RPC in the CI
// mirror ("Timeout calling onTaskUpdate", run on 83ded46). For bodies over 1 MB it is replaced by
// what it returns for these hostile shapes anyway (no text, no links); the classifiers still get
// the real 10 MB body. Run with the real extractor: CS-evidence/round7/r7-green.log (23/23).
vi.mock("../../src/utils/html.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/utils/html.js")>();
  const BIG = 1024 * 1024;
  return {
    ...real,
    extractMainContent: (html: string, baseUrl?: string, maxChars?: number) => (html.length > BIG ? "" : real.extractMainContent(html, baseUrl, maxChars)),
    extractFullPageContent: (html: string, baseUrl?: string) => (html.length > BIG ? "" : real.extractFullPageContent(html, baseUrl)),
    extractLinks: (html: string, baseUrl?: string) => (html.length > BIG ? [] : real.extractLinks(html, baseUrl)),
    extractTitle: (html: string) => (html.length > BIG ? "" : real.extractTitle(html)),
  };
});

const KEY = "fixture-api-key-0123456789"; // gitleaks:allow — synthetic test fixture, not a real key
const MB = 1024 * 1024;
const HEAD_CHARS = 32 * 1024;
const here = dirname(fileURLToPath(import.meta.url));
const FEDEX = readFileSync(join(here, "..", "fixtures", "akamai-fedex-200-2026-12-11.html"), "utf8");
const page = (title: string, body: string): string => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
const PROSE = "Our stores open at nine every morning and close at nine in the evening, and the pharmacy keeps the same hours on weekdays.";
// N9 — the re-review's shape (AK_cachebusterShortPage): a build id that matches the Akamai id pattern.
const BUILD_ID = "1.20231211.1702300000.1234567";

// 3 — hostile shapes: unclosed <script>, unclosed <title>, and "<div" with no ">" anywhere (the
// re-review's worst case per byte for structuralChallengeSignals).
const SHAPES: Record<string, string> = { script: "<script>x", title: "<title>x", div: "<div" };
const fill = (unit: string, chars: number) => unit.repeat(Math.floor(chars / unit.length));

type Fx = { ct: string; body: string };
const BODIES: Record<string, Fx> = {
  "https://www.fedex.example/": { ct: "text/html", body: FEDEX },
  "https://shop.example.com/": { ct: "text/html", body: page("Example Shop", `<p>Your request could not be processed at this time. Please try again later or contact our customer service team for help with your order.</p><p>Reference #18.c96656b8.1796979673.e0f096dc</p>`) },
  "https://hours.example.com/": { ct: "text/html", body: page("Opening hours", `<main><h1>Opening hours</h1><p>${PROSE}</p></main><script src="/static/app.js?v=${BUILD_ID}"></script>`) },
  "https://hours2.example.com/": { ct: "text/html", body: page("Opening hours", `<main><h1>Opening hours</h1><p>${PROSE}</p></main><script>window.__BUILD__ = "${BUILD_ID}";</script>`) },
  "https://cap.example.com/": { ct: "text/plain", body: "ok" },
  ...Object.fromEntries(Object.entries(SHAPES).flatMap(([name, unit]) => [
    [`https://big-${name}.example.com/`, { ct: "text/html", body: fill(unit, 10 * MB) }],
    [`https://head-${name}.example.com/`, { ct: "text/html", body: fill(unit, HEAD_CHARS) }],
  ])),
};

let caps: Array<number | undefined> = [];
const adapter: AxiosAdapter = async (config) => {
  const url = String(config.url);
  caps.push(config.maxContentLength);
  const fx = BODIES[url];
  if (!fx) throw new AxiosError("Request failed with status code 404", "ERR_BAD_RESPONSE", config, {}, { status: 404, data: "", headers: {}, config, statusText: "404" } as never);
  const data = Buffer.from(fx.body);
  const cap = config.maxContentLength;
  if (typeof cap === "number" && cap > 0 && data.length > cap) throw new AxiosError(`maxContentLength size of ${cap} exceeded`, "ERR_BAD_RESPONSE", config);
  return { data, status: 200, statusText: "200", headers: { "content-type": fx.ct }, config, request: { res: { responseUrl: url } } } as never;
};
const original = axios.defaults.adapter;
beforeEach(() => {
  caps = [];
  probe.calls.length = 0;
  axios.defaults.adapter = adapter;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ code: 0, data: { list: [] } })));
});
afterEach(() => { axios.defaults.adapter = original; vi.restoreAllMocks(); });

const run = (name: string, args: Record<string, unknown>) => withFetchPolicy(DIRECT_FETCH_POLICY, () => dispatch(name, args, KEY));
const parse = (out: string) => JSON.parse(out.replace(/^[^{]*/, ""));

describe("N9 — the Akamai reference id counts only as visible page text", () => {
  const rows: Array<[string, string, string | null]> = [
    ["real fedex.com capture ('Incident Number: 18.…' in the page text)", "https://www.fedex.example/", "ambiguous_page"],
    ["custom-titled page, 'Reference #18.…' in the page text", "https://shop.example.com/", "ambiguous_page"],
    ["MIRROR: short real page, a build id of the same shape in a <script src>", "https://hours.example.com/", null],
    ["MIRROR: short real page, the build id in an inline script", "https://hours2.example.com/", null],
  ];
  for (const [label, url, reason] of rows) {
    it(`extract: ${label} → ${reason ?? "content"}`, async () => {
      const js = parse(await run("novada_extract", { url, format: "json" }));
      if (reason === null) { expect(js.status, JSON.stringify(js)).toBe("ok"); return; }
      expect(js.status, JSON.stringify(js)).toBe("failed");
      expect(js.reason_code).toBe(reason);
    });
  }
  it("crawl and map of the build-id page read it as the page it is", async () => {
    const crawl = parse(await run("novada_crawl", { url: "https://hours.example.com/", format: "json" }));
    expect(crawl.status, JSON.stringify(crawl)).toBe("ok");
    expect(crawl.pages_crawled).toBe(1);
    expect(await run("novada_map", { url: "https://hours.example.com/" })).not.toMatch(/does not look like its content/);
  });
});

describe("N10 — a caller cannot raise or disable the policy's 10 MB body cap", () => {
  const rows: Array<[string, number | undefined, number]> = [
    ["50 MB", 50 * MB, 10 * MB],
    ["Number.MAX_SAFE_INTEGER", Number.MAX_SAFE_INTEGER, 10 * MB],
    ["-1 (axios: unlimited)", -1, 10 * MB],
    ["0", 0, 10 * MB],
    ["not given", undefined, 10 * MB],
    ["1 MB (lowering is allowed)", 1 * MB, 1 * MB],
  ];
  for (const [label, asked, reaches] of rows) {
    it(`maxContentLength ${label} reaches axios as ${reaches / MB} MB`, async () => {
      await withFetchPolicy(DIRECT_FETCH_POLICY, () => fetchWithRetry("https://cap.example.com/", asked === undefined ? {} : { maxContentLength: asked }, 0));
      expect(caps).toEqual([reaches]);
    });
  }
});

describe("3 — the claude path classifies a hostile body from its first 32 KB", () => {
  const BOUND_MS = 3000;
  const classification = () => {
    const quadratic = probe.calls.filter((c) => c.fn !== "hasJsShellMarker");
    return {
      ms: probe.calls.reduce((s, c) => s + c.ms, 0),
      refused: probe.calls.filter((c) => c.refused).map((c) => `${c.fn} handed ${c.chars} chars`),
      largest: Math.max(0, ...quadratic.map((c) => c.chars)),
      calls: probe.calls.map((c) => `${c.fn}:${c.chars}:${c.ms.toFixed(0)}ms`).join(" "),
    };
  };
  const tools: Array<[string, (url: string) => Promise<string>]> = [
    ["extract", (url) => run("novada_extract", { url, format: "json" })],
    ["crawl", (url) => run("novada_crawl", { url, format: "json" })],
    ["map", (url) => run("novada_map", { url })],
  ];
  for (const shape of Object.keys(SHAPES)) {
    for (const [tool, call] of tools) {
      it(`${tool}: 10 MB of ${JSON.stringify(SHAPES[shape])} — the heuristics see ≤ 32 KB, classification < 3 s, the body is not served as content`, async () => {
        const out = await call(`https://big-${shape}.example.com/`);
        const c = classification();
        expect(c.refused, c.calls).toEqual([]);
        expect(probe.calls.some((x) => x.fn === "detectDefinitiveBotChallenge"), c.calls).toBe(true);
        expect(c.largest, c.calls).toBeLessThanOrEqual(HEAD_CHARS);
        expect(c.ms, c.calls).toBeLessThan(BOUND_MS);
        if (tool === "map") expect(out).toMatch(/urls:0 \| source:links/); // no URL is made up from the body
        else expect(parse(out).status, out.slice(0, 300)).toBe("failed");
      }, 120_000);
    }
    it(`extract: 32 KB of ${JSON.stringify(SHAPES[shape])} (the largest body the structural heuristic reads whole) — classification < 3 s`, async () => {
      const out = await run("novada_extract", { url: `https://head-${shape}.example.com/`, format: "json" });
      const c = classification();
      expect(c.refused, c.calls).toEqual([]);
      expect(probe.calls.some((x) => x.fn === "structuralChallengeSignals" && x.chars === HEAD_CHARS - (HEAD_CHARS % SHAPES[shape].length)), c.calls).toBe(true);
      expect(c.ms, c.calls).toBeLessThan(BOUND_MS);
      expect(parse(out).status, out.slice(0, 300)).toBe("failed");
    }, 120_000);
  }
});
