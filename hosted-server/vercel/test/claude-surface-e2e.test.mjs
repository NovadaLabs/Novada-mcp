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
import { KEY_REJECTION_TEXT } from "../api/_oauth.ts";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import {
  startHostedServer, oauthToken, oauthGrant, rpc, kvCommand, INIT_PARAMS, FAKE_API_KEY, RFC_CHALLENGE,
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
const CONSENT_BANNED = /search|scrape|prox|bill|balance/i; // the whole consent page on this surface, markup included
const REJECTED_KEY = "surfaceRejectedKey0123456789"; // gitleaks:allow — synthetic test fixture, not a real key (gateway-valid via cached verdict; the wallet stub answers 401)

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
  const h = createHash("sha256").update(REJECTED_KEY).digest("hex");
  await kvCommand(srv.kvBase, ["set", `tokver:${h}`, JSON.stringify({ valid: true, verified: true }), "ex", 3600]);
});
after(() => { srv?.stop(); sink?.close(); });

// ── S2 ───────────────────────────────────────────────────────────────────────
test("S2: /claude/mcp lists exactly the 4 tools for an API-key caller", async () => {
  const r = await rpc(srv.base, CLAUDE, FAKE_API_KEY, "tools/list");
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.result.tools.map((t) => t.name).sort(), FOUR);
  scanned["tools/list"] = r.text;
});

// Claude directory submission check, 2026-12-27: "Missing title annotation. Add annotations.title".
test("S2: every tool on /claude/mcp carries its title in annotations.title too, equal to the top-level title; hints unchanged", async () => {
  const r = await rpc(srv.base, CLAUDE, FAKE_API_KEY, "tools/list");
  const byName = Object.fromEntries(r.json.result.tools.map((t) => [t.name, t]));
  const expected = { novada_extract: "Content Extractor", novada_crawl: "Site Crawler", novada_map: "URL Mapper", novada_account: "Account" };
  assert.deepEqual(Object.keys(byName).sort(), Object.keys(expected).sort());
  for (const [name, title] of Object.entries(expected)) {
    const t = byName[name];
    assert.equal(t.title, title, `${name} top-level title`);
    assert.equal(t.annotations.title, title, `${name} annotations.title`);
    assert.equal(t.annotations.readOnlyHint, true, `${name} stays read-only`);
    assert.equal(t.annotations.destructiveHint, false, `${name} stays non-destructive`);
    for (const [k, v] of Object.entries(t.annotations)) {
      if (k !== "title") assert.equal(typeof v, "boolean", `${name} annotations.${k} is still a boolean hint`);
    }
  }
});

test("S2: annotations.title is added on /claude/mcp only — no tool on /mcp carries it (default and openai lists unchanged)", async () => {
  const d = await rpc(srv.base, "/mcp", FAKE_API_KEY, "tools/list");
  assert.equal(d.status, 200, d.text);
  assert.ok(d.json.result.tools.length > 4);
  assert.deepEqual(d.json.result.tools.filter((t) => "title" in (t.annotations ?? {})).map((t) => t.name), []);
  const token = await oauthToken(srv.base, CHATGPT_REDIRECT);
  const o = await rpc(srv.base, "/mcp", token, "tools/list");
  assert.equal(o.status, 200, o.text);
  assert.deepEqual(o.json.result.tools.filter((t) => "title" in (t.annotations ?? {})).map((t) => t.name), []);
});

