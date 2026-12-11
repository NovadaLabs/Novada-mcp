/**
 * Claude surface — round 6 (independent verifier round 2 + coordinator items):
 *  R2-F1  an Akamai block page served with HTTP 200 (real fedex.com capture) is not content;
 *         passive-sensor pages (Walmart / Target / Costco shapes) stay content;
 *  3      map stops reading sitemaps once `limit` URLs are collected, and crawl / map have a
 *         per-call read budget — a call it ends is a partial result with a reason;
 *  4a     a tiny HTML page with no script / app-root marker is content, not "needs JavaScript";
 *  4b     a .pdf address that answers with HTML is read as HTML.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import axios, { AxiosError, type AxiosAdapter } from "axios";
import { dispatch } from "../../src/core.js";
import { withFetchPolicy, DIRECT_FETCH_POLICY } from "../../src/utils/fetch-policy.js";

const KEY = "fixture-api-key-0123456789"; // gitleaks:allow — synthetic test fixture, not a real key
const MB = 1024 * 1024;
const BUDGET = 30 * MB;
const here = dirname(fileURLToPath(import.meta.url));
// Real response of https://www.fedex.com/ fetched once from the VM on 2026-12-11 with the surface UA
// (HTTP 200, server: AkamaiNetStorage). Body only; the incident id is replaced by a synthetic one of
// the same shape. No cookies or client IPs are in the body.
const FEDEX = readFileSync(join(here, "..", "fixtures", "akamai-fedex-200-2026-12-11.html"), "utf8");

const page = (title: string | null, body: string, head = ""): string =>
  `<!doctype html><html><head>${title === null ? "" : `<title>${title}</title>`}${head}</head><body>${body}</body></html>`;
const PROSE = "Our stores open at nine every morning and close at nine in the evening, and the pharmacy keeps the same hours on weekdays.";

// R2-F1 fixtures.
const AKAMAI_REF_CUSTOM = page("Example Shop", `<p>Your request could not be processed at this time. Please try again later or contact our customer service team for help with your order.</p><p>Reference #18.c96656b8.1796979673.e0f096dc</p>`);
const LONG_QUOTES_REF = page("How to read an Akamai error reference",
  `<article><h1>How to read an Akamai error reference</h1>${`<p>When a support ticket quotes a reference such as 18.c96656b8.1796979673.e0f096dc, the first part names the edge region, the second the server, the third the time and the last the request. Paste the whole value into the lookup tool to see the matching log line.</p>`.repeat(6)}</article>`);
// Passive sensors as served on the real pages (2026-12-11 captures): PerimeterX app id + init script
// (walmart.com, target.com), Akamai mPulse hosts in the CSP (costco.com). Short pages, so the
// structural half fires and the vendor rows alone decide.
const WALMART_SHAPE = page("Walmart store hours", `<main><h1>Store hours</h1><p>${PROSE}</p></main><script nonce="n0nce">window._pxAppId='PXu6b0qd2S'</script><script src="/px/PXu6b0qd2S/init.js" async=""></script>`);
const TARGET_SHAPE = page("Target store hours", `<main><h1>Store hours</h1><p>${PROSE}</p></main><script>(function(){var appId="PXGWPp4wUS";window._pxAppId = appId;})();</script>`);
const COSTCO_SHAPE = page("Costco warehouse hours", `<main><h1>Warehouse hours</h1><p>${PROSE}</p></main>`,
  `<meta http-equiv="Content-Security-Policy" content="connect-src 'self' https://dcs.adobedc.net/ https://*.akstat.io https://*.go-mpulse.net/ https://*.akamaihd.net https://adobedc.demdex.net/">`);

// 3: resource-bound fixtures. The heavy bodies are cheap to reject after they are read (a 9 MB
// text file is not a crawlable page; 6 MB of non-sitemap bytes is skipped), so the tests measure
// the READ bound without parsing megabytes of HTML (that took > 60 s under coverage).
const HEAVY_TEXT = "x".repeat(9 * MB);
const SITEMAP_JUNK = "y".repeat(6 * MB);
const sitemapIndex = (host: string, n: number) =>
  `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${Array.from({ length: n }, (_, i) => `<sitemap><loc>https://${host}/sm-${i + 1}.xml</loc></sitemap>`).join("")}</sitemapindex>`;
const urlset = (host: string, child: number, n: number) =>
  `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${Array.from({ length: n }, (_, i) => `<url><loc>https://${host}/c${child}/page-${i + 1}</loc></url>`).join("")}</urlset>`;

type Fx = { ct: string; body: string | Buffer; finalUrl?: string };
const BODIES: Record<string, Fx> = {
  // R2-F1
  "https://www.fedex.example/": { ct: "text/html", body: FEDEX },
  "https://shop.example.com/": { ct: "text/html", body: AKAMAI_REF_CUSTOM },
  "https://help.example.com/akamai-reference": { ct: "text/html", body: LONG_QUOTES_REF },
  "https://walmart.example.com/": { ct: "text/html", body: WALMART_SHAPE },
  "https://target.example.com/": { ct: "text/html", body: TARGET_SHAPE },
  "https://costco.example.com/": { ct: "text/html", body: COSTCO_SHAPE },
  // 3
  "https://heavy.example.com/": { ct: "text/html", body: page("Handbook", `<main><h1>Handbook</h1><p>${PROSE}</p>${[1, 2, 3, 4, 5, 6].map((n) => `<a href="/p${n}">Part ${n}</a>`).join(" ")}</main>`) },
  "https://heavy.example.com/p1": { ct: "text/html", body: page("Part 1", `<main><h1>Part 1</h1><p>${PROSE} This is part one of the handbook.</p></main>`) },
  ...Object.fromEntries([2, 3, 4, 5, 6].map((n) => [`https://heavy.example.com/p${n}`, { ct: "text/plain", body: HEAVY_TEXT }])),
  "https://bigmap.example.com/sitemap.xml": { ct: "application/xml", body: sitemapIndex("bigmap.example.com", 20) },
  ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`https://bigmap.example.com/sm-${i + 1}.xml`, { ct: "application/xml", body: SITEMAP_JUNK }])),
  "https://manymap.example.com/sitemap.xml": { ct: "application/xml", body: sitemapIndex("manymap.example.com", 10) },
  ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`https://manymap.example.com/sm-${i + 1}.xml`, { ct: "application/xml", body: urlset("manymap.example.com", i + 1, 10) }])),
  // 4a
  "https://tiny.example.com/": { ct: "text/html", body: "<html><body><h1>Hello</h1><p>It works.</p></body></html>" },
  "https://tinyapp.example.com/": { ct: "text/html", body: `<html><body><div id="app"></div></body></html>` },
  "https://tinyscript.example.com/": { ct: "text/html", body: `<html><body><p>Loading</p><script src="/a.js"></script></body></html>` },
  "https://tinydenied.example.com/": { ct: "text/html", body: "<html><head><title>Access denied</title></head><body><p>You may not view this page.</p></body></html>" },
  "https://emptyhtml.example.com/": { ct: "text/html", body: "" },
  // 4b
  "https://docs.example.com/guide.pdf": { ct: "text/html; charset=utf-8", body: page("Guide", `<main><h1>Guide</h1><p>${PROSE} The printable guide moved to this page.</p></main>`) },
  "https://docs.example.com/paper.pdf": { ct: "text/html", body: page("Sign in", `<main><h1>Sign in</h1><p>${PROSE} Sign in with your library card to download the paper.</p></main>`), finalUrl: "https://docs.example.com/login" },
};

/** Every request the adapter served: URL, the body cap it was given, the bytes it delivered. */
let served: Array<{ url: string; cap: number | undefined; bytes: number }> = [];
const adapter: AxiosAdapter = async (config) => {
  const url = String(config.url);
  const fx = BODIES[url];
  if (!fx) {
    served.push({ url, cap: config.maxContentLength, bytes: 0 });
    throw new AxiosError("Request failed with status code 404", "ERR_BAD_RESPONSE", config, {}, { status: 404, data: "", headers: {}, config, statusText: "404" } as never);
  }
  const data = Buffer.isBuffer(fx.body) ? fx.body : Buffer.from(fx.body);
  const cap = config.maxContentLength;
  // Like axios' http adapter: a body over maxContentLength is cut there and rejected.
  if (typeof cap === "number" && cap > 0 && data.length > cap) {
    served.push({ url, cap, bytes: cap });
    throw new AxiosError(`maxContentLength size of ${cap} exceeded`, "ERR_BAD_RESPONSE", config);
  }
  served.push({ url, cap, bytes: data.length });
  return { data, status: 200, statusText: "200", headers: { "content-type": fx.ct }, config, request: { res: { responseUrl: fx.finalUrl ?? url } } } as never;
};
const original = axios.defaults.adapter;
beforeEach(() => {
  served = [];
  axios.defaults.adapter = adapter;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ code: 0, data: { list: [] } })));
});
afterEach(() => { axios.defaults.adapter = original; vi.restoreAllMocks(); });

