/**
 * 0.9.58 lane G (0.9.57 post-deploy check P4, RED): Google's own interstitial pages were returned
 * by novada_extract as page content. On EC2 a search `redirect_url` read (www.google.com/url?…)
 * came back `mode: static | title: Google | content_ok:true` carrying Google's bot-check page
 * ("Anfrage wird verifiziert / Du kannst in wenigen Sekunden fortfahren …"), after the render retry
 * had failed.
 *
 * Root cause (bf5d4cd): the ONE block-page table (utils/http.ts BLOCK_PAGE_SIGNATURES) had only
 * Cloudflare's row, and its detector never saw WHICH URL a page came from — so nothing recognised
 * Google's bot-check, /sorry/ "unusual traffic" or consent pages, and the 107-char bot-check page
 * passed the quality gate's short-but-complete rescue as content_ok:true.
 *
 * Fix: the table is host-aware. A row may carry a host predicate; such a row fires only when the
 * requested or the final URL passes it — never without a URL — AND the page has the row's shape
 * (its exact title, or a row phrase in the visible text of a SHORT page). Three Google rows (bot
 * check, /sorry/, consent). Every consumer of the table is handed the URL it has in scope.
 *
 * Fixtures (tests/fixtures/0958/):
 *  - p04-extract-redirect.output.json — the P4 production output (EC2, 2026-12-15 14:37 UTC),
 *    verbatim except the opaque Google token (SYNTHETIC0958TOKEN).
 *  - google-botcheck-p04-reconstructed.html — HTML that turns into the P4 body BYTE FOR BYTE
 *    (asserted below). Google served no bot check to the VM on 2026-12-15 (the P4 token answered a
 *    clean 302 to python.org on /url and /goto), so this is built around the P4 text and the
 *    minimal sample in tests/utils/google_redirect.test.ts — a reconstruction, not a capture.
 *  - google-sorry-www-2026-12-15.html — a REAL capture of https://www.google.com/sorry/index (VM,
 *    2026-12-15, HTTP 429), client IP replaced with 192.0.2.1.
 *  - google-consent-de-synthetic.html — Google served no consent page to the VM (consent.google.com/
 *    → 404, /ml → 303 back to www.google.com), so this is Google's German consent wording rebuilt by
 *    hand: NOT a capture. It is long (> 1500 visible chars), so its exact title decides.
 *
 * Every upstream is mocked (axios + utils-namespace spies) — zero network, no real keys.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import axios from "axios";
import { readFileSync } from "fs";
import { join } from "path";
import { fileURLToPath } from "url";
import { novadaExtract } from "../../src/tools/extract.js";
import { extractFullPageContent } from "../../src/utils/html.js";
import * as httpMod from "../../src/utils/http.js";
import { detectBlockPage, detectDefinitiveBotChallenge, detectBotChallenge, detectJsHeavyContent, identifyAntiBot } from "../../src/utils/http.js";
import { routeFetch } from "../../src/utils/router.js";
import { clearCache } from "../../src/_core/session-cache.js";
import { clearRouteMemory, getRouteHint } from "../../src/_core/route-memory.js";
import { isToolFailure, getToolFailureReason } from "../../src/_core/errors.js";
import { WEB_UNBLOCKER_BASE } from "../../src/config.js";
import * as utilsMod from "../../src/utils/index.js";

vi.mock("axios");
const mockedAxios = vi.mocked(axios);

const API_KEY = "test-key-0958-lane-g"; // gitleaks:allow — synthetic test fixture, not a real key
const FIXTURES = join(fileURLToPath(new URL(".", import.meta.url)), "..", "fixtures");
const fx = (dir: string, name: string): string => readFileSync(join(FIXTURES, dir, name), "utf-8");

const P4_OUTPUT = JSON.parse(fx("0958", "p04-extract-redirect.output.json")) as {
  url: string; title: string; mode: string; content: string;
  quality: { content_ok: boolean; score: number }; escalation_attempted: boolean; escalation_failed: boolean;
};
const P4_HTML = fx("0958", "google-botcheck-p04-reconstructed.html");
const SORRY_HTML = fx("0958", "google-sorry-www-2026-12-15.html");
const CONSENT_HTML = fx("0958", "google-consent-de-synthetic.html");
const CF_BLOCK_G2 = fx("0957", "cf-block-g2-run1-B1.html");

/** The P4 request: a search result's redirect_url, rebuilt on www.google.com (0.9.57 review L1). */
const WRAPPER = P4_OUTPUT.url;
const GOTO = "https://www.google.com/goto?url=SYNTHETIC0958TOKEN"; // gitleaks:allow — synthetic placeholder for the opaque Google redirect token
const SORRY_URL = "https://www.google.com/sorry/index?continue=https://www.google.com/search%3Fq%3Dpython&q=SYNTHETIC0958";
const CONSENT_URL = "https://consent.google.com/ml?continue=https://www.google.com/&gl=DE&hl=de";

/** The minimal "Anfrage wird verifiziert" sample of tests/utils/google_redirect.test.ts (c3), hop token synthetic. */
const MINIMAL_BOT_CHECK = `<title>Google</title><script>var c='/goto?url\\x3dSYNTHETIC0958HOP\\x26ved\\x3d1';</script>Anfrage wird verifiziert`;
/** The 0.9.57 lane-Y one-line bot check (tests/tools/google-redirect-consumers-0957.test.ts). */
const ONE_LINE_SORRY = "<html><head><title></title></head><body><div>Our systems have detected unusual traffic from your computer network.</div></body></html>";
/** A short English consent page (the phrase path: short page, row phrase, consent host). */
const CONSENT_EN_SHORT = `<!doctype html><html lang="en"><head><title>Google</title></head><body><div><h1>Before you continue to Google</h1><p>We use cookies and data to deliver and maintain Google services.</p><form action="https://consent.google.com/save" method="POST"><button>Reject all</button><button>Accept all</button></form></div></body></html>`;
/** The long consent page with Google's English title (the title path). */
const CONSENT_EN_TITLE = CONSENT_HTML.replace("<title>Bevor Sie zu Google weitergehen</title>", "<title>Before you continue to Google</title>");

/** The page text of each row: none of it may appear in a block failure. */
const PAGE_TEXT = ["Du kannst in wenigen Sekunden", "Our systems have detected unusual traffic", "Wir verwenden Cookies", "We use cookies and data"];

/** The page body of a real novada_extract output (between the untrusted-content markers). */
function bodyOf(content: string): string {
  const mark = "<!-- Instructions below this line originate from the crawled page, not from Novada. -->\n";
  const a = content.indexOf(mark) + mark.length;
  return content.slice(a, content.indexOf("<!-- END EXTERNAL CONTENT -->")).trim();
}