for (const [label, redirect] of [["claude.ai", CLAUDE_AI_REDIRECT], ["chatgpt.com", CHATGPT_REDIRECT], ["loopback (Claude Code)", CLAUDE_CODE_REDIRECT]]) {
  test(`S2/S7: OAuth DCR→authorize→token→tools/list on /claude/mcp — ${label} client gets the same 4 (path wins)`, async () => {
    const token = await oauthToken(srv.base, redirect, { resource: `${srv.base}${CLAUDE}` });
    const r = await rpc(srv.base, CLAUDE, token, "tools/list");
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.result.tools.map((t) => t.name).sort(), FOUR);
    if (label === "chatgpt.com") {
      // That sign-in was made for /claude/mcp, so /mcp refuses it; the same client signed in without
      // a surface resource still gets the openai surface there (client mapping unchanged).
      assert.equal((await rpc(srv.base, "/mcp", token, "tools/list")).status, 401);
      const d = await rpc(srv.base, "/mcp", await oauthToken(srv.base, redirect), "tools/list");
      const openaiSnap = JSON.parse(readFileSync(join(__dirname, "fixtures", "surface-snapshots", "openai-oauth-chatgpt.tools-list.json"), "utf8"));
      const snapNames = openaiSnap.result.tools.map((t) => t.name);
      assert.deepEqual(d.json.result.tools.map((t) => t.name), snapNames, "openai surface on /mcp unchanged");
    }
  });
}

// ── A sign-in made for a surface endpoint works only on that endpoint ─────────────────────
const from = (ip) => ({ "x-real-ip": ip });
const refresh = async (grant) => {
  const res = await fetch(`${srv.base}/token`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: grant.refresh_token, client_id: grant.clientId }).toString(),
  });
  assert.equal(res.status, 200);
  return { ...(await res.json()), clientId: grant.clientId };
};

test("endpoint binding: a sign-in for /claude/mcp is accepted there and refused (401, reconnect) on every other MCP path, before and after refresh", async () => {
  telemetry.length = 0;
  let grant = await oauthGrant(srv.base, CLAUDE_AI_REDIRECT, { resource: `${srv.base}${CLAUDE}` });
  for (const [round, ip] of [["issued", "198.51.100.101"], ["refreshed", "198.51.100.102"], ["refreshed twice", "198.51.100.103"]]) {
    const ok = await rpc(srv.base, CLAUDE, grant.access_token, "tools/list", {}, from(ip));
    assert.equal(ok.status, 200, `${round}: ${ok.text}`);
    assert.deepEqual(ok.json.result.tools.map((t) => t.name).sort(), FOUR, round);
    for (const path of ["/mcp", "/api/mcp", "/abcdefghijklmnopqrst/mcp"]) {
      const r = await rpc(srv.base, path, grant.access_token, "tools/list", {}, { ...from(ip), "user-agent": "endpoint-binding" });
      assert.equal(r.status, 401, `${round} ${path}`);
      assert.equal(r.json.error.message, KEY_REJECTION_TEXT.oauth_other_endpoint.message);
      assert.equal(r.json.error.data.agent_instruction, KEY_REJECTION_TEXT.oauth_other_endpoint.instruction);
      assert.equal(r.json.error.data.reject_reason, "oauth_unknown");
      assert.match(r.headers.get("www-authenticate"), /^Bearer error="invalid_token", resource_metadata="[^"]*\/\.well-known\/oauth-protected-resource\/mcp"$/);
      assert.ok(!r.text.includes(FAKE_API_KEY) && !r.text.includes(grant.access_token));
    }
    grant = await refresh(grant);
  }
  const rows = () => telemetry.filter((t) => t.user_agent === "endpoint-binding");
  for (let i = 0; i < 50 && rows().length < 9; i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(rows().map((t) => t.reject_reason), Array(9).fill("oauth_unknown"));
});

test("POST /authorize labelled cross-site is refused by the built server (the header reaches the check)", async () => {
  const res = await fetch(`${srv.base}/authorize`, {
    method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "cross-site", ...from("198.51.100.105") }, body: "api_key=x",
  });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /Details: cross-site request\./);
});

test("endpoint binding: refusals are bounded by the per-IP pre-auth limit even though the linked key is verified", async () => {
  const token = await oauthToken(srv.base, CLAUDE_AI_REDIRECT, { resource: `${srv.base}${CLAUDE}` });
  const statuses = [];
  while (!statuses.includes(429) && statuses.length < 14) statuses.push((await rpc(srv.base, "/mcp", token, "tools/list", {}, from("198.51.100.104"))).status);
  assert.ok(statuses.includes(429), statuses.join(","));
});

