/**
 * With no scraping credits left (upstream code 11004), every tool that carries the low-credit notice
 * fails with the one insufficient-balance error, also the tools that run several searches inside.
 * Any other inner failure keeps its own text. Only the HTTP adapter is replaced.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import axios from "axios";
import { dispatch } from "../../src/core.js";
import { makeNovadaError, NovadaErrorCode, stripToolFailureMark } from "../../src/_core/errors.js";
import { LEDGER_TOOL_NAMES } from "../../src/tools/registry.js";

const KEY = "sk-test-NOCREDIT";
const NO_BALANCE = { code: 11004, msg: "Insufficient balance", data: null };
const DOWN = { code: 500, msg: "server error", data: null };
const FOUND = { code: 0, data: { code: 200, data: { json: [{ rest: { organic_results: [{ title: "Example claim evidence", url: "https://example.com", description: "The example claim evidence is good" }] } }] } } };
const INSTRUCTION = makeNovadaError(NovadaErrorCode.INSUFFICIENT_BALANCE, "x").agent_instruction;

let reply: (n: number) => unknown;
const realAdapter = axios.defaults.adapter;
beforeEach(() => {
  let n = 0;
  axios.defaults.adapter = async (config) => ({ status: 200, statusText: "OK", headers: {}, config, data: reply(n++) });
});
afterEach(() => { axios.defaults.adapter = realAdapter; });

const ARGS: Record<string, Record<string, unknown>> = {
  novada_search: { query: "example" },
  novada_scrape: { platform: "google.com", operation: "google_search", params: { q: "example" } },
  novada_scrape_github: { operation: "repository_by_url", params: { url: "https://github.com/example/repo" } },
  novada_verify: { claim: "example claim evidence" },
  novada_ai_monitor: { brand: "Example", models: ["chatgpt", "claude"] },
};
const call = async (tool: string) => stripToolFailureMark(await dispatch(tool, ARGS[tool], KEY));

describe("no scraping credits", () => {
  it("the table covers the notice set (the platform scrapers share one handler)", () => {
    const kind = (t: string) => (t.startsWith("novada_scrape_") ? "novada_scrape_github" : t);
    expect([...new Set(LEDGER_TOOL_NAMES.capture.map(kind))].sort()).toEqual(Object.keys(ARGS).sort());
  });
  it.each(Object.keys(ARGS))("%s: the insufficient-balance error, with its top-up link and no retry", async (tool) => {
    reply = () => NO_BALANCE;
    await expect(call(tool)).rejects.toMatchObject({ code: NovadaErrorCode.INSUFFICIENT_BALANCE, retryable: false, agent_instruction: INSTRUCTION });
    expect(INSTRUCTION).toContain("Top up at https://dashboard.novada.com");
  });
});

describe("any other inner failure keeps its text", () => {
  it("novada_verify", async () => {
    reply = () => DOWN;
    expect(await call("novada_verify")).toContain("likely a temporary upstream issue (timeout, rate-limit, or DNS)");
    reply = () => ({ code: 11006, msg: "not activated" });
    expect(await call("novada_verify")).toContain("The Scraper API (which powers search) is not activated on this API key");
  });
  it("novada_ai_monitor", async () => {
    reply = () => DOWN;
    expect(await call("novada_ai_monitor")).toContain("**All 2 searches failed or timed out.** This is a service issue");
    reply = () => ({ code: 50001, msg: "auth" });
    expect(await call("novada_ai_monitor")).toContain("**All searches failed: invalid or missing API key.**");
  });
  it.each(["novada_verify", "novada_ai_monitor"])("%s: credits that run out part-way keep the result that was found", async (tool) => {
    reply = (n) => (n === 0 ? FOUND : NO_BALANCE);
    expect(await call(tool)).toMatch(/verdict:|mentions_found: 1/);
  });
});
