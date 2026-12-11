/**
 * Claude surface (2026-12-11) — S4: the DIRECT fetch policy (utils/fetch-policy.ts).
 *
 * Under withFetchPolicy(DIRECT_FETCH_POLICY) the 4 claude-surface tools route
 * through tools/plain_reader.ts, and the lowest fetch layer refuses proxy,
 * render (Web Unblocker) and browser fetches. Every HTTP request goes through a
 * recording axios adapter, so the assertions are about what would have left the
 * machine — not about which function was named.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "node:http";
import https from "node:https";
import axios, { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from "axios";

const connectOverCDP = vi.fn();
vi.mock("playwright-core", () => ({ chromium: { connectOverCDP }, default: { chromium: { connectOverCDP } } }));

import { dispatch } from "../../src/core.js";
import {
  withFetchPolicy,
  DIRECT_FETCH_POLICY,
  DIRECT_FETCH_USER_AGENT,
  FetchPolicyViolation,
} from "../../src/utils/fetch-policy.js";
import { fetchViaProxy, fetchWithRender } from "../../src/utils/http.js";
import { fetchViaBrowser } from "../../src/utils/browser.js";
import { novadaBrowser } from "../../src/tools/browser.js";
import { novadaExtract } from "../../src/tools/extract.js";

const WORDS = "Novada reference article about reading plain documents with a simple request and a clear answer for readers. ";
const STATIC_PAGE = `<!doctype html><html><head><title>Plain article</title></head><body><main><h1>Plain article</h1><p>${WORDS.repeat(30)}</p><a href="/docs/two">two</a><a href="/docs/three">three</a></main></body></html>`;
const JS_SHELL = `<!doctype html><html><head><title>App</title></head><body><div id="root"></div><script src="/static/app.js"></script></body></html>`;
const CHALLENGE = `<!doctype html><html><head><title>Just a moment...</title></head><body><div id="cf-browser-verification">Checking your browser before accessing the site.</div><script>window.__cf_chl_opt={cType:"managed"};</script></body></html>`;

type Fixture = { status: number; body: string; contentType?: string };
const FIXTURES: Record<string, Fixture> = {
  "https://static.example.com/": { status: 200, body: STATIC_PAGE },
  "https://static.example.com/docs/two": { status: 200, body: STATIC_PAGE },
  "https://static.example.com/docs/three": { status: 200, body: STATIC_PAGE },
  "https://shell.example.com/": { status: 200, body: JS_SHELL },
  "https://challenge.example.com/": { status: 503, body: CHALLENGE },
  "https://challenge200.example.com/": { status: 200, body: CHALLENGE },
  "https://denied.example.com/": { status: 403, body: "<html><body>Forbidden</body></html>" },
  "https://limited.example.com/": { status: 429, body: "<html><body>Too Many Requests</body></html>" },
};

const seen: InternalAxiosRequestConfig[] = [];
const recordingAdapter: AxiosAdapter = async (config) => {
  seen.push(config);
  const url = String(config.url);
  const wallet = /\/v1\/wallet\/balance$/.test(url)
    ? { status: 200, body: JSON.stringify({ code: 0, msg: "ok", data: { balance: 12.5, currency: "$" } }), contentType: "application/json" }
    : /\/v1\/wallet\/usage_record$/.test(url)
      ? { status: 200, body: JSON.stringify({ code: 0, msg: "ok", data: { count: 1, list: [{ created_at: 1765411200, remark: "Top-up", pay_money: 10 }] } }), contentType: "application/json" }
      : undefined;
  const fx = wallet ?? FIXTURES[url] ?? { status: 404, body: "not found" };
  const response = {
    data: fx.body,
    status: fx.status,
    statusText: String(fx.status),
    headers: { "content-type": fx.contentType ?? "text/html; charset=utf-8" },
    config,
    request: {},
  };
  const ok = config.validateStatus ? config.validateStatus(fx.status) : fx.status >= 200 && fx.status < 300;
  if (!ok) throw new AxiosError(`Request failed with status code ${fx.status}`, "ERR_BAD_RESPONSE", config, {}, response as never);
  return response as never;
};

const originalAdapter = axios.defaults.adapter;
beforeEach(() => {
  seen.length = 0;
  connectOverCDP.mockReset();
  axios.defaults.adapter = recordingAdapter;
  process.env.NOVADA_PROXY_USER = "fixture-user";
  process.env.NOVADA_PROXY_PASS = "fixture-pass";
  process.env.NOVADA_WEB_UNBLOCKER_KEY = "fixture-unblocker";
});
afterEach(() => {
  axios.defaults.adapter = originalAdapter;
});

const FORBIDDEN_HOSTS = /webunlocker\.novada\.com|scraper\.novada\.com|unblock|proxy/i;
function assertDirectOnly(): void {
  for (const c of seen) {
    const headers = c.headers as Record<string, unknown> | undefined;
    const ua = headers && (typeof (headers as { get?: unknown }).get === "function"
      ? (headers as unknown as { get(n: string): unknown }).get("User-Agent")
      : headers["User-Agent"]);
    expect(ua, `UA on ${c.url}`).toBe(DIRECT_FETCH_USER_AGENT);
    expect(c.proxy, `proxy on ${c.url}`).toBe(false);
    // fetchWithRetry's own keep-alive agents are plain node Agents; a proxy agent
    // (HttpsProxyAgent / HttpProxyAgent) has a different prototype.
    expect(c.httpAgent === undefined || Object.getPrototypeOf(c.httpAgent) === http.Agent.prototype, `httpAgent on ${c.url}`).toBe(true);
    expect(c.httpsAgent === undefined || Object.getPrototypeOf(c.httpsAgent) === https.Agent.prototype, `httpsAgent on ${c.url}`).toBe(true);
    expect(String(c.url)).not.toMatch(FORBIDDEN_HOSTS);
  }
  expect(connectOverCDP).not.toHaveBeenCalled();
}

/** SUCCESS_WHEN 6 word list, applied to model-visible plain-reader output. */
const BANNED = /proxy|residential|unblock|captcha|stealth|anti-bot|bypass|rotat|render="(render|browser)"|npx|local server|free credit|novada_(?!extract\b|crawl\b|map\b|account\b)[a-z_]+/i;

