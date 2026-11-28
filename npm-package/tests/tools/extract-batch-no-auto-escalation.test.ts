/**
 * Issue #42 (owner decision 2026-11-26): in BATCH mode (2+ URLs in one call),
 * novada_extract does NOT auto-escalate (static → render → browser) unless the
 * caller explicitly asked for a render mode. One JS-heavy URL used to spend its
 * whole 50s per-URL ceiling climbing the ladder and come back as a ceiling abort.
 *
 * Contract under test:
 *  (a) batch + default render ("auto" / omitted) never calls the render tier
 *      (axios.post = Web Unblocker) — not for a JS shell, a hydration-suspect
 *      table, a block-class static failure, or unresolved fields;
 *  (b) batch + an EXPLICIT render mode still fetches with that mode;
 *  (c) single-URL default behaviour is unchanged (still escalates);
 *  (d) the per-URL batch entry for an under-rendered page says so plainly and
 *      names the follow-up call;
 *  (e) a ceiling abort inside a no-escalation batch no longer tells the agent to
 *      "try render=static to skip escalation" (nothing was escalated).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import axios from "axios";
import { novadaExtract } from "../../src/tools/extract.js";
import { clearCache } from "../../src/_core/session-cache.js";
import { clearRouteMemory, getRouteHint, recordRouteSuccess } from "../../src/_core/route-memory.js";
import * as utilsIndex from "../../src/utils/index.js";
import * as outputModule from "../../src/utils/output.js";

vi.mock("axios");
const mockedAxios = vi.mocked(axios);
const API_KEY = "test-key-123";

const JS_SHELL_URL = "https://issue42-js-shell.example/product";
const RICH_URL = "https://issue42-rich.example/article";
const HYDRATION_URL = "https://issue42-hydration.example/pricing";
const BLOCKED_URL = "https://issue42-blocked.example/page";
const FIELDS_URL = "https://issue42-fields.example/item";
const SLOW_URL = "https://issue42-slow.example/home";
const RICH2_URL = "https://issue42-rich-two.example/post";
// Companion URL for the fake-timer ceiling tests only: its extraction can be left
// suspended by the faked timers and resume during a LATER test — a dedicated host keeps
// that orphan from touching the static-call counters / cache / route memory of RICH_URL.
const CEILING_COMPANION_URL = "https://issue42-ceiling-companion.example/page";
// DOMAIN_REGISTRY pins (src/utils/domains.ts): npmjs.com → "render", g2.com → "browser".
const PIN_RENDER_OK_URL = "https://www.npmjs.com/package/issue42-pin-ok";
const PIN_RENDER_FAULTED_URL = "https://www.npmjs.com/package/issue42-pin-faulted";
const PIN_RENDER_CHALLENGE_URL = "https://www.npmjs.com/package/issue42-pin-challenge";
const PIN_RENDER_HANG_URL = "https://www.npmjs.com/package/issue42-pin-hang";
const PIN_BROWSER_URL = "https://www.g2.com/products/issue42-pin-browser";
// Round 3 (F3): a host whose static AND render fetches both return the JS shell, so the
// single-URL path ends with near-empty content and runs the Wayback rescue.
const SHELL_EVERYWHERE_URL = "https://issue42-shell-everywhere.example/app";
// Round 3 (F3): render-pinned (npmjs.com) URL whose render returns a near-empty page — a
// batch skips no tier switch for it (the pin is its start tier), yet the content is poor.
const PIN_RENDER_TINY_URL = "https://www.npmjs.com/package/issue42-pin-tiny";
const TINY_HTML = `<html><head><title>Tiny</title></head><body><p>Hi.</p></body></html>`;
// Round 3 (F2): an unpinned host the session route memory remembers as "render".
const ROUTE_RENDER_URL = "https://issue42-route-render.example/dashboard";
// Round 3c (L1): the Reddit rewrite (www.reddit.com → old.reddit.com, render forced to
// "static") — old.reddit answers with a near-empty 200 page here.
const REDDIT_URL = "https://www.reddit.com/r/issue42/comments/abc123/near_empty/";
const OLD_REDDIT_URL = "https://old.reddit.com/r/issue42/comments/abc123/near_empty/";
// Round 3c (L3): an unpinned host remembered as "browser" — a browser start with no
// known anti-bot provider, so a serverless runtime runs the static GitBook probe first.
const ROUTE_BROWSER_URL = "https://issue42-route-browser.example/app";

const JS_SHELL_HTML =
  `<html><head><title>Product App</title></head><body>` +
  `<div id="root"></div><script src="/static/js/main.js"></script>` +
  `<noscript>You need to enable JavaScript to run this app.</noscript></body></html>`;

const RICH_HTML =
  `<html><head><title>Rich Article</title></head><body><main><h1>Rich Article</h1>` +
  `<p>This is a long static article with plenty of real prose so the static tier alone is a complete, high-quality extraction and no escalation is ever warranted.</p>`.repeat(8) +
  `</main></body></html>`;

const RENDERED_HTML =
  `<html><head><title>Rendered Product</title></head><body><main><h1>Rendered Product</h1>` +
  `<p>Content that only exists after JavaScript rendering through the Web Unblocker render tier for this product page.</p>`.repeat(8) +
  `</main></body></html>`;

const HYDRATION_HTML = `
  <html><head><title>Pricing</title></head><body>
    <main>
      <h1>Pricing</h1>
      <table id="pricing-table">
        <thead><tr><th>Tier</th><th>Price</th><th>Seats</th></tr></thead>
        <tbody><tr><td>Starter</td><td></td><td></td></tr><tr><td>Pro</td><td></td><td></td></tr></tbody>
      </table>
      <h2>Frequently Asked Questions</h2>
      ${"<p>This is a substantial FAQ answer with enough real prose to clear the whole-page content-present floor on its own, well before the pricing table is even considered.</p>".repeat(6)}
    </main>
  </body></html>`;

const FIELDS_HTML =
  `<html><head><title>Item Page</title></head><body><main><h1>Item Page</h1>` +
  `<p>A static product description with lots of narrative prose but no machine-readable price or stock information anywhere in the HTML at all.</p>`.repeat(6) +
  `</main></body></html>`;

/** A Cloudflare interstitial as the Web Unblocker can return it (detectBotChallenge → true). */
const CHALLENGE_HTML =
  `<html><head><title>Just a moment...</title></head><body><div id="cf-browser-verification">` +
  `Checking your browser before accessing this site.</div><script>window.__cf_chl_opt={};</script></body></html>`;