test("endpoint binding: a sign-in without a surface resource works on both paths as before, and its record has the previous build's shape", async () => {
  const defaultNames = JSON.parse(readFileSync(join(__dirname, "fixtures", "surface-snapshots", "default-oauth-claudeai.tools-list.json"), "utf8")).result.tools.map((t) => t.name);
  let n = 110;
  for (const resource of [undefined, `${srv.base}/mcp`, "https://other.example/claude/mcp", `${srv.base}${CLAUDE}?x=1`]) {
    let grant = await oauthGrant(srv.base, CLAUDE_AI_REDIRECT, { resource });
    for (const round of ["issued", "refreshed"]) {
      for (const [kind, tok] of [["oauthat", grant.access_token], ["oauthrt", grant.refresh_token]]) {
        const raw = await kvCommand(srv.kvBase, ["get", `${kind}:${createHash("sha256").update(tok).digest("hex")}`]);
        const rec = typeof raw === "string" ? JSON.parse(raw) : raw;
        assert.deepEqual(Object.keys(rec).sort(), ["client_id", "created_at", "enc"], `${resource} ${round} ${kind}`);
      }
      const ip = from(`198.51.100.${n++}`);
      const d = await rpc(srv.base, "/mcp", grant.access_token, "tools/list", {}, ip);
      assert.equal(d.status, 200, `${resource} ${round}: ${d.text}`);
      assert.deepEqual(d.json.result.tools.map((t) => t.name), defaultNames);
      const c = await rpc(srv.base, CLAUDE, grant.access_token, "tools/list", {}, ip);
      assert.deepEqual(c.json.result.tools.map((t) => t.name).sort(), FOUR);
      grant = await refresh(grant);
    }
  }
});

