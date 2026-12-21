/**
 * Lane A (0.9.59) C2/C3/C4 — /mcp auth gate, e2e over raw HTTP against the BUILT server
 * (dist/server.mjs), KV stub, offline account-API stub (support/stub-account-api.mjs,
 * which also loads net-guard: nothing can leave the machine), local telemetry sink.
 *
 *   C2  every placeholder-table row → 401 INVALID_TOKEN, a message naming the placeholder /
 *       unexpanded variable and the fix, and the account API is NOT called; mirror cases
 *       (realistic random keys, strings merely containing "key") are NOT flagged — they
 *       reach the account API stub and are accepted.
 *   C3  the upstream-rejected and malformed 401s name the key type + page from the ONE
 *       NOVADA_KEY_SOURCE row (_oauth.ts) — the same constant the consent page uses.
 *   C4  every MISSING_TOKEN / INVALID_TOKEN row carries the right reject_reason (also in the
 *       401 body, error.data.reject_reason) and no field holds the token or any 8-char slice.
 *   DoD error path: a failing telemetry insert (sink 500 / sink connection reset) does not
 *       change the 401 response by one byte.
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
import { NOVADA_KEY_SOURCE, KEY_REJECTION_TEXT } from "../api/_oauth.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const STUB = pathToFileURL(join(__dirname, "support", "stub-account-api.mjs")).href;

let srv, sink, accountLog, netLog, sinkMode = "ok", ipSeq = 0;
const telemetry = [];
const lines = (p) => (existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").filter(Boolean) : []);
const accountCalls = () => lines(accountLog).length;
const nextIp = () => { ipSeq += 1; return `198.51.100.${(ipSeq % 250) + 1}`; };
/** Runtime-generated, key-shaped, obviously-fake (never a literal in this repo). */
const fakeKey = (n = 32) => randomBytes(48).toString("base64url").replace(/[-_]/g, "Q").slice(0, n);

async function waitFor(pred, ms = 5000) {
  for (let i = 0; i < ms / 50; i++) { if (pred()) return; await new Promise((r) => setTimeout(r, 50)); }
}

let dir;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), "a0959-auth-"));
  accountLog = join(dir, "account-api.jsonl");
  netLog = join(dir, "net-guard.jsonl");
  writeFileSync(accountLog, "");
  sink = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      if (sinkMode === "reset") { req.socket.destroy(); return; }
      if (req.url.startsWith("/rest/v1/mcp_events")) { try { const j = JSON.parse(body); telemetry.push(...(Array.isArray(j) ? j : [j])); } catch { /* ignore */ } }
      if (sinkMode === "500") { res.writeHead(500, { "content-type": "application/json" }); res.end('{"message":"insert failed (test)"}'); return; }
      res.writeHead(201, { "content-type": "application/json" }); res.end("[]");
    });
  });
  await new Promise((r) => sink.listen(0, "127.0.0.1", r));
  srv = await startHostedServer({
    NODE_OPTIONS: `--import ${STUB}`,
    ACCOUNT_API_LOG: accountLog,
    NET_GUARD_LOG: netLog,
    RATE_LIMIT_PER_MIN: "600",
    TELEMETRY_SUPABASE_URL: `http://127.0.0.1:${sink.address().port}`,
    TELEMETRY_SUPABASE_KEY: "test-sink-key",
    // Random per run (not a real secret): turns hq_identity ON so the tests can prove it stays
    // null for values that are not a Novada key (review finding 4).
    NOVADA_LOG_IDENTITY_AES_KEY: randomBytes(32).toString("base64"),
  });
});
after(() => { srv?.stop(); sink?.close(); if (dir) rmSync(dir, { recursive: true, force: true }); });

/** One request with a unique UA marker → { r, row } (the telemetry row it produced, if any). */
async function attempt(bearer, label, { path = "/mcp", expectRow = true } = {}) {
  const ua = `a0959-auth/${label}`;
  const r = await rpc(srv.base, path, bearer, "tools/list", {}, { "user-agent": ua, "x-real-ip": nextIp() });
  const rows = () => telemetry.filter((t) => t.user_agent === ua);
  if (expectRow) await waitFor(() => rows().length >= 1);
  return { r, rows: rows() };
}

