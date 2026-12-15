/**
 * 0.9.58 lane G round 3 (REVIEW-r2 M1, L1): a page's HTML is judged by the address of the fetch that
 * PRODUCED it — PAGE_ADDRESS_BY_TIER in src/tools/extract.ts — never by another tier's address.
 *
 * The defect this pins (e2b10c9): the static leg's disclosed final URL was applied to render- and
 * browser-tier HTML too. A redirect read whose static leg followed a 302 to a JS-heavy or challenged
 * destination, and whose render tier then fetched the wrapper and got Google's bot check, came back
 * `content_ok:true | status:success`.
 *
 * The matrix below is generated from PAGE_ADDRESS_BY_TIER: every producing fetch (static direct leg,
 * static proxy leg, render, browser, Wayback) × the static leg's final URL (none / a Google URL / a
 * non-Google URL) × the page (P4 bot check, the real /sorry/ capture, a long real article, a short
 * destination quoting a row phrase). Oracle: blocked (status:blocked, anti_bot google, no browser
 * call beyond the producing one, no archive.org fetch) exactly when the page is an interstitial or a short page quoting one
 * AND the producing fetch's own address is a Google host; otherwise never a Google block.
 *
 * Transport: spies on the utils namespace (no network). Browser configured throughout.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import axios from "axios";
import { readFileSync } from "fs";
import { join } from "path";
import { fileURLToPath } from "url";
import { novadaExtract, PAGE_ADDRESS_BY_TIER, type PageTier } from "../../src/tools/extract.js";
import { detectBotChallenge, detectJsHeavyContent, detectBlockPage } from "../../src/utils/http.js";
import { clearCache } from "../../src/_core/session-cache.js";
import { clearRouteMemory } from "../../src/_core/route-memory.js";
import { isToolFailure, getToolFailureReason } from "../../src/_core/errors.js";
import * as utilsMod from "../../src/utils/index.js";

vi.mock("axios");
const mockedAxios = vi.mocked(axios);

const API_KEY = "test-key-0958-lane-g-r3"; // gitleaks:allow — synthetic test fixture, not a real key
const FIXTURES = join(fileURLToPath(new URL(".", import.meta.url)), "..", "fixtures");
const fx = (dir: string, name: string): string => readFileSync(join(FIXTURES, dir, name), "utf-8");

const P4_HTML = fx("0958", "google-botcheck-p04-reconstructed.html");
const SORRY_HTML = fx("0958", "google-sorry-www-2026-12-15.html");
const CF_CHALLENGE = fx("0957", "cf-challenge-crunchbase-run1-B4.html");
const WRAPPER = (JSON.parse(fx("0958", "p04-extract-redirect.output.json")) as { url: string }).url;
const ARCHIVE_PREFIX = "https://web.archive.org/";

const ARTICLE = `<html><head><title>Python 3.13.7 release notes</title></head><body><article>${"<p>Python 3.13.7 is the seventh maintenance release of Python 3.13, with about 200 bug fixes, build improvements and documentation changes since 3.13.6.</p>".repeat(10)}</article></body></html>`;
/** P7: a short destination quoting both Google phrases (real content when served from its own host). */
const QUOTING = `<!doctype html><html><head><title>Why Google sometimes asks if you are a robot</title></head><body><main><h1>Why Google sometimes asks if you are a robot</h1><p>If your scripts see a page that says "Our systems have detected unusual traffic from your computer network", Google has rate-limited your address. German users see "Anfrage wird verifiziert" on a similar check. Slow down, add a pause between requests and the page goes away within the hour.</p></main></body></html>`;
/** A client-rendered shell: JS-heavy, not a challenge — the static leg's page in the render/browser rows. */
const SPA = `<html><head><title>Shop</title></head><body><div id="root"></div><script src="/static/js/main.3f2a91.js"></script></body></html>`;
/** A near-empty live page (not JS-heavy, not a challenge) — the static leg's page in the Wayback row. */
const EMPTY = `<html><head><title>Loading</title></head><body><p>.</p></body></html>`;

type PageKind = "p4" | "sorry" | "article" | "quoting";
const PAGES: Record<PageKind, string> = { p4: P4_HTML, sorry: SORRY_HTML, article: ARTICLE, quoting: QUOTING };
const DISCLOSED = {
  none: null,
  google: "https://www.google.com/sorry/index?continue=https://www.google.com/search%3Fq%3Dpython",
  "non-google": "https://shop.example.com/products/42",
} as const;
type Disclosure = keyof typeof DISCLOSED;
const GOOGLE_HOSTS = new Set(["www.google.com"]);