const block403 = () =>
  Object.assign(new Error("Request failed with status code 403"), { isAxiosError: true, response: { status: 403 } });

function renderOk(html: string) {
  return {
    data: { code: 0, data: { code: 200, html, msg: "", msg_detail: "" } },
    status: 200,
    headers: { "content-type": "text/html" },
    config: {} as never,
    statusText: "OK",
  };
}

/** Static legs (direct + proxy) answer per target URL; archive.org (Wayback rescue) returns nothing. */
function installStaticMock(): void {
  mockedAxios.get.mockImplementation((async (url: string) => {
    const u = String(url);
    if (u.includes("web.archive.org")) return { data: "", headers: {}, status: 200 } as never;
    if (u.startsWith("https://old.reddit.com/")) return { data: TINY_HTML, headers: { "content-type": "text/html" }, status: 200 } as never;
    if (u.includes("issue42-shell-everywhere")) return { data: JS_SHELL_HTML, headers: { "content-type": "text/html" }, status: 200 } as never;
    if (u.includes("issue42-js-shell")) return { data: JS_SHELL_HTML, headers: { "content-type": "text/html" }, status: 200 } as never;
    if (u.includes("issue42-hydration")) return { data: HYDRATION_HTML, headers: { "content-type": "text/html" }, status: 200 } as never;
    if (u.includes("issue42-fields")) return { data: FIELDS_HTML, headers: { "content-type": "text/html" }, status: 200 } as never;
    if (u.includes("issue42-blocked")) throw block403();
    if (u.includes("issue42-slow")) return new Promise(() => { /* never settles */ }) as never;
    return { data: RICH_HTML, headers: { "content-type": "text/html" }, status: 200 } as never;
  }) as never);
  // Render tier (Web Unblocker POST) answers per target_url in the form body.
  mockedAxios.post.mockImplementation((async (_endpoint: string, body: string) => {
    const b = String(body);
    if (b.includes(encodeURIComponent(PIN_RENDER_FAULTED_URL))) {
      // 503 "Faulted" is thrown immediately by fetchWithRender (no client-side retry).
      return { data: { code: 0, data: { code: 503, html: "", msg: "Faulted After Too Many Retries" } }, status: 200, headers: {}, config: {}, statusText: "OK" };
    }
    if (b.includes(encodeURIComponent(PIN_RENDER_CHALLENGE_URL))) return renderOk(CHALLENGE_HTML);
    if (b.includes(encodeURIComponent(PIN_RENDER_HANG_URL))) return new Promise(() => { /* never settles */ });
    if (b.includes(encodeURIComponent(SHELL_EVERYWHERE_URL))) return renderOk(JS_SHELL_HTML);
    if (b.includes(encodeURIComponent(PIN_RENDER_TINY_URL))) return renderOk(TINY_HTML);
    return renderOk(RENDERED_HTML);
  }) as never);
}

/** Static-tier fetches (direct + proxy legs) made for exactly this target URL. */
const staticCallsFor = (u: string): number => mockedAxios.get.mock.calls.filter((c) => String(c[0]) === u).length;
/** Render-tier fetches made for exactly this target URL. */
const renderCallsFor = (u: string): number =>
  mockedAxios.post.mock.calls.filter((c) => String(c[1]).includes(`target_url=${encodeURIComponent(u)}&`)).length;
/** Wayback rescue fetches (archive.org via fetchViaProxy) made for exactly this target URL. */
const archiveCallsFor = (u: string): number =>
  mockedAxios.get.mock.calls.filter((c) => String(c[0]).includes("web.archive.org") && String(c[0]).endsWith(u)).length;
/** The header line + the following line of one batch entry. */
function entryHead(result: string, url: string): { header: string; instruction: string } {
  const lines = result.split("\n");
  const idx = lines.findIndex((l) => l.startsWith("### [") && l.includes(`: ${url}`));
  return { header: idx === -1 ? "" : lines[idx], instruction: idx === -1 ? "" : lines[idx + 1] };
}
/** Spy on the browser tier (NOVADA_BROWSER_WS makes isBrowserConfigured() true on a local runtime). */
function spyBrowser(impl: () => Promise<string>) {
  process.env.NOVADA_BROWSER_WS = "wss://fake-browser.example.com";
  return vi.spyOn(utilsIndex, "fetchViaBrowser").mockImplementation(impl);
}

