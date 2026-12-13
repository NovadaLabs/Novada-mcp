/**
 * Claude surface — verifier round (VERIFY.md F1 / F6):
 *  - no product-credential lookup (proxy / browser sub-accounts) under the policy;
 *  - non-HTML responses get an honest result instead of "automated-access check page".
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import axios, { AxiosError, type AxiosAdapter } from "axios";
import { dispatch } from "../../src/core.js";
import { withFetchPolicy, DIRECT_FETCH_POLICY, FetchPolicyViolation, neutralizePolicyError } from "../../src/utils/fetch-policy.js";
import {
  resolveBrowserWs, resolveProxyCredentials, fetchBrowserSubAccountCredentials, fetchProxySubAccountCredentials,
} from "../../src/utils/credentials.js";
import { devApiPost } from "../../src/_core/developer_api.js";
import { NovadaError, NovadaErrorCode } from "../../src/_core/errors.js";
import * as reader from "../../src/tools/plain_reader.js";
// Namespace import: before R1 the helper was not exported, so each row fails on its own (RED evidence).
const markdownToText = (md: string): string => (reader as unknown as { markdownToText: (m: string) => string }).markdownToText(md);

const KEY = "fixture-api-key-0123456789"; // gitleaks:allow — synthetic test fixture, not a real key
// Fixture pages (R5 rows are shaped after the real interstitials of each vendor).
const PX_PRESS_HOLD = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Access to this page has been denied</title><script src="/AbCdEf12/init.js"></script><script>window._pxAppId="PXabc123";window._px3=true;</script></head><body><div class="px-container"><h1>Access to this page has been denied</h1><span>Press &amp; Hold to confirm you are a human (and not a bot).</span><div id="px-captcha"></div><span>Access to this page has been denied because we believe you are using automation tools to browse the website. This may happen as a result of the following: Javascript is disabled or blocked by an extension, or your browser does not support cookies.</span><span>Reference ID: 4f2a9c10-1b2c-11ef-9a1b-0242ac120002</span></div></body></html>`.replace("&amp;", "&");
const DATADOME_JS = `<html lang="en"><head><title>g2.com</title><style>#cmsg{animation: A 1.5s;}</style></head><body style="margin:0"><p id="cmsg">Please enable JS and disable any ad blocker</p><script data-cfasync="false">var dd={'rt':'c','cid':'AHrlqAAAAAMAfixture','hsh':'0F1E2D3C','t':'bv','s':47891,'host':'geo.captcha-delivery.com'}</script><script data-cfasync="false" src="https://ct.captcha-delivery.com/c.js"></script></body></html>`;
const DATADOME_CAPTCHA = `<html><head><title>example</title></head><body><iframe src="https://geo.captcha-delivery.com/captcha/?initialCid=fixture" title="DataDome CAPTCHA"></iframe><div id="dd_challenge">Please complete the security check to access this site.</div></body></html>`;
const CF_JUST_A_MOMENT = `<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title><meta http-equiv="refresh" content="390"></head><body><div class="main-wrapper"><div class="main-content"><h1 class="zone-name-title h1">www.example.net</h1><h2 class="h2" id="challenge-running">Checking if the site connection is secure</h2><noscript><div id="challenge-error-title">Enable JavaScript and cookies to continue</div></noscript></div></div><script>(function(){window._cf_chl_opt={cvId:'3',cZone:'www.example.net',cType:'managed'};}());</script></body></html>`;
const CF_BLOCKED = `<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body><div id="cf-wrapper"><div id="cf-error-details" class="cf-error-details-wrapper"><h1>Sorry, you have been blocked</h1><h2>You are unable to access example.net</h2><p>This website is using a security service to protect itself from online attacks. The action you just performed triggered the security solution.</p></div><div class="cf-error-footer">Cloudflare Ray ID: 8a1b2c3d4e5f6789</div></div></body></html>`;
const SHORT_ARTICLE = `<!doctype html><html><head><title>Release notes 1.2</title></head><body><main><h1>Release notes 1.2</h1><p>This release fixes the import dialog, speeds up search on large folders, and adds a dark theme that follows the system setting. Thanks to everyone who reported issues.</p></main></body></html>`;
const PROSE_PRESS_HOLD = `<!doctype html><html><head><title>Using the recorder</title></head><body><article><h1>Using the recorder</h1>${"<p>Press & hold the red button to record a voice memo; release it to stop. The recorder keeps every memo on the device until you choose to share it with a contact or upload it to your own storage.</p>".repeat(8)}</article></body></html>`;
// Round 4 (R5 discriminator) fixtures.
const DIR_LISTING = `<html><head><title>Index of /pub/releases</title></head><body><h1>Index of /pub/releases</h1><hr><pre><a href="../">../</a>
${Array.from({ length: 15 }, (_, i) => `<a href="tool-1.${i}.0.tar.gz">tool-1.${i}.0.tar.gz</a>   ${10 + i}-Jan-2026 10:0${i % 10}   ${i + 1}.2M`).join("\n")}
</pre><hr></body></html>`;
const NO_TITLE_SHORT = `<html><body><h1>Opening hours</h1><ul><li>Monday to Friday: from nine in the morning to six in the evening, with a lunch break.</li><li>Saturday: from ten to two, appointments only.</li><li>Sunday and public holidays: closed. Call the front desk for urgent requests.</li></ul></body></html>`;
const LONG_ACCESS_DENIED = `<!doctype html><html><head><title>Fixing access denied errors on shared drives</title></head><body><article><h1>Fixing access denied errors on shared drives</h1>${"<p>When a colleague sees an access denied message on a shared drive, check the folder permissions first, then the group membership, and finally whether the drive was moved to a new team space. Most cases are solved by re-adding the user to the right group.</p>".repeat(7)}</article></body></html>`;
const AKAMAI_200 = `<HTML><HEAD><TITLE>Access Denied</TITLE></HEAD><BODY><H1>Access Denied</H1>You don't have permission to access "http://www.example.com/" on this server.<P>Reference #18.6f2c1702.1733900000.1a2b3c4d<P>https://errors.edgesuite.net/18.6f2c1702.1733900000.1a2b3c4d</BODY></HTML>`;
const BODIES: Record<string, { ct: string; body: string | Buffer; finalUrl?: string }> = {
  "https://files.example.com/pub/releases/": { ct: "text/html", body: DIR_LISTING },
  "https://hours.example.com/": { ct: "text/html", body: NO_TITLE_SHORT },
  "https://help.example.com/access-denied": { ct: "text/html", body: LONG_ACCESS_DENIED },
  "https://akamai.example.com/": { ct: "text/html", body: AKAMAI_200 },
  "https://px.example.com/": { ct: "text/html", body: PX_PRESS_HOLD },
  "https://dd.example.com/": { ct: "text/html", body: DATADOME_JS },
  "https://ddc.example.com/": { ct: "text/html", body: DATADOME_CAPTCHA },
  "https://cfm.example.com/": { ct: "text/html", body: CF_JUST_A_MOMENT },
  "https://cfb.example.com/": { ct: "text/html", body: CF_BLOCKED },
  "https://short.example.com/": { ct: "text/html", body: SHORT_ARTICLE },
  "https://recorder.example.com/": { ct: "text/html", body: PROSE_PRESS_HOLD },
  // R3: root that redirects to another host; its relative link resolves on the final host.
  "https://moved.example.com/": { ct: "text/html", body: `<!doctype html><html><head><title>New home</title></head><body><main><h1>New home</h1><p>${"Our documentation now lives on this new site with every guide and reference page. ".repeat(6)}</p><a href="/guide">guide</a></main></body></html>`, finalUrl: "https://newhome.example.org/" },
  "https://newhome.example.org/guide": { ct: "text/html", body: `<!doctype html><html><head><title>Guide</title></head><body><main><h1>Guide</h1><p>${"Step by step guide text for the new documentation site with enough words. ".repeat(6)}</p></main></body></html>` },
  "https://api.example.com/headers": { ct: "application/json", body: JSON.stringify({ headers: { Accept: "*/*", Host: "api.example.com", "User-Agent": "x" } }) },
  "https://api.example.com/notes.txt": { ct: "text/plain; charset=utf-8", body: "Plain text notes.\nLine two of the notes." },
  "https://files.example.com/blob.bin": { ct: "application/octet-stream", body: Buffer.from([0, 1, 2, 3, 255, 254, 0, 0, 13, 10, 7]) },
};
const adapter: AxiosAdapter = async (config) => {
  const fx = BODIES[String(config.url)];
  if (!fx) throw new AxiosError("Request failed with status code 404", "ERR_BAD_RESPONSE", config, {}, { status: 404, data: "", headers: {}, config, statusText: "404" } as never);
  const data = typeof fx.body === "string" ? Buffer.from(fx.body) : fx.body;
  return { data: fx.ct.startsWith("text/html") ? String(fx.body) : data, status: 200, statusText: "200", headers: { "content-type": fx.ct }, config, request: { res: { responseUrl: fx.finalUrl ?? String(config.url) } } } as never;
};
const original = axios.defaults.adapter;
let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  axios.defaults.adapter = adapter;
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ code: 0, data: { list: [] } })));
});
afterEach(() => { axios.defaults.adapter = original; vi.restoreAllMocks(); });