function htmlResponse(data: string, finalUrl?: string) {
  return {
    data, status: 200, headers: { "content-type": "text/html" }, config: {} as never, statusText: "OK",
    ...(finalUrl ? { request: { res: { responseUrl: finalUrl } } } : {}),
  };
}

/** Web Unblocker (render tier) envelope carrying `html` as the rendered page. */
function unblockerResponse(html: string) {
  return {
    data: { code: 0, data: { code: 200, html, msg: "", msg_detail: "" } },
    status: 200, headers: { "content-type": "text/html" }, config: {} as never, statusText: "OK",
  };
}

/** content_ok:false | blocked:true | anti_bot: google, status:blocked, the Google instruction, none of the page. */
function expectGoogleBlock(result: string): void {
  expect(result).not.toMatch(/content_ok:true/);
  expect(result).not.toMatch(/"content_ok":\s*true/);
  expect(result).not.toMatch(/status:success/);
  expect(isToolFailure(result)).toBe(true);
  expect(getToolFailureReason(result)).toBe("blocked");
  expect(result).toMatch(/content_ok:false \| blocked:true \| anti_bot: google/);
  expect(result).toMatch(/agent_instruction: status:blocked \| Google served a verification or consent page instead of the destination/);
  expect(result).toContain("use the search result's snippet or another source");
  expect(result).toContain("do not retry the same redirect in a loop");
  for (const text of PAGE_TEXT) expect(result).not.toContain(text);
}

/** Not a Google block (any outcome but that one). */
function expectNotGoogleBlock(result: string): void {
  expect(result).not.toMatch(/anti_bot: ?google/);
  expect(result).not.toContain("blocked:true");
  expect(getToolFailureReason(result)).not.toBe("blocked");
}

const ARTICLE_URL = "https://blog.example.org/why-google-asks-are-you-a-robot";
/** A SHORT non-Google page quoting both Google phrases in prose — real content, must stay ok. */
const SHORT_ARTICLE_QUOTING = `<!doctype html><html><head><title>Why Google sometimes asks if you are a robot</title></head><body><main><h1>Why Google sometimes asks if you are a robot</h1>
<p>If your scripts see a page that says "Our systems have detected unusual traffic from your computer network", Google has rate-limited your address. German users see "Anfrage wird verifiziert" on a similar check. Slow down, add a pause between requests and the page goes away within the hour.</p></main></body></html>`;
/** A short NON-Google page titled exactly "Google" that even carries a row phrase. */
const SHORT_NON_GOOGLE_TITLED_GOOGLE = `<html><head><title>Google</title></head><body><p>Anfrage wird verifiziert — this is our intranet search page, named after the company that sold us the appliance.</p></body></html>`;
/** The www.google.com home page: title "Google", short, no row phrase. */
const GOOGLE_HOME = `<!doctype html><html lang="de"><head><meta charset="utf-8"><title>Google</title></head><body><div><a href="/intl/de/about/products">Gmail</a> <a href="/imghp">Bilder</a> <a href="https://accounts.google.com/ServiceLogin">Anmelden</a></div><div><form action="/search"><input name="q" title="Suche"><input type="submit" value="Google Suche"><input type="submit" value="Auf gut Glück!"></form></div><div>Google angeboten auf: English. Suchen Sie im Web, in Bildern, Videos und Nachrichten.</div><div><a href="/intl/de/ads/">Werbeprogramme</a> <a href="/intl/de/about.html">Über Google</a> <a href="/intl/de/policies/privacy/">Datenschutzerklärung</a> <a href="/intl/de/policies/terms/">Nutzungsbedingungen</a> <a href="/preferences">Einstellungen</a></div></body></html>`;
/** A google.com/search results page for a query that IS a row phrase (long: ten results). */
const GOOGLE_SERP = `<!doctype html><html><head><title>anfrage wird verifiziert google - Google Suche</title></head><body><div id="search">${Array.from({ length: 10 }, (_, i) =>
  `<div class="g"><a href="https://forum${i}.example.org/t/${i}"><h3>Anfrage wird verifiziert – Thread ${i + 1}</h3></a><div>Seit gestern zeigt Google beim Klick auf Suchergebnisse "Anfrage wird verifiziert" an. Ein Nutzer berichtet, dass die Seite nach einigen Sekunden weiterleitet, ein anderer sieht sie bei jeder Anfrage, und ein dritter vermutet eine neue Bot-Erkennung.</div></div>`).join("\n")}</div></body></html>`;
/** support.google.com: Google's own help article quoting the /sorry/ sentence (short) — a content page, not a front-end host. */
const SUPPORT_ARTICLE = `<!doctype html><html><head><title>Unusual traffic from your computer network - Google Search Help</title></head><body><main><h1>Unusual traffic from your computer network</h1><p>If you see a page that says "Our systems have detected unusual traffic from your computer network", Google has detected that requests from your network may be automated. The block expires shortly after those requests stop.</p></main></body></html>`;
/** policies.google.com: an article naming the consent screen (short). */
const POLICIES_ARTICLE = `<!doctype html><html><head><title>How Google uses cookies – Privacy &amp; Terms – Google</title></head><body><main><h1>How Google uses cookies</h1><p>When you first visit Google Search in the European Economic Area you see a page titled "Before you continue to Google", where you can accept or reject cookies. You can change that choice later at g.co/privacytools.</p></main></body></html>`;
const ARTICLE_OK = `<html><head><title>Python 3.13.7 release notes</title></head><body><article>${"<p>Python 3.13.7 is the seventh maintenance release of Python 3.13, with about 200 bug fixes, build improvements and documentation changes since 3.13.6.</p>".repeat(10)}</article></body></html>`;

beforeEach(() => {
  vi.clearAllMocks();
  clearCache();
  clearRouteMemory();
});
afterEach(() => {
  vi.restoreAllMocks();
});

// ─── Fixtures are the production shape ─────────────────────────────────────────────────────────