beforeEach(() => {
  vi.clearAllMocks();
  clearCache();
  // Session route memory would otherwise carry a single-URL test's winning "render"
  // tier into a later batch test on the same host (a route hint picks the start tier).
  clearRouteMemory();
  process.env.NOVADA_WEB_UNBLOCKER_KEY = "test-unblocker-key";
  installStaticMock();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("issue #42 (a): batch + default render never auto-escalates", () => {
  it("JS-shell URL in a batch with render omitted: the render tier is never called", async () => {
    const result = await novadaExtract({ urls: [JS_SHELL_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    expect(mockedAxios.post).not.toHaveBeenCalled();
    expect(result).toContain("## Batch Extract Results");
    expect(result).toContain("urls:2");
  });

  it("JS-shell URL in a batch with render=\"auto\" (the schema default): the render tier is never called", async () => {
    await novadaExtract({ urls: [JS_SHELL_URL, RICH_URL], render: "auto", format: "markdown" } as never, API_KEY);
    expect(mockedAxios.post).not.toHaveBeenCalled();
  });

  it("hydration-suspect table in a batch: no render escalation", async () => {
    await novadaExtract({ urls: [HYDRATION_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    expect(mockedAxios.post).not.toHaveBeenCalled();
  });

  it("block-class (403) static failure in a batch: no render escalation", async () => {
    await novadaExtract({ urls: [BLOCKED_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    expect(mockedAxios.post).not.toHaveBeenCalled();
  });

  it("fields requested but none resolved on static in a batch: no batch-level render retry", async () => {
    await novadaExtract(
      { urls: [FIELDS_URL, RICH_URL], fields: ["price", "availability"], format: "markdown" } as never,
      API_KEY
    );
    expect(mockedAxios.post).not.toHaveBeenCalled();
  });
});

describe("issue #42 (b): batch + an explicit render mode still renders as requested", () => {
  it("render=\"render\" in a batch calls the render tier for every URL", async () => {
    const result = await novadaExtract(
      { urls: [JS_SHELL_URL, RICH_URL], render: "render", format: "markdown" } as never,
      API_KEY
    );
    const renderTargets = mockedAxios.post.mock.calls.map((c) => String(c[1]));
    expect(renderTargets.some((b) => b.includes(encodeURIComponent(JS_SHELL_URL)))).toBe(true);
    expect(renderTargets.some((b) => b.includes(encodeURIComponent(RICH_URL)))).toBe(true);
    expect(result).toContain("Rendered Product");
    expect(result).not.toContain("escalation_skipped");
  });

  it("render=\"js\" (alias) in a batch also renders", async () => {
    await novadaExtract({ urls: [JS_SHELL_URL, RICH_URL], render: "js", format: "markdown" } as never, API_KEY);
    expect(mockedAxios.post).toHaveBeenCalled();
  });
});

describe("issue #42 (c): single-URL default behaviour is unchanged", () => {
  it("single JS-shell URL with render omitted still escalates to render", async () => {
    const result = await novadaExtract({ url: JS_SHELL_URL, format: "markdown" } as never, API_KEY);
    expect(mockedAxios.post).toHaveBeenCalled();
    expect(result).toContain("Rendered Product");
    expect(result).not.toContain("escalation_skipped");
  });

  it("single 403-blocked URL with render=\"auto\" still escalates to render", async () => {
    await novadaExtract({ url: BLOCKED_URL, render: "auto", format: "markdown" } as never, API_KEY);
    expect(mockedAxios.post).toHaveBeenCalled();
  });

  it("single hydration-suspect URL still escalates to render", async () => {
    await novadaExtract({ url: HYDRATION_URL, format: "markdown" } as never, API_KEY);
    expect(mockedAxios.post).toHaveBeenCalled();
  });
});

describe("issue #42 (d): the per-URL batch entry names the follow-up action", () => {
  it("an under-rendered page is flagged on its header line with an unambiguous next call", async () => {
    const result = await novadaExtract({ urls: [JS_SHELL_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    const lines = result.split("\n");
    const headerIdx = lines.findIndex((l) => l.startsWith("### [1/2]") && l.includes(JS_SHELL_URL));
    expect(headerIdx).toBeGreaterThan(-1);
    expect(lines[headerIdx]).toContain("escalation_skipped:true");
    // The instruction sits in the entry's fixed header block (never truncated by the snippet budget).
    const entry = lines.slice(headerIdx, headerIdx + 5).join("\n");
    expect(entry).toMatch(/agent_instruction: status:needs_render \| .*never switches tiers on its own/);
    expect(entry).toContain(`novada_extract(url="${JS_SHELL_URL}")`);
    expect(entry).toContain(`render="render"`);
    // The healthy static page carries no such flag.
    const richHeader = lines.find((l) => l.startsWith("### [2/2]"));
    expect(richHeader).toBeDefined();
    expect(richHeader).not.toContain("escalation_skipped");
    // Batch-level hint counts it.
    expect(result).toMatch(/## Agent Hints[\s\S]*1 of 2 URL\(s\) were not escalated/);
  });

  it("a 403-blocked URL's FAILED entry says escalation was skipped and names the follow-up", async () => {
    const result = await novadaExtract({ urls: [BLOCKED_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    const lines = result.split("\n");
    const headerIdx = lines.findIndex((l) => l.startsWith("### [1/2] FAILED:") && l.includes(BLOCKED_URL));
    expect(headerIdx).toBeGreaterThan(-1);
    expect(lines[headerIdx]).toContain("escalation_skipped:true");
    const entry = lines.slice(headerIdx, headerIdx + 5).join("\n");
    expect(entry).toContain(`novada_extract(url="${BLOCKED_URL}")`);
    expect(entry).toContain(`render="render"`);
  });

  it("unresolved fields on a static page are flagged with the same follow-up", async () => {
    const result = await novadaExtract(
      { urls: [FIELDS_URL, RICH_URL], fields: ["price", "availability"], format: "markdown" } as never,
      API_KEY
    );
    const header = result.split("\n").find((l) => l.startsWith("### [1/2]") && l.includes(FIELDS_URL));
    expect(header).toContain("escalation_skipped:true");
    // Round 2 fix 1: a single-URL call never re-fetches for missing fields, so "call it
    // alone" would return the same static result — the follow-up must render + keep fields.
    const followUp = `novada_extract(url="${FIELDS_URL}", render="render", fields=["price","availability"])`;
    expect(entryHead(result, FIELDS_URL).instruction).toContain(followUp);
    expect(result).not.toContain(`novada_extract(url="${FIELDS_URL}") on this URL alone`);
    // ...and the batch Agent Hints line carries the same per-reason follow-up.
    expect(result.slice(result.lastIndexOf("## Agent Hints"))).toContain(followUp);
  });

  it("format=\"json\" per-URL content carries escalation_skipped + agent_instruction fields", async () => {
    const result = await novadaExtract({ urls: [JS_SHELL_URL, RICH_URL], format: "json" } as never, API_KEY);
    const header = result.split("\n").find((l) => l.startsWith("### [1/2]") && l.includes(JS_SHELL_URL));
    expect(header).toContain("escalation_skipped:true");
  });
});

describe("issue #42 (e): ceiling abort inside a no-escalation batch", () => {
  it("does not recommend render=\"static\" to skip escalation (none was attempted) and says the ceiling is per URL", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = novadaExtract({ urls: [SLOW_URL, CEILING_COMPANION_URL], format: "markdown" } as never, API_KEY);
    await vi.advanceTimersByTimeAsync(51_000);
    const result = await pending;
    expect(mockedAxios.post).not.toHaveBeenCalled();
    expect(result).toContain("exceeded the 50s total ceiling");
    expect(result).not.toContain(`Try render="static" to skip escalation`);
    // The instruction sits on the entry's header block (the 500-char error snippet
    // used to cut it off), names the follow-up call, and no contradictory generic
    // "retry with render=render" suggested_fix is appended to the entry.
    const lines = result.split("\n");
    const headerIdx = lines.findIndex((l) => l.startsWith("### [1/2] FAILED:") && l.includes(SLOW_URL));
    expect(headerIdx).toBeGreaterThan(-1);
    expect(lines[headerIdx + 1]).toMatch(/^agent_instruction: This URL took too long .*per-URL/);
    expect(lines[headerIdx + 1]).toContain(`novada_extract(url="${SLOW_URL}")`);
    const entry = result.slice(result.indexOf(lines[headerIdx]), result.indexOf("### [2/2]"));
    expect(entry).not.toContain("suggested_fix:");
  });

  it("MIRROR: a single-URL ceiling abort keeps today's instruction text byte-for-byte", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = novadaExtract({ url: SLOW_URL, format: "markdown" } as never, API_KEY);
    await vi.advanceTimersByTimeAsync(51_000);
    const result = await pending;
    expect(result).toContain(
      `agent_instruction: This URL took too long (>50s). Try render="static" to skip escalation, or novada_scrape for platform-specific data.`
    );
  });
});

// ─── Round 2 (owner decisions A/B + review fixes 1-5, 2026-11-26) ─────────────────

describe("round 2 A: a registry pin / route hint picks the batch START tier; climbing is suppressed", () => {
  it("a render-pinned URL in a batch starts at render — no static fetch (kills mutant X7: literal static start)", async () => {
    const result = await novadaExtract({ urls: [PIN_RENDER_OK_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    expect(renderCallsFor(PIN_RENDER_OK_URL)).toBe(1);
    expect(staticCallsFor(PIN_RENDER_OK_URL)).toBe(0);
    expect(result).toContain("Rendered Product");
    expect(entryHead(result, PIN_RENDER_OK_URL).header).not.toContain("escalation_skipped");
  });

  it("a render-pinned URL whose render fails does not climb to browser (browser configured)", async () => {
    const browser = spyBrowser(async () => RICH_HTML);
    const result = await novadaExtract({ urls: [PIN_RENDER_FAULTED_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    expect(browser).not.toHaveBeenCalled();
    expect(entryHead(result, PIN_RENDER_FAULTED_URL).header).toMatch(/FAILED: .* \| escalation_skipped:true/);
  });

  it("MIRROR: the same render failure on a single URL still climbs to browser", async () => {
    const browser = spyBrowser(async () => RICH_HTML);
    await novadaExtract({ url: PIN_RENDER_FAULTED_URL, format: "markdown" } as never, API_KEY);
    expect(browser).toHaveBeenCalled();
  });
});

describe("round 2 B: batch-default never switches render → browser inside the render tier", () => {
  it("render returns a bot challenge, browser configured: the browser is never called; entry says needs_browser with render=\"browser\" follow-up", async () => {
    const browser = spyBrowser(async () => RICH_HTML);
    const result = await novadaExtract({ urls: [PIN_RENDER_CHALLENGE_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    expect(browser).not.toHaveBeenCalled();
    const { header, instruction } = entryHead(result, PIN_RENDER_CHALLENGE_URL);
    expect(header).toContain("escalation_skipped:true");
    expect(instruction).toContain("status:needs_browser | the JS-render fetch returned a bot-challenge page");
    expect(instruction).toContain(`novada_extract(url="${PIN_RENDER_CHALLENGE_URL}", render="browser")`);
  });

  it("MIRROR: single URL — the render tier still switches to browser on a bot challenge", async () => {
    const browser = spyBrowser(async () => RICH_HTML);
    await novadaExtract({ url: PIN_RENDER_CHALLENGE_URL, format: "markdown" } as never, API_KEY);
    expect(browser).toHaveBeenCalled();
  });

  it("MIRROR: explicit render=\"render\" in a batch is unchanged — it still switches to browser on a bot challenge", async () => {
    const browser = spyBrowser(async () => RICH_HTML);
    await novadaExtract({ urls: [PIN_RENDER_CHALLENGE_URL, RICH_URL], render: "render", format: "markdown" } as never, API_KEY);
    expect(browser).toHaveBeenCalled();
  });

  it("a browser-pinned URL (browser configured) never falls back to render in a batch; entry names render=\"render\"", async () => {
    const browser = spyBrowser(async () => { throw new Error("CDP session failed"); });
    const result = await novadaExtract({ urls: [PIN_BROWSER_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    expect(browser).toHaveBeenCalledTimes(1);
    expect(renderCallsFor(PIN_BROWSER_URL)).toBe(0);
    const { header, instruction } = entryHead(result, PIN_BROWSER_URL);
    expect(header).toContain("escalation_skipped:true");
    expect(instruction).toContain("status:needs_render | the browser fetch failed");
    expect(instruction).toContain(`novada_extract(url="${PIN_BROWSER_URL}", render="render")`);
  });

  it("MIRROR: single browser-pinned URL still falls back to render", async () => {
    spyBrowser(async () => { throw new Error("CDP session failed"); });
    await novadaExtract({ url: PIN_BROWSER_URL, format: "markdown" } as never, API_KEY);
    expect(renderCallsFor(PIN_BROWSER_URL)).toBe(1);
  });

  it("a browser-pinned URL with NO browser configured starts at render in a batch (start-tier choice, no regression)", async () => {
    const result = await novadaExtract({ urls: [PIN_BROWSER_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    expect(renderCallsFor(PIN_BROWSER_URL)).toBe(1);
    expect(result).toContain("Rendered Product");
  });
});

describe("round 2 fix 2: cache / route-memory / JSON mutants", () => {
  it("X4a: a batch result is never served to a later single-URL auto call", async () => {
    await novadaExtract({ urls: [RICH_URL, RICH2_URL], format: "markdown" } as never, API_KEY);
    const before = staticCallsFor(RICH_URL);
    const single = await novadaExtract({ url: RICH_URL, format: "markdown" } as never, API_KEY);
    expect(staticCallsFor(RICH_URL)).toBeGreaterThan(before);
    expect(single).not.toContain("source: cache");
  });

  it("X4b: a single-URL auto result is never served to a later batch call", async () => {
    await novadaExtract({ url: RICH_URL, format: "markdown" } as never, API_KEY);
    const before = staticCallsFor(RICH_URL);
    await novadaExtract({ urls: [RICH_URL, RICH2_URL], format: "markdown" } as never, API_KEY);
    expect(staticCallsFor(RICH_URL)).toBeGreaterThan(before);
  });

  it("X5: a result that skipped an escalation is not cached — a repeat batch re-fetches and re-flags it", async () => {
    await novadaExtract({ urls: [JS_SHELL_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    const before = staticCallsFor(JS_SHELL_URL);
    const again = await novadaExtract({ urls: [JS_SHELL_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    expect(staticCallsFor(JS_SHELL_URL)).toBeGreaterThan(before);
    expect(entryHead(again, JS_SHELL_URL).header).toContain("escalation_skipped:true");
  });

  it("X6 + fix 3: no skipped result pins route memory (js_heavy, hydration_suspect, fields_unresolved)", async () => {
    await novadaExtract({ urls: [JS_SHELL_URL, HYDRATION_URL], format: "markdown" } as never, API_KEY);
    await novadaExtract({ urls: [FIELDS_URL, BLOCKED_URL], fields: ["price"], format: "markdown" } as never, API_KEY);
    expect(getRouteHint(JS_SHELL_URL)).toBeNull();
    expect(getRouteHint(HYDRATION_URL)).toBeNull();
    expect(getRouteHint(FIELDS_URL)).toBeNull();
  });

  it("MIRROR: a verified static success in a batch still pins route memory", async () => {
    await novadaExtract({ urls: [RICH_URL, RICH2_URL], format: "markdown" } as never, API_KEY);
    expect(getRouteHint(RICH_URL)).toBe("static");
  });

  it("X10: format=\"json\" per-URL body carries escalation_skipped, its reason and agent_instruction", async () => {
    const result = await novadaExtract({ urls: [JS_SHELL_URL, RICH_URL], format: "json" } as never, API_KEY);
    const start = result.indexOf("{", result.indexOf(`### [1/2] OK: ${JS_SHELL_URL}`));
    const end = result.indexOf("\n\n---", start);
    const body = JSON.parse(result.slice(start, end)) as Record<string, unknown>;
    expect(body.escalation_skipped).toBe(true);
    expect(body.escalation_skipped_reason).toBe("js_heavy");
    expect(String(body.agent_instruction)).toMatch(/^status:needs_render \| /);
    // Round 3b: a non-default format is re-attached to the follow-up call.
    expect(String(body.agent_instruction)).toContain(`novada_extract(url="${JS_SHELL_URL}", format="json")`);
  });
});

describe("round 2 fix 4: ceiling text is neutral about the start tier", () => {
  it("a render-pinned URL that hangs in a batch: the instruction does not claim no render was attempted", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = novadaExtract({ urls: [PIN_RENDER_HANG_URL, CEILING_COMPANION_URL], format: "markdown" } as never, API_KEY);
    await vi.advanceTimersByTimeAsync(51_000);
    const result = await pending;
    const { instruction } = entryHead(result, PIN_RENDER_HANG_URL);
    expect(renderCallsFor(PIN_RENDER_HANG_URL)).toBe(1);
    expect(instruction).toMatch(/^agent_instruction: This URL took too long .*per-URL/);
    expect(instruction).not.toMatch(/no render escalation|render="static" will not help/);
    expect(instruction).toContain(`novada_extract(url="${PIN_RENDER_HANG_URL}")`);
  });
});

describe("round 2 fix 5: status label and text match the reason", () => {
  it("render-tier failure (browser configured): status:needs_browser and 'JS-render fetch failed', never 'blocked'", async () => {
    spyBrowser(async () => RICH_HTML);
    const result = await novadaExtract({ urls: [PIN_RENDER_FAULTED_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    const { instruction } = entryHead(result, PIN_RENDER_FAULTED_URL);
    expect(instruction).toContain("status:needs_browser | the JS-render fetch failed");
    expect(instruction).not.toContain("blocked");
    expect(instruction).toContain(`novada_extract(url="${PIN_RENDER_FAULTED_URL}", render="browser")`);
  });

  it("static block-class failure: status:needs_render and 'the static fetch was blocked'", async () => {
    const result = await novadaExtract({ urls: [BLOCKED_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    expect(entryHead(result, BLOCKED_URL).instruction).toContain("status:needs_render | the static fetch was blocked");
  });
});

describe("round 3 F1: every follow-up call carries the caller's fields", () => {
  it("js_heavy + fields: the entry and the Agent Hints follow-up both keep fields", async () => {
    const result = await novadaExtract({ urls: [JS_SHELL_URL, RICH_URL], fields: ["price"], format: "markdown" } as never, API_KEY);
    const expected = `call novada_extract(url="${JS_SHELL_URL}", fields=["price"]) on this URL alone (single-URL calls escalate automatically), or pass render="render" explicitly`;
    expect(entryHead(result, JS_SHELL_URL).instruction).toContain(`Next: ${expected}.`);
    expect(result).toContain(`  - [1/2] ${expected}`);
  });

  it("static_blocked + fields (FAILED entry) keeps fields", async () => {
    const result = await novadaExtract({ urls: [BLOCKED_URL, RICH_URL], fields: ["price", "sku"], format: "markdown" } as never, API_KEY);
    expect(entryHead(result, BLOCKED_URL).instruction).toContain(`novada_extract(url="${BLOCKED_URL}", fields=["price","sku"]) on this URL alone`);
  });

  it("render_bot_challenge + fields keeps both render=\"browser\" and fields", async () => {
    spyBrowser(async () => RICH_HTML);
    try {
      const result = await novadaExtract({ urls: [PIN_RENDER_CHALLENGE_URL, RICH_URL], fields: ["price"], format: "markdown" } as never, API_KEY);
      expect(entryHead(result, PIN_RENDER_CHALLENGE_URL).instruction).toContain(
        `Next: call novada_extract(url="${PIN_RENDER_CHALLENGE_URL}", render="browser", fields=["price"]).`,
      );
    } finally {
      delete process.env.NOVADA_BROWSER_WS;
    }
  });

  it("fields_unresolved text is unchanged (render=\"render\" + fields)", async () => {
    const result = await novadaExtract({ urls: [FIELDS_URL, RICH_URL], fields: ["price", "availability"], format: "markdown" } as never, API_KEY);
    expect(entryHead(result, FIELDS_URL).instruction).toContain(
      `Next: call novada_extract(url="${FIELDS_URL}", render="render", fields=["price","availability"]) — a call without render="render" does not re-fetch for missing fields.`,
    );
  });

  it("MIRROR: without fields (absent or empty) the follow-up text is byte-identical to round 2", async () => {
    const expected = `Next: call novada_extract(url="${JS_SHELL_URL}") on this URL alone (single-URL calls escalate automatically), or pass render="render" explicitly.`;
    const absent = await novadaExtract({ urls: [JS_SHELL_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    expect(entryHead(absent, JS_SHELL_URL).instruction).toContain(expected);
    expect(absent).not.toContain("fields=");
    clearCache();
    const empty = await novadaExtract({ urls: [JS_SHELL_URL, RICH_URL], fields: [], format: "markdown" } as never, API_KEY);
    expect(entryHead(empty, JS_SHELL_URL).instruction).toContain(expected);
    expect(empty).not.toContain("fields=");
  });
});

describe("round 3 F2: a session route hint picks the batch start tier", () => {
  it("route memory says render → the batch fetches that URL at render once: 0 static, 1 render, not flagged", async () => {
    recordRouteSuccess(ROUTE_RENDER_URL, "render");
    const result = await novadaExtract({ urls: [ROUTE_RENDER_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    expect(staticCallsFor(ROUTE_RENDER_URL)).toBe(0);
    expect(renderCallsFor(ROUTE_RENDER_URL)).toBe(1);
    expect(entryHead(result, ROUTE_RENDER_URL).header).not.toContain("escalation_skipped");
  });

  it("MIRROR: with no route hint the same URL starts at static and is never rendered", async () => {
    await novadaExtract({ urls: [ROUTE_RENDER_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    expect(staticCallsFor(ROUTE_RENDER_URL)).toBeGreaterThan(0);
    expect(renderCallsFor(ROUTE_RENDER_URL)).toBe(0);
  });
});

describe("round 3 F3: batch skips the Wayback rescue for a URL whose escalation was skipped", () => {
  it("batch JS shell: 0 archive.org calls (fetched once at its starting tier), still flagged", async () => {
    const result = await novadaExtract({ urls: [JS_SHELL_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    expect(archiveCallsFor(JS_SHELL_URL)).toBe(0);
    expect(entryHead(result, JS_SHELL_URL).header).toContain("escalation_skipped:true");
  });

  it("batch shell on static and render: 0 archive.org calls", async () => {
    await novadaExtract({ urls: [SHELL_EVERYWHERE_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    expect(archiveCallsFor(SHELL_EVERYWHERE_URL)).toBe(0);
    expect(renderCallsFor(SHELL_EVERYWHERE_URL)).toBe(0);
  });

  it("MIRROR: the same URL alone still escalates to render and then tries the Wayback rescue", async () => {
    delete process.env.NOVADA_BROWSER_WS;
    await novadaExtract({ url: SHELL_EVERYWHERE_URL, format: "markdown" } as never, API_KEY);
    expect(renderCallsFor(SHELL_EVERYWHERE_URL)).toBe(1);
    expect(archiveCallsFor(SHELL_EVERYWHERE_URL)).toBe(1);
  });

});

describe("round 3b (a): batch mode never tries the archive.org rescue; a near-empty page is flagged", () => {
  it("a render-pinned URL that renders near-empty (no tier switch skipped): 0 archive.org calls, flagged near_empty with the follow-up", async () => {
    delete process.env.NOVADA_BROWSER_WS;
    const result = await novadaExtract({ urls: [PIN_RENDER_TINY_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    expect(archiveCallsFor(PIN_RENDER_TINY_URL)).toBe(0);
    expect(renderCallsFor(PIN_RENDER_TINY_URL)).toBe(1);
    const { header, instruction } = entryHead(result, PIN_RENDER_TINY_URL);
    expect(header).toContain("escalation_skipped:true");
    expect(instruction).toBe(
      `agent_instruction: status:needs_archive_fallback | the page was near-empty at its starting tier. Batch mode (2+ URLs) fetches each URL once at its starting tier and never tries the archive.org fallback on its own, so this URL was NOT retried with the archive.org (Wayback Machine) fallback. Next: call novada_extract(url="${PIN_RENDER_TINY_URL}") on this URL alone to allow the archive.org fallback.`,
    );
    expect(result).toContain(`  - [1/2] call novada_extract(url="${PIN_RENDER_TINY_URL}") on this URL alone to allow the archive.org fallback`);
  });

  it("format=\"json\": the near-empty entry's body carries escalation_skipped_reason near_empty", async () => {
    delete process.env.NOVADA_BROWSER_WS;
    const result = await novadaExtract({ urls: [PIN_RENDER_TINY_URL, RICH_URL], format: "json" } as never, API_KEY);
    const start = result.indexOf("{", result.indexOf(`### [1/2] OK: ${PIN_RENDER_TINY_URL}`));
    const end = result.indexOf("\n\n---", start);
    const body = JSON.parse(result.slice(start, end)) as Record<string, unknown>;
    expect(body.escalation_skipped).toBe(true);
    expect(body.escalation_skipped_reason).toBe("near_empty");
    expect(String(body.agent_instruction)).toMatch(/^status:needs_archive_fallback \|/);
  });

  it("MIRROR: the same render-pinned URL alone still tries the archive.org rescue once", async () => {
    delete process.env.NOVADA_BROWSER_WS;
    const result = await novadaExtract({ url: PIN_RENDER_TINY_URL, format: "markdown" } as never, API_KEY);
    expect(archiveCallsFor(PIN_RENDER_TINY_URL)).toBe(1);
    expect(result).not.toContain("escalation_skipped");
  });

  it("MIRROR: a verified rich page in a batch is not flagged near_empty", async () => {
    const result = await novadaExtract({ urls: [RICH_URL, RICH2_URL], format: "markdown" } as never, API_KEY);
    expect(result).not.toContain("escalation_skipped");
    expect(archiveCallsFor(RICH_URL)).toBe(0);
  });
});

describe("round 3b (b): the follow-up re-attaches every caller parameter that changes the result", () => {
  it("fields, format, query, country, max_chars, clean, wait_for, wait_ms, project are all re-attached (entry + Agent Hints)", async () => {
    vi.spyOn(outputModule, "saveOutput").mockResolvedValue({ filePath: "", summary: "" } as never);
    const result = await novadaExtract({
      urls: [JS_SHELL_URL, RICH_URL], fields: ["price"], format: "text", query: "price \"now\"", country: "de",
      max_chars: 5000, clean: true, wait_for: ".price", wait_ms: 500, project: "p1",
    } as never, API_KEY);
    const call = `novada_extract(url="${JS_SHELL_URL}", fields=["price"], format="text", query="price \\"now\\"", country="de", max_chars=5000, clean=true, wait_for=".price", wait_ms=500, project="p1")`;
    expect(entryHead(result, JS_SHELL_URL).instruction).toContain(`Next: call ${call} on this URL alone`);
    expect(result).toContain(`  - [1/2] call ${call} on this URL alone`);
  });

  it("render-tier follow-up keeps render=\"browser\" first, then the caller's parameters", async () => {
    spyBrowser(async () => RICH_HTML);
    try {
      const result = await novadaExtract({ urls: [PIN_RENDER_CHALLENGE_URL, RICH_URL], country: "us", clean: false, format: "markdown" } as never, API_KEY);
      expect(entryHead(result, PIN_RENDER_CHALLENGE_URL).instruction).toContain(
        `Next: call novada_extract(url="${PIN_RENDER_CHALLENGE_URL}", render="browser", country="us", clean=false).`,
      );
    } finally {
      delete process.env.NOVADA_BROWSER_WS;
    }
  });

  it("MIRROR: with none of them given (format at its default) the follow-up text is unchanged", async () => {
    const result = await novadaExtract({ urls: [JS_SHELL_URL, BLOCKED_URL], format: "markdown" } as never, API_KEY);
    expect(entryHead(result, JS_SHELL_URL).instruction).toContain(
      `Next: call novada_extract(url="${JS_SHELL_URL}") on this URL alone (single-URL calls escalate automatically), or pass render="render" explicitly.`,
    );
    expect(entryHead(result, BLOCKED_URL).instruction).toContain(
      `Next: call novada_extract(url="${BLOCKED_URL}") on this URL alone (single-URL calls escalate automatically), or pass render="render" explicitly.`,
    );
  });
});

describe("round 3c L1: the Reddit rewrite does not reopen the archive.org rescue in a batch", () => {
  it("Reddit URL in a render=\"auto\" batch, old.reddit near-empty: 0 archive.org calls, flagged near_empty", async () => {
    const result = await novadaExtract({ urls: [REDDIT_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    expect(staticCallsFor(OLD_REDDIT_URL)).toBeGreaterThan(0);
    expect(archiveCallsFor(OLD_REDDIT_URL)).toBe(0);
    const { header, instruction } = entryHead(result, REDDIT_URL);
    expect(header).toContain("escalation_skipped:true");
    expect(instruction).toContain("status:needs_archive_fallback | the page was near-empty at its starting tier");
  });

  it("N3: every follow-up for the flagged Reddit URL (entry, page Agent Action, Agent Hints) names the caller's www.reddit.com URL", async () => {
    const result = await novadaExtract({ urls: [REDDIT_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    const followUp = `call novada_extract(url="${REDDIT_URL}") on this URL alone to allow the archive.org fallback`;
    const action = result.split("\n## Agent Action\n")[1]?.split("\n")[0] ?? "";
    expect(action).toContain(followUp);
    expect(entryHead(result, REDDIT_URL).instruction).toContain(followUp);
    expect(result).toContain(`  - [1/2] ${followUp}`);
    expect(result).not.toContain(`novada_extract(url="${OLD_REDDIT_URL}"`);
  });

  it("MIRROR: the same Reddit URL alone still tries the archive.org rescue once, not flagged", async () => {
    const result = await novadaExtract({ url: REDDIT_URL, format: "markdown" } as never, API_KEY);
    expect(archiveCallsFor(OLD_REDDIT_URL)).toBe(1);
    expect(result).not.toContain("escalation_skipped");
  });
});

describe("round 3c L3: serverless runtime, browser-start URL — no static probe in a batch", () => {
  it("batch: a browser-start URL on a serverless runtime is fetched once at render (0 static probe)", async () => {
    process.env.NOVADA_RUNTIME_KIND = "serverless";
    recordRouteSuccess(ROUTE_BROWSER_URL, "browser");
    const result = await novadaExtract({ urls: [ROUTE_BROWSER_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    expect(staticCallsFor(ROUTE_BROWSER_URL)).toBe(0);
    expect(renderCallsFor(ROUTE_BROWSER_URL)).toBe(1);
    expect(result).toContain("Rendered Product");
  });

  it("MIRROR: the same URL alone on a serverless runtime still runs the static GitBook probe, then render", async () => {
    process.env.NOVADA_RUNTIME_KIND = "serverless";
    recordRouteSuccess(ROUTE_BROWSER_URL, "browser");
    await novadaExtract({ url: ROUTE_BROWSER_URL, format: "markdown" } as never, API_KEY);
    expect(staticCallsFor(ROUTE_BROWSER_URL)).toBe(1);
    expect(renderCallsFor(ROUTE_BROWSER_URL)).toBe(1);
  });
});

describe("round 3c N1: the markdown header note names the skipped step (full per-URL output saved to disk)", () => {
  /** The full batch document handed to saveOutput (each URL's complete markdown, header lines included). */
  async function savedBatch(params: Record<string, unknown>): Promise<string> {
    const save = vi.spyOn(outputModule, "saveOutput").mockResolvedValue({ filePath: "", summary: "" } as never);
    await novadaExtract(params as never, API_KEY);
    const call = save.mock.calls.find((c) => String((c[0] as { data: unknown }).data).startsWith("## Batch Extract Results (Full)"));
    return call ? String((call[0] as { data: unknown }).data) : "";
  }

  it("near_empty: 'batch mode does not try the archive.org fallback'", async () => {
    delete process.env.NOVADA_BROWSER_WS;
    const full = await savedBatch({ urls: [PIN_RENDER_TINY_URL, RICH_URL], format: "markdown" });
    expect(full).toContain("escalation_skipped: true — the page was near-empty at its starting tier; batch mode does not try the archive.org fallback (see agent_instruction)");
  });

  it("js_heavy: 'batch mode does not switch to render'", async () => {
    const full = await savedBatch({ urls: [JS_SHELL_URL, RICH_URL], format: "markdown" });
    expect(full).toContain("escalation_skipped: true — the static HTML needs JavaScript to show its content (an app shell or a 'checking your browser' interstitial); batch mode does not switch to render (see agent_instruction)");
  });
});

describe("round 3c N2: the batch Agent Hints line names the archive.org skip", () => {
  it("summary line says the batch never switches tiers or tries the archive.org fallback", async () => {
    const result = await novadaExtract({ urls: [JS_SHELL_URL, RICH_URL], format: "markdown" } as never, API_KEY);
    expect(result).toContain("- 1 of 2 URL(s) were not escalated (see escalation_skipped:true on their header line) — batch mode fetches each URL once at its starting tier and never switches tiers or tries the archive.org fallback on its own. Next, per URL:");
  });
});