const run = (name: string, args: Record<string, unknown>) => withFetchPolicy(DIRECT_FETCH_POLICY, () => dispatch(name, args, KEY));
const parse = (out: string) => JSON.parse(out.replace(/^[^{]*/, ""));
const extractJson = async (url: string) => parse(await run("novada_extract", { url, format: "json" }));
const servedBytes = () => served.reduce((s, r) => s + r.bytes, 0);

describe("R2-F1 — an Akamai block page served with HTTP 200 is not content", () => {
  const rows: Array<[string, string, string | null]> = [
    ["real fedex.com capture (title 'FedEx', 'Incident Number: 18.…')", "https://www.fedex.example/", "ambiguous_page"],
    ["custom-titled page with 'Reference #18.…' only", "https://shop.example.com/", "ambiguous_page"],
    ["MIRROR: a full article that quotes an Akamai reference id", "https://help.example.com/akamai-reference", null],
    ["MIRROR: Walmart shape (PerimeterX _pxAppId + init.js, passive)", "https://walmart.example.com/", null],
    ["MIRROR: Target shape (window._pxAppId = appId, passive)", "https://target.example.com/", null],
    ["MIRROR: Costco shape (Akamai mPulse hosts in the CSP, passive)", "https://costco.example.com/", null],
  ];
  for (const [label, url, reason] of rows) {
    it(`extract: ${label} → ${reason ?? "content"}`, async () => {
      const js = await extractJson(url);
      if (reason === null) { expect(js.status, JSON.stringify(js)).toBe("ok"); return; }
      expect(js.status, JSON.stringify(js)).toBe("failed");
      expect(js.reason_code).toBe(reason);
    });
  }
  it("crawl and map of the fedex capture fail closed with the same reason", async () => {
    expect(parse(await run("novada_crawl", { url: "https://www.fedex.example/", format: "json" })).reason_code).toBe("ambiguous_page");
    const out = await run("novada_map", { url: "https://www.fedex.example/" });
    expect(out).toMatch(/could not be mapped/);
    expect(out).toMatch(/does not look like its content/);
  });
});

describe("3 — resource bound: sitemap reads stop at `limit`; crawl / map have a per-call read budget", () => {
  it("map limit 5 on a sitemap index of 10 children × 10 URLs reads ONE child", async () => {
    const out = await run("novada_map", { url: "https://manymap.example.com/", limit: 5 });
    expect(out).toMatch(/urls:5 \| source:sitemap/);
    const children = served.filter((r) => /\/sm-\d+\.xml$/.test(r.url));
    expect(children.map((r) => r.url)).toEqual(["https://manymap.example.com/sm-1.xml"]);
  });
  it("map over 20 junk sitemaps of 6 MB stops at the budget: partial result with a reason, never a failure", async () => {
    const out = await run("novada_map", { url: "https://bigmap.example.com/", limit: 5 });
    expect(out).toMatch(/## Site Map/);
    expect(out).not.toMatch(/could not be mapped/);
    expect(out).toMatch(/stopped: the call reached its read budget of 30 MB/);
    expect(out).toMatch(/partial/);
    expect(servedBytes()).toBeLessThanOrEqual(BUDGET);
    expect(served.filter((r) => /\/sm-\d+\.xml$/.test(r.url)).length).toBeLessThan(20);
  }, 120_000);
  it("crawl over 9 MB responses stops at the budget: the pages read so far, a reason, never a failure", async () => {
    const out = await run("novada_crawl", { url: "https://heavy.example.com/", max_pages: 8, format: "json" });
    const js = parse(out);
    expect(js.status, out.slice(0, 400)).toBe("ok");
    expect(js.stopped_early).toBe(true);
    expect(js.stop_reason).toMatch(/read budget of 30 MB/);
    expect(js.agent_instruction).toMatch(/partial/);
    expect(js.pages.map((p: { url: string }) => p.url)).toEqual(["https://heavy.example.com/", "https://heavy.example.com/p1"]);
    expect(js.failed).toBe(3); // p2–p4 were read (9 MB each, not pages); p5 was cut by the budget, p6 never started
    expect(servedBytes()).toBeLessThanOrEqual(BUDGET);
    expect(served.some((r) => r.url.endsWith("/p6"))).toBe(false);
  }, 120_000);
  it("crawl text format names the stop too", async () => {
    const out = await run("novada_crawl", { url: "https://heavy.example.com/", max_pages: 8 });
    expect(out).toMatch(/## Crawl Results/);
    expect(out).toMatch(/stopped: the call reached its read budget of 30 MB/);
  }, 120_000);
});

describe("4a — a tiny page is a tiny page; 'needs JavaScript' needs evidence", () => {
  const rows: Array<[string, string, string | null]> = [
    ["tiny page with text, no script, no app root", "https://tiny.example.com/", null],
    ["tiny page that is an empty app root", "https://tinyapp.example.com/", "needs_javascript"],
    ["tiny page that loads a script", "https://tinyscript.example.com/", "needs_javascript"],
    ["tiny page titled 'Access denied' (no script)", "https://tinydenied.example.com/", "ambiguous_page"],
    ["empty HTML body", "https://emptyhtml.example.com/", "empty"],
  ];
  for (const [label, url, reason] of rows) {
    it(`extract: ${label} → ${reason ?? "content"}`, async () => {
      const js = await extractJson(url);
      if (reason === null) { expect(js.status, JSON.stringify(js)).toBe("ok"); expect(js.content).toMatch(/It works/); return; }
      expect(js.status, JSON.stringify(js)).toBe("failed");
      expect(js.reason_code).toBe(reason);
    });
  }
});

describe("4b — a .pdf address that answers with HTML is read as HTML", () => {
  it("guide.pdf served as text/html → the page", async () => {
    const js = await extractJson("https://docs.example.com/guide.pdf");
    expect(js.status, JSON.stringify(js)).toBe("ok");
    expect(js.source).toBe("html");
    expect(js.content).toMatch(/printable guide moved/);
  });
  it("paper.pdf redirected to a sign-in page → the sign-in page, labelled with its final URL", async () => {
    const js = await extractJson("https://docs.example.com/paper.pdf");
    expect(js.status, JSON.stringify(js)).toBe("ok");
    expect(js.source).toBe("html");
    expect(js.final_url).toBe("https://docs.example.com/login");
  });
});