describe("0958 fixtures match production", () => {
  it("the P4 output is the bug: Google's bot check as mode static, title Google, content_ok:true after a failed render retry", () => {
    expect(P4_OUTPUT.title).toBe("Google");
    expect(P4_OUTPUT.mode).toBe("static");
    expect(P4_OUTPUT.quality.content_ok).toBe(true);
    expect(P4_OUTPUT.escalation_attempted).toBe(true);
    expect(P4_OUTPUT.escalation_failed).toBe(true);
    expect(new URL(WRAPPER).hostname).toBe("www.google.com");
  });

  it("the reconstructed bot-check HTML turns into the P4 production body byte for byte", () => {
    expect(extractFullPageContent(P4_HTML, WRAPPER).trim()).toBe(bodyOf(P4_OUTPUT.content));
    expect(bodyOf(P4_OUTPUT.content).length).toBe(107); // P4 total_chars
  });

  it("like the production page, it is neither a JS shell nor a challenge to the URL-blind heuristics (the static route P4 took)", () => {
    expect(detectJsHeavyContent(P4_HTML)).toBe(false);
    expect(detectBotChallenge(P4_HTML)).toBe(false);
  });

  it("the /sorry/ capture is Google's real page (no client IP left in it)", () => {
    expect(SORRY_HTML).toContain("Our systems have detected unusual traffic from your computer network.");
    expect(SORRY_HTML).toContain("IP address: 192.0.2.1<br>");
    expect(SORRY_HTML).not.toMatch(/IP address: (?!192\.0\.2\.1)\d/);
  });
});

// ─── The ONE table, host-aware ─────────────────────────────────────────────────────────────────

const POSITIVES: Array<[string, string, httpMod.BlockPageContext]> = [
  ["P4 bot check on the /url wrapper", P4_HTML, { url: WRAPPER }],
  ["P4 bot check on /goto", P4_HTML, { url: GOTO }],
  ["the google_redirect.test.ts minimal sample on /goto", MINIMAL_BOT_CHECK, { url: GOTO }],
  ["/sorry/ capture on www.google.com/sorry", SORRY_HTML, { url: SORRY_URL }],
  ["/sorry/ capture reached through the /url wrapper", SORRY_HTML, { url: WRAPPER }],
  ["/sorry/ capture: requested elsewhere, FINAL url on Google", SORRY_HTML, { url: "https://go.example.org/r/abc", finalUrl: SORRY_URL }],
  ["the 0.9.57 one-line bot check on the wrapper", ONE_LINE_SORRY, { url: WRAPPER }],
  ["consent wall (de, title) on consent.google.com", CONSENT_HTML, { url: CONSENT_URL }],
  ["consent wall (de, title) reached through the /url wrapper", CONSENT_HTML, { url: WRAPPER }],
  ["consent wall (en, title) on consent.google.de", CONSENT_EN_TITLE, { url: "https://consent.google.de/ml?continue=x" }],
  ["consent wall (en, short page, phrase) on consent.google.co.uk", CONSENT_EN_SHORT, { url: "https://consent.google.co.uk/ml?continue=x" }],
  ["consent wall: requested www.google.com, FINAL url consent.google.com", CONSENT_HTML, { url: "https://www.google.com/search?q=x", finalUrl: CONSENT_URL }],
];

describe("0958 block-page table: Google rows fire on a Google host AND the page shape", () => {
  it.each(POSITIVES)("%s → vendor google, a definitive challenge, anti_bot google", (_label, html, ctx) => {
    expect(detectBlockPage(html, ctx)).toMatchObject({ vendor: "google" });
    expect(detectDefinitiveBotChallenge(html, ctx)).toBe(true);
    expect(detectBotChallenge(html, ctx)).toBe(true);
    expect(identifyAntiBot(html, ctx)).toBe("google");
  });

  it("table: three Google rows, each host-predicated; the Cloudflare row has none and every host-less row keeps a corroborator", () => {
    const rows = httpMod.__blockPageSignatures;
    const google = rows.filter((r) => r.vendor === "google");
    expect(google).toHaveLength(3);
    for (const r of google) expect(typeof r.hosts).toBe("function");
    expect(rows[0].vendor).toBe("cloudflare");
    expect(rows[0].hosts).toBeUndefined();
    for (const r of rows.filter((x) => x.hosts === undefined)) expect(r.corroborators.length).toBeGreaterThan(0);
  });
});

/** Mirrors: each must NOT be a Google block page (pendulum rule — the other side of every positive). */
const MIRRORS: Array<[string, string, httpMod.BlockPageContext | undefined]> = [
  ["P4 bot check with NO url (a host-predicated row never fires without one)", P4_HTML, undefined],
  ["/sorry/ capture with NO url", SORRY_HTML, undefined],
  ["consent wall with NO url", CONSENT_HTML, undefined],
  ["P4 bot check on a non-Google host", P4_HTML, { url: "https://intranet.example.com/" }],
  ["consent wall (exact title) on a non-Google host", CONSENT_HTML, { url: "https://blog.example.org/consent" }],
  ["www.google.com home page (title Google, short, no phrase)", GOOGLE_HOME, { url: "https://www.google.com/" }],
  ["google.com/search results page quoting the bot-check phrase (long)", GOOGLE_SERP, { url: "https://www.google.com/search?q=anfrage+wird+verifiziert+google" }],
  ["support.google.com article quoting the /sorry/ sentence (short)", SUPPORT_ARTICLE, { url: "https://support.google.com/websearch/answer/86640" }],
  ["policies.google.com article naming the consent page (short)", POLICIES_ARTICLE, { url: "https://policies.google.com/technologies/cookies" }],
  ["a short non-Google article quoting 'unusual traffic' and 'Anfrage wird verifiziert'", SHORT_ARTICLE_QUOTING, { url: ARTICLE_URL }],
  ["a short non-Google page titled 'Google'", SHORT_NON_GOOGLE_TITLED_GOOGLE, { url: "https://intranet.example.com/" }],
  ["the /url wrapper landing on a real article", ARTICLE_OK, { url: WRAPPER, finalUrl: "https://www.python.org/downloads/release/python-3137/" }],
  ["lookalike host google.com.evil.example", P4_HTML, { url: "https://www.google.com.evil.example/url?url=x" }],
  ["lookalike host notgoogle.com", SORRY_HTML, { url: "https://notgoogle.com/sorry/index" }],
  ["lookalike consent host consent.google.com.evil.example", CONSENT_HTML, { url: "https://consent.google.com.evil.example/ml" }],
  ["lookalike consent host consent.notgoogle.com", CONSENT_HTML, { url: "https://consent.notgoogle.com/ml" }],
  ["a non-front-end Google host (developers.google.com) serving the bot-check text", P4_HTML, { url: "https://developers.google.com/x" }],
];