/** C4 leak fence: no value in the row holds the token or any 8-char slice of it. */
function assertNoKeyMaterial(row, token) {
  const values = Object.values(row).filter((v) => v !== null && v !== undefined).map((v) => (typeof v === "string" ? v : JSON.stringify(v)));
  const n = Math.min(8, token.length);
  for (let i = 0; i + n <= token.length; i++) {
    const slice = token.slice(i, i + n);
    for (const v of values) assert.ok(!v.includes(slice), `row value ${JSON.stringify(v).slice(0, 60)} contains token slice #${i}`);
  }
}

// [label, bearer (what follows "Authorization: Bearer "), expected reject_reason, phrase the message must contain]
const PLACEHOLDER_CASES = [
  ["your_key", "your_key", "placeholder", /"your_key" is the placeholder from the setup instructions/],
  ["YOUR_KEY", "YOUR_KEY", "placeholder", /"YOUR_KEY" is the placeholder/],
  ["YOUR_API_KEY", "YOUR_API_KEY", "placeholder", /"YOUR_API_KEY" is the placeholder/],
  ["YOUR_NOVADA_API_KEY", "YOUR_NOVADA_API_KEY", "placeholder", /"YOUR_NOVADA_API_KEY" is the placeholder/],
  ["angle-NOVADA_API_KEY", "<NOVADA_API_KEY>", "placeholder", /"NOVADA_API_KEY" is the placeholder.*angle brackets/],
  ["your-api-key", "your-api-key", "placeholder", /"your-api-key" is the placeholder/],
  ["runs-of-x", "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "placeholder", /a run of x/],
  ["x-groups", "XXXX-XXXX-XXXX-XXXX", "placeholder", /a run of x/],
  ["shell-var", "${NOVADA_API_KEY}", "placeholder", /"\$\{NOVADA_API_KEY\}" is an unexpanded variable reference/],
  ["env-var", "${env:NOVADA_API_KEY}", "placeholder", /"\$\{env:NOVADA_API_KEY\}" reached the server unexpanded/],
  ["input-var", "${input:novada_api_key}", "placeholder", /"\$\{input:novada_api_key\}" reached the server unexpanded/],
  ["dollar-var", "$NOVADA_API_KEY", "placeholder", /unexpanded variable reference/],
  ["mustache", "{{NOVADA_API_KEY}}", "placeholder", /unrendered template variable/],
  ["undefined", "undefined", "placeholder", /literal "undefined"/],
  ["masked", "nvda****************wxyz", "placeholder", /masked or shortened key/],
  ["bearer-bearer-placeholder", "Bearer YOUR_KEY", "placeholder", /"YOUR_KEY" is the placeholder.*"Bearer" twice/],
  ["quoted-placeholder", "\"YOUR_API_KEY\"", "placeholder", /"YOUR_API_KEY" is the placeholder.*quotes/],
];

for (const [label, bearer, reason, phrase] of PLACEHOLDER_CASES) {
  test(`C2/C4: placeholder row "${label}" → 401 INVALID_TOKEN (${reason}), account API NOT called, row has reject_reason`, async () => {
    const before = accountCalls();
    const { r, rows } = await attempt(bearer, `ph-${label}`);
    assert.equal(r.status, 401, r.text);
    assert.equal(r.json.error.data.code, "INVALID_TOKEN");
    assert.equal(r.json.error.data.reject_reason, reason);
    assert.match(r.json.error.message, phrase);
    assert.ok(r.json.error.message.includes(NOVADA_KEY_SOURCE.url), "message names the key page from the ONE constant");
    assert.match(r.json.error.data.agent_instruction, /not a real key, so nothing was sent to Novada/);
    assert.match(r.headers.get("www-authenticate"), /error="invalid_token"/);
    assert.equal(accountCalls(), before, "the account API stub must NOT be called for a placeholder");
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0].outcome, "INVALID_TOKEN");
    assert.equal(rows[0].reject_reason, reason);
    assert.equal(rows[0].rejection_stage, "pre_auth");
    assert.equal(rows[0].client_name, "unknown:a0959-auth");
    assert.equal(rows[0].hq_identity, null, "a placeholder is not a key: nothing HQ-decryptable is stored");
  });
}

