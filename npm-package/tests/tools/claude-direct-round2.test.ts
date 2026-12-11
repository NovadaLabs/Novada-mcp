/**
 * Claude surface — review round 1 fixes (CS-review.md F1 F2 F3 F4 F7 F11 F12).
 * Same recording-adapter pattern as claude-direct-fetch-policy.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import https from "node:https";
import axios, { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from "axios";
import { dispatch } from "../../src/core.js";
import { withFetchPolicy, DIRECT_FETCH_POLICY, DIRECT_FETCH_USER_AGENT, FetchPolicyViolation } from "../../src/utils/fetch-policy.js";
import { fetchWithRetry } from "../../src/utils/http.js";
import { NovadaError } from "../../src/_core/errors.js";

const WORDS = "Novada reference article about reading plain documents with a simple request and a clear answer for readers. ";
const ARTICLE = (links = "") => `<!doctype html><html><head><title>Plain article</title></head><body><main><h1>Plain article</h1><p><strong>Bold</strong> ${WORDS.repeat(30)}</p>${links}</main></body></html>`;
const CRA_SHELL = `<!doctype html><html><head><meta charset="utf-8"><title>React App</title></head><body><noscript>You need to enable JavaScript to run this app.</noscript><div id="root"></div><script src="/static/js/main.js"></script></body></html>`;
const CF_CHALLENGE = `<!doctype html><html><head><title>Just a moment...</title></head><body><div id="cf-browser-verification"></div><script>window.__cf_chl_opt={cType:"managed"};</script></body></html>`;

type Fx = { status: number; body: string; contentType?: string; finalUrl?: string; tls?: string };
const FX: Record<string, Fx> = {
  "https://site.example.com/": { status: 200, body: ARTICLE() },
  "https://site.example.com/docs": { status: 200, body: ARTICLE(`<a href="two">two</a>`), finalUrl: "https://site.example.com/docs/" },
  "https://site.example.com/docs/two": { status: 200, body: ARTICLE() },
  "https://spa.example.com/": { status: 200, body: CRA_SHELL },
  "https://cf.example.com/": { status: 200, body: CF_CHALLENGE },
  "https://selfsigned.example.com/": { status: 200, body: ARTICLE(), tls: "DEPTH_ZERO_SELF_SIGNED_CERT" },
  "https://hop.example.com/": { status: 200, body: ARTICLE(`<a href="/x">x</a>`), finalUrl: "https://elsewhere.example.org/" },
};
let walletMode: "ok" | "http401" | "biz11000" | "biz10002" = "ok";
const seen: InternalAxiosRequestConfig[] = [];
const adapter: AxiosAdapter = async (config) => {
  seen.push(config);
  const url = String(config.url);
  if (/\/v1\/wallet\//.test(url)) {
    const res = (status: number, data: unknown) => ({ data: JSON.stringify(data), status, statusText: String(status), headers: { "content-type": "application/json" }, config, request: {} });
    if (walletMode === "http401") {
      const r401 = res(401, { code: 401, msg: "unauthorized" });
      if (config.validateStatus && config.validateStatus(401)) return r401 as never;
      throw new AxiosError("Request failed with status code 401", "ERR_BAD_REQUEST", config, {}, r401 as never);
    }
    if (walletMode === "biz11000") return res(200, { code: 11000, msg: "apikey invalid" }) as never;
    if (walletMode === "biz10002") return res(200, { code: 10002, msg: "token invalid" }) as never;
    return res(200, { code: 0, msg: "ok", data: { balance: 3, currency: "$" } }) as never;
  }
  const fx = FX[url] ?? { status: 404, body: "not found" };
  if (fx.tls && (config.httpsAgent as { options?: { rejectUnauthorized?: boolean } } | undefined)?.options?.rejectUnauthorized !== false) {
    const cause = Object.assign(new Error("self-signed certificate"), { code: fx.tls });
    throw Object.assign(new AxiosError("self-signed certificate", fx.tls, config), { cause });
  }
  const response = { data: fx.body, status: fx.status, statusText: String(fx.status), headers: { "content-type": fx.contentType ?? "text/html" }, config, request: { res: { responseUrl: fx.finalUrl ?? url } } };
  if (fx.status >= 400) throw new AxiosError(`Request failed with status code ${fx.status}`, "ERR_BAD_RESPONSE", config, {}, response as never);
  return response as never;
};
const original = axios.defaults.adapter;
beforeEach(() => { seen.length = 0; walletMode = "ok"; axios.defaults.adapter = adapter; process.env.NOVADA_PROXY_USER = "fixture-user"; process.env.NOVADA_PROXY_PASS = "fixture-pass"; });
afterEach(() => { axios.defaults.adapter = original; });

const BANNED = /proxy|residential|unblock|captcha|stealth|anti-bot|bypass|rotat|render|npx|local server|free credit|section=|novada_(?!extract\b|crawl\b|map\b|account\b)[a-z_]+/i;
const KEY = "fixture-api-key-0123456789"; // gitleaks:allow — synthetic test fixture, not a real key
const run = (name: string, args: Record<string, unknown>) => withFetchPolicy(DIRECT_FETCH_POLICY, () => dispatch(name, args, KEY));
const uaOf = (c: InternalAxiosRequestConfig) => (c.headers as unknown as { get(n: string): unknown }).get?.("User-Agent") ?? (c.headers as Record<string, unknown>)["User-Agent"];

describe("F1 — errors escaping a policy handler are re-thrown with neutral text from one table", () => {
  for (const mode of ["http401", "biz11000", "biz10002"] as const) {
    it(`wallet rejects the key (${mode}) → INVALID_API_KEY, neutral agent text`, async () => {
      walletMode = mode;
      const err = await run("novada_account", {}).then(() => null, (e) => e);
      expect(err).toBeInstanceOf(NovadaError);
      expect((err as NovadaError).code).toBe("INVALID_API_KEY");
      const text = (err as NovadaError).toAgentString();
      expect(text).not.toMatch(BANNED);
      expect(text).toMatch(/dashboard\.novada\.com\/api-key/);
    });
  }
  it("INVALID_PARAMS raised inside a policy handler carries no catalog render/param text", async () => {
    const err = await run("novada_account", { section: "plans" }).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(NovadaError);
    expect((err as NovadaError).toAgentString()).not.toMatch(BANNED);
  });
  it("a refused tool name under the policy is neutral too", async () => {
    const err = await run("novada_unblock", { url: "https://site.example.com/" }).then(() => null, (e) => e);
    expect((err as NovadaError).toAgentString()).not.toMatch(BANNED);
  });
});

describe("F2 — no insecure-TLS retry under the policy; every request size-capped", () => {
  it("a TLS certificate error → exactly 1 request and reason tls", async () => {
    const out = await run("novada_extract", { url: "https://selfsigned.example.com/", format: "json" });
    expect(seen).toHaveLength(1);
    expect(JSON.parse(out.replace(/^[^{]*/, "")).reason_code).toBe("tls");
  });
  it("maxContentLength / maxBodyLength are 10 MB on every request under the policy (caller cannot lift them)", async () => {
    await withFetchPolicy(DIRECT_FETCH_POLICY, () => fetchWithRetry("https://site.example.com/", { maxContentLength: -1, maxBodyLength: -1 }, 0));
    await run("novada_crawl", { url: "https://site.example.com/", max_pages: 2 });
    expect(seen.length).toBeGreaterThan(1);
    for (const c of seen) { expect(c.maxContentLength).toBe(10 * 1024 * 1024); expect(c.maxBodyLength).toBe(10 * 1024 * 1024); }
  });
});