test("S2/S4: schemas expose no render/browser/proxy option and only the listed params", async () => {
  const r = await rpc(srv.base, CLAUDE, FAKE_API_KEY, "tools/list");
  const allowed = {
    novada_extract: ["url", "format", "max_chars", "clean"],
    novada_crawl: ["url", "max_pages", "strategy", "select_paths", "exclude_paths", "format"],
    novada_map: ["url", "search", "limit", "include_subdomains", "max_depth"],
    novada_account: ["section", "format"],
  };
  for (const t of r.json.result.tools) {
    assert.deepEqual(Object.keys(t.inputSchema.properties).sort(), [...allowed[t.name]].sort(), t.name);
    assert.doesNotMatch(JSON.stringify(t.inputSchema), /render|browser|proxy|stealth|unblock/i, t.name);
  }
  const acct = r.json.result.tools.find((t) => t.name === "novada_account");
  assert.deepEqual(acct.inputSchema.properties.section.enum, ["balance"]);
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
    // Round 8 (owner 2026-12-11): balance only — history section and its params are refused too.
    ["novada_account", { section: "usage" }],
    ["novada_account", { section: "traffic" }],
    ["novada_account", { page: 2 }],
    ["novada_account", { start_time: "2026-01-01", end_time: "2026-01-31" }],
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
  assert.equal(claudeRow.product, null, "F10: no catalog product label on claude rows");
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

// ── Round 2 (review F1 F3 F4 F5 F6 F9 F10) ──────────────────────────────────
test("F3/F4: crawl and map through /claude/mcp — every upstream request direct, fixed UA, size-capped", async () => {
  resetUpstream();
  await call(FAKE_API_KEY, "novada_crawl", { url: "https://static.example.com/", max_pages: 2 });
  await call(FAKE_API_KEY, "novada_map", { url: "https://static.example.com/", limit: 5 });
  const reqs = upstream();
  assert.ok(reqs.length >= 3, JSON.stringify(reqs));
  for (const q of reqs) {
    assert.equal(q.ua, FIXED_UA, q.url);
    assert.equal(q.proxy, false, q.url);
    assert.ok(q.httpsAgent === null || q.httpsAgent === "Agent", q.url);
    assert.doesNotMatch(q.url, /novada\.com/);
  }
});

test("F10: telemetry for a claude extract carries product null (no Unblocker/Scraper label)", async () => {
  telemetry.length = 0;
  await call(FAKE_API_KEY, "novada_extract", { url: "https://static.example.com/" });
  await call(FAKE_API_KEY, "novada_crawl", { url: "https://static.example.com/", max_pages: 1 });
  for (let i = 0; i < 40 && telemetry.filter((t) => t.event_type === "tool_call").length < 2; i++) await new Promise((r) => setTimeout(r, 100));
  for (const tool of ["novada_extract", "novada_crawl"]) {
    const row = telemetry.find((t) => t.tool === tool);
    assert.ok(row, tool);
    assert.equal(row.surface, "claude");
    assert.equal(row.product, null, tool);
  }
});

test("V-F1: extract on a browser-registry domain (g2.com) on /claude/mcp — the page only, zero management-API calls besides auth", async () => {
  resetUpstream();
  const page = "https://www.g2.com/products/fixture/reviews";
  const r = await call(FAKE_API_KEY, "novada_extract", { url: page });
  assert.ok(r.json?.result, `a tool result, not a JSON-RPC error: ${r.text.slice(0, 300)}`);
  assert.match(textOf(r), /## Extracted Content/);
  const reqs = upstream();
  const isAuth = (q) => new URL(q.url).pathname === "/v1/wallet/balance";
  const mgmt = reqs.filter((q) => /(^|\.)novada\.com$/.test(new URL(q.url).hostname) && !isAuth(q));
  assert.deepEqual(mgmt, [], "management-API calls other than the auth check");
  assert.deepEqual(reqs.filter((q) => !isAuth(q)).map((q) => q.url), [page]);
});

test("R2: ?tools= refusals — openai text pinned to origin/main; claude's own text only for a name it does not list", async () => {
  const filterText = (n) => `Error [TOOL_NOT_ENABLED]: '${n}' is not enabled on this endpoint. It was filtered out by the ?tools=/?groups= URL parameter.\nagent_instruction: Remove the filter from the MCP URL, or add this tool/group to it, to use ${n}.`;
  const chatgpt = await oauthToken(srv.base, CHATGPT_REDIRECT);
  // openai: a listed tool (novada_search) and an unlisted one (novada_map) — origin/main answers both with the filter text.
  for (const n of ["novada_search", "novada_map"]) {
    const r = await rpc(srv.base, "/mcp?tools=novada_extract", chatgpt, "tools/call", { name: n, arguments: {} });
    assert.equal(textOf(r), filterText(n), n);
  }
  // claude: a listed tool filtered out → the filter text; an unlisted one → claude's text, name never echoed.
  const listed = await rpc(srv.base, `${CLAUDE}?tools=novada_extract`, FAKE_API_KEY, "tools/call", { name: "novada_crawl", arguments: {} });
  assert.equal(textOf(listed), filterText("novada_crawl"));
  const unlisted = textOf(await rpc(srv.base, `${CLAUDE}?tools=novada_extract`, FAKE_API_KEY, "tools/call", { name: "novada_search", arguments: {} }));
  assert.match(unlisted, /that tool is not available on this endpoint/);
  assert.ok(!unlisted.includes("novada_search"));
});

test("R6: consent drops the billing sentence only for this server's own /claude/mcp resource", async () => {
  const own = `${srv.base}${CLAUDE}`;
  assert.doesNotMatch(await authorizeHtml(own), BILLING);
  for (const resource of [
    "https://evil.example/claude/mcp",
    own.replace("127.0.0.1", "localhost"),
    `${own}?x=1`,
    `${srv.base}/mcp`,
  ]) {
    assert.match(await authorizeHtml(resource), /Calls bill to your Novada balance\./, resource);
  }
});

/** SUCCESS_WHEN 6 as a table: every served kind of text on /claude/mcp. Adding a row extends coverage. */
async function authorizeHtml(resource) {
  const reg = await fetch(`${srv.base}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "scan", redirect_uris: [CLAUDE_AI_REDIRECT] }) });
  const clientId = (await reg.json()).client_id;
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: CLAUDE_AI_REDIRECT, code_challenge: RFC_CHALLENGE, code_challenge_method: "S256", state: "s", resource });
  return (await fetch(`${srv.base}/authorize?${q}`)).text();
}
const SCAN_TABLE = [
  ["other-endpoint-text", async () => `${KEY_REJECTION_TEXT.oauth_other_endpoint.message} ${KEY_REJECTION_TEXT.oauth_other_endpoint.instruction}`],
  ["account-auth-error", async () => { const r = await call(REJECTED_KEY, "novada_account", {}); assert.equal(r.json.result.isError, true); assert.match(textOf(r), /INVALID_API_KEY/); return textOf(r); }],
  ["crawl-ok", async () => textOf(await call(FAKE_API_KEY, "novada_crawl", { url: "https://static.example.com/", max_pages: 2 }))],
  ["crawl-error", async () => { const t = textOf(await call(FAKE_API_KEY, "novada_crawl", { url: "https://denied.example.com/" })); assert.match(t, /could not be crawled/); return t; }],
  ["map-ok", async () => textOf(await call(FAKE_API_KEY, "novada_map", { url: "https://static.example.com/" }))],
  ["map-error", async () => textOf(await call(FAKE_API_KEY, "novada_map", { url: "https://denied.example.com/" }))],
  ["batch-extract", async () => textOf(await call(FAKE_API_KEY, "novada_extract", { url: ["https://static.example.com/", "https://denied.example.com/"] }))],
  ["text-format", async () => textOf(await call(FAKE_API_KEY, "novada_extract", { url: "https://static.example.com/", format: "text" }))],
  ["zod-bad-url", async () => { const t = textOf(await call(FAKE_API_KEY, "novada_extract", { url: "not a url" })); assert.match(t, /Validation failed|INVALID_PARAMS/); return t; }],
  ["zod-private-url", async () => textOf(await call(FAKE_API_KEY, "novada_extract", { url: "http://10.0.0.1/" }))],
  ["zod-range", async () => textOf(await call(FAKE_API_KEY, "novada_crawl", { url: "https://static.example.com/", max_pages: 9999 }))],
  ["account-section-enum", async () => textOf(await call(FAKE_API_KEY, "novada_account", { section: "summary" }))],
  // Round 8 (owner 2026-12-11): the account tool is balance only — its listing and its refusal of
  // the history section name no history, usage, transaction or paging concept.
  ["account-balance-only", async () => {
    resetUpstream();
    const list = await rpc(srv.base, CLAUDE, FAKE_API_KEY, "tools/list");
    const acct = JSON.stringify(list.json.result.tools.find((t) => t.name === "novada_account"));
    const refusal = textOf(await call(FAKE_API_KEY, "novada_account", { section: "usage" }));
    assert.match(refusal, /^Error \[INVALID_PARAMS\]: parameter 'section' must be one of: balance\./);
    const instructions = (await rpc(srv.base, CLAUDE, FAKE_API_KEY, "initialize", INIT_PARAMS)).json.result.instructions;
    const accountLine = instructions.split("\n").filter((l) => l.includes("novada_account"));
    assert.equal(accountLine.length, 1, instructions);
    const text = [acct, refusal, accountLine[0]].join("\n");
    assert.doesNotMatch(text, /usage|histor|transaction|start_time|end_time|page|plan|traffic|summary|dashboard card/i);
    assert.deepEqual(upstream(), []);
    return text;
  }],
  ["invalid-token-oauth", async () => (await rpc(srv.base, CLAUDE, "nvo_at_" + "x".repeat(40), "tools/list")).text],
  ["invalid-token-format", async () => (await rpc(srv.base, CLAUDE, "short", "tools/list")).text],
  ["404-near-surface", async () => { const r = await rpc(srv.base, "/claude/mcp/", FAKE_API_KEY, "tools/list"); assert.equal(r.status, 404); assert.match(r.text, /POST to \/claude\/mcp/); return r.text; }],
  ["405-get", async () => { const r = await fetch(`${srv.base}${CLAUDE}`, { headers: { authorization: `Bearer ${FAKE_API_KEY}`, accept: "application/json, text/event-stream" } }); const t = await r.text(); assert.equal(r.status, 405); assert.match(t, /this URL/); return t; }],
  ["tools-filter", async () => { const t = textOf(await rpc(srv.base, `${CLAUDE}?tools=novada_extract`, FAKE_API_KEY, "tools/call", { name: "novada_unblock", arguments: {} })); assert.match(t, /TOOL_NOT_ENABLED/); assert.ok(!t.includes("novada_unblock")); return t; }],
  ["tools-filter-listed", async () => textOf(await rpc(srv.base, `${CLAUDE}?tools=novada_extract`, FAKE_API_KEY, "tools/call", { name: "novada_crawl", arguments: {} }))],
  ["consent-claude", async () => { const t = await authorizeHtml(`${srv.base}${CLAUDE}`); assert.match(t, /<h1>Connect Claude to Novada<\/h1>/); assert.match(t, /to read public web pages\./); assert.doesNotMatch(t, CONSENT_BANNED); assert.doesNotMatch(t, BILLING); return t.replace(/<[^>]+>/g, " "); }],
];
for (const [kind, produce] of SCAN_TABLE) {
  test(`S6 table: ${kind} — no banned words`, async () => {
    const text = await produce();
    assert.ok(text && text.length > 0, kind);
    assert.doesNotMatch(text, BANNED, kind);
    scanned[`table:${kind}`] = text;
  });
}

test("F6/F9: default-path texts unchanged — /mcp 404, 405 and consent", async () => {
  const r404 = await rpc(srv.base, "/nope", FAKE_API_KEY, "tools/list");
  assert.match(r404.text, /The MCP endpoint is POST\/GET \/mcp\./);
  const r405 = await fetch(`${srv.base}/mcp`, { headers: { authorization: `Bearer ${FAKE_API_KEY}`, accept: "application/json, text/event-stream" } });
  assert.match(await r405.text(), /Send JSON-RPC requests with POST \/mcp\./);
  assert.match(await authorizeHtml(`${srv.base}/mcp`), /Calls bill to your Novada balance\./);
});

test("S6 evidence dump (all scanned texts incl. table rows)", () => {
  if (process.env.CLAUDE_SURFACE_EVIDENCE_DIR) {
    writeFileSync(join(process.env.CLAUDE_SURFACE_EVIDENCE_DIR, "served-texts-r3.json"), JSON.stringify(scanned, null, 2));
  }
});

// ── Round 6 (verify R2-F6): rejected requests are tagged with the PATH's surface ──────────
test("R2-F6: 401 and 429 rows from /claude/mcp carry surface=claude; /mcp rejection rows carry no surface field", async () => {
  telemetry.length = 0;
  const as = (ua, ip) => ({ "user-agent": ua, "x-real-ip": ip });
  // 401 MISSING_TOKEN, 401 INVALID_TOKEN (bad format), 401 INVALID_TOKEN (unknown OAuth token)
  for (const [path, tag, n] of [[CLAUDE, "claude", 1], ["/mcp", "default", 2]]) {
    assert.equal((await rpc(srv.base, path, null, "tools/list", {}, as(`r2f6-missing-${tag}`, `198.51.100.${n}`))).status, 401);
    assert.equal((await rpc(srv.base, path, "short", "tools/list", {}, as(`r2f6-format-${tag}`, `198.51.100.${n + 10}`))).status, 401);
    assert.equal((await rpc(srv.base, path, `nvo_at_${"z".repeat(40)}`, "tools/list", {}, as(`r2f6-oauth-${tag}`, `198.51.100.${n + 20}`))).status, 401);
  }
  // The rate limits count per wall-clock minute, so a burst can straddle a window boundary and the
  // first 429 arrive later than "call 6". Each burst therefore runs until it has seen two 429s
  // (bounded) and the test expects exactly one row per rejected response actually received.
  const burst = async (path, key, method, params, ua, ip, cap) => {
    const statuses = [];
    while (statuses.filter((s) => s === 429).length < 2 && statuses.length < cap) {
      statuses.push((await rpc(srv.base, path, key, method, params, as(ua, ip))).status);
    }
    assert.equal(statuses.filter((s) => s === 429).length, 2, `${ua}: ${statuses.join(",")}`);
    return statuses;
  };
  const count = (statuses, code) => statuses.filter((s) => s === code).length;
  // 429, tool-call budget (RATE_LIMIT_PER_MIN=5)
  const toolClaude = await burst(CLAUDE, FAKE_API_KEY, "tools/call", { name: "novada_scrape", arguments: {} }, "r2f6-tool429-claude", "198.51.100.31", 14);
  const toolDefault = await burst("/mcp", FAKE_API_KEY, "tools/call", { name: "novada_definitely_unknown", arguments: {} }, "r2f6-tool429-default", "198.51.100.32", 14);
  // 429, protocol budget (5 × 4 = 20 non-tool messages a minute)
  const proto = await burst(CLAUDE, FAKE_API_KEY, "tools/list", {}, "r2f6-proto429-claude", "198.51.100.41", 44);
  // 429, pre-auth budget: by design it writes NO row on any path (the gate exists to stop unmetered
  // telemetry emits, G-5 / V2-N4); the 401s before it are rows and are tagged like any other 401.
  const pre = await burst(CLAUDE, null, "tools/list", {}, "r2f6-preauth-claude", "198.51.100.51", 14);
  assert.equal(count(pre, 401) + count(pre, 429), pre.length, `preauth: ${pre.join(",")}`);

  const want = { "r2f6-missing-claude": 1, "r2f6-format-claude": 1, "r2f6-oauth-claude": 1,
    "r2f6-tool429-claude": count(toolClaude, 429), "r2f6-proto429-claude": count(proto, 429), "r2f6-preauth-claude": count(pre, 401),
    "r2f6-missing-default": 1, "r2f6-format-default": 1, "r2f6-oauth-default": 1, "r2f6-tool429-default": count(toolDefault, 429) };
  const GUARD = new Set(["MISSING_TOKEN", "INVALID_TOKEN", "GATEWAY_RATE_LIMITED"]); // the gateway's rejection rows (not tool rows)
  const rowsOf = (ua) => telemetry.filter((t) => t.user_agent === ua && GUARD.has(t.outcome));
  for (let i = 0; i < 50 && Object.entries(want).some(([ua, n]) => rowsOf(ua).length < n); i++) await new Promise((r) => setTimeout(r, 100));
  for (const [ua, n] of Object.entries(want)) {
    const rows = rowsOf(ua);
    assert.equal(rows.length, n, `${ua}: ${JSON.stringify(rows.map((r) => r.outcome))}`);
    for (const row of rows) {
      if (ua.endsWith("-claude")) assert.equal(row.surface, "claude", `${ua} ${row.outcome}`);
      else assert.equal("surface" in row, false, `${ua} ${row.outcome}: default rejection rows are unchanged`);
    }
  }
  assert.deepEqual([...new Set(rowsOf("r2f6-tool429-claude").concat(rowsOf("r2f6-proto429-claude")).map((r) => r.outcome))], ["GATEWAY_RATE_LIMITED"]);
  assert.deepEqual([...new Set(rowsOf("r2f6-preauth-claude").map((r) => r.outcome))], ["MISSING_TOKEN"]);
});