const run = (name: string, args: Record<string, unknown>) =>
  withFetchPolicy(DIRECT_FETCH_POLICY, () => dispatch(name, args, "fixture-api-key-0123456789"));

describe("S4 direct fetch policy — lowest-layer guard", () => {
  it("fetchViaProxy / fetchWithRender / fetchViaBrowser / novada_browser throw under the policy with zero requests", async () => {
    await withFetchPolicy(DIRECT_FETCH_POLICY, async () => {
      await expect(fetchViaProxy("https://static.example.com/", "k")).rejects.toBeInstanceOf(FetchPolicyViolation);
      await expect(fetchWithRender("https://static.example.com/", "k")).rejects.toBeInstanceOf(FetchPolicyViolation);
      await expect(fetchViaBrowser("https://static.example.com/", "k")).rejects.toBeInstanceOf(FetchPolicyViolation);
      await expect(novadaBrowser({ actions: [{ action: "navigate", url: "https://static.example.com/" }] } as never, "k")).rejects.toBeInstanceOf(FetchPolicyViolation);
    });
    expect(seen).toHaveLength(0);
    expect(connectOverCDP).not.toHaveBeenCalled();
  });

  it("the DEFAULT extract tool asked for render=\"render\" under the policy never reaches the render endpoint or a proxy", async () => {
    await withFetchPolicy(DIRECT_FETCH_POLICY, async () => {
      try { await novadaExtract({ url: "https://shell.example.com/", render: "render", format: "markdown" } as never, "k"); } catch { /* refused */ }
      try { await novadaExtract({ url: "https://shell.example.com/", render: "browser", format: "markdown" } as never, "k"); } catch { /* refused */ }
    });
    assertDirectOnly();
  });

  it("outside the policy the guard is inert (default behaviour unchanged)", async () => {
    await expect(fetchViaProxy("http://169.254.169.254/", "k")).rejects.not.toBeInstanceOf(FetchPolicyViolation);
  });
});

