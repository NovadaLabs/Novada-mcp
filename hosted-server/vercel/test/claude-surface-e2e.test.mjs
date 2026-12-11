/**
 * Claude surface (2026-12-11) — e2e over raw HTTP against the BUILT server
 * (dist/server.mjs), KV stub, recording upstream stub, local telemetry sink.
 *
 *   S2  /claude/mcp lists exactly the 4 tools for API-key and every OAuth
 *       client (claude.ai, chatgpt.com, loopback) — the path wins.
 *   S3  every other tool name → not-enabled, zero upstream requests.
 *   S4  (hosted) extract fetches with the fixed UA, no proxy, no footer.
 *   S6  word scan of every model-visible text actually served.
 *   S7  OAuth discovery for /claude/mcp, DCR→token→tools/list, /mcp 401
 *       unchanged, rate limit, telemetry rows tagged surface=claude.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  startHostedServer, oauthToken, rpc, INIT_PARAMS, FAKE_API_KEY,
  CHATGPT_REDIRECT, CLAUDE_AI_REDIRECT, CLAUDE_CODE_REDIRECT,
} from "./support/surface-harness.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const STUB = pathToFileURL(join(__dirname, "support", "stub-upstream-recording.mjs")).href;
const CLAUDE = "/claude/mcp";
const FOUR = ["novada_account", "novada_crawl", "novada_extract", "novada_map"];
const FIXED_UA = "Mozilla/5.0 (compatible; NovadaWebReader/1.0; +https://www.novada.com)";
const REFUSED = [
  "novada_unblock", "novada_health", "novada_proxy", "novada_proxy_residential", "novada_proxy_account_list",
  "novada_scrape", "novada_scrape_google", "novada_scrape_amazon", "novada_search", "novada_research",
  "novada_browser", "novada_browser_flow", "novada_verify", "novada_discover", "novada_setup", "novada_site_copy",
];
/** SUCCESS_WHEN 6 word list (+ billing claims, coordinator item 2). */
const BANNED = /proxy|residential|unblock|captcha|stealth|anti-bot|bypass|rotat|render="(render|browser)"|npx|local (mcp )?server|free credit|novada_(?!extract\b|crawl\b|map\b|account\b)[a-z_]+/i;
const BILLING = /\bbill|charg/i;

let srv, upstreamLog, telemetry = [], sink, scanned = {};
const upstream = () => (existsSync(upstreamLog) ? readFileSync(upstreamLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const resetUpstream = () => writeFileSync(upstreamLog, "");
const call = (bearer, name, args = {}, headers = {}, path = CLAUDE) =>
  rpc(srv.base, path, bearer, "tools/call", { name, arguments: args }, headers);
const textOf = (r) => (r.json?.result?.content ?? []).map((c) => c.text).join("\n");

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-surface-"));
  upstreamLog = join(dir, "upstream.jsonl");
  writeFileSync(upstreamLog, "");
  sink = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      if (req.url.startsWith("/rest/v1/mcp_events")) { try { const j = JSON.parse(body); telemetry.push(...(Array.isArray(j) ? j : [j])); } catch { /* ignore */ } }
      res.writeHead(201, { "content-type": "application/json" }); res.end("[]");
    });
  });
  await new Promise((r) => sink.listen(0, "127.0.0.1", r));
  srv = await startHostedServer({
    NODE_OPTIONS: `--import ${STUB}`,
    UPSTREAM_LOG: upstreamLog,
    RATE_LIMIT_PER_MIN: "5",
    TELEMETRY_SUPABASE_URL: `http://127.0.0.1:${sink.address().port}`,
    TELEMETRY_SUPABASE_KEY: "test-sink-key",
  });
});
after(() => { srv?.stop(); sink?.close(); });

// ── S2 ───────────────────────────────────────────────────────────────────────
test("S2: /claude/mcp lists exactly the 4 tools for an API-key caller", async () => {
  const r = await rpc(srv.base, CLAUDE, FAKE_API_KEY, "tools/list");
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.result.tools.map((t) => t.name).sort(), FOUR);
  scanned["tools/list"] = r.text;
});