function resp(data: string, finalUrl: string | null) {
  return {
    data, status: 200, headers: { "content-type": "text/html" }, config: {} as never, statusText: "OK",
    ...(finalUrl ? { request: { res: { responseUrl: finalUrl } } } : {}),
  };
}
const fail = (msg: string, status?: number) => Object.assign(new Error(msg), status ? { isAxiosError: true, response: { status } } : { code: "ECONNRESET" });

/** One scenario: what each fetch returns for the requested URL. `null` = that fetch fails. */
interface Scenario {
  direct: string | null; proxy: string | null; proxyDelayMs?: number; finalUrl: string | null;
  render: string | null; browser: string | null; wayback: string | null;
}
let calls: string[];
function arm(s: Scenario): void {
  calls = [];
  vi.spyOn(utilsMod, "fetchWithRetry").mockImplementation((async (url: string) => {
    calls.push(`direct ${url}`);
    if (url !== WRAPPER || s.direct === null) throw fail("connect ECONNRESET");
    return resp(s.direct, s.finalUrl);
  }) as never);
  vi.spyOn(utilsMod, "fetchViaProxy").mockImplementation((async (url: string) => {
    calls.push(`proxy ${url}`);
    if (url.startsWith(ARCHIVE_PREFIX)) {
      if (s.wayback === null) throw fail("Request failed with status code 404", 404);
      return resp(s.wayback, null);
    }
    if (url !== WRAPPER || s.proxy === null) throw fail("Request failed with status code 502", 502);
    if (s.proxyDelayMs) await new Promise((r) => setTimeout(r, s.proxyDelayMs));
    return resp(s.proxy, s.finalUrl);
  }) as never);
  vi.spyOn(utilsMod, "fetchWithRender").mockImplementation((async (url: string) => {
    calls.push(`render ${url}`);
    if (url !== WRAPPER || s.render === null) throw fail("Request failed with status code 503", 503);
    return { data: s.render, status: 200, headers: { "content-type": "text/html" } };
  }) as never);
  vi.spyOn(utilsMod, "fetchViaBrowser").mockImplementation((async (url: string) => {
    calls.push(`browser ${url}`);
    if (url !== WRAPPER || s.browser === null) throw new Error("Browser API not available.");
    return s.browser;
  }) as never);
  mockedAxios.get.mockImplementation((async (url: string) => { calls.push(`get ${url}`); throw fail("Request failed with status code 404", 404); }) as never);
  mockedAxios.post.mockImplementation((async (url: string) => { calls.push(`post ${url}`); throw fail("unexpected post", 500); }) as never);
}
const browserCalls = () => calls.filter((c) => c.startsWith("browser ")).length;
const archiveCalls = () => calls.filter((c) => c.includes(ARCHIVE_PREFIX)).length;

function expectGoogleBlock(out: string): void {
  expect(isToolFailure(out), out.slice(0, 600)).toBe(true);
  expect(getToolFailureReason(out)).toBe("blocked");
  expect(out).toMatch(/content_ok:false \| blocked:true \| anti_bot: google/);
  expect(out).toMatch(/agent_instruction: status:blocked \| Google served a verification or consent page/);
  expect(out).not.toContain("Du kannst in wenigen Sekunden");
  expect(out).not.toContain("Our systems have detected unusual traffic from your computer network.  Please");
}
function expectNoGoogleBlock(out: string): void {
  expect(out, out.slice(0, 600)).not.toMatch(/anti_bot: ?google(?! \| resolved)/);
  expect(out).not.toContain("blocked:true");
  expect(getToolFailureReason(out)).not.toBe("blocked");
}

const ENV = ["VERCEL", "VERCEL_ENV", "AWS_LAMBDA_FUNCTION_NAME", "NOVADA_RUNTIME_KIND", "NOVADA_BROWSER_WS", "NOVADA_WEB_UNBLOCKER_KEY"];
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  vi.clearAllMocks();
  clearCache();
  clearRouteMemory();
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.NOVADA_BROWSER_WS = "wss://fake-browser.example.com";
  process.env.NOVADA_WEB_UNBLOCKER_KEY = "test-unblocker-key"; // gitleaks:allow — synthetic test fixture, not a real key
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

