/**
 * With no scraping credits left (upstream code 11004), every tool that spends them reports that cause
 * with the one insufficient-balance error, also the tools that make several billed calls inside and word
 * their own failures. The rule (throwIfOutOfCredits): no inner call succeeded, and at least one was
 * refused for the balance. Any other failure, and a partial success, keep their own text.
 * Only the HTTP adapter is replaced. The Web Unblocker rows assume it refuses with the envelope the
 * scraper, search and browser APIs were seen to send; its own reply at 0 has not been recorded.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import axios, { AxiosError, type InternalAxiosRequestConfig } from "axios";
import { dispatch } from "../../src/core.js";
import { makeNovadaError, NovadaErrorCode, stripToolFailureMark, throwIfOutOfCredits } from "../../src/_core/errors.js";
import { LEDGER_TOOL_NAMES } from "../../src/tools/registry.js";

const KEY = "sk-test-NOCREDIT";
const NO_BALANCE = { code: 11004, msg: "Insufficient balance", data: null };
const DOWN = { code: 500, msg: "server error", data: null };
const EMPTY = { code: 0, data: { code: 200, data: { json: [{ rest: { organic_results: [] } }] } } };
const FOUND = { code: 0, data: { code: 200, data: { json: [{ rest: { organic_results: [{ title: "Example claim evidence", url: "https://example.com/found", description: "The example claim evidence is good" }] } }] } } };
const RENDER_FAILED = { code: 0, data: { code: 400, msg: "render failed" } };
const PAGE = `<!doctype html><html><head><title>Example</title></head><body><main><h1>Example</h1><p>${"Example claim evidence text with enough different words to count as a page. ".repeat(20)}</p></main></body></html>`;
const INSTRUCTION = makeNovadaError(NovadaErrorCode.INSUFFICIENT_BALANCE, "x").agent_instruction;
const REFUSED = { code: NovadaErrorCode.INSUFFICIENT_BALANCE, retryable: false, agent_instruction: INSTRUCTION };

/** Replies of the scraper/search API and of the Web Unblocker, by call number; `site` = a direct or proxied page fetch. */
let billed: (n: number) => unknown;
let site: "blocked" | "page";
const realAdapter = axios.defaults.adapter;
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "no-credit-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("NOVADA_API_KEY", KEY);
  vi.spyOn(console, "error").mockImplementation(() => {});
  site = "blocked";
  let n = 0;
  axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    const reply = (status: number, data: unknown, type = "application/json") => ({ status, statusText: "", headers: { "content-type": type }, config, data });
    if (/^(scraper|webunlocker)\.novada\.com$/.test(new URL(String(config.url)).hostname)) return reply(200, billed(n++));
    if (site === "page") return reply(200, PAGE, "text/html");
    const response = reply(403, "Forbidden", "text/html");
    throw new AxiosError("Request failed with status code 403", "ERR_BAD_REQUEST", config, {}, response as never);
  };
});
afterEach(() => {
  axios.defaults.adapter = realAdapter;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

/** Tools whose billed inner calls are searches or scrapes. */
const SEARCH_TOOLS: Record<string, Record<string, unknown>> = {
  novada_search: { query: "example" },
  novada_scrape: { platform: "google.com", operation: "google_search", params: { q: "example" } },
  novada_scrape_github: { operation: "repository_by_url", params: { url: "https://github.com/example/repo" } },
  novada_verify: { claim: "example claim evidence" },
  novada_ai_monitor: { brand: "Example", models: ["chatgpt", "claude"] },
  novada_research: { question: "What is the example claim evidence?" },
};
/** Tools whose billed inner calls are page renders. */
const RENDER_TOOLS: Record<string, Record<string, unknown>> = {
  novada_extract: { url: "https://example.com/a", render: "render" },
  "novada_extract, auto mode": { url: "https://example.com/b" },
  "novada_extract, several URLs": { url: ["https://example.com/c", "https://example.com/d"], render: "render" },
  novada_crawl: { url: "https://example.com/e", render: "render", max_pages: 2 },
  novada_monitor: { url: "https://example.com/f" },
  novada_site_copy: { url: "https://example.com/g", render: "render", max_pages: 1 },
};
const ALL = { ...SEARCH_TOOLS, ...RENDER_TOOLS };
const call = async (row: string) => stripToolFailureMark(await dispatch(row.split(",")[0], ALL[row], KEY));
/** The text a caller would see, for a tool that returns its failure or throws it. */
const textOf = (row: string) => call(row).catch((e: Error) => e.message);

describe("no credits", () => {
  it("the tables cover every registered tool that spends scraping credits (the platform scrapers share one handler)", () => {
    const kind = (t: string) => (t.startsWith("novada_scrape_") ? "novada_scrape_github" : t);
    const spending = [...LEDGER_TOOL_NAMES.capture, ...LEDGER_TOOL_NAMES.mixed].map(kind);
    expect([...new Set(Object.keys(ALL).map((r) => r.split(",")[0]))].sort()).toEqual([...new Set(spending)].sort());
  });
  it.each(Object.keys(ALL))("%s: the insufficient-balance error, with its top-up link and no retry", async (row) => {
    // site_copy finds its page list with plain fetches first
    if (row === "novada_site_copy") site = "page";
    billed = () => NO_BALANCE;
    await expect(call(row)).rejects.toMatchObject(REFUSED);
    expect(INSTRUCTION).toContain("Top up at https://dashboard.novada.com");
  });
  it("novada_search: also when the first engine is down and the others refuse", async () => {
    billed = (n) => (n < 2 ? DOWN : NO_BALANCE); // the first engine is tried twice
    await expect(call("novada_search")).rejects.toMatchObject(REFUSED);
  });
});

describe("any other failure keeps its text", () => {
  it.each([
    ["novada_search", "Search temporarily unavailable on every engine tried"],
    ["novada_verify", "likely a temporary upstream issue (timeout, rate-limit, or DNS)"],
    ["novada_ai_monitor", "**All 2 searches failed or timed out.** This is a service issue"],
    ["novada_research", "All search queries returned 0 results — likely a temporary upstream issue"],
  ])("%s, search down", async (row, text) => {
    billed = () => DOWN;
    expect(await textOf(row)).toContain(text);
  });
  it.each([
    ["novada_verify", "The Scraper API (which powers search) is not activated on this API key"],
    ["novada_ai_monitor", "**All searches failed: invalid or missing API key.**"],
    ["novada_research", "The Scraper API (which powers search) is not activated on this API key"],
  ])("%s, key refused", async (row, text) => {
    billed = () => ({ code: 50001, msg: "auth" });
    expect(await textOf(row)).toContain(text);
  });
  it.each([
    ["novada_extract", "## Extract Failed"], ["novada_extract, auto mode", "tiers failed"], ["novada_extract, several URLs", "successful:0 | failed:2"],
    ["novada_crawl", "no pages could be fetched"], ["novada_monitor", "## Monitor: Error"], ["novada_site_copy", "pages_written: 0"],
  ])("%s, render failed", async (row, text) => {
    if (row === "novada_site_copy") site = "page";
    billed = () => RENDER_FAILED;
    expect(await textOf(row)).toContain(text);
  });
});

describe("a partial success keeps its result", () => {
  it.each([
    ["novada_verify", /verdict:/], ["novada_ai_monitor", /mentions_found: 1/], ["novada_research", /https:\/\/example\.com\/found/],
  ])("%s: the credits run out after the first search", async (row, text) => {
    billed = (n) => (n === 0 ? FOUND : NO_BALANCE);
    expect(await call(row)).toMatch(text);
  });
  it.each([["novada_search", "Search temporarily unavailable"], ["novada_verify", "Verdict"], ["novada_research", "Research Incomplete"]])("%s: a search that worked and found nothing is not a refusal", async (row, text) => {
    billed = (n) => (row === "novada_search" ? (n < 2 ? DOWN : n === 2 ? EMPTY : NO_BALANCE) : n === 0 ? EMPTY : NO_BALANCE);
    expect(await textOf(row)).toMatch(new RegExp(text, "i"));
  });
  it("novada_extract, several URLs: one page read", async () => {
    billed = (n) => (n === 0 ? { code: 0, data: { code: 200, html: PAGE } } : NO_BALANCE);
    expect(await call("novada_extract, several URLs")).toContain("successful:1 | failed:1");
  });
  it("novada_search with a page extract: the refused page is an extract_error, the results stay", async () => {
    billed = (n) => (n === 0 ? FOUND : NO_BALANCE);
    const json = JSON.parse(stripToolFailureMark(await dispatch("novada_search", { query: "example extract", format: "json", enrich_top: true }, KEY))) as { status: string; results: Array<{ extract_error?: string }> };
    expect(json.status).toBe("partial");
    expect(json.results[0].extract_error).toContain("Insufficient balance");
  });
});

describe("Web Unblocker: the balance message only counts when no page came back", () => {
  const reply = (code: number, html?: string) => ({ code: 0, data: { code, msg: "note: insufficient balance", ...(html === undefined ? {} : { html }) } });
  // its own URL per case: a page that was read is cached for the session
  const render = (path: string) => dispatch("novada_extract", { url: `https://example.com/render-${path}`, render: "render" }, KEY);
  it("a page with that message is a success", async () => {
    billed = () => reply(200, PAGE);
    expect(await render("page")).toContain("Example claim evidence text");
  });
  it.each([["absent", undefined], ["empty", ""]])("html %s: the balance error", async (name, html) => {
    billed = () => reply(200, html);
    await expect(render(name)).rejects.toMatchObject(REFUSED);
  });
  it("code 11004 is a refusal whatever comes with it", async () => {
    billed = () => ({ code: 0, data: { code: 11004, msg: "", html: PAGE } });
    await expect(render("code")).rejects.toMatchObject(REFUSED);
  });
});

it("throwIfOutOfCredits: only when nothing succeeded", () => {
  const refused = makeNovadaError(NovadaErrorCode.INSUFFICIENT_BALANCE, "x");
  const other = makeNovadaError(NovadaErrorCode.API_DOWN, "y");
  expect(() => throwIfOutOfCredits([other, refused])).toThrow(refused);
  expect(() => throwIfOutOfCredits([other, refused], 1)).not.toThrow();
  expect(() => throwIfOutOfCredits([other, undefined, "Insufficient balance"])).not.toThrow();
  expect(() => throwIfOutOfCredits([])).not.toThrow();
});
