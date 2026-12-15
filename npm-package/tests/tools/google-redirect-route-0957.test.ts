/**
 * 0.9.57 lane Y: Google redirect wrappers take the normal fetch route again.
 *
 * Review L1 (687e1c5) rebuilds every `redirect_url` on https://www.google.com,
 * and DOMAIN_REGISTRY pins "google.com" to render (search anti-bot, billed per
 * request to the caller). So every redirect read skipped the static race and
 * went straight to render. Before L1 the inner wrapper kept its upstream
 * google.com.hk host, which is not in the registry, and got the full auto
 * ladder. `lookupDomain` now gives NO hint for anything
 * `isGoogleRedirectWrapperUrl` accepts (the existing class predicate, no new
 * host table); every other google.com page keeps its render pin. Both callers
 * (novada_extract and routeFetch) read the same answer.
 *
 * Session route memory (extract, NOV-330) is keyed by host and read only
 * when the registry has no answer, so on a registry host its only reader is a
 * wrapper. A URL the registry answers for therefore never writes it: a pinned
 * www.google.com/search read must not seed `google.com -> render` for the
 * wrapper reads that follow it.
 *
 * Transport is mocked (axios, plus the utils-namespace fetch helpers for
 * extract); no request leaves the process.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";

vi.mock("axios");
import axios from "axios";
import { lookupDomain, DOMAIN_REGISTRY } from "../../src/utils/domains.js";
import { isGoogleRedirectWrapperUrl } from "../../src/utils/google_redirect.js";
import { novadaExtract } from "../../src/tools/extract.js";
import { routeFetch } from "../../src/utils/router.js";
import { clearCache } from "../../src/_core/session-cache.js";
import { clearRouteMemory, getRouteHint } from "../../src/_core/route-memory.js";
import { WEB_UNBLOCKER_BASE } from "../../src/config.js";
import * as utilsMod from "../../src/utils/index.js";

const mockedAxios = vi.mocked(axios);
const API_KEY = "test-key-0957-lane-y";
const TOKEN = "CAESXAHEIkXXZEth_JDpWbm0b5fPBkTjJ6cRD3mt_CIqixDTWOEWeq6JOlIPu"; // gitleaks:allow — Google SERP redirect token from a public results fixture, not a credential
const GOOGLE_PIN = DOMAIN_REGISTRY["google.com"];

// ─── the wrapper class, generated ───────────────────────────────────────────
// Every host shape the predicate admits (google.com, google.<cc>,
// google.com.<cc>, google.co.<cc>; with/without www.; case; trailing dot; a
// port) × both wrapper paths × the live query shapes (token, the full live
// token form, plain-text next hop, none) × both schemes.
const WRAPPER_HOSTS = [
  "www.google.com", "google.com", "www.google.com.hk", "google.com.hk",
  "www.google.co.uk", "google.co.uk", "www.google.de", "WWW.GOOGLE.COM",
  "www.google.com.", "www.google.com:8443",
];
const WRAPPER_PATHS = ["/url", "/goto"];
const WRAPPER_QUERIES = [`?url=${TOKEN}`, `?esrc=s&q=&rct=j&sa=U&uoh=3&url=${TOKEN}`, "?q=https://docs.python.org/3/", ""];
const WRAPPERS = ["https", "http"].flatMap((scheme) =>
  WRAPPER_HOSTS.flatMap((h) => WRAPPER_PATHS.flatMap((p) => WRAPPER_QUERIES.map((q) => `${scheme}://${h}${p}${q}`))),
);

// Other google.com pages: the search anti-bot pin still describes them.
const PINNED_GOOGLE_PAGES = [
  "https://www.google.com/search?q=x",
  "https://www.google.com/",
  "https://google.com/",
  "https://maps.google.com/maps?q=berlin",
  "https://www.google.com/maps/place/Berlin",
  "https://www.google.com/url/", // not a wrapper path
  "https://developers.google.com/url?url=x", // not a search front-end host
  "https://mail.google.com/goto",
];

// Lookalikes: not wrappers, so the registry answer is exactly what it was.
const LOOKALIKES: Array<[string, unknown]> = [
  ["https://google.com.evil.example/url?url=" + TOKEN, null],
  ["https://notgoogle.com/url?url=" + TOKEN, null],
  ["https://www.google.evil/url?url=" + TOKEN, null],
  ["https://google.com.amazon.com/url?url=" + TOKEN, DOMAIN_REGISTRY["amazon.com"]],
  ["https://www.amazon.com/url?url=" + TOKEN, DOMAIN_REGISTRY["amazon.com"]],
  ["https://www.youtube.com/goto?url=" + TOKEN, DOMAIN_REGISTRY["youtube.com"]],
];

describe("lookupDomain: Google redirect wrappers get no registry hint", () => {
  it("the generated matrix is the predicate's class (guard)", () => {
    expect(WRAPPERS.length).toBe(160);
    for (const u of WRAPPERS) expect(isGoogleRedirectWrapperUrl(u), u).toBe(true);
  });

  it.each(WRAPPERS)("%s → null (normal auto ladder)", (u) => {
    expect(lookupDomain(u)).toBeNull();
  });

  it("property: for every URL in the corpus, isGoogleRedirectWrapperUrl(u) ⇒ lookupDomain(u) === null", () => {
    const corpus = [...WRAPPERS, ...PINNED_GOOGLE_PAGES, ...LOOKALIKES.map(([u]) => u)];
    for (const u of corpus) if (isGoogleRedirectWrapperUrl(u)) expect(lookupDomain(u), u).toBeNull();
  });

  it.each(PINNED_GOOGLE_PAGES)("%s keeps the google.com render pin", (u) => {
    expect(isGoogleRedirectWrapperUrl(u)).toBe(false);
    expect(GOOGLE_PIN).toMatchObject({ method: "render", provider: "google" });
    expect(lookupDomain(u)).toBe(GOOGLE_PIN);
  });

  it.each(LOOKALIKES)("lookalike %s is unaffected", (u, expected) => {
    expect(isGoogleRedirectWrapperUrl(u)).toBe(false);
    expect(lookupDomain(u)).toBe(expected);
  });

  // Error path (Worker Done-Definition): the predicate runs BEFORE lookupDomain's
  // own URL parse, so a malformed string must fall through both and return null.
  it.each([
    "",
    "not-a-url",
    "https://",
    "http://[::1",
    "https://www.google.com:99999/url?url=x", // port out of range: new URL throws
    "//www.google.com/url?url=x", // protocol-relative: not absolute
    "javascript:alert(1)//www.google.com/url",
    "https://www.google.com/url?url=" + "A".repeat(200_000), // over-long wrapper: recognised, still null
  ])("malformed or hostile input %# never throws and gets no hint", (u) => {
    let r: unknown = "unset";
    expect(() => { r = lookupDomain(u); }).not.toThrow();
    expect(r).toBeNull();
  });
});

// ─── novada_extract ─────────────────────────────────────────────────────────

const STATIC_OK = `<html><head><title>Static Leg OK</title></head><body><main>${"<p>Real static content with enough prose to pass the quality floor for this test case.</p>".repeat(8)}</main></body></html>`;
const RENDER_OK_HTML = `<html><head><title>Render Tier OK</title></head><body><main>${"<p>Real content recovered at the render tier after the static race was blocked.</p>".repeat(6)}</main></body></html>`;
const renderOk = () => ({
  data: { code: 0, data: { code: 200, html: RENDER_OK_HTML, msg: "", msg_detail: "" } },
  status: 200, headers: { "content-type": "text/html" }, config: {} as never, statusText: "OK",
});
const httpError = (status: number) =>
  Object.assign(new Error(`Request failed with status code ${status}`), { isAxiosError: true, response: { status } });

describe("novada_extract: a wrapper starts on the static race; render only after a block-class failure of both legs", () => {
  const ENV_KEYS = ["VERCEL", "VERCEL_ENV", "AWS_LAMBDA_FUNCTION_NAME", "NOVADA_RUNTIME_KIND", "NOVADA_BROWSER_WS", "NOVADA_WEB_UNBLOCKER_KEY"];
  const saved: Record<string, string | undefined> = {};
  /** Every fetch attempt, as `${tier} ${url}`. */
  let calls: string[];
  let staticLeg: { direct: () => Promise<unknown>; proxy: () => Promise<unknown> };
  const spies: MockInstance[] = [];
  const realRender = utilsMod.fetchWithRender;

  beforeEach(() => {
    vi.clearAllMocks();
    clearCache();
    clearRouteMemory();
    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    // Transport-capable runtime with a (fake) unblocker key, as in extract.test.ts's
    // "#41 Round 4" matrix, so the render tier really runs.
    process.env.NOVADA_RUNTIME_KIND = "hosted";
    process.env.NOVADA_WEB_UNBLOCKER_KEY = "test-unblocker-key";
    calls = [];
    staticLeg = { direct: async () => { throw httpError(403); }, proxy: async () => { throw httpError(403); } };
    spies.push(
      vi.spyOn(utilsMod, "fetchWithRetry").mockImplementation((async (url: string) => { calls.push(`direct ${url}`); return staticLeg.direct(); }) as never),
      vi.spyOn(utilsMod, "fetchViaProxy").mockImplementation((async (url: string) => { calls.push(`proxy ${url}`); return staticLeg.proxy(); }) as never),
      vi.spyOn(utilsMod, "fetchWithRender").mockImplementation((async (url: string, ...rest: unknown[]) => { calls.push(`render ${url}`); return (realRender as (...a: unknown[]) => unknown)(url, ...rest); }) as never),
      vi.spyOn(utilsMod, "fetchViaBrowser").mockImplementation((async (url: string) => { calls.push(`browser ${url}`); throw new Error("Browser API not available."); }) as never),
    );
    mockedAxios.get.mockImplementation(async (url: string) => { calls.push(`get ${url}`); throw httpError(403); });
    mockedAxios.post.mockImplementation(async (url: string) => {
      if (!String(url).startsWith(WEB_UNBLOCKER_BASE)) throw new Error(`unexpected axios.post(${url})`);
      return renderOk();
    });
  });
  afterEach(() => {
    while (spies.length) spies.pop()!.mockRestore();
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  /** The tier sequence for `url` itself (wayback / probe fetches of other URLs dropped). */
  const tiersFor = (url: string) => calls.filter((c) => c.slice(c.indexOf(" ") + 1) === url).map((c) => c.slice(0, c.indexOf(" ")));

  const WRAPPER_SAMPLES = [
    `https://www.google.com/url?esrc=s&q=&rct=j&sa=U&uoh=3&url=${TOKEN}`, // the L1 canonical form research reads
    `https://www.google.com.hk/url?url=${TOKEN}`,
    `https://www.google.co.uk/goto?url=${TOKEN}`,
  ];

  it.each(WRAPPER_SAMPLES)("%s: both static legs blocked (403) → escalates to render, which serves the page", async (url) => {
    const out = await novadaExtract({ url, format: "markdown" } as never, API_KEY);
    const tiers = tiersFor(url);
    expect(new Set(tiers.slice(0, 2))).toEqual(new Set(["direct", "proxy"])); // the static race ran first, both legs
    expect(tiers[2]).toBe("render"); // render only after both legs failed
    expect(tiers.filter((t) => t === "render")).toHaveLength(1);
    expect(out).toContain("Render Tier OK");
    expect(out).toMatch(/^mode: render\b/m);
  });

  it.each(WRAPPER_SAMPLES)("%s: the static race succeeds → render never runs", async (url) => {
    staticLeg.direct = async () => ({ data: STATIC_OK, status: 200, headers: { "content-type": "text/html" }, config: {} as never, statusText: "OK" });
    const out = await novadaExtract({ url, format: "markdown" } as never, API_KEY);
    const tiers = tiersFor(url);
    expect(tiers).toContain("direct");
    expect(tiers).not.toContain("render");
    expect(mockedAxios.post).not.toHaveBeenCalled();
    expect(out).toContain("Static Leg OK");
    expect(out).toMatch(/^mode: static\b/m);
  });

  it("a NOT-block-class failure of both legs (404) stops at static: render is never billed", async () => {
    const url = WRAPPER_SAMPLES[0];
    staticLeg = { direct: async () => { throw httpError(404); }, proxy: async () => { throw httpError(404); } };
    const out = await novadaExtract({ url, format: "markdown" } as never, API_KEY).catch((e: unknown) => String(e));
    const tiers = tiersFor(url);
    expect(new Set(tiers)).toEqual(new Set(["direct", "proxy"]));
    expect(mockedAxios.post).not.toHaveBeenCalled();
    expect(out).not.toContain("Render Tier OK");
  });

  it.each(["https://www.google.com/search?q=x", "https://www.google.com/", "https://maps.google.com/maps?q=berlin"])(
    "%s keeps the render pin: render first, the static race never runs",
    async (url) => {
      const out = await novadaExtract({ url, format: "markdown" } as never, API_KEY);
      expect(tiersFor(url)).toEqual(["render"]);
      expect(out).toContain("Render Tier OK");
    },
  );

  // ── session route memory ──
  const WRAPPER = WRAPPER_SAMPLES[0];

  it.each([
    ["auto (registry pin)", {}],
    ["explicit render=\"render\"", { render: "render" }],
  ])("(a) a www.google.com/search read [%s] seeds no route: the next wrapper read in the session starts on the static race", async (_label, mode) => {
    const search = "https://www.google.com/search?q=python+release";
    await novadaExtract({ url: search, format: "markdown", ...mode } as never, API_KEY);
    expect(tiersFor(search)).toEqual(["render"]); // the pinned read succeeded on render
    expect(getRouteHint(WRAPPER)).toBeNull(); // nothing recorded for google.com
    const out = await novadaExtract({ url: WRAPPER, format: "markdown" } as never, API_KEY);
    const tiers = tiersFor(WRAPPER);
    expect(new Set(tiers.slice(0, 2))).toEqual(new Set(["direct", "proxy"]));
    expect(tiers[2]).toBe("render");
    expect(out).toContain("Render Tier OK");
  });

  it("(b) a non-registry host that escalated to render is remembered, and its next read starts on render", async () => {
    const first = "https://route-memory-lane-y.example/a";
    const second = "https://route-memory-lane-y.example/b";
    expect(lookupDomain(first)).toBeNull();
    await novadaExtract({ url: first, format: "markdown" } as never, API_KEY);
    expect(tiersFor(first)).toEqual(expect.arrayContaining(["direct", "proxy", "render"]));
    expect(getRouteHint(second)).toBe("render");
    await novadaExtract({ url: second, format: "markdown" } as never, API_KEY);
    expect(tiersFor(second)).toEqual(["render"]); // route memory reused: no static race
  });

  it("(b) a wrapper has no registry answer, so its own escalation is still remembered for the next wrapper (route memory unchanged there)", async () => {
    await novadaExtract({ url: WRAPPER, format: "markdown" } as never, API_KEY);
    expect(tiersFor(WRAPPER)).toEqual(expect.arrayContaining(["direct", "proxy", "render"]));
    const next = `https://www.google.com/url?url=${TOKEN}x`;
    expect(getRouteHint(next)).toBe("render");
    await novadaExtract({ url: next, format: "markdown" } as never, API_KEY);
    expect(tiersFor(next)).toEqual(["render"]);
  });

  it("(c) a registry host's repeat reads still use the registry mode", async () => {
    const a = "https://www.google.com/search?q=a";
    const b = "https://www.google.com/search?q=b";
    await novadaExtract({ url: a, format: "markdown" } as never, API_KEY);
    await novadaExtract({ url: b, format: "markdown" } as never, API_KEY);
    expect(tiersFor(a)).toEqual(["render"]);
    expect(tiersFor(b)).toEqual(["render"]);
    // A static-pinned registry host: its pin, not a remembered route, picks the tier.
    const c1 = "https://www.cnblogs.com/post/1";
    const c2 = "https://www.cnblogs.com/post/2";
    expect(lookupDomain(c1)).toMatchObject({ method: "static" });
    staticLeg.proxy = async () => ({ data: STATIC_OK, status: 200, headers: { "content-type": "text/html" }, config: {} as never, statusText: "OK" });
    await novadaExtract({ url: c1, format: "markdown" } as never, API_KEY);
    await novadaExtract({ url: c2, format: "markdown" } as never, API_KEY);
    expect(tiersFor(c1)).toEqual(["proxy"]);
    expect(tiersFor(c2)).toEqual(["proxy"]);
    expect(getRouteHint(c2)).toBeNull();
  });
});