// Wrappers around something key-shaped: malformed, account API not called, the inner key
// is never echoed into the 401 or the row.
for (const [label, wrap, phrase] of [
  ["bearer-bearer-key", (k) => `Bearer ${k}`, /"Bearer" twice/],
  ["double-quoted-key", (k) => `"${k}"`, /wrapped in quotes/],
  ["single-quoted-key", (k) => `'${k}'`, /wrapped in quotes/],
  ["angle-key", (k) => `<${k}>`, /angle brackets/],
]) {
  test(`C2/C4: wrapper "${label}" around a key-shaped value → 401 malformed, no upstream call, key never echoed`, async () => {
    const inner = fakeKey();
    const before = accountCalls();
    const { r, rows } = await attempt(wrap(inner), `wr-${label}`);
    assert.equal(r.status, 401, r.text);
    assert.equal(r.json.error.data.reject_reason, "malformed");
    assert.match(r.json.error.message, phrase);
    assert.ok(r.json.error.message.includes(NOVADA_KEY_SOURCE.url));
    assert.ok(!r.text.includes(inner.slice(0, 8)), "the 401 must not echo the wrapped key");
    assert.equal(accountCalls(), before, "no account-API call for a wrapped value");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reject_reason, "malformed");
    assert.equal(typeof rows[0].hq_identity, "string", "a wrapped value may be a real Novada key: HQ identity kept (pre-0.9.59 behaviour)");
    assertNoKeyMaterial(rows[0], inner);
  });
}

// Mirror: realistic random keys and strings merely CONTAINING "key"/"x"/"test" are NOT flagged —
// they go to the account API (stub: accepted) and the request succeeds.
const MIRRORS = [
  ["random-base62-32", () => fakeKey(32)],
  ["random-hex-32", () => randomBytes(16).toString("hex")],
  ["random-base62-48", () => fakeKey(48)],
  ["contains-key", () => `mykey${fakeKey(20)}`],
  ["contains-api-key", () => `${fakeKey(10)}-api-key-${fakeKey(10)}`],
  ["contains-YOUR_KEY", () => `YOUR_KEY_${fakeKey(20)}`],
  ["contains-xxxx", () => `${fakeKey(12)}xxxx${fakeKey(12)}`],
  ["contains-token-test", () => `token${fakeKey(8)}test${fakeKey(8)}`],
];
for (const [label, make] of MIRRORS) {
  test(`C2 mirror: "${label}" is NOT flagged — it reaches the account API stub and is accepted`, async () => {
    const key = make();
    const before = accountCalls();
    const { r } = await attempt(key, `mirror-${label}`, { expectRow: false });
    assert.equal(r.status, 200, r.text);
    assert.equal(accountCalls(), before + 1, "a non-placeholder key must be verified upstream exactly once");
  });
}

test("C3/C4: upstream-rejected key → 401 naming the key type + page (ONE constant), reject_reason upstream_rejected, no key material in the row", async () => {
  const key = `${fakeKey(12)}REJECT${fakeKey(14)}`;
  const before = accountCalls();
  const { r, rows } = await attempt(key, "upstream-rejected");
  assert.equal(r.status, 401, r.text);
  assert.equal(accountCalls(), before + 1, "a well-formed key IS verified upstream");
  assert.equal(r.json.error.message, KEY_REJECTION_TEXT.upstream_rejected.message);
  assert.equal(r.json.error.data.agent_instruction, KEY_REJECTION_TEXT.upstream_rejected.instruction);
  assert.ok(r.json.error.message.includes(NOVADA_KEY_SOURCE.keyType) && r.json.error.message.includes(NOVADA_KEY_SOURCE.url));
  assert.ok(r.json.error.message.includes(`(${NOVADA_KEY_SOURCE.shape})`), "says what IS accepted: a Novada API key (32 hex characters)");
  assert.doesNotMatch(`${r.json.error.message} ${r.json.error.data.agent_instruction}`, /scraper|unblocker|proxy|browser|product/i,
    "Lane M D1.1: every Novada product key is accepted — the text must not blame a 'wrong product key'");
  assert.equal(r.json.error.data.reject_reason, "upstream_rejected");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].reject_reason, "upstream_rejected");
  assert.equal(typeof rows[0].hq_identity, "string", "a real-key rejection keeps HQ identity (unchanged)");
  assertNoKeyMaterial(rows[0], key);
  assert.ok(!r.text.includes(key.slice(0, 8)));
});

