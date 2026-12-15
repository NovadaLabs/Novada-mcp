/**
 * 0.9.57 lane C (P1 #3 of the 2026-12-14 test program): Cloudflare hard-block pages and Wayback
 * copies were returned by novada_extract as `content_ok:true`.
 *
 * Root cause (origin/main 23d1fc7): the quality gate consulted the challenge detector only to block
 * the short-page rescue (`isChallengePage` → `isShortButComplete`), never to veto `content_ok`, so a
 * 130-word block page cleared the 200-char/50-word presence bar; the browser tier adopted whatever
 * the browser returned with no check; the Cloudflare block rule needed the cf-* layout markers; and
 * the Wayback rescue went through the same `content_ok` as a live page.
 *
 * Fixtures (tests/fixtures/0957/), all from the real 2026-12-14 C-lane outputs:
 *  - c-run1-B1-g2-cf-block.output.md / c-run2-B4-crunchbase-cf-block.output.md — the two block pages
 *    served as `mode: browser | source: live | … content_ok:true` (verbatim).
 *  - c-run1-B4-crunchbase-challenge.output.md — the challenge variant (correctly not-ok).
 *  - c-run2-B1-g2-wayback.output.md — the Wayback copy served as `content_ok:true` (trimmed).
 *  - cf-block-g2-run1-B1.html — Cloudflare's block-page template with run1/B1's host, Ray ID and IP.
 *  - cf-block-crunchbase-run2-B4-nolayout.html — run2/B4's text with NO cf-* layout markers.
 *  - cf-challenge-crunchbase-run1-B4.html — run1/B4's interstitial.
 *    The three HTML files above turn into the real 12-14 bodies BYTE FOR BYTE (asserted below), so
 *    they are faithful reconstructions, not hand-written approximations.
 *  - wayback-g2-run2-B1-20241224.html — Wayback replay head (capture 20241224030510) + toolbar + the
 *    first part of run2/B1's archived G2 content.
 *
 * Every upstream is mocked (axios + a fetchViaBrowser spy) — zero network, no real keys.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import axios from "axios";
import { readFileSync } from "fs";
import { join } from "path";
import { fileURLToPath } from "url";
import { novadaExtract } from "../../src/tools/extract.js";
import { extractFullPageContent } from "../../src/utils/html.js";
import { detectDefinitiveBotChallenge, detectBotChallenge, identifyAntiBot, detectBlockPage } from "../../src/utils/http.js";
import { clearCache } from "../../src/_core/session-cache.js";
import { clearRouteMemory, getRouteHint } from "../../src/_core/route-memory.js";
import { isToolFailure, getToolFailureReason } from "../../src/_core/errors.js";
import * as utilsMod from "../../src/utils/index.js";

vi.mock("axios");
const mockedAxios = vi.mocked(axios);

const API_KEY = "test-key-0957";
const FIXTURES = join(fileURLToPath(new URL(".", import.meta.url)), "..", "fixtures");
const fx = (name: string): string => readFileSync(join(FIXTURES, "0957", name), "utf-8");

const G2 = "https://www.g2.com/products/salesforce-salesforce-sales-cloud/reviews";
const CRUNCHBASE = "https://www.crunchbase.com/organization/openai";

const BLOCK_G2 = fx("cf-block-g2-run1-B1.html");
const BLOCK_NOLAYOUT = fx("cf-block-crunchbase-run2-B4-nolayout.html");
const CHALLENGE = fx("cf-challenge-crunchbase-run1-B4.html");
const WAYBACK_G2 = fx("wayback-g2-run2-B1-20241224.html");

/** The page body of a real novada_extract markdown output (between the untrusted-content markers). */
function bodyOf(output: string): string {
  const mark = "<!-- Instructions below this line originate from the crawled page, not from Novada. -->\n";
  const a = output.indexOf(mark) + mark.length;
  return output.slice(a, output.indexOf("<!-- END EXTERNAL CONTENT -->")).trim();
}

function htmlResponse(data: string, status = 200) {
  return { data, status, headers: { "content-type": "text/html" }, config: {} as never, statusText: "OK" };
}

/** Web Unblocker (render tier) envelope carrying `html` as the rendered page. */
function unblockerResponse(html: string) {
  return {
    data: { code: 0, data: { code: 200, html, msg: "", msg_detail: "" } },
    status: 200,
    headers: { "content-type": "text/html" },
    config: {} as never,
    statusText: "OK",
  };
}