// ─── routeFetch (utils/router.ts) agrees with extract ───────────────────────

describe("routeFetch: a wrapper gets the same start tier as in extract", () => {
  const PAGE = "<html><head><title>Test Page</title></head><body><h1>Hello World</h1><p>This is a normal server-rendered page with plenty of content. It has paragraphs, headings, and real text that makes it look like a legitimate web page with actual content for testing purposes.</p><p>Another paragraph here.</p></body></html>";
  const JS_HEAVY = '<html><head></head><body><div id="root"></div></body></html>';
  const ok = (data: string) => ({ data, status: 200, statusText: "OK", headers: {}, config: {} as never });
  const renderPosts = () => mockedAxios.post.mock.calls.filter((c) => String(c[0]).startsWith(WEB_UNBLOCKER_BASE));
  const getsOf = (url: string) => mockedAxios.get.mock.calls.filter((c) => String(c[0]) === url);

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NOVADA_WEB_UNBLOCKER_KEY = "test-unblocker-key"; // tests/setup.ts restores the env
    delete process.env.NOVADA_BROWSER_WS;
    mockedAxios.post.mockResolvedValue({ data: { code: 0, data: { code: 200, html: PAGE } }, status: 200, statusText: "OK", headers: {}, config: {} as never });
  });

  it.each([`https://www.google.com/url?url=${TOKEN}`, `https://google.com.hk/goto?url=${TOKEN}`])("%s starts static and stays static on a normal page", async (url) => {
    mockedAxios.get.mockResolvedValue(ok(PAGE));
    const r = await routeFetch(url, { render: "auto", apiKey: "key" });
    expect(r.mode).toBe("static");
    expect(getsOf(url).length).toBeGreaterThan(0);
    expect(renderPosts()).toHaveLength(0);
  });

  it("a wrapper whose static read is JS-heavy escalates to render (the normal auto chain)", async () => {
    const url = `https://www.google.com/url?url=${TOKEN}`;
    mockedAxios.get.mockResolvedValue(ok(JS_HEAVY));
    const r = await routeFetch(url, { render: "auto", apiKey: "key" });
    expect(getsOf(url).length).toBeGreaterThan(0);
    expect(renderPosts()).toHaveLength(1);
    expect(r.mode).toBe("render");
  });

  it.each(["https://www.google.com/search?q=x", "https://www.google.com/", "https://maps.google.com/maps?q=berlin"])(
    "%s keeps the render pin: render directly, no static fetch",
    async (url) => {
      mockedAxios.get.mockResolvedValue(ok(PAGE));
      const r = await routeFetch(url, { render: "auto", apiKey: "key" });
      expect(r.mode).toBe("render");
      expect(renderPosts()).toHaveLength(1);
      expect(getsOf(url)).toHaveLength(0);
    },
  );
});
