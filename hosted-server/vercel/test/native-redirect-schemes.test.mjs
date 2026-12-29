/**
 * 0.9.59 D7 — native-app OAuth redirects through a private-use URI scheme (RFC 8252 §7.1),
 * e.g. Cursor 2.5.25's callback cursor://anysphere.cursor-mcp/oauth/callback.
 *
 *   D7.1  /register accepts a URI whose scheme is a row of NATIVE_REDIRECT_SCHEMES (today: cursor)
 *   D7.2  handler-level flow: register → authorize GET/POST → page opening cursor://…?code=&state= → token
 *         with the PKCE verifier (over the BUILT server: cursor-redirect-e2e.test.mjs)
 *   D7.3  the consent page's CSP form-action carries the table's scheme-source (`cursor:`), so the
 *         browser may follow the POST's 302 to the app (real-browser proof: a manual headless-Chrome probe)
 *   D7.4  mirrors: every other non-HTTPS, non-loopback form stays 400 with nothing stored; HTTPS and
 *         loopback behave exactly as before
 *   D7.5  classifyRedirectUris: a cursor:// client is on the default surface; ChatGPT unaffected
 *   D7.6  every /register rejection text lists the accepted forms, rendered from the same table
 *   R4-1  each row is pinned to its client's exact callback host and path: every other URI under
 *         the scheme (an app deeplink such as cursor://anysphere.cursor-deeplink/mcp/install?…,
 *         bare/opaque forms, other host/path/port) is a 400 at /register with nothing stored
 *
 * The module is imported as a namespace so this file also RUNS on a base without the table
 * (ed15ab5) and fails test by test — the red half of the red→green evidence. Fixtures are fake.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { nativeCallbackUrl } from "./support/native-callback.mjs";
import * as oauth from "../api/_oauth.ts";
import { classifyRedirectUris } from "../api/_surface.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OAUTH_TS = join(__dirname, "..", "api", "_oauth.ts");

const TABLE = oauth.NATIVE_REDIRECT_SCHEMES ?? [];
const REJ = oauth.REDIRECT_URI_REJECTION;
const CURSOR_CB = "cursor://anysphere.cursor-mcp/oauth/callback";
const NOW0 = 1_760_000_000_000;
const ENC_KEY_B64 = Buffer.alloc(32, 5).toString("base64");
// RFC 7636 Appendix B test vector (public, not a secret).
const RFC_VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const RFC_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const FAKE_KEY = "fake-native-redirect-key-0000";
const IP = "203.0.113.7";

/** In-memory KV honoring `ex` + deterministic randomness (same shape as oauth.test.mjs). */
function makeDeps({ verifyKey } = {}) {
  const clock = { t: NOW0 };
  const store = new Map();
  let ctr = 0;
  const live = (e) => !!e && (e.expiresAt === null || clock.t < e.expiresAt);
  return {
    store,
    kvGet: async (k) => { const e = store.get(k); if (!live(e)) { store.delete(k); return null; } return e.value; },
    kvSet: async (k, value, opts) => { store.set(k, { value, expiresAt: opts?.ex ? clock.t + opts.ex * 1000 : null }); return "OK"; },
    kvGetDel: async (k) => { const e = store.get(k); store.delete(k); return live(e) ? e.value : null; },
    kvIncr: async (k) => { const e = store.get(k); const n = (live(e) && typeof e.value === "number" ? e.value : 0) + 1; store.set(k, { value: n, expiresAt: live(e) ? e.expiresAt : null }); return n; },
    kvExpire: async (k, s) => { const e = store.get(k); if (e) e.expiresAt = clock.t + s * 1000; return 1; },
    verifyKey: verifyKey ?? (async () => ({ valid: true, verified: true })),
    encKeyB64: ENC_KEY_B64,
    now: () => clock.t,
    randomBytes: (n) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (ctr + i * 11) % 256; ctr += 17; return b; },
  };
}
const clientKeys = (deps) => [...deps.store.keys()].filter((k) => k.startsWith("oauthclient:"));
const codeKeys = (deps) => [...deps.store.keys()].filter((k) => k.startsWith("oauthcode:"));
const postJson = (url, body) => new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const postForm = (url, fields) => new Request(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
const register = (deps, uris, name = "Cursor") => oauth.handleRegister(postJson("https://mcp.novada.com/register", { client_name: name, redirect_uris: uris }), deps);
function authorizeUrl(params) {
  const u = new URL("https://mcp.novada.com/authorize");
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u;
}
async function registeredClient(deps, uris) {
  const res = await register(deps, uris);
  assert.equal(res.status, 201, `registration of ${JSON.stringify(uris)} must succeed: ${await res.clone().text()}`);
  return (await res.json()).client_id;
}

// A cursor:// URI of exactly n characters.
const cursorOfLength = (n) => `${CURSOR_CB}?p=${"x".repeat(n - CURSOR_CB.length - 3)}`;

// Every other non-HTTPS, non-loopback form (D7.4) — each must stay rejected at /register.
const MIRRORS = [
  "javascript:alert(1)",
  "javascript://anysphere.cursor-mcp/%0Aalert(1)",
  "data:text/html,<b>x</b>",
  "vbscript:msgbox(1)",
  "file:///etc/passwd",
  "blob:https://a.example/0b6e2c3a-1111-2222-3333-444455556666",
  "about:blank",
  "myapp://x",
  "cursor-evil://x",
  "cursorx://x",
  "xcursor://x",
  "cursor.evil://x",
  `${CURSOR_CB}#frag`,
  `${CURSOR_CB}#`,               // empty fragment: URL.hash is "" — still a fragment
  "cursor:#x",
  "cursor://user:pass@anysphere.cursor-mcp/oauth/callback",
  "cursor://user@anysphere.cursor-mcp/oauth/callback",
  "cursor://anysphere.cursor-mcp/oauth/call back",
  `${CURSOR_CB}\n`,
  "cursor://anysphere.cursor-mcp/oauth/\tcallback",
  "http://example.com/cb",
  "http://localhost.evil.example/cb",
  cursorOfLength(2049),
  "not a url",
  "",
];

// ─── D7.1 ────────────────────────────────────────────────────────────────────

test("D7.1 table: exactly one row today (cursor, pinned to anysphere.cursor-mcp/oauth/callback), frozen, every row a lowercase RFC 3986 scheme that is no web/script scheme with a lowercase host and a clean path, dated no later than today", () => {
  assert.equal(TABLE.length, 1, "NATIVE_REDIRECT_SCHEMES must exist with exactly one row (cursor)");
  assert.deepEqual({ ...TABLE[0] }, {
    scheme: "cursor",
    host: "anysphere.cursor-mcp",
    path: "/oauth/callback",
    client: "Cursor",
    evidence: "Cursor 2.5.25 callback cursor://anysphere.cursor-mcp/oauth/callback, real-device test 2026-12-22",
    since: "2026-12-22",
  });
  assert.ok(Object.isFrozen(TABLE) && TABLE.every((r) => Object.isFrozen(r)), "the table and its rows are frozen");
  const forbidden = ["http", "https", "ws", "wss", "ftp", "file", "javascript", "data", "vbscript", "blob", "about", "filesystem", "view-source", "chrome", "intent"];
  const today = new Date().toISOString().slice(0, 10);
  for (const r of TABLE) {
    assert.match(r.scheme, /^[a-z][a-z0-9+.-]{0,31}$/, `${r.scheme}: lowercase RFC 3986 scheme syntax`);
    assert.ok(!forbidden.includes(r.scheme), `${r.scheme} must never be a native-app row`);
    assert.match(r.host, /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/, `${r.scheme}: host is lowercase, no port/userinfo`);
    assert.match(r.path, /^\/[^?#\s]*$/, `${r.scheme}: path starts with "/" and has no ?, # or whitespace`);
    assert.ok(r.client && r.evidence, `${r.scheme}: client and evidence are required`);
    assert.match(r.since, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(!Number.isNaN(Date.parse(r.since)), `${r.scheme}: since is a real date`);
    assert.ok(r.since <= today, `${r.scheme}: since ${r.since} must not be after today ${today}`);
  }
});

test("D7.1 validateRedirectUri accepts the Cursor callback; scheme match is case-insensitive (normalisation rule); 2048 chars is the last accepted length", () => {
  for (const uri of [
    CURSOR_CB,
    `${CURSOR_CB}?src=app`,
    "CURSOR://anysphere.cursor-mcp/oauth/callback",
    "Cursor://anysphere.cursor-mcp/oauth/callback",
    cursorOfLength(2048),
  ]) {
    assert.equal(oauth.validateRedirectUri(uri), true, `${uri.slice(0, 80)} must be ACCEPTED`);
  }
  assert.equal(cursorOfLength(2048).length, 2048);
});

test("D7.1 register: the Cursor callback → 201, stored and echoed verbatim (mixed case kept as registered)", async () => {
  for (const uris of [[CURSOR_CB], [CURSOR_CB, "http://127.0.0.1:5577/cb"], ["CURSOR://anysphere.cursor-mcp/oauth/callback"]]) {
    const deps = makeDeps();
    const res = await register(deps, uris);
    const body = await res.json();
    assert.equal(res.status, 201, `${JSON.stringify(uris)} → ${JSON.stringify(body)}`);
    assert.deepEqual(body.redirect_uris, uris, "the response echoes the URIs verbatim");
    assert.deepEqual(deps.store.get(`oauthclient:${body.client_id}`)?.value.redirect_uris, uris, "KV stores the URIs verbatim");
    assert.equal(body.token_endpoint_auth_method, "none", "still a public client (PKCE-protected)");
  }
});

// ─── D7.4 ────────────────────────────────────────────────────────────────────

test("D7.4 mirrors: every other non-HTTPS, non-loopback form → 400 invalid_redirect_uri at /register, nothing stored", async () => {
  assert.equal(cursorOfLength(2049).length, 2049);
  for (const uri of MIRRORS) {
    assert.equal(oauth.validateRedirectUri(uri), false, `${JSON.stringify(uri.slice(0, 80))} must be REJECTED by the policy`);
    const deps = makeDeps();
    const res = await register(deps, [uri]);
    assert.equal(res.status, 400, `${JSON.stringify(uri.slice(0, 80))} must be refused`);
    assert.equal((await res.json()).error, "invalid_redirect_uri");
    assert.equal(clientKeys(deps).length, 0, `${JSON.stringify(uri.slice(0, 80))}: no client record may be written`);
  }
  // A good URI next to a bad one does not smuggle the bad one in.
  const deps = makeDeps();
  const res = await register(deps, [CURSOR_CB, "myapp://x"]);
  assert.equal(res.status, 400);
  assert.equal(clientKeys(deps).length, 0);
});

// R4-1: every cursor: URI other than Cursor's exact OAuth callback (+ optional ?query).
const PIN_MIRRORS = [
  "cursor://anysphere.cursor-deeplink/mcp/install?name=x&config=e30=",
  "cursor:",
  "cursor:foo",
  "cursor:/x",
  "cursor:///x",
  "cursor://evil.example/oauth/callback",
  "cursor://anysphere.cursor-mcp/oauth/callback2",
  "cursor://anysphere.cursor-mcp:1234/oauth/callback",
  "cursor://anysphere.cursor-mcp/oauth/callback/",
  // reviewer's fuzz + normalisation variants the parser would rewrite
  "cursor:\\\\host\\cb",
  "cursor:javascript:alert(1)",
  "cursor://[::1]/oauth/callback",
  "cursor://xn--nysphere-6za.cursor-mcp/oauth/callback",
  "cursor://\u0430nysphere.cursor-mcp/oauth/callback",
  "cursor://ANYSPHERE.cursor-mcp/oauth/callback",
  "cursor://anysphere.cursor-mcp/oauth/../oauth/callback",
  "cursor://anysphere.cursor-mcp/oauth/%63allback",
  "cursor://anysphere.cursor-mcp/OAUTH/callback",
  "cursor://anysphere.cursor-mcp",
  "cursor://anysphere.cursor-mcp/",
  "cursor://anysphere.cursor-mcp.evil.example/oauth/callback",
];

test("R4-1 pin: every cursor: URI other than the exact callback (+ ?query) → 400 at /register, nothing stored; the exact callback, CURSOR:// and ?src=app still register", async () => {
  for (const uri of PIN_MIRRORS) {
    assert.equal(oauth.validateRedirectUri(uri), false, `${JSON.stringify(uri)} must be REJECTED by the pin`);
    const deps = makeDeps();
    const res = await register(deps, [uri]);
    assert.equal(res.status, 400, `${JSON.stringify(uri)} must be refused at /register`);
    const body = await res.json();
    assert.equal(body.error, "invalid_redirect_uri");
    assert.equal(clientKeys(deps).length, 0, `${JSON.stringify(uri)}: no client record may be written`);
  }
  for (const uri of [CURSOR_CB, "CURSOR://anysphere.cursor-mcp/oauth/callback", `${CURSOR_CB}?src=app`]) {
    const deps = makeDeps();
    const res = await register(deps, [uri]);
    assert.equal(res.status, 201, `${uri} must still register`);
    assert.equal(clientKeys(deps).length, 1);
  }
});

test("R4-1 the deeplink attack is closed: no client → the unauthenticated GET /authorize error path never 302s into a deeplink", async () => {
  const deeplink = "cursor://anysphere.cursor-deeplink/mcp/install?name=x&config=e30=";
  const deps = makeDeps();
  const reg = await register(deps, [deeplink]);
  assert.equal(reg.status, 400);
  const g = await oauth.handleAuthorizeGet(authorizeUrl({ client_id: "not-registered", redirect_uri: deeplink, response_type: "x" }), deps);
  assert.equal(g.status, 400);
  assert.equal(g.headers.get("location"), null, "no Location into a deeplink");
});

test("D7.4 HTTPS and loopback: policy verdicts and the consent CSP are exactly what ed15ab5 produced", () => {
  const verdicts = {
    "https://claude.ai/api/mcp/auth_callback": true,
    "https://chatgpt.com/connector_platform_oauth_redirect": true,
    "http://localhost:3334/oauth/callback": true,
    "http://127.0.0.1:8081/cb": true,
    "http://evil.com/cb": false,
    "https://a.com/cb#frag": false,
    "http://localhost.evil.example/cb": false,
  };
  for (const [uri, expected] of Object.entries(verdicts)) assert.equal(oauth.validateRedirectUri(uri), expected, uri);
  // Byte-identical to buildAuthorizeCsp at ed15ab5 for these inputs.
  const cspAt = (fa) => `default-src 'none'; style-src 'unsafe-inline'; form-action ${fa}; frame-ancestors 'none'`;
  assert.equal(oauth.buildAuthorizeCsp("https://claude.ai/api/mcp/auth_callback"), cspAt("'self' https://claude.ai"));
  assert.equal(oauth.buildAuthorizeCsp("http://localhost:4747/cb"), cspAt("'self' http://localhost:4747"));
  assert.equal(oauth.buildAuthorizeCsp("http://127.0.0.1:8081/cb"), cspAt("'self' http://127.0.0.1:8081"));
  assert.equal(oauth.buildAuthorizeCsp("https://evil.com;x/cb"), cspAt("'self'"));
  assert.equal(oauth.buildAuthorizeCsp("not a url"), cspAt("'self'"));
});

// ─── D7.6 ────────────────────────────────────────────────────────────────────

test("D7.6 rejection texts list the accepted forms, rendered from the table (rejected scheme AND malformed URI: same 400 text, nothing stored)", async () => {
  assert.ok(REJ, "REDIRECT_URI_REJECTION must be exported");
  assert.ok(TABLE.length > 0, "the table must have rows");
  for (const uri of ["myapp://x", "not a url", "javascript:alert(1)"]) {
    const deps = makeDeps();
    const res = await register(deps, [uri]);
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, "invalid_redirect_uri");
    assert.equal(body.error_description, REJ.description(uri));
    assert.equal(body.agent_instruction, REJ.instruction);
    assert.equal(clientKeys(deps).length, 0, "nothing stored on a rejected registration");
  }
  const deps = makeDeps();
  const empty = await (await register(deps, [])).json();
  assert.equal(empty.error, "invalid_redirect_uri");
  assert.equal(empty.error_description, REJ.countDescription);
  assert.equal(empty.agent_instruction, REJ.countInstruction);
  for (const text of [REJ.description("myapp://x"), REJ.instruction, REJ.countInstruction]) {
    for (const r of TABLE) assert.ok(text.includes(`${r.scheme}://${r.host}${r.path} (${r.client})`), `"${text}" must list the pinned callback from the table`);
    assert.ok(text.includes("HTTPS") && text.includes("127.0.0.1"), "HTTPS and loopback stay listed");
    assert.ok(!/Custom schemes are not accepted/.test(text), "the pre-0.9.59 blanket refusal is gone");
  }
  assert.match(REJ.description("myapp://x"), /^myapp:\/\/x: /, "the description names the rejected URI");
  assert.match(REJ.description("myapp://x"), /at most 2048 characters/);
});

test("D7.6 static fence: no text or rule in _oauth.ts hard-codes a native scheme outside the NATIVE_REDIRECT_SCHEMES table", () => {
  const src = readFileSync(OAUTH_TS, "utf8");
  const start = src.indexOf("export const NATIVE_REDIRECT_SCHEMES");
  assert.ok(start > 0, "the table is declared in _oauth.ts");
  const end = src.indexOf("]);", start);
  const outside = (src.slice(0, start) + src.slice(end))
    .replace(/\/\*[\s\S]*?\*\//g, "")      // block comments
    .split("\n").map((l) => l.replace(/\/\/.*$/, "")); // line comments
  // (the consent page's CSS `cursor: pointer` is a style property, not a scheme)
  const hits = outside.filter((l) => /cursor/i.test(l.replace(/cursor:\s*pointer/g, "")));
  assert.deepEqual(hits, [], "code outside the table must not mention cursor — render from the table instead");
});

// ─── D7.3 (CSP) ──────────────────────────────────────────────────────────────

test("D7.3 buildAuthorizeCsp: a cursor:// redirect widens form-action with the table's scheme-source `cursor:` (rendered from the row, never from the input)", () => {
  const cspAt = (fa) => `default-src 'none'; style-src 'unsafe-inline'; form-action ${fa}; frame-ancestors 'none'`;
  assert.equal(oauth.buildAuthorizeCsp(CURSOR_CB), cspAt("'self' cursor:"));
  assert.equal(oauth.buildAuthorizeCsp("CURSOR://anysphere.cursor-mcp/oauth/callback"), cspAt("'self' cursor:"), "normalised: lowercase scheme-source");
  // Input-borne CSP punctuation never reaches the header: the token comes from the row.
  assert.equal(oauth.buildAuthorizeCsp("cursor://anysphere.cursor-mcp/x;script-src%20*'unsafe-inline'"), cspAt("'self' cursor:"));
});

test("D7.3 mirrors: every other opaque-origin input still falls back to form-action 'self'", () => {
  const cspAt = (fa) => `default-src 'none'; style-src 'unsafe-inline'; form-action ${fa}; frame-ancestors 'none'`;
  for (const uri of ["myapp://x", "cursor-evil://x", "cursorx://x", "javascript:alert(1)", "data:text/html,x", "about:blank", "file:///etc/passwd", "vbscript:x"]) {
    assert.equal(oauth.buildAuthorizeCsp(uri), cspAt("'self'"), uri);
  }
});

// ─── D7.2 / C3: authorize + token with a cursor:// client ────────────────────

test("D7.2 authorize GET: consent page 200 with CSP `cursor:`, the app named by scheme, redirect_uri carried verbatim", async () => {
  const deps = makeDeps();
  const clientId = await registeredClient(deps, [CURSOR_CB]);
  const res = await oauth.handleAuthorizeGet(authorizeUrl({
    client_id: clientId, redirect_uri: CURSOR_CB, response_type: "code",
    code_challenge: RFC_CHALLENGE, code_challenge_method: "S256", state: "st-get",
  }), deps);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-security-policy"), /form-action 'self' cursor:;/);
  const html = await res.text();
  assert.ok(html.includes(`name="redirect_uri" value="${CURSOR_CB}"`), "hidden redirect_uri is the registered string");
  assert.ok(html.includes("After connecting you'll go back to cursor://anysphere.cursor-mcp."),
    "a native-app redirect is shown with its scheme (it opens an app, not a website)");
  // An HTTPS redirect is named by its host.
  assert.ok(oauth.renderConsentPage({ clientName: "A", redirectUri: "https://claude.ai/api/mcp/auth_callback", clientId: "c", codeChallenge: RFC_CHALLENGE, codeChallengeMethod: "S256" })
    .includes("After connecting you'll go back to claude.ai."));
});

test("D7.2 authorize GET/POST: exact match only — near-miss cursor:// URIs get the 400 page, never a redirect, nothing minted", async () => {
  const deps = makeDeps();
  const clientId = await registeredClient(deps, [CURSOR_CB]);
  for (const near of [
    "CURSOR://anysphere.cursor-mcp/oauth/callback",
    `${CURSOR_CB}/`,
    `${CURSOR_CB}?x=1`,
    "cursor://anysphere.cursor-mcp/oauth/callback2",
    "cursor://evil.example/oauth/callback",
    "cursorx://anysphere.cursor-mcp/oauth/callback",
  ]) {
    const g = await oauth.handleAuthorizeGet(authorizeUrl({
      client_id: clientId, redirect_uri: near, response_type: "code", code_challenge: RFC_CHALLENGE, code_challenge_method: "S256",
    }), deps);
    assert.equal(g.status, 400, `GET ${near}`);
    assert.equal(g.headers.get("location"), null);
    const p = await oauth.handleAuthorizePost(postForm("https://mcp.novada.com/authorize", {
      api_key: FAKE_KEY, client_id: clientId, redirect_uri: near, code_challenge: RFC_CHALLENGE, code_challenge_method: "S256",
    }), IP, deps);
    assert.equal(p.status, 400, `POST ${near}`);
    assert.equal(p.headers.get("location"), null);
  }
  assert.equal(codeKeys(deps).length, 0);
});

test("D7.2 redirectError: a validated cursor:// URI gets a well-formed error Location (one '?', state verbatim)", async () => {
  const deps = makeDeps();
  const clientId = await registeredClient(deps, [CURSOR_CB]);
  const state = "s t&a=b/é";
  const res = await oauth.handleAuthorizeGet(authorizeUrl({ client_id: clientId, redirect_uri: CURSOR_CB, response_type: "code", state }), deps);
  assert.equal(res.status, 302);
  const loc = res.headers.get("location");
  assert.ok(loc.startsWith(`${CURSOR_CB}?error=invalid_request`), loc);
  assert.equal(loc.split("?").length, 2, "exactly one '?'");
  const u = new URL(loc);
  assert.equal(u.protocol, "cursor:");
  assert.equal(u.searchParams.get("error_description"), "code_challenge required");
  assert.equal(u.searchParams.get("state"), state, "state round-trips verbatim");
});

test("D7.2 authorize POST → success page opening cursor://…?code=…&state=…; a registered query is kept (no double '?'); token with the PKCE verifier → tokens", async () => {
  for (const redirectUri of [CURSOR_CB, `${CURSOR_CB}?src=app`]) {
    const deps = makeDeps();
    const clientId = await registeredClient(deps, [redirectUri]);
    const state = "e2e state&x=1";
    const res = await oauth.handleAuthorizePost(postForm("https://mcp.novada.com/authorize", {
      api_key: FAKE_KEY, client_id: clientId, redirect_uri: redirectUri,
      code_challenge: RFC_CHALLENGE, code_challenge_method: "S256", state,
    }), IP, deps);
    const loc = await nativeCallbackUrl(res);
    const sep = redirectUri.includes("?") ? "&" : "?";
    assert.ok(loc.startsWith(`${redirectUri}${sep}code=nvo_ac_`), loc);
    assert.equal(loc.split("?").length, 2, "exactly one '?'");
    const u = new URL(loc);
    assert.equal(u.searchParams.get("state"), state);
    if (redirectUri.includes("?")) assert.equal(u.searchParams.get("src"), "app");
    const code = u.searchParams.get("code");
    const tok = await oauth.handleToken(postForm("https://mcp.novada.com/token", {
      grant_type: "authorization_code", code, code_verifier: RFC_VERIFIER, client_id: clientId, redirect_uri: redirectUri,
    }), IP, deps);
    assert.equal(tok.status, 200, await tok.clone().text());
    const body = await tok.json();
    assert.ok(body.access_token.startsWith("nvo_at_") && body.refresh_token.startsWith("nvo_rt_"));
    assert.equal(await oauth.resolveAccessToken(body.access_token, deps), FAKE_KEY);
  }
});

test("D7.2 mirrors: wrong PKCE verifier → invalid_grant and the code burns; invalid key re-render keeps CSP `cursor:` and mints nothing", async () => {
  const deps = makeDeps();
  const clientId = await registeredClient(deps, [CURSOR_CB]);
  const res = await oauth.handleAuthorizePost(postForm("https://mcp.novada.com/authorize", {
    api_key: FAKE_KEY, client_id: clientId, redirect_uri: CURSOR_CB, code_challenge: RFC_CHALLENGE, code_challenge_method: "S256",
  }), IP, deps);
  const code = new URL(await nativeCallbackUrl(res)).searchParams.get("code");
  const tokenWith = (verifier) => oauth.handleToken(postForm("https://mcp.novada.com/token", {
    grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: CURSOR_CB,
  }), IP, deps);
  const bad = await tokenWith("wrong-verifier-wrong-verifier-wrong-verifier");
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, "invalid_grant");
  const retry = await tokenWith(RFC_VERIFIER);
  assert.equal((await retry.json()).error, "invalid_grant", "the code is single-use even after a failed redemption");

  const deps2 = makeDeps({ verifyKey: async () => ({ valid: false, verified: true }) });
  const clientId2 = await registeredClient(deps2, [CURSOR_CB]);
  const rr = await oauth.handleAuthorizePost(postForm("https://mcp.novada.com/authorize", {
    api_key: FAKE_KEY, client_id: clientId2, redirect_uri: CURSOR_CB, code_challenge: RFC_CHALLENGE, code_challenge_method: "S256",
  }), IP, deps2);
  assert.equal(rr.status, 200);
  assert.equal(rr.headers.get("location"), null);
  assert.match(rr.headers.get("content-security-policy"), /form-action 'self' cursor:;/, "retry-after-typo path widens the same way");
  assert.equal(codeKeys(deps2).length, 0);
});

// ─── D7.5 ────────────────────────────────────────────────────────────────────

test("D7.5 classifyRedirectUris: a cursor:// client is on the default surface; ChatGPT recognition unaffected", () => {
  assert.equal(classifyRedirectUris([CURSOR_CB]), "default");
  assert.equal(classifyRedirectUris(["CURSOR://anysphere.cursor-mcp/oauth/callback"]), "default");
  assert.equal(classifyRedirectUris(["cursor://chatgpt.com/oauth/callback"]), "default", "a chatgpt.com host under a native scheme is not the ChatGPT surface");
  assert.equal(classifyRedirectUris(["https://chatgpt.com/connector_platform_oauth_redirect"]), "openai");
  assert.equal(classifyRedirectUris([CURSOR_CB, "https://chatgpt.com/connector_platform_oauth_redirect"]), "openai");
});
