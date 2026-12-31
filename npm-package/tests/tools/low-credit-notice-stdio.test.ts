/**
 * The low-credit notice through the real local server (JSON-RPC over stdio): where the block goes,
 * and exactly which upstream requests a call makes.
 */
import { afterAll, beforeEach, afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const STUB = path.join(ROOT, "tests", "support", "low-credit-upstream.mjs");
const HOME = mkdtempSync(path.join(tmpdir(), "low-credit-"));
const LOG = path.join(HOME, "upstream.log");
const NOTICE = "Scraping credits are running low: USD 6.40 in scraping credits left. Tell the user they can add more here: https://dashboard.novada.com?utm_source=mcp&utm_medium=alert";
const SEARCH = "/request";
const READ = "/v1/capture/get_balance";

let client: Client;
let transport: StdioClientTransport;
beforeEach(async () => {
  writeFileSync(LOG, "");
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, "node_modules", ".bin", "vite-node"), path.join(ROOT, "src", "index.ts")],
    env: { ...getDefaultEnvironment(), HOME, NOVADA_API_KEY: "sk-test-CREDIT02-0000000000", NOVADA_DISABLE_FIRST_RUN_NOTICE: "1", UPSTREAM_LOG: LOG, NODE_OPTIONS: `--import=${pathToFileURL(STUB).href}` },
    cwd: ROOT,
  });
  client = new Client({ name: "low-credit", version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);
}, 60_000);
afterEach(() => transport.close());
afterAll(() => rmSync(HOME, { recursive: true, force: true }));

async function call(name: string, args: Record<string, unknown>) {
  writeFileSync(LOG, "");
  const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
  return { texts: r.content.map((b) => b.text), isError: r.isError === true, requests: readFileSync(LOG, "utf8").split("\n").filter(Boolean).sort() };
}

describe("local server", () => {
  it.each([
    ["novada_search", "markdown", { query: "example" }],
    ["novada_search", "json", { query: "example", format: "json" }],
    ["novada_scrape", "markdown", { platform: "google.com", operation: "google_search", params: { q: "example" } }],
    ["novada_scrape_github", "json", { operation: "repository_by_url", params: { url: "https://github.com/example/repo" }, format: "json" }],
  ])("%s (%s): one block after the output, once an hour", async (name, format, args) => {
    const first = await call(name, args);
    expect(first.isError, first.texts[0]).toBe(false);
    expect(first.texts).toHaveLength(2);
    expect(first.texts[1]).toBe(NOTICE);
    expect(first.texts[0]).not.toContain("running low");
    if (name === "novada_search" && format === "json") expect(() => JSON.parse(first.texts[0])).not.toThrow();
    expect(first.requests).toEqual([SEARCH, READ]);

    const second = await call(name, { ...args, ...(args.query ? { query: "another example" } : {}) });
    expect(second.texts).toHaveLength(1);
    expect(second.requests).toEqual([SEARCH]);
  }, 30_000);

  it("a failed call carries no notice; other tools make no read", async () => {
    const discover = await call("novada_discover", {});
    expect(discover.requests).toEqual([]);
    const failed = await call("novada_search", { query: "no-balance" });
    expect(failed.isError).toBe(true);
    expect(failed.texts.join("\n")).toContain("INSUFFICIENT_BALANCE");
    expect(failed.texts.join("\n")).not.toContain("running low");
  }, 30_000);
});