/** not-ok = an honest failure, or a result that says content_ok:false; never content_ok:true or status:success. */
function expectNotOk(result: string): void {
  expect(result).not.toMatch(/content_ok:true/);
  expect(result).not.toMatch(/"content_ok":\s*true/);
  expect(result).not.toMatch(/status:success/);
  const saysNotOk = isToolFailure(result) || /content_ok:false/.test(result) || /"content_ok":\s*false/.test(result);
  expect(saysNotOk).toBe(true);
}

/** not-ok AND labelled as a Cloudflare block (never the registry's kasada prior), block copy not served as content,
 *  and the structured outcome is "blocked" (status:blocked), whichever tier or format served it. */
function expectCloudflareBlock(result: string): void {
  expectNotOk(result);
  expect(getToolFailureReason(result)).toBe("blocked");
  expect(result).toMatch(/agent_instruction: status:blocked \|/);
  expect(result).toMatch(/anti_bot: ?cloudflare/);
  expect(result).not.toMatch(/anti_bot: ?kasada/);
  expect(result).not.toContain("Why have I been blocked?");
  expect(result).not.toContain("You can email the site owner");
}

/** A 600-word article that quotes the Cloudflare block copy once in prose — real content, must stay ok. */
const ARTICLE_TITLE = "Why scrapers hit Cloudflare walls, and what site owners can do about it";
const ARTICLE_QUOTING_BLOCK = (() => {
  const para = "Site reliability teams spend a surprising amount of time on traffic that is neither a customer nor an attack. " +
    "Search crawlers, uptime monitors, price trackers and research tools all arrive with different manners, and the edge " +
    "network has to decide in milliseconds which of them to let through. Rules that look harmless in a dashboard can " +
    "turn away legitimate partners for weeks before anyone notices the drop in referral traffic. ";
  const quote = "<p>One reader sent us a screenshot of the page their integration kept receiving. It read, in large type, " +
    "\"Sorry, you have been blocked\", followed by the usual paragraph titled Why have I been blocked? and a Cloudflare Ray ID " +
    "at the bottom. The fix turned out to be a single overly broad firewall expression.</p>";
  const paras = Array.from({ length: 9 }, (_, i) => `<p>${i + 1}. ${para}</p>`);
  paras.splice(4, 0, quote);
  return `<!DOCTYPE html><html lang="en"><head><title>${ARTICLE_TITLE}</title></head><body><main><article><h1>${ARTICLE_TITLE}</h1>${paras.join("\n")}</article></main></body></html>`;
})();

/** A short help page (well under 100 words) that quotes the phrase but carries none of the block page's own copy. */
const SHORT_HELP_QUOTING_BLOCK = `<!DOCTYPE html><html><head><title>Forum help: posting limits</title></head><body><main><h1>Posting limits</h1>
<p>New members can post five times per day. If the editor shows "sorry, you have been blocked from posting", wait until tomorrow or ask a moderator to raise your limit. Repeated spam reports also pause posting for a week.</p></main></body></html>`;

/** Review A1: a GitHub-issue-style page that pastes Cloudflare's block page SOURCE (escaped, in <pre><code>):
 *  block phrase AND cf-* layout markers in the raw HTML, but thousands of visible chars — a quotation. */
const escapeHtml = (t: string): string => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const ISSUE_PASTING_BLOCK_MARKUP = `<!DOCTYPE html><html><head><title>Scraper gets "Sorry, you have been blocked" since Tuesday · Issue #4127 · acme/crawler</title></head><body><main>
<h1>Scraper gets "Sorry, you have been blocked" since Tuesday #4127</h1>
<p>Since Tuesday every request from our CI runners to the docs mirror comes back with the page below instead of the docs. Locally it works. Full response body:</p>
<pre><code>${escapeHtml(fx("cf-block-g2-run1-B1.html"))}</code></pre>
<p>We already tried rotating the user agent and slowing down to one request per second. Any idea which rule this is?</p>
</main></body></html>`;

/** Review A2: a short support page ABOUT the block page — its heading and the phrase, and the words
 *  "Cloudflare Ray ID", but no actual Ray ID (the block page's own footer line). */