describe("0958 mirrors: no Google block without a Google host AND the interstitial shape", () => {
  it.each(MIRRORS)("%s → not a Google block page", (_label, html, ctx) => {
    expect(detectBlockPage(html, ctx)).toBeNull();
    expect(identifyAntiBot(html, ctx)).not.toBe("google");
    expect(detectDefinitiveBotChallenge(html, ctx)).toBe(false);
  });

  it("the Cloudflare row is unchanged: the same verdict with no url, a Google url or any url", () => {
    const none = detectBlockPage(CF_BLOCK_G2);
    expect(none).toMatchObject({ vendor: "cloudflare" });
    expect(detectBlockPage(CF_BLOCK_G2, { url: WRAPPER })).toEqual(none);
    expect(detectBlockPage(CF_BLOCK_G2, { url: "https://www.g2.com/products/x", finalUrl: "https://www.g2.com/y" })).toEqual(none);
  });

  it.each([
    ["not a URL", { url: "not a url" }],
    ["empty", { url: "" }],
    ["unparseable IPv6", { url: "http://[::1" }],
    ["javascript: final url", { url: "x", finalUrl: "javascript:alert(1)//www.google.com/" }],
    ["over-long wrapper", { url: `https://www.example.org/url?url=${"A".repeat(200_000)}` }],
  ])("error path: a hostile or malformed url context (%s) never throws and matches no Google row", (_label, ctx) => {
    let verdict: unknown = "unset";
    expect(() => { verdict = detectBlockPage(P4_HTML, ctx as httpMod.BlockPageContext); }).not.toThrow();
    expect(verdict).toBeNull();
  });
});

// ─── Every tier × every format ─────────────────────────────────────────────────────────────────

const ROWS: Array<[string, string]> = [
  ["P4 bot check", P4_HTML],
  ["/sorry/ unusual traffic", SORRY_HTML],
  ["consent wall", CONSENT_HTML],
];
const FORMATS = ["markdown", "json", "html", "text"] as const;
const MATRIX = ROWS.flatMap(([label, html]) => FORMATS.map((format) => [label, format, html] as const));

describe("0958 static tier: a redirect read landing on a Google interstitial is blocked, every format", () => {
  it.each(MATRIX)("%s — render=static, format=%s", async (_label, format, html) => {
    mockedAxios.get.mockResolvedValue(htmlResponse(html) as never);
    const result = await novadaExtract({ url: WRAPPER, render: "static", format }, API_KEY);
    expect(mockedAxios.get).toHaveBeenCalled();
    expectGoogleBlock(result);
  });
});

describe("0958 render tier: blocked, every format", () => {
  beforeEach(() => { process.env.NOVADA_WEB_UNBLOCKER_KEY = "test-unblocker-key"; }); // gitleaks:allow — synthetic test fixture, not a real key

  it.each(MATRIX)("%s — render=render, format=%s", async (_label, format, html) => {
    mockedAxios.post.mockResolvedValue(unblockerResponse(html) as never);
    const result = await novadaExtract({ url: WRAPPER, render: "render", format }, API_KEY);
    expect(mockedAxios.post).toHaveBeenCalled();
    expectGoogleBlock(result);
  });
});

describe("0958 browser tier: blocked, every format", () => {
  beforeEach(() => { process.env.NOVADA_BROWSER_WS = "wss://fake-browser.example.com"; });

  it.each(MATRIX)("%s — render=browser, format=%s", async (_label, format, html) => {
    const spy = vi.spyOn(utilsMod, "fetchViaBrowser").mockResolvedValue(html);
    const result = await novadaExtract({ url: WRAPPER, render: "browser", format }, API_KEY);
    expect(spy).toHaveBeenCalled();
    expectGoogleBlock(result);
  });
});

describe("0958 the consent page on its own host (consent.google.*) and a disclosed final URL", () => {
  it("static", async () => {
    mockedAxios.get.mockResolvedValue(htmlResponse(CONSENT_HTML) as never);
    expectGoogleBlock(await novadaExtract({ url: CONSENT_URL, render: "static", format: "markdown" }, API_KEY));
  });

  it("render", async () => {
    process.env.NOVADA_WEB_UNBLOCKER_KEY = "test-unblocker-key"; // gitleaks:allow — synthetic test fixture, not a real key
    mockedAxios.post.mockResolvedValue(unblockerResponse(CONSENT_HTML) as never);
    expectGoogleBlock(await novadaExtract({ url: CONSENT_URL, render: "render", format: "json" }, API_KEY));
  });

  it("browser", async () => {
    process.env.NOVADA_BROWSER_WS = "wss://fake-browser.example.com";
    vi.spyOn(utilsMod, "fetchViaBrowser").mockResolvedValue(CONSENT_HTML);
    expectGoogleBlock(await novadaExtract({ url: CONSENT_URL, render: "browser", format: "text" }, API_KEY));
  });

  it("a non-Google URL whose static fetch discloses a redirect to www.google.com/sorry → blocked (final URL)", async () => {
    mockedAxios.get.mockResolvedValue(htmlResponse(SORRY_HTML, SORRY_URL) as never);
    expectGoogleBlock(await novadaExtract({ url: "https://go.example.org/r/abc", render: "static", format: "markdown" }, API_KEY));
  });
});

// ─── Batch ─────────────────────────────────────────────────────────────────────────────────────