// ─── The table itself, pinned row by row (independent of the matrix oracle) ────────────────────

describe("0958 r3: PAGE_ADDRESS_BY_TIER — each tier's HTML is judged by its own fetch's address", () => {
  const a = { requestedUrl: WRAPPER, staticFinalUrl: "https://shop.example.com/p", waybackUrl: "https://web.archive.org/web/2024/x", waybackFinalUrl: null };
  it("has exactly the four producing tiers", () => {
    expect(Object.keys(PAGE_ADDRESS_BY_TIER).sort()).toEqual(["browser", "render", "static", "wayback"]);
  });
  it.each([
    ["static", { url: WRAPPER, finalUrl: "https://shop.example.com/p" }],
    ["render", { url: WRAPPER }],
    ["browser", { url: WRAPPER }],
    ["wayback", { url: "https://web.archive.org/web/2024/x", finalUrl: null }],
  ] as const)("%s → %j", (tier, expected) => {
    expect(PAGE_ADDRESS_BY_TIER[tier as PageTier](a)).toEqual(expected);
  });
  it("fixture sanity: SPA is a JS-heavy shell and EMPTY a near-empty page, neither a block page; the CF page is a challenge, not a block page", () => {
    expect(detectJsHeavyContent(SPA)).toBe(true);
    expect(detectBlockPage(SPA, { url: WRAPPER })).toBeNull();
    expect(detectBlockPage(EMPTY, { url: WRAPPER })).toBeNull();
    expect(detectBotChallenge(EMPTY, { url: WRAPPER })).toBe(false);
    expect(detectBotChallenge(CF_CHALLENGE)).toBe(true);
    expect(detectBlockPage(CF_CHALLENGE)).toBeNull();
  });
});

// ─── The matrix, generated from the table ─────────────────────────────────────────────────────

type Leg = "static-direct" | "static-proxy" | "render" | "browser" | "wayback";
const LEGS_BY_TIER: Record<PageTier, Leg[]> = {
  static: ["static-direct", "static-proxy"], render: ["render"], browser: ["browser"], wayback: ["wayback"],
};
/** Pads a page past the Wayback fallback's 500-char floor with an invisible comment. */
const pad = (html: string) => `${html}<!-- ${"archived ".repeat(80)} -->`;

function scenarioFor(leg: Leg, page: string, finalUrl: string | null): Scenario {
  switch (leg) {
    case "static-direct": return { direct: page, proxy: page, proxyDelayMs: 40, finalUrl, render: null, browser: null, wayback: null };
    case "static-proxy": return { direct: null, proxy: page, finalUrl, render: null, browser: null, wayback: null };
    case "render": return { direct: SPA, proxy: SPA, finalUrl, render: page, browser: null, wayback: null };
    case "browser": return { direct: SPA, proxy: SPA, finalUrl, render: SPA, browser: page, wayback: null };
    case "wayback": return { direct: EMPTY, proxy: EMPTY, finalUrl, render: null, browser: null, wayback: pad(page) };
  }
}

const MATRIX = (Object.keys(PAGE_ADDRESS_BY_TIER) as PageTier[]).flatMap((tier) =>
  LEGS_BY_TIER[tier].flatMap((leg) =>
    (Object.keys(DISCLOSED) as Disclosure[]).flatMap((disclosure) =>
      (Object.keys(PAGES) as PageKind[]).map((page) => {
        const address = PAGE_ADDRESS_BY_TIER[tier]({
          requestedUrl: WRAPPER, staticFinalUrl: DISCLOSED[disclosure],
          waybackUrl: `${ARCHIVE_PREFIX}web/2024/${WRAPPER}`, waybackFinalUrl: null,
        });
        const judged = new URL(address.finalUrl ?? address.url ?? "about:blank").hostname;
        const blocked = page !== "article" && GOOGLE_HOSTS.has(judged);
        return { label: `${leg} | static final URL: ${disclosure} | page: ${page} → ${blocked ? "blocked" : "not a Google block"}`, tier, leg, disclosure, page, blocked };
      }),
    ),
  ),
);

