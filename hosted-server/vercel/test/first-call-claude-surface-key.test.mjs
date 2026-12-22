/**
 * 0.9.59 integration fix I2 (Lane A open item 2): the /claude/mcp surface's MISSING_TOKEN
 * instruction (api/_surface.ts missingTokenText) still sent users to https://novada.com for a
 * key, overriding Lane A's key-page text. It now names the key page from the ONE constant
 * (api/_oauth.ts NOVADA_KEY_SOURCE / KEY_FROM). Mirror: the default /mcp MISSING_TOKEN texts are
 * byte-identical to Lane A's.
 * Offline: built dist/server.mjs, KV stub, account-API stub + net guard preloaded.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startHostedServer, rpc } from "./support/surface-harness.mjs";
import { NOVADA_KEY_SOURCE, KEY_FROM } from "../api/_oauth.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const STUB = pathToFileURL(join(__dirname, "support", "stub-account-api.mjs")).href;
const API = join(__dirname, "..", "api");

let srv, dir, accountLog, ipSeq = 0;
const nextIp = () => { ipSeq += 1; return `198.51.100.${(ipSeq % 250) + 1}`; };
const accountCalls = () => (existsSync(accountLog) ? readFileSync(accountLog, "utf8").trim().split("\n").filter(Boolean).length : 0);

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "i0959-claude-key-"));
  accountLog = join(dir, "account-api.jsonl");
  writeFileSync(accountLog, "");
  srv = await startHostedServer({ NODE_OPTIONS: `--import ${STUB}`, ACCOUNT_API_LOG: accountLog, NET_GUARD_LOG: join(dir, "net.jsonl"), RATE_LIMIT_PER_MIN: "600" });
});
after(() => { srv?.stop(); if (dir) rmSync(dir, { recursive: true, force: true }); });

test("I2: /claude/mcp MISSING_TOKEN instruction names the API-key page from the one constant, not https://novada.com", async () => {
  const before = accountCalls();
  const r = await rpc(srv.base, "/claude/mcp", null, "tools/list", {}, { "x-real-ip": nextIp() });
  assert.equal(r.status, 401, r.text);
  assert.equal(r.json.error.data.code, "MISSING_TOKEN");
  assert.equal(r.json.error.data.reject_reason, "missing");
  const instruction = r.json.error.data.agent_instruction;
  assert.ok(instruction.includes(KEY_FROM), `instruction carries KEY_FROM: ${instruction}`);
  assert.ok(instruction.includes(NOVADA_KEY_SOURCE.url));
  assert.ok(!/https:\/\/novada\.com(?![\w.-])/.test(instruction), `no bare novada.com link: ${instruction}`);
  assert.match(instruction, /\/\.well-known\/oauth-protected-resource\/claude\/mcp/, "keeps the claude surface's own OAuth discovery path");
  assert.match(r.json.error.message, /^Missing credentials\. Sign in with OAuth/, "the claude surface message is unchanged");
  assert.equal(accountCalls(), before, "no account-API call for a missing credential");
});

test("I2 mirror: default /mcp MISSING_TOKEN message + instruction are exactly Lane A's texts", async () => {
  const r = await rpc(srv.base, "/mcp", null, "tools/list", {}, { "x-real-ip": nextIp() });
  assert.equal(r.status, 401, r.text);
  assert.equal(r.json.error.data.code, "MISSING_TOKEN");
  assert.equal(r.json.error.message, "Missing API key. Pass your own Novada API key as an Authorization: Bearer YOUR_KEY header, or sign in via OAuth — the hosted endpoint bills each call to your own Novada balance. URL query parameters and path segments are never read as credentials.");
  assert.equal(r.json.error.data.agent_instruction, `Add an Authorization: Bearer YOUR_KEY header to the request, with YOUR_KEY replaced by your ${KEY_FROM}, or complete the OAuth sign-in flow — discovery metadata is at /.well-known/oauth-authorization-server.`);
});

test("I2 static: _surface.ts holds no key URL of its own (no novada.com link, no copy of the key-page URL)", () => {
  const src = readFileSync(join(API, "_surface.ts"), "utf8");
  assert.ok(!/https:\/\/novada\.com(?![\w.-])/.test(src), "_surface.ts must not link https://novada.com for a key");
  assert.ok(!src.includes(NOVADA_KEY_SOURCE.url), "_surface.ts must not copy the key-page URL (it receives KEY_FROM)");
});
