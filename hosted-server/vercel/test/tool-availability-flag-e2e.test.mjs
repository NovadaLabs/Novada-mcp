/**
 * D4 (2026-12-21): flagging a tool as temporarily unavailable must NOT change
 * the hosted tool name set. Through the BUILT EC2 entrypoint (dist/server.mjs)
 * over real HTTP, tools/list on /mcp must list exactly the 29 names 0.9.58
 * served (pinned below AND cross-checked against the golden baseline captured
 * from production 0.9.58), and every flagged tool's listed description must
 * carry its dated notice.
 *
 * Same offline setup as openai-surface-e2e.test.mjs: a local Upstash-REST stub
 * holds the key-verification verdict for a fake key, so nothing leaves 127.0.0.1.
 * Skips (not fails) if dist/server.mjs is missing — run `npm run build:server`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { TOOL_AVAILABILITY_FLAGS } from "../vendor/novada-mcp/data/scraper_catalog.js";
import { availabilityFlagState, utcDateString } from "../vendor/novada-mcp/_core/description_surface.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const DIST_SERVER = join(ROOT, "dist", "server.mjs");
const KV_STUB = join(__dirname, "support", "kv-stub.mjs");
const GOLDEN_TOOLSLIST = join(ROOT, "..", "scripts", "golden", "baseline", "toolslist-default.json");
const FAKE_API_KEY = "e2eAvailabilityFlagKey0123456789"; // format-valid, never sent upstream — gitleaks:allow — synthetic test fixture, not a real key

/** The 29 tool names mcp.novada.com listed on 0.9.58 (tag v0.9.58 = 29a603e). Pinned: do not edit to make this pass. */
const HOSTED_0958_NAMES = [
  "novada_account", "novada_ai_monitor", "novada_crawl", "novada_discover", "novada_extract",
  "novada_map", "novada_monitor", "novada_proxy", "novada_proxy_account_create", "novada_proxy_account_list",
  "novada_research", "novada_scrape", "novada_scrape_amazon", "novada_scrape_bing", "novada_scrape_duckduckgo",
  "novada_scrape_facebook", "novada_scrape_github", "novada_scrape_google", "novada_scrape_instagram",
  "novada_scrape_linkedin", "novada_scrape_perplexity", "novada_scrape_tiktok", "novada_scrape_walmart",
  "novada_scrape_x", "novada_scrape_yandex", "novada_scrape_youtube", "novada_search", "novada_setup",
  "novada_static_ip_mgmt",
];

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function waitForLog(child, pattern, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let out = "";
    const onData = (chunk) => { out += chunk.toString(); if (pattern.test(out)) { cleanup(); resolve(); } };
    const onExit = (code) => { cleanup(); reject(new Error(`process exited (code=${code}) before ${pattern}; out=${out}`)); };
    const timer = setTimeout(() => { cleanup(); reject(new Error(`timed out waiting for ${pattern}; out=${out}`)); }, timeoutMs);
    function cleanup() { clearTimeout(timer); child.stdout.off("data", onData); child.off("exit", onExit); }
    child.stdout.on("data", onData);
    child.on("exit", onExit);
  });
}

async function kvCommand(kvBase, cmd) {
  const res = await fetch(kvBase, {
    method: "POST",
    headers: { authorization: "Bearer stub", "content-type": "application/json" },
    body: JSON.stringify(cmd),
  });
  return (await res.json()).result;
}

test("the pinned 29 names equal the golden tools/list captured from production 0.9.58", () => {
  const golden = JSON.parse(readFileSync(GOLDEN_TOOLSLIST, "utf8")).map((t) => t.name).sort();
  assert.equal(HOSTED_0958_NAMES.length, 29);
  assert.deepEqual(golden, [...HOSTED_0958_NAMES].sort());
});

const FAKE_DATE = join(__dirname, "support", "fake-date.mjs");
const SKIP = !existsSync(DIST_SERVER) && "dist/server.mjs missing — run npm run build:server";