test("C3/C4: malformed (format) key → 401 naming the key type + page, reject_reason malformed, no upstream call", async () => {
  const before = accountCalls();
  const { r, rows } = await attempt("short-k3y", "malformed-short");
  assert.equal(r.status, 401, r.text);
  assert.equal(accountCalls(), before);
  assert.equal(r.json.error.message, KEY_REJECTION_TEXT.malformed.message);
  assert.equal(r.json.error.data.reject_reason, "malformed");
  assert.equal(rows[0].reject_reason, "malformed");
  assert.equal(rows[0].hq_identity, null, "I5 (RV F1): a value that fails the format check is not a Novada key — nothing HQ-decryptable is stored");
  assertNoKeyMaterial(rows[0], "short-k3y");
});

// I5 (RV-review F1): values that fail validateToken's format check are not Novada keys (a JWT,
// a secret with "/" or "+", a 12-char proxy password). They must not be stored as hq_identity
// (HQ-decryptable). All runtime-generated, obviously fake. Mirror: the upstream_rejected test
// above still asserts a real-key rejection keeps hq_identity.
for (const [label, make] of [
  ["JWT-shaped", () => `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString("base64url")}.${Buffer.from('{"sub":"fake-test"}').toString("base64url")}.${fakeKey(43)}`],
  ["slash/plus secret", () => `${fakeKey(20)}/${fakeKey(10)}+${fakeKey(9)}`],
  ["12-char value", () => fakeKey(12)],
]) {
  test(`I5: malformed ${label} → reject_reason malformed, hq_identity null, no upstream call, no key material`, async () => {
    const value = make();
    const before = accountCalls();
    const { r, rows } = await attempt(value, `i5-${label}`);
    assert.equal(r.status, 401, r.text);
    assert.equal(accountCalls(), before, "a format failure never reaches the account API");
    assert.equal(r.json.error.data.reject_reason, "malformed");
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0].reject_reason, "malformed");
    assert.equal(rows[0].hq_identity, null, "not a Novada key: nothing HQ-decryptable is stored");
    assertNoKeyMaterial(rows[0], value);
  });
}

test("C4: missing credential → 401 MISSING_TOKEN, reject_reason missing, instruction names the key page", async () => {
  const { r, rows } = await attempt(null, "missing");
  assert.equal(r.status, 401, r.text);
  assert.equal(r.json.error.data.code, "MISSING_TOKEN");
  assert.equal(r.json.error.data.reject_reason, "missing");
  assert.ok(r.json.error.data.agent_instruction.includes(`${NOVADA_KEY_SOURCE.keyType} (${NOVADA_KEY_SOURCE.shape}) from ${NOVADA_KEY_SOURCE.url}`), "names the key type, shape and page");
  assert.ok(r.json.error.data.agent_instruction.includes(NOVADA_KEY_SOURCE.url));
  assert.match(r.json.error.message, /bills each call to your own Novada balance/, "message otherwise unchanged");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, "MISSING_TOKEN");
  assert.equal(rows[0].reject_reason, "missing");
  assert.equal(rows[0].token_hash, null);
});