describe("F3 — explicit directFetch flag routes to the plain reader even without the async context", () => {
  it("dispatch(..., { directFetch: true }) with NO withFetchPolicy → fixed UA, no proxy agent, plain reader output", async () => {
    const out = await dispatch("novada_extract", { url: "https://site.example.com/" }, KEY, { directFetch: true } as never);
    expect(out).toContain("## Extracted Content");
    expect(seen.length).toBeGreaterThan(0);
    for (const c of seen) {
      expect(uaOf(c)).toBe(DIRECT_FETCH_USER_AGENT);
      expect(c.proxy).toBe(false);
      expect(c.httpsAgent === undefined || Object.getPrototypeOf(c.httpsAgent) === https.Agent.prototype).toBe(true);
    }
  });
  it("directFetch flag without the context still refuses other tools", async () => {
    await expect(dispatch("novada_search", { query: "x" }, KEY, { directFetch: true } as never)).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });
});

describe("F4 — caller-supplied proxy / agent is refused at the fetch layer (http.ts applyFetchPolicy)", () => {
  it("httpsAgent from the caller → FetchPolicyViolation, zero requests", async () => {
    await expect(withFetchPolicy(DIRECT_FETCH_POLICY, () => fetchWithRetry("https://site.example.com/", { httpsAgent: new https.Agent() }, 0))).rejects.toBeInstanceOf(FetchPolicyViolation);
    expect(seen).toHaveLength(0);
  });
  it("proxy config from the caller → FetchPolicyViolation, zero requests", async () => {
    await expect(withFetchPolicy(DIRECT_FETCH_POLICY, () => fetchWithRetry("https://site.example.com/", { proxy: { host: "gw.example.net", port: 7777, protocol: "http" } }, 0))).rejects.toBeInstanceOf(FetchPolicyViolation);
    expect(seen).toHaveLength(0);
  });
});