describe("0958 r3 matrix: producing fetch × static final URL × page (generated from PAGE_ADDRESS_BY_TIER)", () => {
  it("covers 5 producing fetches × 3 disclosures × 4 pages", () => {
    expect(MATRIX).toHaveLength(60);
  });

  it.each(MATRIX.map((m) => [m.label, m] as const))("%s", async (_label, m) => {
    arm(scenarioFor(m.leg, PAGES[m.page], DISCLOSED[m.disclosure]));
    const out = await novadaExtract({ url: WRAPPER, format: "markdown" } as never, API_KEY);
    if (m.blocked) {
      expectGoogleBlock(out);
      // No browser try for a Google page — except the browser row, where the browser fetch IS the producer.
      expect(browserCalls()).toBe(m.leg === "browser" ? 1 : 0);
      expect(archiveCalls()).toBe(0);
    } else {
      expectNoGoogleBlock(out);
      if (m.page === "article") {
        expect(out).toContain("Python 3.13.7 is the seventh maintenance release");
        // A Wayback copy is never content_ok:true (archive_copy, not the live page); live tiers are.
        if (m.leg !== "wayback") expect(out).toContain("content_ok:true");
      }
    }
    // The row was really served by the fetch it names.
    if (m.leg === "wayback") expect(out).toMatch(/archive_copy: true|Wayback/);
    if (m.leg === "browser" && !m.blocked) expect(browserCalls()).toBeGreaterThan(0);
  });
});

// ─── REVIEW-r2's six probe scenarios (Probe 1), verbatim, plus the L1 case ──────────────────────

describe("0958 r3: REVIEW-r2 Probe 1 — static page | render returns, static final URL disclosed", () => {
  const DEST = "https://shop.example.com/products/42";
  it.each([
    ["SPA | P4", "yes", SPA, P4_HTML, DEST],
    ["SPA | P4", "no", SPA, P4_HTML, null],
    ["CF | P4", "yes", CF_CHALLENGE, P4_HTML, DEST],
    ["CF | P4", "no", CF_CHALLENGE, P4_HTML, null],
    ["SPA | /sorry/", "yes", SPA, SORRY_HTML, DEST],
    ["SPA | /sorry/", "no", SPA, SORRY_HTML, null],
  ])("%s, disclosed %s → status:blocked, anti_bot google, 0 browser calls, no archive.org fetch", async (_l, _d, staticPage, renderPage, finalUrl) => {
    arm({ direct: staticPage, proxy: staticPage, finalUrl, render: renderPage, browser: null, wayback: null });
    const out = await novadaExtract({ url: WRAPPER, format: "markdown" } as never, API_KEY);
    expectGoogleBlock(out);
    expect(out).not.toContain("content_ok:true");
    expect(browserCalls()).toBe(0);
    expect(archiveCalls()).toBe(0);
    expect(calls.filter((c) => c.startsWith("render ")).length).toBe(1);
  });

  it("L1: SPA static page (nothing disclosed) + P4 from render → status:blocked (not render-failed/no_content), no archive.org call, 0 browser calls", async () => {
    arm({ direct: SPA, proxy: SPA, finalUrl: null, render: P4_HTML, browser: null, wayback: null });
    const out = await novadaExtract({ url: WRAPPER, format: "json" } as never, API_KEY);
    expectGoogleBlock(out);
    expect(out).not.toMatch(/render-failed|status:no_content/);
    expect(archiveCalls()).toBe(0);
    expect(browserCalls()).toBe(0);
  });

  it.each([
    ["render returns a long real article (disclosed)", SPA, ARTICLE, DEST],
    ["render returns a long real article (not disclosed)", SPA, ARTICLE, null],
  ])("mirror: %s → content_ok:true", async (_l, staticPage, renderPage, finalUrl) => {
    arm({ direct: staticPage, proxy: staticPage, finalUrl, render: renderPage, browser: null, wayback: null });
    const out = await novadaExtract({ url: WRAPPER, format: "markdown" } as never, API_KEY);
    expectNoGoogleBlock(out);
    expect(out).toContain("content_ok:true");
  });

  it("mirror: P7 — the static leg serves the short quoting page from a non-Google final URL → not blocked", async () => {
    arm({ direct: QUOTING, proxy: QUOTING, finalUrl: DEST, render: null, browser: null, wayback: null });
    expectNoGoogleBlock(await novadaExtract({ url: WRAPPER, format: "markdown" } as never, API_KEY));
  });
});