for (const [label, redirect] of [["claude.ai", CLAUDE_AI_REDIRECT], ["chatgpt.com", CHATGPT_REDIRECT], ["loopback (Claude Code)", CLAUDE_CODE_REDIRECT]]) {
  test(`S2/S7: OAuth DCR→authorize→token→tools/list on /claude/mcp — ${label} client gets the same 4 (path wins)`, async () => {
    const token = await oauthToken(srv.base, redirect, { resource: `${srv.base}${CLAUDE}` });
    const r = await rpc(srv.base, CLAUDE, token, "tools/list");
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.result.tools.map((t) => t.name).sort(), FOUR);
    if (label === "chatgpt.com") {
      // The same token on /mcp still gets the openai surface (client mapping unchanged there).
      const d = await rpc(srv.base, "/mcp", token, "tools/list");
      const openaiSnap = JSON.parse(readFileSync(join(__dirname, "fixtures", "surface-snapshots", "openai-oauth-chatgpt.tools-list.json"), "utf8"));
      const snapNames = openaiSnap.result.tools.map((t) => t.name);
      assert.deepEqual(d.json.result.tools.map((t) => t.name), snapNames, "openai surface on /mcp unchanged");
    }
  });
}

test("S2/S4: schemas expose no render/browser/proxy option and only the listed params", async () => {
  const r = await rpc(srv.base, CLAUDE, FAKE_API_KEY, "tools/list");
  const allowed = {
    novada_extract: ["url", "format", "max_chars", "clean"],
    novada_crawl: ["url", "max_pages", "strategy", "select_paths", "exclude_paths", "format"],
    novada_map: ["url", "search", "limit", "include_subdomains", "max_depth"],
    novada_account: ["section", "format", "start_time", "end_time", "page", "page_size"],
  };
  for (const t of r.json.result.tools) {
    assert.deepEqual(Object.keys(t.inputSchema.properties).sort(), [...allowed[t.name]].sort(), t.name);
    assert.doesNotMatch(JSON.stringify(t.inputSchema), /render|browser|proxy|stealth|unblock/i, t.name);
  }
  const acct = r.json.result.tools.find((t) => t.name === "novada_account");
  assert.deepEqual(acct.inputSchema.properties.section.enum, ["balance", "usage"]);
});

// ── S3 ───────────────────────────────────────────────────────────────────────
test("S3: every other tool name is refused on /claude/mcp with zero upstream requests", async () => {
  resetUpstream();
  for (const name of REFUSED) {
    const r = await call(FAKE_API_KEY, name, { url: "https://static.example.com/", query: "x" });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.result.isError, true, name);
    const text = textOf(r);
    assert.match(text, /TOOL_NOT_ENABLED/);
    assert.ok(!text.includes(name), `refusal text must not echo ${name}`);
    scanned["not-enabled"] = text;
  }
  assert.deepEqual(upstream(), []);
});

test("S3: unlisted params / out-of-enum values are refused before dispatch (zero upstream)", async () => {
  resetUpstream();
  const cases = [
    ["novada_extract", { url: "https://static.example.com/", render: "render" }],
    ["novada_extract", { url: "https://static.example.com/", render: "browser" }],
    ["novada_crawl", { url: "https://static.example.com/", render: "render" }],
    ["novada_map", { url: "https://static.example.com/", render: "render" }],
    ["novada_account", { section: "summary" }],
    ["novada_account", { section: "plans" }],
  ];
  for (const [name, args] of cases) {
    const r = await call(FAKE_API_KEY, name, args);
    assert.equal(r.json.result.isError, true, `${name} ${JSON.stringify(args)}`);
    assert.match(textOf(r), /INVALID_PARAMS/);
    scanned[`invalid-${name}`] = textOf(r);
  }
  assert.deepEqual(upstream(), []);
});

