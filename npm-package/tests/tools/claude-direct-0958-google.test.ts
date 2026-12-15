/**
 * 0.9.58 lane G — the /claude/mcp plain reader (src/tools/plain_reader.ts) refuses Google's own
 * interstitials (bot check, /sorry/ "unusual traffic", consent wall) with reason check_page, using
 * the SAME host-aware block-page table as novada_extract (utils/http.ts): the reader hands the
 * requested AND the final URL to detectDefinitiveBotChallenge. Mirrors stay content.
 *
 * On bf5d4cd the bot check came back as reason "empty" (14 words, nothing recognised it), and the
 * /sorry/ page and the consent wall were served as content.
 *
 * Fixtures: tests/fixtures/0958/ (see extract-0958-google-interstitials.test.ts for provenance).
 * Transport: an axios adapter (no network), as in claude-direct-round6.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import axios, { AxiosError, type AxiosAdapter } from "axios";
import { dispatch } from "../../src/core.js";
import { withFetchPolicy, DIRECT_FETCH_POLICY } from "../../src/utils/fetch-policy.js";

const KEY = "fixture-api-key-0958-lane-g"; // gitleaks:allow — synthetic test fixture, not a real key
const here = dirname(fileURLToPath(import.meta.url));
const fx = (name: string) => readFileSync(join(here, "..", "fixtures", "0958", name), "utf8");
const P4_HTML = fx("google-botcheck-p04-reconstructed.html");
const SORRY_HTML = fx("google-sorry-www-2026-12-15.html");
const CONSENT_HTML = fx("google-consent-de-synthetic.html");

const WRAPPER = "https://www.google.com/url?esrc=s&q=&rct=j&sa=U&uoh=3&url=SYNTHETIC0958TOKEN"; // gitleaks:allow — synthetic placeholder for the opaque Google redirect token
const SORRY_URL = "https://www.google.com/sorry/index?continue=https://www.google.com/search%3Fq%3Dpython&q=SYNTHETIC0958";
const CONSENT_URL = "https://consent.google.com/ml?continue=https://www.google.com/&gl=DE&hl=de";

const SHORT_ARTICLE_QUOTING = `<!doctype html><html><head><title>Why Google sometimes asks if you are a robot</title></head><body><main><h1>Why Google sometimes asks if you are a robot</h1>
<p>If your scripts see a page that says "Our systems have detected unusual traffic from your computer network", Google has rate-limited your address. German users see "Anfrage wird verifiziert" on a similar check. Slow down, add a pause between requests and the page goes away within the hour.</p></main></body></html>`;
// The reader's own pre-0.9.58 rule (challengeSuspect) refuses a short page with a challenge phrase such as
// "unusual traffic" in its <title>/<h1> on ANY host; this mirror keeps the quote in the body text only, so it
// tests the host gate of the Google rows, not that older rule.
const SUPPORT_ARTICLE = `<!doctype html><html><head><title>Why Google may pause your searches - Google Search Help</title></head><body><main><h1>Why Google may pause your searches</h1><p>If you see a page that says "Our systems have detected unusual traffic from your computer network", Google has detected that requests from your network may be automated. The block expires shortly after those requests stop.</p></main></body></html>`;

type Fx = { body: string; finalUrl?: string };
const BODIES: Record<string, Fx> = {
  [WRAPPER]: { body: P4_HTML },
  [`${WRAPPER}S`]: { body: SORRY_HTML },
  [`${WRAPPER}C`]: { body: CONSENT_HTML },
  [SORRY_URL]: { body: SORRY_HTML },
  [CONSENT_URL]: { body: CONSENT_HTML },
  // Requested elsewhere, landed on Google's consent wall (the final URL decides).
  "https://go.example.org/r/abc": { body: CONSENT_HTML, finalUrl: CONSENT_URL },
  // Mirrors.
  "https://blog.example.org/why-google-asks": { body: SHORT_ARTICLE_QUOTING },
  "https://blog.example.org/consent-wall": { body: CONSENT_HTML },
  "https://support.google.com/websearch/answer/86640": { body: SUPPORT_ARTICLE },
};

const adapter: AxiosAdapter = async (config) => {
  const url = String(config.url);
  const f = BODIES[url];
  if (!f) throw new AxiosError("Request failed with status code 404", "ERR_BAD_RESPONSE", config, {}, { status: 404, data: "", headers: {}, config, statusText: "404" } as never);
  return { data: Buffer.from(f.body), status: 200, statusText: "200", headers: { "content-type": "text/html; charset=utf-8" }, config, request: { res: { responseUrl: f.finalUrl ?? url } } } as never;
};
const original = axios.defaults.adapter;
beforeEach(() => {
  axios.defaults.adapter = adapter;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ code: 0, data: { list: [] } })));
});
afterEach(() => { axios.defaults.adapter = original; vi.restoreAllMocks(); });

const run = (name: string, args: Record<string, unknown>) => withFetchPolicy(DIRECT_FETCH_POLICY, () => dispatch(name, args, KEY));
const parse = (out: string) => JSON.parse(out.replace(/^[^{]*/, ""));

describe("0958 /claude/mcp reader: Google interstitials are refused as check_page", () => {
  it.each([
    ["P4 bot check through the /url wrapper", WRAPPER],
    ["/sorry/ page through the /url wrapper", `${WRAPPER}S`],
    ["consent wall through the /url wrapper", `${WRAPPER}C`],
    ["/sorry/ page on www.google.com/sorry", SORRY_URL],
    ["consent wall on consent.google.com", CONSENT_URL],
    ["a non-Google URL whose FINAL url is the consent wall", "https://go.example.org/r/abc"],
  ])("extract json: %s → failed, check_page", async (_label, url) => {
    const js = parse(await run("novada_extract", { url, format: "json" }));
    expect(js.status, JSON.stringify(js)).toBe("failed");
    expect(js.reason_code).toBe("check_page");
    expect(JSON.stringify(js)).not.toMatch(/Du kannst in wenigen Sekunden|Our systems have detected|Wir verwenden Cookies/);
  });

  it("extract markdown: the bot check is not returned as content", async () => {
    const out = await run("novada_extract", { url: WRAPPER, format: "markdown" });
    expect(out).not.toContain("Du kannst in wenigen Sekunden");
    expect(out).toMatch(/automated-access check page/);
  });

  it("crawl of the wrapper fails closed with check_page", async () => {
    expect(parse(await run("novada_crawl", { url: WRAPPER, format: "json" })).reason_code).toBe("check_page");
  });

  it("map of the consent wall fails closed", async () => {
    const out = await run("novada_map", { url: CONSENT_URL });
    expect(out).toMatch(/could not be mapped/);
  });
});

describe("0958 /claude/mcp reader mirrors stay content", () => {
  it.each([
    ["a short non-Google article quoting both Google phrases", "https://blog.example.org/why-google-asks"],
    ["the consent wall's exact text on a non-Google host", "https://blog.example.org/consent-wall"],
    ["support.google.com's article quoting the /sorry/ sentence", "https://support.google.com/websearch/answer/86640"],
  ])("%s → ok", async (_label, url) => {
    const js = parse(await run("novada_extract", { url, format: "json" }));
    expect(js.status, JSON.stringify(js)).toBe("ok");
  });
});