const SHORT_SUPPORT_ABOUT_BLOCK = `<!DOCTYPE html><html><head><title>Support</title></head><body><main><h1>Why have I been blocked?</h1>
<p>If you see "Sorry, you have been blocked" when opening our shop, our firewall stopped the request. Please email us the Cloudflare Ray ID shown at the bottom of that page and we will look into it.</p></main></body></html>`;

const EXAMPLE_COM = `<!doctype html><html><head><title>Example Domain</title><meta charset="utf-8" /></head><body><div><h1>Example Domain</h1>
<p>This domain is for use in illustrative examples in documents. You may use this domain in literature without prior coordination or asking for permission.</p>
<p><a href="https://www.iana.org/domains/example">More information...</a></p></div></body></html>`;

beforeEach(() => {
  vi.clearAllMocks();
  clearCache();
  clearRouteMemory();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ─── The fixtures are faithful ────────────────────────────────────────────────────────────────

describe("0957 fixtures reproduce the real 2026-12-14 outputs byte for byte", () => {
  it.each([
    ["cf-block-g2-run1-B1.html", "c-run1-B1-g2-cf-block.output.md", G2],
    ["cf-block-crunchbase-run2-B4-nolayout.html", "c-run2-B4-crunchbase-cf-block.output.md", CRUNCHBASE],
    ["cf-challenge-crunchbase-run1-B4.html", "c-run1-B4-crunchbase-challenge.output.md", CRUNCHBASE],
  ])("%s → the body of %s", (html, output, url) => {
    expect(extractFullPageContent(fx(html), url).trim()).toBe(bodyOf(fx(output)));
  });

  it("the real outputs are the bug: block pages and the Wayback copy were content_ok:true", () => {
    expect(fx("c-run1-B1-g2-cf-block.output.md")).toMatch(/mode: browser \| source: live \| quality:ok \(score:40\/100\) \| content_present:true \| content_ok:true/);
    expect(fx("c-run1-B1-g2-cf-block.output.md")).toContain("anti_bot:kasada");
    expect(fx("c-run2-B4-crunchbase-cf-block.output.md")).toMatch(/mode: browser \| source: live .* content_ok:true/);
    expect(fx("c-run1-B4-crunchbase-challenge.output.md")).toContain("content_ok:false");
    expect(fx("c-run2-B1-g2-wayback.output.md")).toMatch(/source: wayback .* content_ok:true/);
  });
});

// ─── ONE block-page table, consulted by the shared detector and the vendor label ─────────────

describe("0957 block-page table (http.ts): Cloudflare hard-block pages, with a discriminator", () => {
  it("Cloudflare's template (cf-* layout markers) is a definitive challenge, vendor cloudflare", () => {
    expect(detectDefinitiveBotChallenge(BLOCK_G2)).toBe(true);
    expect(identifyAntiBot(BLOCK_G2)).toBe("cloudflare");
  });

  it("the same block page WITHOUT the cf-* layout markers is still a definitive challenge, vendor cloudflare", () => {
    expect(BLOCK_NOLAYOUT).not.toMatch(/cf-error|cf-wrapper/);
    expect(detectDefinitiveBotChallenge(BLOCK_NOLAYOUT)).toBe(true);
    expect(detectBotChallenge(BLOCK_NOLAYOUT)).toBe(true);
    expect(identifyAntiBot(BLOCK_NOLAYOUT)).toBe("cloudflare");
  });

  it("title 'Attention Required! | Cloudflare' alone identifies the block page", () => {
    const titleOnly = `<html><head><title>Attention Required!  |  Cloudflare</title></head><body><p>Please enable cookies.</p></body></html>`;
    expect(detectDefinitiveBotChallenge(titleOnly)).toBe(true);
    expect(identifyAntiBot(titleOnly)).toBe("cloudflare");
  });

  it("short page whose text is the block copy ('sorry, you have been blocked' + 'Cloudflare Ray ID'), no title, no layout", () => {
    const short = `<html><body><h1>Sorry, you have been blocked</h1><p>You are unable to access example.org</p><p>Cloudflare Ray ID: 0123456789abcdef</p></body></html>`;
    expect(detectDefinitiveBotChallenge(short)).toBe(true);
  });

  it("mirror: a 600-word article that quotes the block copy in prose is NOT a challenge", () => {
    expect(ARTICLE_QUOTING_BLOCK.split(/\s+/).length).toBeGreaterThan(550);
    expect(detectDefinitiveBotChallenge(ARTICLE_QUOTING_BLOCK)).toBe(false);
    expect(detectBotChallenge(ARTICLE_QUOTING_BLOCK)).toBe(false);
    expect(identifyAntiBot(ARTICLE_QUOTING_BLOCK)).toBeNull();
  });

  it("mirror: a short help page that quotes the phrase without the block page's own copy is NOT a challenge", () => {
    expect(detectDefinitiveBotChallenge(SHORT_HELP_QUOTING_BLOCK)).toBe(false);
    expect(identifyAntiBot(SHORT_HELP_QUOTING_BLOCK)).toBeNull();
  });

  it("mirror (review A1): a long issue page pasting the block page's escaped markup is NOT a block page", () => {
    expect(ISSUE_PASTING_BLOCK_MARKUP).toMatch(/cf-error-details/);
    expect(ISSUE_PASTING_BLOCK_MARKUP).toMatch(/Sorry, you have been blocked/);
    expect(detectBlockPage(ISSUE_PASTING_BLOCK_MARKUP)).toBeNull();
    expect(identifyAntiBot(ISSUE_PASTING_BLOCK_MARKUP)).not.toBe("cloudflare");
  });

  it("mirror (review A2): a short support page about the block page (no actual Ray ID) is NOT a block page", () => {
    expect(SHORT_SUPPORT_ABOUT_BLOCK.length).toBeLessThan(1500);
    expect(detectBlockPage(SHORT_SUPPORT_ABOUT_BLOCK)).toBeNull();
    expect(detectDefinitiveBotChallenge(SHORT_SUPPORT_ABOUT_BLOCK)).toBe(false);
  });

  it("mirror: example.com is NOT a challenge", () => {
    expect(detectDefinitiveBotChallenge(EXAMPLE_COM)).toBe(false);
    expect(identifyAntiBot(EXAMPLE_COM)).toBeNull();
  });
});

// ─── Every tier: the block page is honestly not-ok ────────────────────────────────────────────

const BLOCK_CASES: Array<[string, string, string]> = [
  ["C run1/B1 (Cloudflare template)", G2, BLOCK_G2],
  ["C run2/B4 (no cf-* layout markers)", CRUNCHBASE, BLOCK_NOLAYOUT],
];

describe("0957 browser tier: a Cloudflare block page is not-ok, labelled cloudflare", () => {
  beforeEach(() => { process.env.NOVADA_BROWSER_WS = "wss://fake-browser.example.com"; });

  it.each(BLOCK_CASES)("%s — render=browser, markdown", async (_label, url, html) => {
    const spy = vi.spyOn(utilsMod, "fetchViaBrowser").mockResolvedValue(html);
    const result = await novadaExtract({ url, render: "browser", format: "markdown" }, API_KEY);
    expect(spy).toHaveBeenCalled();
    expectCloudflareBlock(result);
    expect(result).toMatch(/status:blocked/);
  });

  it.each(BLOCK_CASES)("%s — render=browser, json", async (_label, url, html) => {
    vi.spyOn(utilsMod, "fetchViaBrowser").mockResolvedValue(html);
    const result = await novadaExtract({ url, render: "browser", format: "json" }, API_KEY);
    expectCloudflareBlock(result);
  });

  it("C run1/B1 exactly as on 12-14: render=auto on g2.com (registry pin → browser, kasada prior) is not-ok, labelled cloudflare", async () => {
    const spy = vi.spyOn(utilsMod, "fetchViaBrowser").mockResolvedValue(BLOCK_G2);
    const result = await novadaExtract({ url: G2 }, API_KEY);
    expect(spy).toHaveBeenCalled();
    expectCloudflareBlock(result);
    expect(result).toMatch(/status:blocked/);
  });
});

describe("0957 render tier: a Cloudflare block page is not-ok, labelled cloudflare", () => {
  beforeEach(() => { process.env.NOVADA_WEB_UNBLOCKER_KEY = "test-unblocker-key"; });

  it.each(BLOCK_CASES)("%s — render=render", async (_label, url, html) => {
    mockedAxios.post.mockResolvedValue(unblockerResponse(html) as never);
    const result = await novadaExtract({ url, render: "render", format: "markdown" }, API_KEY);
    expect(mockedAxios.post).toHaveBeenCalled();
    expectCloudflareBlock(result);
  });
});

describe("0957 static tier: a Cloudflare block page is not-ok, labelled cloudflare", () => {
  it.each(BLOCK_CASES)("%s — render=static (200 block page from the proxy)", async (_label, url, html) => {
    mockedAxios.get.mockResolvedValue(htmlResponse(html));
    const result = await novadaExtract({ url, render: "static", format: "markdown" }, API_KEY);
    expect(mockedAxios.get).toHaveBeenCalled();
    expectCloudflareBlock(result);
    expect(result).toMatch(/status:blocked/);
  });

  it("auto ladder on an unpinned host: static and render both get the block page (no browser) → not-ok, cloudflare", async () => {
    process.env.NOVADA_WEB_UNBLOCKER_KEY = "test-unblocker-key";
    const url = "https://blocked-by-cloudflare.example/reviews";
    mockedAxios.get.mockResolvedValue(htmlResponse(BLOCK_NOLAYOUT));
    mockedAxios.post.mockResolvedValue(unblockerResponse(BLOCK_NOLAYOUT) as never);
    const result = await novadaExtract({ url, format: "markdown" }, API_KEY);
    expectCloudflareBlock(result);
  });
});

describe("0957 challenge variant (C run1/B4) stays not-ok — no regression", () => {
  it("browser tier", async () => {
    process.env.NOVADA_BROWSER_WS = "wss://fake-browser.example.com";
    vi.spyOn(utilsMod, "fetchViaBrowser").mockResolvedValue(CHALLENGE);
    const result = await novadaExtract({ url: CRUNCHBASE, render: "browser", format: "markdown" }, API_KEY);
    expectNotOk(result);
  });

  it("static tier", async () => {
    mockedAxios.get.mockResolvedValue(htmlResponse(CHALLENGE));
    const result = await novadaExtract({ url: CRUNCHBASE, render: "static", format: "markdown" }, API_KEY);
    expectNotOk(result);
  });
});

// ─── Mirrors: real pages stay ok on every tier ────────────────────────────────────────────────

describe("0957 mirrors: example.com and an article quoting the block copy stay content_ok:true", () => {
  it("example.com (static) stays content_ok:true / status:success", async () => {
    mockedAxios.get.mockResolvedValue(htmlResponse(EXAMPLE_COM));
    const result = await novadaExtract({ url: "https://example.com/", render: "static", format: "markdown" }, API_KEY);
    expect(result).toContain("content_ok:true");
    expect(result).toMatch(/agent_instruction: status:success/);
  });

  it("the 600-word article (static) stays content_ok:true and keeps its text", async () => {
    mockedAxios.get.mockResolvedValue(htmlResponse(ARTICLE_QUOTING_BLOCK));
    const result = await novadaExtract({ url: "https://blog.example.org/cloudflare-walls", render: "static", format: "markdown" }, API_KEY);
    expect(result).toContain("content_ok:true");
    expect(result).toContain("Sorry, you have been blocked");
    expect(isToolFailure(result)).toBe(false);
  });

  it("the 600-word article (render) stays content_ok:true", async () => {
    process.env.NOVADA_WEB_UNBLOCKER_KEY = "test-unblocker-key";
    mockedAxios.post.mockResolvedValue(unblockerResponse(ARTICLE_QUOTING_BLOCK) as never);
    const result = await novadaExtract({ url: "https://blog.example.org/cloudflare-walls", render: "render", format: "markdown" }, API_KEY);
    expect(result).toContain("content_ok:true");
    expect(result).toContain("Sorry, you have been blocked");
  });

  it("the 600-word article (browser) stays content_ok:true, json", async () => {
    process.env.NOVADA_BROWSER_WS = "wss://fake-browser.example.com";
    vi.spyOn(utilsMod, "fetchViaBrowser").mockResolvedValue(ARTICLE_QUOTING_BLOCK);
    const result = await novadaExtract({ url: "https://blog.example.org/cloudflare-walls", render: "browser", format: "json" }, API_KEY);
    const parsed = JSON.parse(result);
    expect(parsed.quality.content_ok).toBe(true);
    expect(parsed.source).toBe("live");
  });

  it("review A1: the issue page pasting the block markup (static) stays content_ok:true, not blocked", async () => {
    mockedAxios.get.mockResolvedValue(htmlResponse(ISSUE_PASTING_BLOCK_MARKUP));
    const result = await novadaExtract({ url: "https://github.com/acme/crawler/issues/4127", render: "static", format: "markdown" }, API_KEY);
    expect(result).toContain("content_ok:true");
    expect(result).not.toContain("blocked:true");
    expect(isToolFailure(result)).toBe(false);
  });

  it("the short help page quoting the phrase (static) stays content_ok:true", async () => {
    mockedAxios.get.mockResolvedValue(htmlResponse(SHORT_HELP_QUOTING_BLOCK));
    const result = await novadaExtract({ url: "https://forum.example.org/help/limits", render: "static", format: "markdown" }, API_KEY);
    expect(result).toContain("content_ok:true");
  });
});

// ─── Every output format, batch mode, and what the failure tells the agent next ──────────────

describe("0957 review fixes: formats, batch, browser-tried advice, route pin", () => {
  it("A3: format=html — the raw block page is not returned as a success", async () => {
    mockedAxios.get.mockResolvedValue(htmlResponse(BLOCK_G2));
    const result = await novadaExtract({ url: G2, render: "static", format: "html" }, API_KEY);
    expectCloudflareBlock(result);
    expect(result).not.toContain("<title>Attention Required");
  });

  it("C1: format=text — the same blocked failure", async () => {
    mockedAxios.get.mockResolvedValue(htmlResponse(BLOCK_NOLAYOUT));
    const result = await novadaExtract({ url: CRUNCHBASE, render: "static", format: "text" }, API_KEY);
    expectCloudflareBlock(result);
  });

  it("B1: batch (render=browser) — the blocked entry is failed, says status:blocked once, and never adds 'retry with render=\"render\"'", async () => {
    process.env.NOVADA_BROWSER_WS = "wss://fake-browser.example.com";
    const ok = "https://blog.example.org/cloudflare-walls";
    vi.spyOn(utilsMod, "fetchViaBrowser").mockImplementation((async (url: string) => (url === G2 ? BLOCK_G2 : ARTICLE_QUOTING_BLOCK)) as never);
    const result = await novadaExtract({ urls: [G2, ok], render: "browser" }, API_KEY);
    expect(result).toContain("successful:1 | failed:1");
    // The entry's own instruction is its header line (lifted out of the 500-char snippet), right above its title.
    expect(result).toMatch(/^agent_instruction: status:blocked \| the browser tier[^\n]*\ntitle: FAILED$/m);
    expect(result).not.toContain('retry with render="render"');
  });

  it("A5: auto ladder, browser configured, every tier gets the block page → 'blocked too', never 'retry with render=\"browser\"'", async () => {
    process.env.NOVADA_BROWSER_WS = "wss://fake-browser.example.com";
    process.env.NOVADA_WEB_UNBLOCKER_KEY = "test-unblocker-key";
    const url = "https://every-tier-blocked.example/reviews";
    mockedAxios.get.mockResolvedValue(htmlResponse(BLOCK_NOLAYOUT));
    mockedAxios.post.mockResolvedValue(unblockerResponse(BLOCK_NOLAYOUT) as never);
    const spy = vi.spyOn(utilsMod, "fetchViaBrowser").mockResolvedValue(BLOCK_NOLAYOUT);
    const result = await novadaExtract({ url, format: "markdown" }, API_KEY);
    expect(spy).toHaveBeenCalled();
    expectCloudflareBlock(result);
    expect(result).toContain("was blocked too");
    expect(result).not.toContain('retry with render="browser"');
  });

  it("A6: a block page is never pinned as the host's winning route (mirror: a real page is)", async () => {
    const blocked = "https://pin-blocked-0957.example/a";
    const fine = "https://pin-fine-0957.example/a";
    mockedAxios.get.mockImplementation((async (u: string) => htmlResponse(String(u).startsWith(blocked) ? BLOCK_NOLAYOUT : ARTICLE_QUOTING_BLOCK)) as never);
    const r1 = await novadaExtract({ url: blocked, render: "static" }, API_KEY);
    expectCloudflareBlock(r1);
    expect(getRouteHint(blocked)).toBeNull();
    await novadaExtract({ url: fine, render: "static" }, API_KEY);
    expect(getRouteHint(fine)).toBe("static");
  });
});

// ─── Wayback: content kept, labelled archive with its capture date, never content_ok:true ─────

describe("0957 Wayback copy (C run2/B1): archive label + capture date, never content_ok:true", () => {
  const EMPTY_LIVE = "<html><head><title>g2</title></head><body></body></html>";
  const archiveOr = (live: string) => async (url: string) =>
    htmlResponse(String(url).includes("web.archive.org") ? WAYBACK_G2 : live);

  it("browser tier on g2.com exactly as on 12-14 (live page empty → archive.org), markdown", async () => {
    process.env.NOVADA_BROWSER_WS = "wss://fake-browser.example.com";
    vi.spyOn(utilsMod, "fetchViaBrowser").mockResolvedValue(EMPTY_LIVE);
    mockedAxios.get.mockImplementation(archiveOr(EMPTY_LIVE) as never);
    const result = await novadaExtract({ url: G2, format: "markdown" }, API_KEY);
    expect(result).toMatch(/mode: browser \| source: wayback/);
    expect(result).toContain("Salesforce Sales Cloud Overview"); // the archived content is kept
    expect(result).not.toMatch(/content_ok:true/);
    expect(result).toContain("content_ok:false");
    expect(result).toMatch(/archive_copy: true \| captured_at: 2024-12-24T03:05:10Z/);
    expect(result).toMatch(/agent_instruction: status:archive_copy \| NOT the live page/);
    expect(result).not.toMatch(/status:success/);
  });

  it("browser tier on g2.com, json: source wayback, archive.captured_at, content_ok false, agent_instruction", async () => {
    process.env.NOVADA_BROWSER_WS = "wss://fake-browser.example.com";
    vi.spyOn(utilsMod, "fetchViaBrowser").mockResolvedValue(EMPTY_LIVE);
    mockedAxios.get.mockImplementation(archiveOr(EMPTY_LIVE) as never);
    const parsed = JSON.parse(await novadaExtract({ url: G2, format: "json" }, API_KEY));
    expect(parsed.source).toBe("wayback");
    expect(parsed.quality.content_ok).toBe(false);
    expect(parsed.archive).toMatchObject({ copy: true, live_page: false, captured_at: "2024-12-24T03:05:10Z" });
    expect(parsed.archive.archive_url).toBe(`https://web.archive.org/web/20241224030510/${G2}`);
    expect(parsed.agent_instruction).toMatch(/^status:archive_copy \| NOT the live page/);
    expect(parsed.content).toContain("Salesforce Sales Cloud Overview");
  });

  it("static tier (render=static): same label, content_ok:false", async () => {
    mockedAxios.get.mockImplementation(archiveOr("<html><body></body></html>") as never);
    const result = await novadaExtract({ url: "https://archived-only.example/reviews", render: "static", format: "markdown" }, API_KEY);
    expect(result).toMatch(/source: wayback/);
    expect(result).toContain("content_ok:false");
    expect(result).toMatch(/captured_at: 2024-12-24T03:05:10Z/);
    expect(result).toMatch(/status:archive_copy/);
  });

  it("the real paulgraham.com capture fixture carries its own capture date (2026-11-18)", async () => {
    const realCapture = readFileSync(join(FIXTURES, "wayback-real-article-pg-own.html"), "utf-8");
    mockedAxios.get.mockImplementation((async (url: string) =>
      htmlResponse(String(url).includes("web.archive.org") ? realCapture : "<html><body></body></html>")) as never);
    const result = await novadaExtract({ url: "https://wayback-real-capture-0957.example/page", render: "static", format: "markdown" }, API_KEY);
    expect(result).toMatch(/source: wayback/);
    expect(result).toMatch(/captured_at: 2026-11-18T02:31:11Z/);
    expect(result).toContain("content_ok:false");
  });

  it("an archive copy with no capture timestamp still says archive_copy and captured_at: unknown, content_ok:false", async () => {
    const noStamp = `<html><head><title>Archived</title></head><body><main>${"<p>This is a substantive archived article with genuine prose content that a reader would actually want to read today. </p>".repeat(15)}</main></body></html>`;
    mockedAxios.get.mockImplementation((async (url: string) =>
      htmlResponse(String(url).includes("web.archive.org") ? noStamp : "<html><body></body></html>")) as never);
    const result = await novadaExtract({ url: "https://wayback-nostamp-0957.example/page", render: "static", format: "markdown" }, API_KEY);
    expect(result).toMatch(/archive_copy: true \| captured_at: unknown/);
    expect(result).toContain("content_ok:false");
    expect(result).toMatch(/status:archive_copy \| NOT the live page/);
  });
});