// Addendum (Lane M D1.2: 14 of 72 first-call failures were expired/unknown OAuth tokens): every
// token of this server's OAuth shape that is not a live access token → oauth_unknown, "reconnect /
// re-authorize the connector", never "paste a key", never the account API.
for (const [label, prefix] of [["expired/unknown access token", "nvo_at_"], ["refresh token sent as Bearer", "nvo_rt_"], ["authorization code sent as Bearer", "nvo_ac_"]]) {
  test(`C4 addendum: ${label} (${prefix}…) → 401 oauth_unknown, "reconnect the connector", no account-API call, no key material`, async () => {
    const tok = `${prefix}${fakeKey(43)}`;
    const before = accountCalls();
    const { r, rows } = await attempt(tok, `oauth-${prefix}`);
    assert.equal(r.status, 401, r.text);
    assert.equal(r.json.error.data.code, "INVALID_TOKEN");
    assert.equal(r.json.error.data.reject_reason, "oauth_unknown");
    assert.equal(r.json.error.message, KEY_REJECTION_TEXT.oauth_unknown.message);
    assert.match(r.json.error.message, /Reconnect the Novada connector in your MCP client — re-authorize it/);
    assert.match(r.json.error.data.agent_instruction, /reconnect \(re-authorize\) the Novada connector/);
    for (const t of [r.json.error.message, r.json.error.data.agent_instruction]) {
      assert.doesNotMatch(t, /paste|API key/i, "an OAuth failure must not send the user to paste an API key");
    }
    assert.match(r.headers.get("www-authenticate"), /error="invalid_token"/, "clients still get the RFC 6750 signal to refresh");
    assert.equal(accountCalls(), before, "an OAuth-shaped token never reaches the account API");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reject_reason, "oauth_unknown");
    assert.equal(rows[0].hq_identity, null, "an OAuth token (maybe a live refresh token) is never stored HQ-decryptable");
    assertNoKeyMaterial(rows[0], tok.slice(prefix.length));
  });
}

test("C4 addendum mirror: a malformed 32-char non-hex string (not OAuth-shaped) is still tagged malformed", async () => {
  const bad = `${fakeKey(16)}.${fakeKey(15)}`; // 32 chars, a "." no key has
  assert.equal(bad.length, 32);
  const before = accountCalls();
  const { r, rows } = await attempt(bad, "malformed-32");
  assert.equal(r.status, 401, r.text);
  assert.equal(r.json.error.data.reject_reason, "malformed");
  assert.equal(r.json.error.message, KEY_REJECTION_TEXT.malformed.message);
  assert.equal(accountCalls(), before);
  assert.equal(rows[0].reject_reason, "malformed");
  assertNoKeyMaterial(rows[0], bad);
});

test("C4 addendum mirror: a near-miss prefix (nvo_zz_…) is NOT treated as OAuth — it goes to the account API like any key", async () => {
  const before = accountCalls();
  const { r } = await attempt(`nvo_zz_${fakeKey(25)}`, "oauth-near-miss", { expectRow: false });
  assert.equal(r.status, 200, r.text);
  assert.equal(accountCalls(), before + 1);
});

// Addendum item 3 (chosen: implemented as rows of the existing value table, reason stays "malformed"):
for (const [label, prefix] of [["OpenAI-style", "sk-"], ["Anthropic-style", "sk-ant-"], ["Firecrawl", "fc-"], ["Tavily", "tvly-"]]) {
  test(`C2 addendum: another provider's key (${label}, "${prefix}…") → 401 malformed, prefix-only echo, no account-API call`, async () => {
    const tok = `${prefix}${fakeKey(32)}`;
    const before = accountCalls();
    const { r, rows } = await attempt(tok, `other-${prefix}`);
    assert.equal(r.status, 401, r.text);
    assert.equal(r.json.error.data.reject_reason, "malformed");
    assert.match(r.json.error.message, new RegExp(`another provider's API key \\(it starts with "${prefix}"\\), not a Novada API key`));
    assert.ok(r.json.error.message.includes(NOVADA_KEY_SOURCE.url));
    assert.ok(!r.text.includes(tok.slice(prefix.length, prefix.length + 8)), "only the prefix is echoed");
    assert.equal(accountCalls(), before);
    assert.equal(rows[0].hq_identity, null, "another provider's live secret is never stored HQ-decryptable (review finding 4)");
    assertNoKeyMaterial(rows[0], tok.slice(prefix.length));
  });
}