// ── S4 (hosted) ──────────────────────────────────────────────────────────────
test("S4: extract on /claude/mcp — one direct GET with the fixed UA, no proxy, no billing footer", async () => {
  resetUpstream();
  const r = await call(FAKE_API_KEY, "novada_extract", { url: "https://static.example.com/" });
  const text = textOf(r);
  assert.match(text, /## Extracted Content/);
  assert.doesNotMatch(text, /gateway:/);
  const reqs = upstream();
  assert.deepEqual(reqs.map((q) => q.url), ["https://static.example.com/"]);
  for (const q of reqs) {
    assert.equal(q.ua, FIXED_UA);
    assert.equal(q.proxy, false);
    assert.ok(q.httpsAgent === null || q.httpsAgent === "Agent", `agent ${q.httpsAgent}`);
  }
  scanned["extract-ok-hints"] = text.split("\n").filter((l) => !l.startsWith("Plain fixture")).join("\n");
});

test("S4/S6: a blocked page (403) → honest failure that suggests nothing else", async () => {
  resetUpstream();
  const r = await call(FAKE_API_KEY, "novada_extract", { url: "https://denied.example.com/" });
  const text = textOf(r);
  assert.equal(r.json.result.isError, true);
  assert.match(text, /could not be read/);
  assert.equal(upstream().length, 1);
  scanned["blocked"] = text;
});

test("S6: novada_account on /claude/mcp — wallet data, account API host only", async () => {
  resetUpstream();
  const r = await call(FAKE_API_KEY, "novada_account", {});
  const text = textOf(r);
  assert.match(text, /Wallet Balance/);
  for (const q of upstream()) assert.match(q.url, /^https:\/\/api-m\.novada\.com\//);
  scanned["account"] = text;
});

// ── S7 ───────────────────────────────────────────────────────────────────────
test("S7: 401 on /claude/mcp carries resource_metadata for /claude/mcp; that document is served", async () => {
  const r = await rpc(srv.base, CLAUDE, null, "tools/list");
  assert.equal(r.status, 401);
  const www = r.headers.get("www-authenticate");
  assert.match(www, /resource_metadata="[^"]*\/\.well-known\/oauth-protected-resource\/claude\/mcp"/);
  scanned["401"] = r.text;
  assert.doesNotMatch(r.text, BILLING, "no billing claim on the claude 401");
  const doc = await fetch(`${srv.base}/.well-known/oauth-protected-resource/claude/mcp`);
  assert.equal(doc.status, 200);
  const j = await doc.json();
  assert.match(j.resource, /\/claude\/mcp$/);
  assert.equal(j.authorization_servers.length, 1);
  const as = await fetch(`${srv.base}/.well-known/oauth-authorization-server/claude/mcp`);
  assert.equal(as.status, 200);
});

test("S7: /mcp 401 and discovery unchanged", async () => {
  const r = await rpc(srv.base, "/mcp", null, "tools/list");
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate"), /resource_metadata="[^"]*\/\.well-known\/oauth-protected-resource\/mcp"/);
  assert.match(r.text, /bills each call to your own Novada balance/);
  const j = await (await fetch(`${srv.base}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.match(j.resource, /\/mcp$/);
  assert.doesNotMatch(j.resource, /claude/);
});

test("S6: initialize on /claude/mcp — instructions name only the 4 tools", async () => {
  const r = await rpc(srv.base, CLAUDE, FAKE_API_KEY, "initialize", INIT_PARAMS);
  assert.equal(r.status, 200);
  const caps = r.json.result.capabilities;
  assert.deepEqual(Object.keys(caps), ["tools"]);
  scanned["initialize"] = r.text;
});

test("S7: rate limit applies on /claude/mcp (429 RATE_LIMITED)", async () => {
  let last;
  for (let i = 0; i < 7; i++) last = await call(FAKE_API_KEY, "novada_scrape", {}, { "x-real-ip": "203.0.113.77" });
  assert.equal(last.status, 429, last.text);
  assert.match(last.text, /RATE_LIMITED/);
  scanned["429"] = last.text;
});

test("S7: telemetry rows from /claude/mcp carry surface=claude; /mcp rows carry no surface field", async () => {
  telemetry.length = 0;
  await call(FAKE_API_KEY, "novada_scrape", {});
  await call(FAKE_API_KEY, "novada_definitely_unknown", {}, {}, "/mcp");
  for (let i = 0; i < 40 && telemetry.filter((t) => t.event_type === "tool_call").length < 2; i++) await new Promise((r) => setTimeout(r, 100));
  const claudeRow = telemetry.find((t) => t.tool === "novada_scrape");
  const defaultRow = telemetry.find((t) => t.tool !== "novada_scrape" && t.event_type === "tool_call");
  assert.ok(claudeRow, JSON.stringify(telemetry));
  assert.equal(claudeRow.surface, "claude");
  assert.ok(defaultRow, JSON.stringify(telemetry));
  assert.equal("surface" in defaultRow, false);
});

// ── S6 (runs last: scans everything collected above) ─────────────────────────
test("S6: word scan of every served model-visible text on /claude/mcp", () => {
  const keys = ["tools/list", "initialize", "not-enabled", "blocked", "account", "401", "429", "extract-ok-hints",
    "invalid-novada_extract", "invalid-novada_account"];
  for (const k of keys) {
    assert.ok(scanned[k], `missing scanned text: ${k}`);
    assert.doesNotMatch(scanned[k], BANNED, `banned word in ${k}`);
  }
  if (process.env.CLAUDE_SURFACE_EVIDENCE_DIR) {
    writeFileSync(join(process.env.CLAUDE_SURFACE_EVIDENCE_DIR, "served-texts.json"), JSON.stringify(scanned, null, 2));
  }
});