describe("S4 claude-surface tools over static / JS-shell / bot-challenge / 403 / 429 fixtures", () => {
  const PAGES = [
    ["static", "https://static.example.com/", true],
    ["js-shell", "https://shell.example.com/", false],
    ["bot-challenge (503)", "https://challenge.example.com/", false],
    ["bot-challenge (200)", "https://challenge200.example.com/", false],
    ["403", "https://denied.example.com/", false],
    ["429", "https://limited.example.com/", false],
  ] as const;

  for (const [label, url, readable] of PAGES) {
    it(`novada_extract — ${label}`, async () => {
      const out = await run("novada_extract", { url, render: "render", format: "markdown" });
      assertDirectOnly();
      expect(seen.length).toBeGreaterThan(0);
      if (readable) {
        expect(out).toContain("## Extracted Content");
        expect(out).toContain("Novada reference article");
      } else {
        expect(out).toContain("## Page could not be read");
        expect(out).toContain("plain HTTP request");
      }
      expect(out).not.toMatch(BANNED);
    });

    it(`novada_crawl — ${label}`, async () => {
      const out = await run("novada_crawl", { url, max_pages: 3, render: "render" });
      assertDirectOnly();
      expect(out).not.toMatch(BANNED);
      if (!readable) expect(out).toContain("could not be crawled");
    });

    it(`novada_map — ${label}`, async () => {
      const out = await run("novada_map", { url, limit: 10 });
      assertDirectOnly();
      expect(out).not.toMatch(BANNED);
    });
  }

  it("fixed User-Agent on every request — no rotation across 12 requests", async () => {
    for (let i = 0; i < 4; i++) await run("novada_extract", { url: "https://static.example.com/" });
    await run("novada_crawl", { url: "https://static.example.com/", max_pages: 3 });
    const uas = new Set(seen.map((c) => (c.headers as unknown as { get(n: string): unknown }).get?.("User-Agent") ?? (c.headers as Record<string, unknown>)["User-Agent"]));
    expect(seen.length).toBeGreaterThanOrEqual(6);
    expect([...uas]).toEqual([DIRECT_FETCH_USER_AGENT]);
  });

  it("a tool outside the 4 is refused under the policy with zero requests", async () => {
    for (const name of ["novada_scrape", "novada_search", "novada_proxy", "novada_unblock", "novada_browser", "novada_research"]) {
      await expect(run(name, { url: "https://static.example.com/", query: "x", platform: "x", operation: "x" })).rejects.toThrow(/not valid on this endpoint/);
    }
    expect(seen).toHaveLength(0);
  });
});

describe("S4/S6 novada_account under the policy — wallet balance only, neutral hints", () => {
  for (const [section, format] of [["balance", "card"], ["balance", "json"]] as const) {
    it(`section=${section} format=${format}: only the account API host, no catalog hints`, async () => {
      const out = await run("novada_account", { section, format });
      expect(seen.length).toBeGreaterThan(0);
      for (const c of seen) {
        expect(new URL(String(c.url)).hostname).toBe("api-m.novada.com");
        expect(c.proxy === undefined || c.proxy === false).toBe(true);
      }
      expect(out).not.toMatch(BANNED);
      expect(out).not.toMatch(/agent_instruction/);
      expect(out).not.toMatch(/section=(plans|traffic|summary)/);
    });
  }
  it("default section is balance", async () => {
    const out = await run("novada_account", {});
    expect(out).toContain("Wallet Balance");
    expect(seen.map((c) => new URL(String(c.url)).pathname)).toEqual(["/v1/wallet/balance"]);
  });
  it("every section other than balance (incl. usage, owner 2026-12-11) → the neutral invalid-argument text, zero requests", async () => {
    for (const section of ["usage", "summary", "plans", "traffic", "proxy_accounts"]) {
      const err = await run("novada_account", { section }).then(() => null, (e: unknown) => e as Error);
      expect(err, section).not.toBeNull();
      expect(err!.message).toMatch(/The request is not valid on this endpoint\./);
      expect(err!.message).not.toMatch(/usage|histor|summary|plans|traffic|balance/i);
    }
    expect(seen).toHaveLength(0);
  });
});
