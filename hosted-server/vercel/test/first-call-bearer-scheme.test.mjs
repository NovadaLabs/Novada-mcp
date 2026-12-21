/**
 * 0.9.59 integration fix I3 (Lane A open item 7): an Authorization header that carries a value
 * but no "Bearer " scheme (the bare key, "Token <x>", "Basic <x>") is still MISSING_TOKEN /
 * reject_reason "missing" and still never reaches the account API — but the 401 now says the
 * "Bearer " prefix is missing (from _oauth.ts KEY_REJECTION_TEXT / KEY_FROM) instead of
 * "missing API key". The header value is never echoed.
 * Mirrors: no header keeps the plain missing text; "Bearer <key>" still authenticates (stub).
 * Offline: built dist/server.mjs, KV stub, account-API stub + net guard preloaded.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import { startHostedServer, rpc } from "./support/surface-harness.mjs";
import { NOVADA_KEY_SOURCE, KEY_FROM } from "../api/_oauth.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const STUB = pathToFileURL(join(__dirname, "support", "stub-account-api.mjs")).href;

let srv, sink, dir, accountLog, ipSeq = 0;
const telemetry = [];
const nextIp = () => { ipSeq += 1; return `198.51.100.${(ipSeq % 250) + 1}`; };
const accountCalls = () => (existsSync(accountLog) ? readFileSync(accountLog, "utf8").trim().split("\n").filter(Boolean).length : 0);
/** Runtime-generated, key-shaped, obviously fake (never a literal in this repo). */
const fakeKey = (n = 32) => randomBytes(48).toString("base64url").replace(/[-_]/g, "Q").slice(0, n);
async function waitFor(pred, ms = 5000) { for (let i = 0; i < ms / 50; i++) { if (pred()) return; await new Promise((r) => setTimeout(r, 50)); } }

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "i0959-bearer-"));
  accountLog = join(dir, "account-api.jsonl");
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
    NODE_OPTIONS: `--import ${STUB}`, ACCOUNT_API_LOG: accountLog, NET_GUARD_LOG: join(dir, "net.jsonl"), RATE_LIMIT_PER_MIN: "600",
    TELEMETRY_SUPABASE_URL: `http://127.0.0.1:${sink.address().port}`, TELEMETRY_SUPABASE_KEY: "test-sink-key",
  });
});
after(() => { srv?.stop(); sink?.close(); if (dir) rmSync(dir, { recursive: true, force: true }); });

async function send(path, authorization, label) {
  const ua = `i0959-bearer/${label}`;
  const headers = { "user-agent": ua, "x-real-ip": nextIp(), ...(authorization === null ? {} : { authorization }) };
  const r = await rpc(srv.base, path, null, "tools/list", {}, headers);
  await waitFor(() => telemetry.some((t) => t.user_agent === ua));
  return { r, rows: telemetry.filter((t) => t.user_agent === ua) };
}

function assertNoEcho(text, secret) {
  const n = Math.min(8, secret.length);
  for (let i = 0; i + n <= secret.length; i++) assert.ok(!text.includes(secret.slice(i, i + n)), `response/row echoes slice #${i} of the header value`);
}

const FORMS = [
  ["bare key", () => { const k = fakeKey(); return [k, k]; }],
  ["Token scheme", () => { const k = fakeKey(); return [`Token ${k}`, k]; }],
  ["Basic scheme", () => { const k = Buffer.from(`user:${fakeKey(20)}`).toString("base64"); return [`Basic ${k}`, k]; }],
  ["Bearer glued to the key (no space)", () => { const k = fakeKey(); return [`Bearer${k}`, k]; }],
];

for (const path of ["/mcp", "/claude/mcp"]) {
  for (const [label, make] of FORMS) {
    test(`I3 ${path}: Authorization "${label}" → 401 MISSING_TOKEN, reject_reason missing, says the "Bearer " prefix is missing, no echo, no account-API call`, async () => {
      const [header, secret] = make();
      const before = accountCalls();
      const { r, rows } = await send(path, header, `${path}-${label}`);
      assert.equal(r.status, 401, r.text);
      assert.equal(r.json.error.data.code, "MISSING_TOKEN");
      assert.equal(r.json.error.data.reject_reason, "missing");
      assert.match(r.json.error.message, /does not start with "Bearer "/);
      assert.ok(r.json.error.message.includes(NOVADA_KEY_SOURCE.url), "message names the key page from the one constant");
      assert.match(r.json.error.data.agent_instruction, /"Authorization: Bearer "/);
      assert.ok(r.json.error.data.agent_instruction.includes(KEY_FROM));
      assertNoEcho(r.text, secret);
      assert.equal(accountCalls(), before, "a header without the Bearer scheme never reaches the account API");
      assert.equal(rows.length, 1, JSON.stringify(rows));
      assert.equal(rows[0].outcome, "MISSING_TOKEN");
      assert.equal(rows[0].reject_reason, "missing");
      assert.equal(rows[0].token_hash, null);
      assertNoEcho(JSON.stringify(rows[0]), secret);
    });
  }
}

test("I3 mirror: no Authorization header keeps lane A's plain missing text (no Bearer-prefix wording)", async () => {
  const { r } = await send("/mcp", null, "none");
  assert.equal(r.status, 401);
  assert.equal(r.json.error.data.reject_reason, "missing");
  assert.equal(r.json.error.message, "Missing API key. Pass your own Novada API key as an Authorization: Bearer YOUR_KEY header, or sign in via OAuth — the hosted endpoint bills each call to your own Novada balance. URL query parameters and path segments are never read as credentials.");
  assert.doesNotMatch(r.text, /does not start with "Bearer "/);
});

test('I3 mirror: "Bearer" with nothing after it keeps the plain missing text (a scheme, no key — not a missing prefix)', async () => {
  const { r } = await send("/mcp", "Bearer", "bearer-only");
  assert.equal(r.status, 401);
  assert.equal(r.json.error.data.reject_reason, "missing");
  assert.doesNotMatch(r.text, /does not start with "Bearer "/);
});

test('I3 mirror: "Bearer <key>" still authenticates through the account-API stub (200, exactly one account call)', async () => {
  const before = accountCalls();
  const r = await rpc(srv.base, "/mcp", fakeKey(), "tools/list", {}, { "x-real-ip": nextIp() });
  assert.equal(r.status, 200, r.text);
  assert.ok(Array.isArray(r.json?.result?.tools) && r.json.result.tools.length === 29, "29 tools listed");
  assert.equal(accountCalls(), before + 1);
});