const run = (name: string, args: Record<string, unknown>) => withFetchPolicy(DIRECT_FETCH_POLICY, () => dispatch(name, args, KEY));
const parse = (out: string) => JSON.parse(out.replace(/^[^{]*/, ""));

describe("V-F1 — product-credential lookups are refused under the policy (zero management-API calls)", () => {
  const lookups: Array<[string, () => Promise<unknown>]> = [
    ["resolveBrowserWs", () => resolveBrowserWs("lookup-key-browser-01")],
    ["fetchBrowserSubAccountCredentials", () => fetchBrowserSubAccountCredentials("lookup-key-browser-02")],
    ["fetchProxySubAccountCredentials", () => fetchProxySubAccountCredentials("lookup-key-proxy-0003")],
    ["resolveProxyCredentials", () => resolveProxyCredentials("lookup-key-proxy-0004")],
  ];
  for (const [label, call] of lookups) {
    it(`${label} → FetchPolicyViolation, no fetch`, async () => {
      await expect(withFetchPolicy(DIRECT_FETCH_POLICY, call)).rejects.toBeInstanceOf(FetchPolicyViolation);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  }
  it("outside the policy the lookups still run (default behaviour unchanged)", async () => {
    await fetchBrowserSubAccountCredentials("lookup-key-browser-05");
    expect(fetchSpy).toHaveBeenCalled();
  });
});

describe("verifier F6 — non-HTML responses are not called an automated-access check page", () => {
  it("JSON is returned as content by novada_extract", async () => {
    const out = await run("novada_extract", { url: "https://api.example.com/headers" });
    expect(out).toContain("## Extracted Content");
    expect(out).toContain("api.example.com");
    expect(out).not.toMatch(/check page/);
  });
  it("text/plain is returned as content", async () => {
    const out = await run("novada_extract", { url: "https://api.example.com/notes.txt" });
    expect(out).toContain("Line two of the notes.");
  });
  it("a binary body → reason unreadable (not check_page)", async () => {
    const out = await run("novada_extract", { url: "https://files.example.com/blob.bin", format: "json" });
    expect(parse(out).reason_code).toBe("unreadable");
  });
  it("crawl / map on a JSON address → honest not-a-web-page reason", async () => {
    const cr = await run("novada_crawl", { url: "https://api.example.com/headers", format: "json" });
    expect(parse(cr).reason_code).toBe("not_html");
    const mp = await run("novada_map", { url: "https://api.example.com/headers" });
    expect(mp).not.toMatch(/check page/);
  });
});

describe("V-F1 — the management API under a policy answers wallet reads only (devApiPost allowlist)", () => {
  let calls: string[] = [];
  beforeEach(() => {
    calls = [];
    axios.defaults.adapter = async (config) => {
      calls.push(String(config.url));
      return { data: JSON.stringify({ code: 0, msg: "ok", data: {} }), status: 200, statusText: "200", headers: { "content-type": "application/json" }, config, request: {} } as never;
    };
  });
  for (const path of ["/v1/proxy_account/list", "/v1/whitelist/list", "/v1/static_house/list", "https://api-m.novada.com/v1/proxy_account/list"]) {
    it(`${path} → FetchPolicyViolation, zero requests`, async () => {
      await expect(withFetchPolicy(DIRECT_FETCH_POLICY, () => devApiPost(path, {}, { apiKey: KEY }))).rejects.toBeInstanceOf(FetchPolicyViolation);
      expect(calls).toEqual([]);
    });
  }
  it("/v1/wallet/balance is reachable under the policy; any path is reachable without one", async () => {
    await withFetchPolicy(DIRECT_FETCH_POLICY, () => devApiPost("/v1/wallet/balance", {}, { apiKey: KEY }));
    await devApiPost("/v1/proxy_account/list", {}, { apiKey: KEY });
    expect(calls).toEqual(["https://api-m.novada.com/v1/wallet/balance", "https://api-m.novada.com/v1/proxy_account/list"]);
  });
});

describe("R1 — format=text conversion is linear on whitespace-heavy input", () => {
  const INPUTS: Array<[string, string]> = [
    ["40k whitespace-only lines", "  \t \n".repeat(40_000)],
    ["40k bullet markers without text", "-\n \n".repeat(40_000)],
    ["heading markers then whitespace", "#\n  \n".repeat(40_000)],
    ["100k unmatched [", "[".repeat(100_000)],
    ["30k unclosed link targets", "[a](x".repeat(30_000)],
  ];
  for (const [label, input] of INPUTS) {
    it(`${label}: < 1500 ms`, () => {
      const t0 = performance.now();
      markdownToText(input);
      expect(performance.now() - t0).toBeLessThan(1500);
    });
  }
  it("still converts: headings, bullets, links, emphasis", () => {
    expect(markdownToText("## Title\n- one\n  * two\n**bold** [link](https://a.example/x)")).toBe("Title\n  * one\n  * two\nbold link (https://a.example/x)");
  });
});

describe("R3 — a redirect is followed and labelled honestly", () => {
  it("extract shows final_url and uses it as the untrusted-content source", async () => {
    const out = await run("novada_extract", { url: "https://moved.example.com/" });
    expect(out).toContain("url: https://moved.example.com/");
    expect(out).toContain("final_url: https://newhome.example.org/");
    expect(out).toMatch(/BEGIN EXTERNAL CONTENT[^\n]*newhome\.example\.org/);
    const js = parse(await run("novada_extract", { url: "https://moved.example.com/", format: "json" }));
    expect(js.final_url).toBe("https://newhome.example.org/");
  });
  it("no final_url line when there was no redirect", async () => {
    const out = await run("novada_extract", { url: "https://short.example.com/" });
    expect(out).not.toContain("final_url:");
  });
  it("crawl re-bases on the root's final host and continues there", async () => {
    const js = parse(await run("novada_crawl", { url: "https://moved.example.com/", max_pages: 3, format: "json" }));
    expect(js.status).toBe("ok");
    expect(js.root_final_url).toBe("https://newhome.example.org/");
    expect(js.pages.map((p: { url: string }) => p.url)).toEqual(["https://newhome.example.org/", "https://newhome.example.org/guide"]);
  });
  it("map re-bases on the root's final host", async () => {
    const out = await run("novada_map", { url: "https://moved.example.com/" });
    expect(out).toContain("root_final_url: https://newhome.example.org/");
    expect(out).toContain("- https://newhome.example.org/guide");
  });
});

describe("R4 — the neutral re-throw keeps the original error for Sentry", () => {
  it("a non-Novada error → UNKNOWN, retryable:false, neutral text, original as cause", () => {
    const orig = new TypeError("Cannot read properties of undefined (reading 'x')");
    const out = neutralizePolicyError(orig) as NovadaError;
    expect(out).toBeInstanceOf(NovadaError);
    expect(out.code).toBe(NovadaErrorCode.UNKNOWN);
    expect(out.retryable).toBe(false);
    expect(out.message).toBe("The request could not be completed.");
    expect(out.agent_instruction).not.toMatch(/again/);
    expect((out as Error & { cause?: unknown }).cause).toBe(orig);
    expect(out.toAgentString()).not.toContain("Cannot read properties");
    expect(JSON.stringify(out)).not.toContain("Cannot read properties");
  });
  it("a NovadaError keeps code and retryable, gets neutral text, original as cause", () => {
    const orig = new NovadaError({ code: NovadaErrorCode.RATE_LIMITED, message: "upstream said slow down via product X", agent_instruction: "use tool Y", retryable: true });
    const out = neutralizePolicyError(orig) as NovadaError;
    expect([out.code, out.retryable]).toEqual([NovadaErrorCode.RATE_LIMITED, true]);
    expect(out.toAgentString()).not.toMatch(/product X|tool Y/);
    expect((out as Error & { cause?: unknown }).cause).toBe(orig);
  });
});

describe("R5 — pages that are not the content are never returned as content", () => {
  const rows: Array<[string, string, string | null]> = [
    ["PerimeterX press & hold (heuristic only, 40+ words)", "https://px.example.com/", "ambiguous_page"],
    ["DataDome JS interstitial", "https://dd.example.com/", "needs_javascript"],
    ["DataDome captcha", "https://ddc.example.com/", "check_page"],
    ["Cloudflare just-a-moment", "https://cfm.example.com/", "check_page"],
    ["Cloudflare blocked", "https://cfb.example.com/", "check_page"],
    ["MIRROR: a short real article", "https://short.example.com/", null],
    ["MIRROR: prose that mentions press & hold", "https://recorder.example.com/", null],
  ];
  for (const [label, url, reason] of rows) {
    it(`extract: ${label} → ${reason ?? "content"}`, async () => {
      const out = await run("novada_extract", { url, format: "json" });
      const js = parse(out);
      if (reason === null) { expect(js.status).toBe("ok"); return; }
      expect(js.status).toBe("failed");
      expect(js.reason_code).toBe(reason);
      expect(out).not.toMatch(/"content"/);
    });
  }
  it("ambiguous wording claims neither an access check nor JavaScript as THE cause", async () => {
    const js = parse(await run("novada_extract", { url: "https://px.example.com/", format: "json" }));
    expect(js.reason).toMatch(/does not look like its content/);
    expect(js.agent_instruction).toMatch(/could not be read with a plain HTTP request/);
    expect(js.reason).not.toMatch(/automated-access check page instead/);
  });
  it("crawl: the PerimeterX root fails closed with the same reason", async () => {
    expect(parse(await run("novada_crawl", { url: "https://px.example.com/", format: "json" })).reason_code).toBe("ambiguous_page");
  });
  it("map: the PerimeterX root (no links) fails closed, not 'no links found'", async () => {
    const out = await run("novada_map", { url: "https://px.example.com/" });
    expect(out).toMatch(/could not be mapped/);
    expect(out).toMatch(/does not look like its content/);
  });
});

describe("R5 round 4 — discriminator: structural signal AND a challenge signal", () => {
  const rows: Array<[string, string, string | null]> = [
    ["MIRROR: a short directory listing (structure only)", "https://files.example.com/pub/releases/", null],
    ["MIRROR: a short page with no title (structure only)", "https://hours.example.com/", null],
    ["MIRROR: a long article that contains 'access denied' (phrase only)", "https://help.example.com/access-denied", null],
    ["Akamai access-denied page served with HTTP 200 (structure + phrase + vendor)", "https://akamai.example.com/", "ambiguous_page"],
  ];
  for (const [label, url, reason] of rows) {
    it(`extract: ${label} → ${reason ?? "content"}`, async () => {
      const js = parse(await run("novada_extract", { url, format: "json" }));
      if (reason === null) { expect(js.status, JSON.stringify(js)).toBe("ok"); return; }
      expect(js.status).toBe("failed");
      expect(js.reason_code).toBe(reason);
    });
  }
  it("crawl: the directory listing is crawled as content", async () => {
    expect(parse(await run("novada_crawl", { url: "https://files.example.com/pub/releases/", max_pages: 1, format: "json" })).status).toBe("ok");
  });
});