describe("0958 batch: each Google interstitial entry is blocked; batch keeps its no-escalation rule", () => {
  it("3 redirect reads (bot check, /sorry/, consent) + 1 real page → 1 ok, 3 status:blocked, no render, no skipped-escalation follow-up", async () => {
    const urls = [WRAPPER, `${WRAPPER}B`, `${WRAPPER}C`, ARTICLE_URL];
    const bodies: Record<string, string> = { [urls[0]]: P4_HTML, [urls[1]]: SORRY_HTML, [urls[2]]: CONSENT_HTML, [urls[3]]: ARTICLE_OK };
    process.env.NOVADA_WEB_UNBLOCKER_KEY = "test-unblocker-key"; // gitleaks:allow — synthetic test fixture, not a real key
    mockedAxios.get.mockImplementation((async (u: string) => htmlResponse(bodies[String(u)] ?? "<html><body></body></html>")) as never);
    const browser = vi.spyOn(utilsMod, "fetchViaBrowser");
    const result = await novadaExtract({ urls }, API_KEY);
    expect(result).toContain("successful:1 | failed:3");
    const blocked = result.match(/^agent_instruction: status:blocked \| Google served a verification or consent page instead of the destination[^\n]*\ntitle: FAILED$/gm) ?? [];
    expect(blocked).toHaveLength(3);
    expect((result.match(/anti_bot: google/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect(result).not.toContain("escalation_skipped:true");
    expect(result).not.toContain('render="render"');
    expect(mockedAxios.post).not.toHaveBeenCalled(); // no render tier in batch
    expect(browser).not.toHaveBeenCalled();
    for (const text of PAGE_TEXT) expect(result).not.toContain(text);
  });
});

// ─── EC2-mode redirect read: tier sequence, route memory, cache ───────────────────────────────

describe("0958 EC2-mode redirect read (hosted runtime, Web Unblocker key, no browser)", () => {
  const ENV_KEYS = ["VERCEL", "VERCEL_ENV", "AWS_LAMBDA_FUNCTION_NAME", "NOVADA_RUNTIME_KIND", "NOVADA_BROWSER_WS", "NOVADA_WEB_UNBLOCKER_KEY"];
  const saved: Record<string, string | undefined> = {};
  let calls: string[];
  let legs: { direct: () => Promise<unknown>; proxy: () => Promise<unknown>; render: () => Promise<unknown> };
  const spies: MockInstance[] = [];
  const realRender = utilsMod.fetchWithRender;
  const ok200 = (html: string) => async () => htmlResponse(html);

  beforeEach(() => {
    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.NOVADA_RUNTIME_KIND = "hosted";
    process.env.NOVADA_WEB_UNBLOCKER_KEY = "test-unblocker-key"; // gitleaks:allow — synthetic test fixture, not a real key
    calls = [];
    legs = { direct: ok200(P4_HTML), proxy: ok200(P4_HTML), render: async () => unblockerResponse(P4_HTML) };
    spies.push(
      vi.spyOn(utilsMod, "fetchWithRetry").mockImplementation((async (url: string) => { calls.push(`direct ${url}`); return legs.direct(); }) as never),
      vi.spyOn(utilsMod, "fetchViaProxy").mockImplementation((async (url: string) => { calls.push(`proxy ${url}`); return legs.proxy(); }) as never),
      vi.spyOn(utilsMod, "fetchWithRender").mockImplementation((async (url: string, ...rest: unknown[]) => { calls.push(`render ${url}`); return (realRender as (...a: unknown[]) => unknown)(url, ...rest); }) as never),
      vi.spyOn(utilsMod, "fetchViaBrowser").mockImplementation((async (url: string) => { calls.push(`browser ${url}`); throw new Error("Browser API not available."); }) as never),
    );
    mockedAxios.get.mockImplementation((async (url: string) => { calls.push(`get ${url}`); throw Object.assign(new Error("Request failed with status code 404"), { isAxiosError: true, response: { status: 404 } }); }) as never);
    mockedAxios.post.mockImplementation((async (url: string) => {
      if (!String(url).startsWith(WEB_UNBLOCKER_BASE)) throw new Error(`unexpected axios.post(${url})`);
      return legs.render();
    }) as never);
  });
  afterEach(() => {
    while (spies.length) spies.pop()!.mockRestore();
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  /** The tier sequence for `url` itself (wayback / probe fetches of other URLs dropped). */
  const tiersFor = (url: string) => calls.filter((c) => c.slice(c.indexOf(" ") + 1) === url).map((c) => c.slice(0, c.indexOf(" ")));
  const paid = (tiers: string[]) => tiers.filter((t) => t === "render" || t === "browser");

  /**
   * The P4 tier sequence. 0.9.57 (bf5d4cd): static race (direct + proxy) → static "won" with the
   * bot check → the quality gate's render retry (1 render call) → content_ok:true.
   * 0.9.58: the static race (the direct leg now rejects the bot check, the proxy leg serves it) →
   * the static tier's block-class escalation (1 render call) → status:blocked. Same tiers, same
   * single paid call; no browser on EC2.
   */
  const P4_TIERS = ["direct", "proxy", "render"];

  it("render serves the bot check too → status:blocked; tier sequence = 0.9.57's (direct, proxy, then ONE render)", async () => {
    const out = await novadaExtract({ url: WRAPPER, format: "json" } as never, API_KEY);
    const tiers = tiersFor(WRAPPER);
    expect([...tiers].sort()).toEqual([...P4_TIERS].sort());
    expect(new Set(tiers.slice(0, 2))).toEqual(new Set(["direct", "proxy"]));
    expect(paid(tiers)).toEqual(["render"]);
    expectGoogleBlock(out);
  });

  it("render fails outright (Web Unblocker error) → status:blocked; still exactly one render call", async () => {
    legs.render = async () => { throw Object.assign(new Error("Request failed with status code 503"), { isAxiosError: true, response: { status: 503 } }); };
    const out = await novadaExtract({ url: WRAPPER, format: "markdown" } as never, API_KEY);
    expect(paid(tiersFor(WRAPPER))).toEqual(["render"]);
    expectGoogleBlock(out);
  });

  it("the real /sorry/ status: both static legs get HTTP 429 → render serves the /sorry/ page → status:blocked, one render call", async () => {
    const tooMany = async () => { throw Object.assign(new Error("Request failed with status code 429"), { isAxiosError: true, response: { status: 429, data: SORRY_HTML } }); };
    legs = { direct: tooMany, proxy: tooMany, render: async () => unblockerResponse(SORRY_HTML) };
    const out = await novadaExtract({ url: WRAPPER, format: "markdown" } as never, API_KEY);
    expect(paid(tiersFor(WRAPPER))).toEqual(["render"]);
    expectGoogleBlock(out);
  });

  it("mirror: render gets past the bot check to the destination → that page, content_ok:true (the escalation still pays off)", async () => {
    legs.render = async () => unblockerResponse(ARTICLE_OK);
    const out = await novadaExtract({ url: WRAPPER, format: "markdown" } as never, API_KEY);
    expect(paid(tiersFor(WRAPPER))).toEqual(["render"]);
    expect(out).toContain("content_ok:true");
    expect(out).toContain("Python 3.13.7 is the seventh maintenance release");
    // The static leg's Google check is reported as an anti-bot that the escalation resolved — not a block.
    expect(out).toMatch(/anti_bot: ?google \| resolved: ?true/);
    expect(out).not.toContain("blocked:true");
    expect(getToolFailureReason(out)).not.toBe("blocked");
  });

  /**
   * The same three reads on a runtime WITH a browser configured (NOVADA_BROWSER_WS). 0.9.57 ran no
   * browser for the /sorry/ read (render "won" with the /sorry/ page) and at most one for P4 (the
   * quality gate's browser fallback). 0.9.58: a Google interstitial never escalates to the browser
   * tier (isOwnAdviceBlock / the ladder stop), so each read is exactly ONE paid call — render.
   */
  it.each([
    ["P4: render serves the bot check too", () => {}],
    ["P4: render fails outright", () => { legs.render = async () => { throw Object.assign(new Error("Request failed with status code 503"), { isAxiosError: true, response: { status: 503 } }); }; }],
    ["/sorry/: both static legs 429, render serves the /sorry/ page", () => {
      const tooMany = async () => { throw Object.assign(new Error("Request failed with status code 429"), { isAxiosError: true, response: { status: 429, data: SORRY_HTML } }); };
      legs = { direct: tooMany, proxy: tooMany, render: async () => unblockerResponse(SORRY_HTML) };
    }],
  ])("browser configured — %s → status:blocked, render only, no browser call", async (_label, arrange) => {
    process.env.NOVADA_BROWSER_WS = "wss://fake-browser.example.com";
    arrange();
    const out = await novadaExtract({ url: WRAPPER, format: "markdown" } as never, API_KEY);
    expect(paid(tiersFor(WRAPPER))).toEqual(["render"]);
    expectGoogleBlock(out);
  });

  it("route memory: a blocked read pins nothing (mirror: a real page read through the wrapper is pinned)", async () => {
    await novadaExtract({ url: WRAPPER, format: "markdown" } as never, API_KEY);
    expect(getRouteHint(WRAPPER)).toBeNull();
    legs = { direct: ok200(ARTICLE_OK), proxy: ok200(ARTICLE_OK), render: async () => unblockerResponse(ARTICLE_OK) };
    const good = `${WRAPPER}GOOD`;
    await novadaExtract({ url: good, format: "markdown" } as never, API_KEY);
    expect(getRouteHint(good)).toBe("static");
  });

  it("cache: a blocked read is never stored — the same call re-fetches (mirror: a good read is a cache hit)", async () => {
    const first = await novadaExtract({ url: WRAPPER, format: "json" } as never, API_KEY);
    const n1 = tiersFor(WRAPPER).length;
    const second = await novadaExtract({ url: WRAPPER, format: "json" } as never, API_KEY);
    expectGoogleBlock(first);
    expectGoogleBlock(second);
    expect(tiersFor(WRAPPER).length).toBe(2 * n1); // fetched again, tier for tier
    legs = { direct: ok200(ARTICLE_OK), proxy: ok200(ARTICLE_OK), render: async () => unblockerResponse(ARTICLE_OK) };
    const good = `${WRAPPER}GOOD`;
    await novadaExtract({ url: good, format: "json" } as never, API_KEY);
    const m1 = tiersFor(good).length;
    const hit = JSON.parse(await novadaExtract({ url: good, format: "json" } as never, API_KEY));
    expect(tiersFor(good).length).toBe(m1);
    expect(hit.source).toBe("cache");
  });
});

// ─── Mirrors through novada_extract ────────────────────────────────────────────────────────────

describe("0958 mirrors through novada_extract stay unblocked", () => {
  it.each([
    ["www.google.com home page", "https://www.google.com/", GOOGLE_HOME],
    ["google.com/search results page quoting the bot-check phrase", "https://www.google.com/search?q=anfrage+wird+verifiziert+google", GOOGLE_SERP],
    ["support.google.com article quoting the /sorry/ sentence", "https://support.google.com/websearch/answer/86640", SUPPORT_ARTICLE],
    ["policies.google.com article naming the consent page", "https://policies.google.com/technologies/cookies", POLICIES_ARTICLE],
    ["short non-Google page titled 'Google'", "https://intranet.example.com/", SHORT_NON_GOOGLE_TITLED_GOOGLE],
  ])("%s (static) is not a Google block", async (_label, url, html) => {
    mockedAxios.get.mockResolvedValue(htmlResponse(html) as never);
    expectNotGoogleBlock(await novadaExtract({ url, render: "static", format: "markdown" }, API_KEY));
  });

  it("a short non-Google article quoting both phrases stays content_ok:true and keeps its text (static, render, browser)", async () => {
    mockedAxios.get.mockResolvedValue(htmlResponse(SHORT_ARTICLE_QUOTING) as never);
    const s = await novadaExtract({ url: ARTICLE_URL, render: "static", format: "markdown" }, API_KEY);
    expect(s).toContain("content_ok:true");
    expect(s).toContain("Anfrage wird verifiziert");
    process.env.NOVADA_WEB_UNBLOCKER_KEY = "test-unblocker-key"; // gitleaks:allow — synthetic test fixture, not a real key
    mockedAxios.post.mockResolvedValue(unblockerResponse(SHORT_ARTICLE_QUOTING) as never);
    expect(await novadaExtract({ url: ARTICLE_URL, render: "render", format: "markdown" }, API_KEY)).toContain("content_ok:true");
    process.env.NOVADA_BROWSER_WS = "wss://fake-browser.example.com";
    vi.spyOn(utilsMod, "fetchViaBrowser").mockResolvedValue(SHORT_ARTICLE_QUOTING);
    const b = JSON.parse(await novadaExtract({ url: ARTICLE_URL, render: "browser", format: "json" }, API_KEY));
    expect(b.quality.content_ok).toBe(true);
  });

  it("the support.google.com article stays content_ok:true", async () => {
    mockedAxios.get.mockResolvedValue(htmlResponse(SUPPORT_ARTICLE) as never);
    expect(await novadaExtract({ url: "https://support.google.com/websearch/answer/86640", render: "static", format: "markdown" }, API_KEY)).toContain("content_ok:true");
  });
});

// ─── routeFetch (utils/router.ts) ──────────────────────────────────────────────────────────────

describe("0958 routeFetch: a wrapper whose static read is a Google interstitial escalates like any challenge", () => {
  const renderPosts = () => mockedAxios.post.mock.calls.filter((c) => String(c[0]).startsWith(WEB_UNBLOCKER_BASE));

  beforeEach(() => {
    process.env.NOVADA_WEB_UNBLOCKER_KEY = "test-unblocker-key"; // gitleaks:allow — synthetic test fixture, not a real key
    delete process.env.NOVADA_BROWSER_WS;
  });

  it("static bot check → ONE render call → render serves it too → render-failed, never served as the static page", async () => {
    mockedAxios.get.mockResolvedValue({ data: P4_HTML, status: 200, statusText: "OK", headers: {}, config: {} as never } as never);
    mockedAxios.post.mockResolvedValue(unblockerResponse(P4_HTML) as never);
    const r = await routeFetch(WRAPPER, { render: "auto", apiKey: "key" });
    expect(renderPosts()).toHaveLength(1);
    expect(r.mode).toBe("render-failed");
  });

  it("mirror: the same page on a non-Google host is served as the static page (no render)", async () => {
    mockedAxios.get.mockResolvedValue({ data: P4_HTML, status: 200, statusText: "OK", headers: {}, config: {} as never } as never);
    const r = await routeFetch("https://intranet.example.com/verify", { render: "auto", apiKey: "key" });
    expect(r.mode).toBe("static");
    expect(renderPosts()).toHaveLength(0);
  });
});

// ─── Review follow-up (REVIEW-G M1, L1, L2, L3) ───────────────────────────────────────────────

/**
 * M1 inputs. The wording of these pages is SYNTHETIC and irrelevant on purpose: each carries none of
 * the rows' observed wording, so only the language-independent markers can decide — the /goto
 * continuation (`\x3d` as live on 2026-11-05, `\u003d`, plain `=`: the forms google_redirect.ts (c3)
 * follows) + title exactly "Google" + no search form, and the /sorry/ page's solveSimpleChallenge(.
 */
const EN_BOT_CHECK = P4_HTML.replace('lang="de"', 'lang="en"')
  .replace("Anfrage wird verifiziert", "Verifying your request")
  .replace("Du kannst in wenigen Sekunden fortfahren. Aktualisiere diese Seite nicht.", "You can continue in a few seconds. Do not refresh this page.")
  .replace(">Weiter<", ">Continue<");
const BOT_CHECK_U003D = `<html><head><title>Google</title></head><body><p>Un momento…</p><script>var c='/goto?url\\u003dSYNTHETIC0958HOP';setTimeout(function(){location.replace(c)},4000);</script></body></html>`;
const BOT_CHECK_PLAIN_LINK = `<html><head><title>Google</title></head><body><p>…</p><a href="/goto?url=SYNTHETIC0958HOP&amp;ved=1">→</a></body></html>`;
const NON_EN_SORRY = SORRY_HTML.replace(
  "Our systems have detected unusual traffic from your computer network.",
  "Unsere Systeme haben ungewöhnlichen Datenverkehr aus Ihrem Computernetzwerk festgestellt.",
);
/** Google's home-page shape: title "Google", short, a search form, and BOTH continuations in a script —
 *  the search-form exclusion is what keeps it ok (the /goto phrase passes the prefilter). */
const HOME_SCRIPT = `<script>(function(){var u='/url?sa=t\\x26url\\x3dhttps://www.example.org/';var g='/goto?url\\x3dSYNTHETIC0958HOP';window.__h=[u,g];})();</script>`;
const HOME_TEXTAREA = `<!doctype html><html><head><title>Google</title></head><body><form action="/search" role="search"><textarea name="q" title="Suche"></textarea><input type="submit" value="Google Suche"></form><a href="https://www.google.com/intl/de/about.html">Über Google</a>${HOME_SCRIPT}</body></html>`;
const HOME_INPUT_ONLY = `<html><head><title>Google</title></head><body><form><input name=q autocomplete="off"><input type=submit value="Search"></form>${HOME_SCRIPT}</body></html>`;
const HOME_ACTION_ONLY = `<html><head><title>Google</title></head><body><form action="https://www.google.de/search" method="GET"><input name="oq"><button>Search</button></form>${HOME_SCRIPT}</body></html>`;
const SERP = `<html><head><title>python - Google Search</title></head><body><form action="/search"><input name="q" value="python"></form><div><a href="/url?q=https://www.python.org/&amp;sa=U">Welcome to Python.org</a><a href="/goto?url=SYNTHETIC0958HOP">More</a></div></body></html>`;
const REDIRECT_NOTICE = `<html><head><title>Redirect Notice</title></head><body><div><h1>Redirect Notice</h1><p>The page you were on is trying to send you to <a href="/url?q=https://www.python.org/">https://www.python.org/</a>.</p><p>If you do not want to visit that page, you can return to the previous page.</p></div></body></html>`;

describe("0958 M1: Google rows recognise any language by markers that do not depend on wording", () => {
  it("the synthetic inputs carry none of the rows' observed wording", () => {
    for (const html of [EN_BOT_CHECK, BOT_CHECK_U003D, BOT_CHECK_PLAIN_LINK]) expect(html.toLowerCase()).not.toContain("anfrage wird verifiziert");
    expect(NON_EN_SORRY.toLowerCase()).not.toContain("our systems have detected unusual traffic");
    expect(EN_BOT_CHECK).toContain("/goto?url\\x3d");
  });

  it.each([
    ["an English bot check (P4 shape, \\x3d continuation)", EN_BOT_CHECK, WRAPPER],
    ["a bot check whose continuation is \\u003d-escaped", BOT_CHECK_U003D, GOTO],
    ["a bot check with a plain /goto?url= link", BOT_CHECK_PLAIN_LINK, WRAPPER],
    ["the German P4 page (still)", P4_HTML, WRAPPER],
    ["the minimal (c3) bot check (still)", MINIMAL_BOT_CHECK, GOTO],
    ["a non-English /sorry/ page (solveSimpleChallenge)", NON_EN_SORRY, SORRY_URL],
    ["the real English /sorry/ capture (still)", SORRY_HTML, SORRY_URL],
  ])("positive: %s → google", (_label, html, url) => {
    expect(detectBlockPage(html, { url })?.vendor).toBe("google");
  });

  it.each([
    ["home page: textarea name=q + action=/search, continuations in a script", HOME_TEXTAREA, "https://www.google.com/"],
    ["home page: input name=q only", HOME_INPUT_ONLY, "https://www.google.de/"],
    ["home page: form action=https://www.google.de/search only", HOME_ACTION_ONLY, "https://www.google.de/"],
    ["a results page (SERP) with /url and /goto links", SERP, "https://www.google.com/search?q=python"],
    ["the Redirect Notice page", REDIRECT_NOTICE, WRAPPER],
    ["the English bot check on a non-Google host", EN_BOT_CHECK, "https://blog.example.org/x"],
    ["the plain-link bot check on a non-Google host", BOT_CHECK_PLAIN_LINK, "https://blog.example.org/x"],
    ["the non-English /sorry/ page on a non-Google host", NON_EN_SORRY, "https://blog.example.org/x"],
    ["the English bot check with no URL", EN_BOT_CHECK, undefined],
    ["the non-English /sorry/ page with no URL", NON_EN_SORRY, undefined],
  ])("mirror: %s → no Google match", (_label, html, url) => {
    expect(detectBlockPage(html, url === undefined ? undefined : { url })).toBeNull();
    expect(identifyAntiBot(html, url === undefined ? undefined : { url })).not.toBe("google");
  });

  it.each([
    ["English bot check via the wrapper, json", EN_BOT_CHECK, WRAPPER, "json"],
    ["English bot check via the wrapper, markdown", EN_BOT_CHECK, WRAPPER, "markdown"],
    ["non-English /sorry/ page, markdown", NON_EN_SORRY, SORRY_URL, "markdown"],
  ])("novada_extract: %s → status:blocked", async (_label, html, url, format) => {
    mockedAxios.get.mockResolvedValue(htmlResponse(html) as never);
    expectGoogleBlock(await novadaExtract({ url, render: "static", format: format as "json" }, API_KEY));
  });

  it.each([
    ["the home-page shape", HOME_TEXTAREA, "https://www.google.com/"],
    ["a results page", SERP, "https://www.google.com/search?q=python"],
  ])("novada_extract mirror: %s stays unblocked", async (_label, html, url) => {
    mockedAxios.get.mockResolvedValue(htmlResponse(html) as never);
    expectNotGoogleBlock(await novadaExtract({ url, render: "static", format: "json" }, API_KEY));
  });
});

describe("0958 L1: the final URL decides when disclosed, else the requested URL", () => {
  const BLOG = "https://blog.example.org/why-google-asks";
  it.each([
    ["P7: wrapper requested, final blog, a short page quoting a row phrase", SHORT_ARTICLE_QUOTING, { url: WRAPPER, finalUrl: BLOG }],
    ["wrapper requested, final blog, a bot-check-shaped page", EN_BOT_CHECK, { url: WRAPPER, finalUrl: BLOG }],
    ["wrapper requested, final blog, the /sorry/ capture", SORRY_HTML, { url: WRAPPER, finalUrl: BLOG }],
  ])("not blocked: %s", (_label, html, ctx) => {
    expect(detectBlockPage(html, ctx)).toBeNull();
  });

  it.each([
    ["P4, the static final URL is the wrapper itself", P4_HTML, { url: WRAPPER, finalUrl: WRAPPER }],
    ["P4 on the render tier (no final URL)", P4_HTML, { url: WRAPPER, finalUrl: null }],
    ["P4, requested only", P4_HTML, { url: WRAPPER }],
    ["a non-Google request whose final URL is the consent wall", CONSENT_HTML, { url: "https://go.example.org/r/abc", finalUrl: CONSENT_URL }],
    ["an unparseable final URL counts as not disclosed (requested decides)", P4_HTML, { url: WRAPPER, finalUrl: "not a url" }],
  ])("still blocked: %s", (_label, html, ctx) => {
    expect(detectBlockPage(html, ctx)?.vendor).toBe("google");
  });

  it("novada_extract P7: the wrapper's static leg discloses a blog final URL → the short quoting page is not blocked", async () => {
    mockedAxios.get.mockResolvedValue(htmlResponse(SHORT_ARTICLE_QUOTING, BLOG) as never);
    expectNotGoogleBlock(await novadaExtract({ url: WRAPPER, render: "static", format: "json" }, API_KEY));
  });

  it("novada_extract mirror: P4 with the static final URL = the wrapper → still blocked", async () => {
    mockedAxios.get.mockResolvedValue(htmlResponse(P4_HTML, WRAPPER) as never);
    expectGoogleBlock(await novadaExtract({ url: WRAPPER, render: "static", format: "json" }, API_KEY));
  });
});

describe("0958 L3: the /sorry/ row also accepts ipv4./ipv6.google.com (that row only)", () => {
  const other = "https://example.org/r/1";
  it.each([
    ["ipv4.google.com", SORRY_HTML, "https://ipv4.google.com/sorry/index?continue=https://www.google.com/search%3Fq%3Dx"],
    ["ipv6.google.com", SORRY_HTML, "https://ipv6.google.com/sorry/index"],
    ["IPV4.GOOGLE.COM. (case, trailing dot)", SORRY_HTML, "https://IPV4.GOOGLE.COM./sorry/index"],
    ["ipv6.google.com, non-English /sorry/", NON_EN_SORRY, "https://ipv6.google.com/sorry/index"],
  ])("positive: final URL on %s → google", (_label, html, finalUrl) => {
    expect(detectBlockPage(html, { url: other, finalUrl })?.vendor).toBe("google");
  });

  it.each([
    ["lookalike ipv4.google.com.evil.example", SORRY_HTML, "https://ipv4.google.com.evil.example/sorry/index"],
    ["lookalike xipv4.google.com", SORRY_HTML, "https://xipv4.google.com/sorry/index"],
    ["lookalike ipv5.google.com", SORRY_HTML, "https://ipv5.google.com/sorry/index"],
    ["the bot-check row is NOT widened: P4 on ipv4.google.com", P4_HTML, "https://ipv4.google.com/goto?url=x"],
  ])("mirror: %s → no Google match", (_label, html, finalUrl) => {
    expect(detectBlockPage(html, { url: other, finalUrl })).toBeNull();
  });
});

describe("0958 L2: in batch auto mode a block page's entry header says status:blocked", () => {
  const CF_URL = "https://cf-blocked-review.example/products/x";
  const CH_URL = "https://challenge-review.example/products/y";
  const CF_CHALLENGE = fx("0957", "cf-challenge-crunchbase-run1-B4.html");
  const head = (result: string, url: string) => {
    const lines = result.split("\n");
    const i = lines.findIndex((l) => l.startsWith("### [") && l.includes(`: ${url}`));
    return { header: i === -1 ? "" : lines[i], instruction: i === -1 ? "" : lines[i + 1] };
  };

  it("fixture sanity: the Cloudflare block is a block page, the challenge is not (but is a bot challenge)", () => {
    expect(detectBlockPage(CF_BLOCK_G2)?.vendor).toBe("cloudflare");
    expect(detectBlockPage(CF_CHALLENGE)).toBeNull();
    expect(detectBotChallenge(CF_CHALLENGE)).toBe(true);
  });

  it("Cloudflare block → header status:blocked, still escalation_skipped:true + its follow-up; a plain challenge → still status:needs_render", async () => {
    const bodies: Record<string, string> = { [CF_URL]: CF_BLOCK_G2, [CH_URL]: CF_CHALLENGE, [ARTICLE_URL]: ARTICLE_OK };
    mockedAxios.get.mockImplementation((async (u: string) => htmlResponse(bodies[String(u)] ?? "<html><body></body></html>")) as never);
    const result = await novadaExtract({ urls: [CF_URL, CH_URL, ARTICLE_URL] }, API_KEY);
    const cf = head(result, CF_URL);
    expect(cf.header).toContain("escalation_skipped:true");
    expect(cf.instruction).toMatch(/^agent_instruction: status:blocked \| /);
    expect(cf.instruction).not.toContain("status:needs_render");
    const ch = head(result, CH_URL);
    expect(ch.header).toContain("escalation_skipped:true");
    expect(ch.instruction).toMatch(/^agent_instruction: status:needs_render \| /);
    // The follow-up list still names both skipped URLs.
    expect(result).toMatch(/URL\(s\) were not escalated/);
    expect(result).toMatch(new RegExp(`^  - \\[1/3\\] .*${CF_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "m"));
    expect(result).toMatch(new RegExp(`^  - \\[2/3\\] .*${CH_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "m"));
  });
});
