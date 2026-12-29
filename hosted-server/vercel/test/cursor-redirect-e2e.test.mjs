/**
 * 0.9.59 D7.2 / D7.5 — a native-app client whose OAuth callback is Cursor's private-use URI
 * (cursor://anysphere.cursor-mcp/oauth/callback) completes the whole hosted OAuth flow, over raw
 * HTTP against the BUILT server (dist/server.mjs), KV stub, offline account-API stub
 * (support/stub-account-api.mjs, which also loads net-guard: nothing can leave the machine):
 *
 *   register (cursor://) → GET /authorize (consent page, CSP form-action carries `cursor:`)
 *   → POST /authorize with a stub-accepted fake key → 200 page whose meta refresh opens
 *     cursor://…?code=…&state=…
 *   → POST /token with the PKCE verifier → access token → /mcp tools/list = the default 29 names.
 *
 * Mirrors: a wrong PKCE verifier → invalid_grant; an off-table scheme → 400 at /register with the
 * table-rendered text. Unit/handler coverage: native-redirect-schemes.test.mjs.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { nativeCallbackUrl } from "./support/native-callback.mjs";
import { startHostedServer, rpc, RFC_VERIFIER, RFC_CHALLENGE, FAKE_API_KEY } from "./support/surface-harness.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const STUB = pathToFileURL(join(__dirname, "support", "stub-account-api.mjs")).href;
const FIXTURE = join(__dirname, "fixtures", "surface-snapshots", "default-oauth-claudeai.tools-list.json");
const CURSOR_CB = "cursor://anysphere.cursor-mcp/oauth/callback";

let srv, dir, ipSeq = 0;
const nextIp = () => { ipSeq += 1; return `198.51.100.${(ipSeq % 250) + 1}`; };

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "c0959-cursor-"));
  const accountLog = join(dir, "account-api.jsonl");
  writeFileSync(accountLog, "");
  srv = await startHostedServer({
    NODE_OPTIONS: `--import ${STUB}`,
    ACCOUNT_API_LOG: accountLog,
    NET_GUARD_LOG: join(dir, "net-guard.jsonl"),
    RATE_LIMIT_PER_MIN: "600",
  });
});
after(() => { srv?.stop(); if (dir) rmSync(dir, { recursive: true, force: true }); });

async function registerCursor(uris = [CURSOR_CB]) {
  const res = await fetch(`${srv.base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": nextIp() },
    body: JSON.stringify({ client_name: "Cursor", redirect_uris: uris }),
  });
  return { status: res.status, body: await res.json() };
}

async function authorizePost(clientId, state) {
  return await fetch(`${srv.base}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-real-ip": nextIp() },
    body: new URLSearchParams({
      api_key: FAKE_API_KEY, client_id: clientId, redirect_uri: CURSOR_CB,
      code_challenge: RFC_CHALLENGE, code_challenge_method: "S256", state,
    }).toString(),
  });
}

async function token(clientId, code, verifier) {
  const res = await fetch(`${srv.base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-real-ip": nextIp() },
    body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: CURSOR_CB }).toString(),
  });
  return { status: res.status, body: await res.json() };
}

test("D7.2 e2e (built server): register cursor:// → consent → success page opening cursor://…?code=&state= → token (PKCE) → /mcp tools/list = the default 29 names", async () => {
  const reg = await registerCursor();
  assert.equal(reg.status, 201, `register: ${JSON.stringify(reg.body)}`);
  assert.deepEqual(reg.body.redirect_uris, [CURSOR_CB]);
  const clientId = reg.body.client_id;

  const authz = new URL(`${srv.base}/authorize`);
  for (const [k, v] of Object.entries({ client_id: clientId, redirect_uri: CURSOR_CB, response_type: "code", code_challenge: RFC_CHALLENGE, code_challenge_method: "S256", state: "c0959-get" })) authz.searchParams.set(k, v);
  const consent = await fetch(authz, { headers: { "x-real-ip": nextIp() } });
  assert.equal(consent.status, 200);
  assert.match(consent.headers.get("content-security-policy"), /form-action 'self' cursor:;/, "the consent page lets the form's 302 reach the app");
  assert.ok((await consent.text()).includes(`name="redirect_uri" value="${CURSOR_CB}"`));

  const state = "c0959 state&é=1";
  const res = await authorizePost(clientId, state);
  const loc = await nativeCallbackUrl(res);
  assert.ok(loc.startsWith(`${CURSOR_CB}?code=`), loc.slice(0, 60));
  const u = new URL(loc);
  assert.equal(u.searchParams.get("state"), state, "state round-trips verbatim");
  const code = u.searchParams.get("code");

  const tok = await token(clientId, code, RFC_VERIFIER);
  assert.equal(tok.status, 200, JSON.stringify(tok.body));
  assert.ok(tok.body.access_token.startsWith("nvo_at_"));

  const r = await rpc(srv.base, "/mcp", tok.body.access_token, "tools/list", {}, { "x-real-ip": nextIp() });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  const names = r.json.result.tools.map((t) => t.name).sort();
  assert.equal(names.length, 29, "a cursor:// client is on the default 29-tool surface");
  const expected = JSON.parse(readFileSync(FIXTURE, "utf8")).result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, expected, "same name set as the default OAuth surface snapshot");
});

test("D7.2 e2e mirrors: wrong PKCE verifier → invalid_grant; an off-table scheme and a cursor deeplink → 400 at /register with the table-rendered text", async () => {
  const reg = await registerCursor();
  assert.equal(reg.status, 201);
  const res = await authorizePost(reg.body.client_id, "c0959-mirror");
  const code = new URL(await nativeCallbackUrl(res)).searchParams.get("code");
  const bad = await token(reg.body.client_id, code, "wrong-verifier-wrong-verifier-wrong-verifier");
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, "invalid_grant");

  const off = await registerCursor(["myapp://x"]);
  assert.equal(off.status, 400);
  assert.equal(off.body.error, "invalid_redirect_uri");
  assert.match(off.body.error_description, /^myapp:\/\/x: redirect URIs must be .*cursor:\/\/anysphere\.cursor-mcp\/oauth\/callback \(Cursor\)/);
  assert.match(off.body.agent_instruction, /cursor:\/\/anysphere\.cursor-mcp\/oauth\/callback \(Cursor\)/);

  // R4-1: an app deeplink under the allow-listed scheme is not a callback → 400, so no client exists
  // whose unauthenticated /authorize error path could 302 into it.
  const deeplink = await registerCursor(["cursor://anysphere.cursor-deeplink/mcp/install?name=x&config=e30="]);
  assert.equal(deeplink.status, 400);
  assert.equal(deeplink.body.error, "invalid_redirect_uri");
});