describe("F7 — check-page wording only on definitive challenge markers", () => {
  it("a JS-only SPA shell → needs_javascript (extract, crawl, map)", async () => {
    const ex = await run("novada_extract", { url: "https://spa.example.com/", format: "json" });
    expect(JSON.parse(ex.replace(/^[^{]*/, "")).reason_code).toBe("needs_javascript");
    const cr = await run("novada_crawl", { url: "https://spa.example.com/", format: "json" });
    expect(JSON.parse(cr.replace(/^[^{]*/, "")).reason_code).toBe("needs_javascript");
    const mp = await run("novada_map", { url: "https://spa.example.com/" });
    expect(mp).not.toMatch(/check page/);
  });
  it("a definitive challenge page → check_page", async () => {
    const ex = await run("novada_extract", { url: "https://cf.example.com/", format: "json" });
    expect(JSON.parse(ex.replace(/^[^{]*/, "")).reason_code).toBe("check_page");
  });
});

describe("F11 — format text returns text", () => {
  it("no markdown heading / bold markers in format=text", async () => {
    const out = await run("novada_extract", { url: "https://site.example.com/", format: "text" });
    const body = out.split("<!-- BEGIN EXTERNAL CONTENT")[1] ?? "";
    expect(body.length).toBeGreaterThan(100);
    expect(body).not.toMatch(/^#{1,6}\s/m);
    expect(body).not.toMatch(/\*\*/);
  });
});

describe("F12 — links resolve against the final URL after redirects", () => {
  it("/docs → /docs/: relative link 'two' resolves to /docs/two", async () => {
    const out = await run("novada_crawl", { url: "https://site.example.com/docs", max_pages: 3 });
    expect(seen.map((c) => String(c.url))).toContain("https://site.example.com/docs/two");
  });
  // Re-review R3 (round 3): a root that changes host is RE-BASED on its final URL (no dead end) —
  // the crawl continues on the site it landed on, and pages are labelled with their final URL.
  it("a crawl root that redirects to another host is re-based on the final host", async () => {
    const js = JSON.parse((await run("novada_crawl", { url: "https://hop.example.com/", max_pages: 3, format: "json" })).replace(/^[^{]*/, ""));
    expect(js.status).toBe("ok");
    expect(js.root_final_url).toBe("https://elsewhere.example.org/");
    expect(js.pages[0].url).toBe("https://elsewhere.example.org/");
    expect(seen.map((c) => String(c.url))).toContain("https://elsewhere.example.org/x");
    expect(seen.map((c) => String(c.url))).not.toContain("https://hop.example.com/x");
  });
});