/** Spawn KV stub + built server (optionally with its clock pinned by the fake-date preload), list /mcp, check. */
async function checkHostedListing({ fakeNow } = {}) {
  const kvPort = await getFreePort();
  const kv = spawn(process.execPath, [KV_STUB], { env: { PATH: process.env.PATH, KV_STUB_PORT: String(kvPort) }, stdio: ["ignore", "pipe", "pipe"] });
  const port = await getFreePort();
  let server;
  try {
    await waitForLog(kv, /listening on/);
    const kvBase = `http://127.0.0.1:${kvPort}`;
    const keyHash = createHash("sha256").update(FAKE_API_KEY).digest("hex");
    await kvCommand(kvBase, ["set", `tokver:${keyHash}`, JSON.stringify({ valid: true, verified: true }), "ex", 600]);
    server = spawn(process.execPath, [DIST_SERVER], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        HOST: "127.0.0.1",
        PORT: String(port),
        WEB_CONCURRENCY: "1",
        STUB_AUTH_WARNING_ACCEPTED: "true",
        KV_REST_API_URL: kvBase,
        KV_REST_API_TOKEN: "stub",
        CRON_SECRET: "dummy-test-cron-secret-not-real",
        OAUTH_ENC_KEY: Buffer.alloc(32, 9).toString("base64"),
        ...(fakeNow ? { NODE_OPTIONS: `--import=${pathToFileURL(FAKE_DATE).href}`, FAKE_NOW: fakeNow } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitForLog(server, /listening on/);
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${FAKE_API_KEY}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(res.status, 200, `tools/list: HTTP ${res.status} ${await res.clone().text()}`);
    const body = await res.json();
    assert.equal(body.error, undefined, JSON.stringify(body.error));
    const tools = body.result.tools;

    assert.deepEqual(tools.map((t) => t.name).sort(), [...HOSTED_0958_NAMES].sort(), "hosted tool name set changed vs 0.9.58");

    const today = fakeNow ? utcDateString(new Date(fakeNow)) : utcDateString();
    const byName = new Map(tools.map((t) => [t.name, t]));
    // 0.9.59 I6: a row is shown while "active" and, from day 31 after `since`, in the "stale" wording;
    // each shown row is asserted with the head of its own state, so this holds on any day.
    const HEAD = {
      active: (f) => `⚠️ Temporarily unavailable since ${f.since}: ${f.reason}.`,
      stale: (f) => `⚠️ Flagged temporarily unavailable on ${f.since}: ${f.reason}. Not re-checked since, so it may work again.`,
    };
    const shown = TOOL_AVAILABILITY_FLAGS.map((f) => ({ f, state: availabilityFlagState(f, today) })).filter(({ state }) => state in HEAD);
    assert.ok(shown.length > 0, "expected at least one shown (active or stale) flag row");
    if (fakeNow) assert.ok(shown.every(({ state }) => state === "stale"), `on ${today} every 2026-12-21 row is stale`);
    for (const { f, state } of shown) {
      const d = byName.get(f.tool)?.description ?? "";
      assert.ok(d.startsWith(HEAD[state](f)), `${f.tool} description lacks its ${state} notice: ${d.slice(0, 160)}`);
      assert.ok(d.includes(`Working alternative: ${f.fallback_tool}`), `${f.tool} description lacks its fallback`);
      assert.ok(byName.has(f.fallback_tool), `${f.tool}'s fallback ${f.fallback_tool} is not listed on /mcp`);
    }
    for (const t of tools) {
      if (!TOOL_AVAILABILITY_FLAGS.some((f) => f.tool === t.name)) {
        assert.doesNotMatch(t.description, /temporarily unavailable (?:since|on)|\{\{sibling/, `${t.name} carries a notice it should not`);
      }
    }
  } finally {
    server?.kill("SIGTERM");
    kv.kill("SIGTERM");
  }
}

test("hosted tools/list keeps the 0.9.58 name set and shows each flag", { skip: SKIP }, () => checkHostedListing());

// 0.9.59 I6 (RV-review F2): the same check on the first day the 2026-12-21 rows turn "stale" (day 31),
// with the server's clock pinned, so the assertion is proven independent of the wall clock.
test("I6: same name set and every flag still shown with the server clock pinned to 2027-01-21 (stale wording)", { skip: SKIP }, () => checkHostedListing({ fakeNow: "2027-01-21T00:00:00Z" }));