// Review findings 1/2/8: oversized and mojibake values on the real /mcp path.
test("review: an oversized credential (600 chars) → 401 malformed (too_long) fast, no account-API call, no echo", async () => {
  const big = `${"x".repeat(60)}!${Array.from({ length: 9 }, () => fakeKey(64)).join("")}`.slice(0, 600);
  assert.equal(big.length, 600);
  const before = accountCalls();
  const t0 = Date.now();
  const { r, rows } = await attempt(big, "too-long");
  assert.equal(r.status, 401, r.text);
  assert.equal(r.json.error.data.reject_reason, "malformed");
  assert.match(r.json.error.message, /is 600 characters long — far too long to be a key/);
  assert.ok(Date.now() - t0 < 3000, "bounded before any pattern runs");
  assert.equal(accountCalls(), before);
  assert.equal(rows[0].hq_identity, null);
  assert.ok(!r.text.includes(big.slice(61, 69)));
});

test("review: a masked key typed with UTF-8 '…' (arrives latin1-decoded on /mcp) → placeholder masked_key, no account-API call", async () => {
  const mojibake = Buffer.from(`${fakeKey(6)}…${fakeKey(6)}`, "utf8").toString("latin1");
  const before = accountCalls();
  const { r, rows } = await attempt(mojibake, "mojibake-masked");
  assert.equal(r.status, 401, r.text);
  assert.equal(r.json.error.data.reject_reason, "placeholder");
  assert.match(r.json.error.message, /masked or shortened key/);
  assert.equal(accountCalls(), before);
  assert.equal(rows[0].reject_reason, "placeholder");
});

test("C4: only auth-gate rows carry reject_reason, and every one of them carries one of the 5 values", () => {
  const AUTH = new Set(["MISSING_TOKEN", "INVALID_TOKEN"]);
  const REASONS = new Set(["missing", "placeholder", "malformed", "upstream_rejected", "oauth_unknown"]);
  assert.ok(telemetry.length > 0);
  for (const row of telemetry) {
    if (AUTH.has(row.outcome)) assert.ok(REASONS.has(row.reject_reason), JSON.stringify(row));
    else assert.equal("reject_reason" in row, false, `non-auth row must not send the column: ${JSON.stringify(row)}`);
    assert.equal(typeof row.client_name, "string", "client_name is never null");
  }
});

test("DoD error path: a failing telemetry insert (sink 500 / connection reset) does not change the 401 by one byte", async () => {
  const probe = async (mode, label) => {
    sinkMode = mode;
    try {
      const r = await rpc(srv.base, "/mcp", "YOUR_API_KEY", "tools/list", {}, { "user-agent": `a0959-auth/err-${label}`, "x-real-ip": nextIp() });
      return { status: r.status, text: r.text, wwwAuth: r.headers.get("www-authenticate") };
    } finally {
      sinkMode = "ok";
    }
  };
  const ok = await probe("ok", "ok");
  const failed = await probe("500", "500");
  const reset = await probe("reset", "reset");
  assert.equal(ok.status, 401);
  assert.deepEqual(failed, ok, "sink 500 must not change the 401");
  assert.deepEqual(reset, ok, "sink connection reset must not change the 401");
  // the same holds on the upstream-rejected path (the row is built from a hashed + encrypted key)
  const key = `${fakeKey(12)}REJECT${fakeKey(14)}`;
  sinkMode = "reset";
  const rej = await rpc(srv.base, "/mcp", key, "tools/list", {}, { "user-agent": "a0959-auth/err-upstream", "x-real-ip": nextIp() });
  sinkMode = "ok";
  assert.equal(rej.status, 401);
  assert.equal(rej.json.error.message, KEY_REJECTION_TEXT.upstream_rejected.message);
});

test("offline: nothing tried to leave the machine during this file", () => {
  assert.deepEqual(lines(netLog), [], `net-guard refused: ${lines(netLog).join(" | ")}`);
});
