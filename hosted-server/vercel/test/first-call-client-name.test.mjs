/**
 * Lane A (0.9.59) C1 — telemetry client_name, e2e over raw HTTP against the BUILT
 * server (dist/server.mjs), KV stub, offline account-API stub, local telemetry sink.
 *
 * Root cause this pins (2026-12-21: client_name empty on 100% of rows for 30 days):
 * the hosted endpoint is stateless — a NEW MCP Server per HTTP request. The SDK
 * records clientInfo in the server instance that handles the `initialize` REQUEST,
 * but the initialize telemetry row was written from `oninitialized`, which fires on
 * the `notifications/initialized` NOTIFICATION — a separate HTTP request served by a
 * fresh Server whose getClientVersion() is undefined → client_name null. tool_call
 * rows hard-coded client_name: null (tools/call carries no clientInfo at all).
 *
 * Contract after the fix:
 *   - the initialize row is written for the initialize REQUEST and carries
 *     params.clientInfo.name / version exactly; exactly ONE initialize row per handshake;
 *   - every tool_call row carries a non-null client_name from ONE User-Agent table
 *     (api/_telemetry.ts CLIENT_UA_TABLE), unknown → "unknown:<ua-family>", no UA →
 *     "unknown:none" — no KV round-trip on the hot path.
 *
 * This file must FAIL on 29a603e (lane A evidence: A-evidence/c1-red-29a603e.txt).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { startHostedServer, rpc, FAKE_API_KEY } from "./support/surface-harness.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const STUB = pathToFileURL(join(__dirname, "support", "stub-account-api.mjs")).href;
const KEY_HASH = createHash("sha256").update(FAKE_API_KEY).digest("hex");

let srv, sink, accountLog, netLog;
const telemetry = [];
const lines = (p) => (existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").filter(Boolean) : []);

async function waitFor(pred, ms = 5000) {
  for (let i = 0; i < ms / 50; i++) { if (pred()) return; await new Promise((r) => setTimeout(r, 50)); }
}

let dir;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), "a0959-client-name-"));
  accountLog = join(dir, "account-api.jsonl");
  netLog = join(dir, "net-guard.jsonl");
  writeFileSync(accountLog, "");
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
    ACCOUNT_API_LOG: accountLog,
    NET_GUARD_LOG: netLog,
    TELEMETRY_SUPABASE_URL: `http://127.0.0.1:${sink.address().port}`,
    TELEMETRY_SUPABASE_KEY: "test-sink-key",
  });
});
after(() => { srv?.stop(); sink?.close(); if (dir) rmSync(dir, { recursive: true, force: true }); });

test("C1 root cause (SDK behaviour): a fresh Server that receives only notifications/initialized has no clientInfo", async () => {
  const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const exchange = async (server, message) => {
    const [client, srvSide] = InMemoryTransport.createLinkedPair();
    const replies = [];
    client.onmessage = (m) => replies.push(m);
    await server.connect(srvSide);
    await client.start();
    await client.send(message);
    for (let i = 0; i < 40 && (message.id !== undefined ? replies.length === 0 : false); i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 20));
    await server.close();
    return replies;
  };
  // HTTP request 1 → its own Server: the initialize REQUEST sets clientInfo there…
  const first = new Server({ name: "probe", version: "0" }, { capabilities: { tools: {} } });
  await exchange(first, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "a0959-ts-probe", version: "9.9.9" } } });
  assert.equal(first.getClientVersion()?.name, "a0959-ts-probe");
  // …HTTP request 2 → a NEW Server: oninitialized fires there, with no clientInfo to read.
  const second = new Server({ name: "probe", version: "0" }, { capabilities: { tools: {} } });
  let seenInOninitialized = "not fired";
  second.oninitialized = () => { seenInOninitialized = second.getClientVersion(); };
  await exchange(second, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(seenInOninitialized, undefined, "the instance that fires oninitialized never saw clientInfo → the old row's client_name was null");
});

test("C1: the initialize row carries params.clientInfo name/version — one row per handshake, not null", async () => {
  const ua = "a0959-init-probe/1.0";
  const init = await rpc(srv.base, "/mcp", FAKE_API_KEY, "initialize",
    { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "a0959-ts-probe", version: "9.9.9" } },
    { "user-agent": ua });
  assert.equal(init.status, 200, init.text);
  // Stateless clients send the notification as a SEPARATE HTTP request (new Server instance).
  const res = await fetch(`${srv.base}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${FAKE_API_KEY}`, "content-type": "application/json", accept: "application/json, text/event-stream", "user-agent": ua },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  assert.equal(res.status, 202, await res.text());
  const rows = () => telemetry.filter((t) => t.event_type === "initialize" && t.user_agent === ua);
  await waitFor(() => rows().length >= 1);
  await new Promise((r) => setTimeout(r, 300)); // let a (wrong) second row arrive if one is coming
  assert.equal(rows().length, 1, `exactly one initialize row per handshake: ${JSON.stringify(rows())}`);
  const row = rows()[0];
  assert.equal(row.client_name, "a0959-ts-probe", `initialize row client_name: ${JSON.stringify(row)}`);
  assert.equal(row.client_version, "9.9.9");
  assert.equal(row.token_hash, KEY_HASH);
});

// One row per UA family the D2 verifier drives (TS SDK = Node fetch "node", Python SDK =
// httpx, Claude Code) plus ChatGPT, a browser, an unmapped client and an absent header.
const UA_CASES = [
  ["node", "node"],
  ["python-httpx/0.28.1", "python-httpx"],
  ["python-httpx2/2.18.1", "python-httpx"],
  ["claude-code/2.0.31", "claude-code"],
  ["claude-cli/2.0.31 (external, cli)", "claude-code"],
  ["openai-mcp/1.0.0", "chatgpt"],
  ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36", "browser"],
  ["WeirdBot/3.1 (+https://example.invalid)", "unknown:weirdbot"],
];

for (const [ua, expected] of UA_CASES) {
  test(`C1: tool_call row client_name for User-Agent "${ua.slice(0, 40)}" → ${expected}`, async () => {
    const r = await rpc(srv.base, "/mcp", FAKE_API_KEY, "tools/call", { name: "novada_definitely_unknown", arguments: {} }, { "user-agent": ua });
    assert.equal(r.status, 200, r.text);
    const rows = () => telemetry.filter((t) => t.event_type === "tool_call" && t.user_agent === ua);
    await waitFor(() => rows().length >= 1);
    assert.equal(rows().length, 1, JSON.stringify(rows()));
    assert.equal(rows()[0].client_name, expected, JSON.stringify(rows()[0]));
  });
}

test("C1: tool_call row with NO User-Agent header → client_name 'unknown:none' (never null)", async () => {
  const marker = "a0959-no-ua";
  const status = await new Promise((resolve, reject) => {
    const u = new URL(`${srv.base}/mcp`);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: "POST",
      headers: { authorization: `Bearer ${FAKE_API_KEY}`, "content-type": "application/json", accept: "application/json, text/event-stream" } },
    (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", reject);
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "novada_definitely_unknown", arguments: { [marker]: 1 } } }));
  });
  assert.equal(status, 200);
  const rows = () => telemetry.filter((t) => t.event_type === "tool_call" && Array.isArray(t.arg_keys) && t.arg_keys.includes(marker));
  await waitFor(() => rows().length >= 1);
  assert.equal(rows().length, 1, JSON.stringify(rows()));
  assert.equal(rows()[0].user_agent, null);
  assert.equal(rows()[0].client_name, "unknown:none");
});

test("C1: offline — no request reached the account API (cached verdict) and nothing tried to leave the machine", () => {
  assert.deepEqual(lines(accountLog), [], "the seeded cached verdict means no wallet probe");
  assert.deepEqual(lines(netLog), [], `net-guard refused: ${lines(netLog).join(" | ")}`);
});
