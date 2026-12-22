/**
 * Lane A (0.9.59) — unit + static checks (no server, no network):
 *   C2  inspectPresentedCredential (_oauth.ts): every placeholder-table row is flagged with
 *       the right reason; mirrors (random keys of every realistic shape, strings merely
 *       containing "key"/"x"/"token") are never flagged; wrapper verdicts never echo a key.
 *   C3/C6  ONE key-source row: the page URL is written once (in _oauth.ts) and the consent
 *       page, the POST /authorize re-render texts and the /mcp 401 texts all come from it.
 *   C6  consent page: placeholder / malformed / upstream-rejected messages; the account
 *       API (deps.verifyKey) is NOT called for a placeholder; "Get a key" links the page.
 *   C1  clientNameFromUserAgent / builders: client_name never null; initialize keeps clientInfo.
 *   C5  migration CHECK list == AUTH_REJECT_REASONS; file marked NOT AUTO-APPLIED.
 *   ASSERT_INVARIANT: placeholder detection precedes upstream verification on /mcp AND
 *       POST /authorize (source order), and follows the /mcp pre-auth gate.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

import {
  inspectPresentedCredential,
  isOAuthTokenShape,
  CREDENTIAL_MAX_CHARS,
  KEY_FROM,
  NOVADA_KEY_SOURCE,
  KEY_REJECTION_TEXT,
  renderConsentPage,
  handleRegister,
  handleAuthorizeGet,
  handleAuthorizePost,
} from "../api/_oauth.ts";
import {
  AUTH_REJECT_REASONS,
  CLIENT_UA_TABLE,
  clientNameFromUserAgent,
  buildToolCallEvent,
  buildInitializeEvent,
} from "../api/_telemetry.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_TS = readFileSync(join(__dirname, "..", "api", "mcp.ts"), "utf8");
const OAUTH_TS = readFileSync(join(__dirname, "..", "api", "_oauth.ts"), "utf8");
const MIGRATION = readFileSync(join(__dirname, "..", "..", "migrations", "2026-12-21-mcp-events-reject-reason.sql"), "utf8");
const RFC_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const fakeKey = (n = 32) => randomBytes(64).toString("base64url").replace(/[-_]/g, "Q").slice(0, n);

// ─── C2: the placeholder table ───────────────────────────────────────────────
// [input as it arrives after "Bearer ", expected reason, expected row id]
const ROWS = [
  ["your_key", "placeholder", "documentation_placeholder"],
  ["YOUR_KEY", "placeholder", "documentation_placeholder"],
  ["YOUR_API_KEY", "placeholder", "documentation_placeholder"],
  ["YOUR_NOVADA_API_KEY", "placeholder", "documentation_placeholder"],
  ["<NOVADA_API_KEY>", "placeholder", "documentation_placeholder"],
  ["your-api-key", "placeholder", "documentation_placeholder"],
  ["NOVADA_API_KEY", "placeholder", "documentation_placeholder"],
  ["api_key", "placeholder", "documentation_placeholder"],
  ["insert_your_api_key_here", "placeholder", "documentation_placeholder"],
  ["Your API Key", "placeholder", "documentation_placeholder"],
  ["xxxxxxxx", "placeholder", "runs_of_x"],
  ["XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX", "placeholder", "runs_of_x"],
  ["xxxx-xxxx-xxxx-xxxx", "placeholder", "runs_of_x"],
  ["${NOVADA_API_KEY}", "placeholder", "shell_variable"],
  ["$NOVADA_API_KEY", "placeholder", "shell_variable"],
  ["$env:NOVADA_API_KEY", "placeholder", "shell_variable"],
  ["${env:NOVADA_API_KEY}", "placeholder", "vscode_env_variable"],
  ["${input:novada_api_key}", "placeholder", "vscode_input_variable"],
  ["{{NOVADA_API_KEY}}", "placeholder", "template_variable"],
  ["%NOVADA_API_KEY%", "placeholder", "template_variable"],
  ["undefined", "placeholder", "unset_variable"],
  ["null", "placeholder", "unset_variable"],
  ["changeme", "placeholder", "generic_placeholder"],
  ["sk-****abcd", "placeholder", "masked_key"],
  ["abcd•••••wxyz", "placeholder", "masked_key"],
  ["abcd…wxyz", "placeholder", "masked_key"],
  ["Bearer YOUR_KEY", "placeholder", "documentation_placeholder"],
  ["Bearer Bearer YOUR_KEY", "placeholder", "documentation_placeholder"],
  ["\"YOUR_API_KEY\"", "placeholder", "documentation_placeholder"],
  ["'${NOVADA_API_KEY}'", "placeholder", "shell_variable"],
  ["Bearer", "malformed", "doubled_bearer"],
  ["\"\"", "malformed", "surrounding_quotes"],
  // Lane M addendum item 3 (chosen): other providers' key prefixes as rows of the SAME value
  // table; reject_reason stays "malformed" (the enum is not widened).
  [`sk-${fakeKey(40)}`, "malformed", "other_provider_key"],
  [`sk-proj-${fakeKey(40)}`, "malformed", "other_provider_key"],
  [`sk-ant-api03-${fakeKey(40)}`, "malformed", "other_provider_key"],
  [`fc-${fakeKey(32)}`, "malformed", "other_provider_key"],
  [`tvly-${fakeKey(32)}`, "malformed", "other_provider_key"],
  [`Bearer tvly-${fakeKey(32)}`, "malformed", "other_provider_key"],
];

for (const [input, reason, row] of ROWS) {
  test(`C2 table: ${JSON.stringify(input)} → ${reason} (${row})`, () => {
    const v = inspectPresentedCredential(input);
    assert.ok(v, "must be flagged");
    assert.equal(v.reason, reason);
    assert.equal(v.row, row);
    assert.ok(v.message.includes(NOVADA_KEY_SOURCE.url), "message names the key page");
    assert.ok(v.message.includes(NOVADA_KEY_SOURCE.keyType), "message names the key type");
    assert.ok(v.instruction.length > 0);
  });
}

test("C2 table: wrappers around a key-shaped value → malformed with the wrapper's fix, and the key is never echoed", () => {
  for (const [wrap, rowId, phrase] of [
    [(k) => `Bearer ${k}`, "doubled_bearer", /"Bearer" twice/],
    [(k) => `bearer   ${k}`, "doubled_bearer", /"Bearer" twice/],
    [(k) => `"${k}"`, "surrounding_quotes", /quotes/],
    [(k) => `'${k}'`, "surrounding_quotes", /quotes/],
    [(k) => `“${k}”`, "surrounding_quotes", /quotes/],
    [(k) => `${k}"`, "surrounding_quotes", /quotes/],
    [(k) => `<${k}>`, "angle_brackets", /angle brackets/],
  ]) {
    const key = fakeKey();
    const v = inspectPresentedCredential(wrap(key));
    assert.ok(v, wrap("K"));
    assert.equal(v.reason, "malformed");
    assert.equal(v.row, rowId);
    assert.match(v.message, phrase);
    for (let i = 0; i + 8 <= key.length; i++) {
      assert.ok(!v.message.includes(key.slice(i, i + 8)) && !v.instruction.includes(key.slice(i, i + 8)), "no key slice echoed");
    }
  }
});

test("C2 mirror: 3000 random key-shaped strings (base62 / hex / base64url, 16-64 chars) are never flagged", () => {
  for (let i = 0; i < 1000; i++) {
    const n = 16 + (i % 49);
    for (const k of [fakeKey(n), randomBytes(32).toString("hex").slice(0, n), randomBytes(48).toString("base64url").slice(0, n)]) {
      assert.equal(inspectPresentedCredential(k), null, `flagged a random key of length ${k.length}`);
    }
  }
});

test("C2 mirror: strings that merely CONTAIN key / token / x-runs / placeholder words are not flagged", () => {
  for (const s of [
    `mykey${fakeKey(20)}`, `keyboard${fakeKey(16)}`, `${fakeKey(10)}-api-key-${fakeKey(10)}`, `YOUR_KEY_${fakeKey(20)}`,
    `${fakeKey(12)}xxxx${fakeKey(12)}`, `token${fakeKey(8)}test${fakeKey(8)}`, `x${fakeKey(31)}`, `${fakeKey(16)}undefined`,
    `Bearer${fakeKey(20)}`, `${fakeKey(20)}null`, "apikey_0123456789abcdefXYZ", "secret-sauce-0123456789", // gitleaks:allow — synthetic mirror inputs, not real keys
  ]) {
    assert.equal(inspectPresentedCredential(s), null, s.slice(0, 12));
  }
});

test("C2 addendum: another provider's key → names only the prefix, says it is not a Novada API key, never echoes the key body", () => {
  for (const prefix of ["sk-", "sk-proj-", "sk-ant-", "fc-", "tvly-"]) {
    const body = fakeKey(36);
    const v = inspectPresentedCredential(`${prefix}${body}`);
    assert.equal(v.reason, "malformed");
    assert.match(v.message, new RegExp(`^This looks like another provider's API key \\(it starts with "${prefix}"\\), not a Novada API key\\.`));
    assert.match(v.instruction, /^Nothing was sent to Novada\./);
    for (let i = 0; i + 8 <= body.length; i++) assert.ok(!v.message.includes(body.slice(i, i + 8)) && !v.instruction.includes(body.slice(i, i + 8)));
  }
  // mirrors: a bare prefix, a too-short tail, or the prefix inside a key are not this row
  for (const s of ["sk-", "fc-abc", `x${"sk-"}${fakeKey(20)}`, `${fakeKey(20)}fc-${fakeKey(10)}`]) {
    assert.notEqual(inspectPresentedCredential(s)?.row, "other_provider_key", s.slice(0, 8));
  }
});

test("C2 echo: a placeholder is quoted back (capped), a masked key is not", () => {
  assert.match(inspectPresentedCredential("YOUR_NOVADA_API_KEY").message, /^"YOUR_NOVADA_API_KEY" is the placeholder/);
  const masked = inspectPresentedCredential("live9876****5432");
  assert.ok(!masked.message.includes("9876") && !masked.message.includes("5432"), "masked keys are never echoed");
  const longVar = "${" + "A".repeat(200) + "}";
  assert.ok(inspectPresentedCredential(longVar).message.length < 700, "echo is capped");
});

// ─── C3/C6: ONE key-source row ───────────────────────────────────────────────
test("C3/C6 one constant: the key page URL is written once (in NOVADA_KEY_SOURCE); mcp.ts and the consent page only reference it", () => {
  assert.equal(NOVADA_KEY_SOURCE.url, "https://dashboard.novada.com/api-key/");
  assert.equal(OAUTH_TS.split("https://dashboard.novada.com/api-key/").length - 1, 1, "_oauth.ts: the URL literal appears exactly once");
  assert.ok(!MCP_TS.includes("dashboard.novada.com/api-key"), "mcp.ts must use NOVADA_KEY_SOURCE, not its own copy of the URL");
  assert.match(MCP_TS, /KEY_REJECTION_TEXT\[rejectReason\]/, "/mcp INVALID_TOKEN texts come from KEY_REJECTION_TEXT");
  assert.match(OAUTH_TS, /KEY_REJECTION_TEXT\.upstream_rejected\.message : KEY_REJECTION_TEXT\.malformed\.message/, "consent texts come from the same table");
  for (const t of [KEY_REJECTION_TEXT.upstream_rejected, KEY_REJECTION_TEXT.malformed]) {
    assert.ok(t.message.includes(NOVADA_KEY_SOURCE.url) && t.message.includes(NOVADA_KEY_SOURCE.keyType));
    assert.ok(t.instruction.includes(NOVADA_KEY_SOURCE.url));
  }
});

// ─── Independent review (2026-12-21) findings ────────────────────────────────
const timed = (s) => { const t0 = performance.now(); const v = inspectPresentedCredential(s); return { v, ms: performance.now() - t0 }; };

test("review 1/2: attacker-sized input is bounded — no catastrophic backtracking, no quadratic blow-up (each < 50 ms)", () => {
  const nasty = [
    "x".repeat(5000) + "!", "x".repeat(48) + "!", "x".repeat(511) + "!", "xxx-".repeat(120) + "!",
    "'a" + "'".repeat(64000) + "a", "${env:" + "a".repeat(100000), "{{" + "{".repeat(100000), "${".repeat(50000),
    "Bearer ".repeat(10000), "<".repeat(100000), "*".repeat(4 * 1024 * 1024),
  ];
  for (const s of nasty) {
    const { ms } = timed(s);
    assert.ok(ms < 50, `${JSON.stringify(s.slice(0, 12))}… (${s.length} chars) took ${ms.toFixed(1)} ms`);
  }
  const { v } = timed("x".repeat(48) + "!");
  assert.equal(v, null, "not a placeholder (ends in '!'), goes to the format check");
  assert.equal(inspectPresentedCredential("xxxxxxxx").row, "runs_of_x", "the fix keeps the plain run");
  assert.equal(inspectPresentedCredential("XXXX-XXXX-XXXX-XXXX").row, "runs_of_x", "and the grouped form");
});

test("review 2: longer than CREDENTIAL_MAX_CHARS → malformed too_long, no echo; exactly the max is still inspected normally", () => {
  assert.equal(CREDENTIAL_MAX_CHARS, 512);
  const body = Array.from({ length: 9 }, () => fakeKey(64)).join("").slice(0, CREDENTIAL_MAX_CHARS + 1);
  const v = inspectPresentedCredential(body);
  assert.equal(v.reason, "malformed");
  assert.equal(v.row, "too_long");
  assert.equal(v.mayCarryNovadaKey, false);
  assert.ok(v.message.includes(KEY_FROM));
  for (let i = 0; i + 8 <= 64; i++) assert.ok(!v.message.includes(body.slice(i, i + 8)));
  assert.equal(inspectPresentedCredential(body.slice(0, CREDENTIAL_MAX_CHARS)), null, "512 key-shaped chars: not flagged (format check decides)");
  assert.equal(inspectPresentedCredential(`  ${body.slice(0, CREDENTIAL_MAX_CHARS)}  `), null, "the cap applies after trimming");
});

test("review 7: variable/template rows never echo key-like content — ${<key>} is reported without the key", () => {
  for (const wrap of [(k) => `\${${k}}`, (k) => `\${env:${k}}`, (k) => `\${input:${k}}`, (k) => `{{${k}}}`]) {
    const key = randomBytes(16).toString("hex");
    const v = inspectPresentedCredential(wrap(key));
    assert.ok(v, wrap("K"));
    assert.equal(v.reason, "placeholder");
    for (let i = 0; i + 8 <= key.length; i++) assert.ok(!v.message.includes(key.slice(i, i + 8)), `${v.row} echoed a key slice`);
    assert.match(v.message, /^The value /);
  }
  assert.match(inspectPresentedCredential("${NOVADA_API_KEY}").message, /^"\$\{NOVADA_API_KEY\}" is an unexpanded variable reference/, "a variable NAME is still quoted back");
  assert.match(inspectPresentedCredential("${env:NOVADA_API_KEY}").message, /^"\$\{env:NOVADA_API_KEY\}" reached the server unexpanded/);
});

test("review 8: header values arrive latin1-decoded on /mcp — UTF-8 '…', '•' and curly quotes are still recognised", () => {
  const latin1 = (s) => Buffer.from(s, "utf8").toString("latin1");
  assert.equal(inspectPresentedCredential(latin1(`${fakeKey(6)}…${fakeKey(6)}`)).row, "masked_key");
  assert.equal(inspectPresentedCredential(latin1(`${fakeKey(4)}••••••${fakeKey(4)}`)).row, "masked_key");
  const k = fakeKey();
  const q = inspectPresentedCredential(latin1(`“${k}”`));
  assert.equal(q.row, "surrounding_quotes");
  assert.equal(q.mayCarryNovadaKey, true);
  assert.equal(inspectPresentedCredential(latin1(fakeKey(32))), null, "plain ASCII keys unaffected");
  assert.equal(inspectPresentedCredential(`${fakeKey(16)}\u00e9${fakeKey(15)}`), null, "invalid UTF-8 (a lone latin1 é) is not re-decoded into anything");
});

test("review 4: mayCarryNovadaKey — only wrapper-only verdicts may hold a real Novada key (HQ identity kept); every value row is false", () => {
  assert.equal(inspectPresentedCredential(`Bearer ${fakeKey()}`).mayCarryNovadaKey, true);
  assert.equal(inspectPresentedCredential(`"${fakeKey()}"`).mayCarryNovadaKey, true);
  assert.equal(inspectPresentedCredential("Bearer").mayCarryNovadaKey, false, "nothing followed the wrapper");
  for (const s of [`"nvo_rt_${fakeKey(43)}"`, `Bearer nvo_at_${fakeKey(43)}`, `<nvo_ac_${fakeKey(43)}>`]) {
    const v = inspectPresentedCredential(s);
    assert.equal(v.reason, "malformed");
    assert.equal(v.mayCarryNovadaKey, false, `a wrapped OAuth token is never forwarded HQ-decryptable: ${s.slice(0, 10)}`);
  }
  for (const s of ["YOUR_KEY", "${NOVADA_API_KEY}", "abcd****wxyz", `sk-proj-${fakeKey(40)}`, `tvly-${fakeKey(32)}`, `"YOUR_KEY"`]) {
    assert.equal(inspectPresentedCredential(s).mayCarryNovadaKey, false, s.slice(0, 10));
  }
  const fn = MCP_TS.slice(MCP_TS.indexOf("async function emitGuardRejection"));
  assert.match(fn, /params\.token && params\.hqIdentity !== false\s*\?\s*await encryptHqIdentity\(params\.token\)/);
  assert.match(MCP_TS, /rejectReason: presented\.reason,[^\n]*hqIdentity: presented\.mayCarryNovadaKey \}/);
  assert.match(MCP_TS, /rejectReason: "oauth_unknown",[^\n]*hqIdentity: false \}/);
});

test("review 5: a LIVE OAuth sign-in whose linked key is rejected gets the 'reconnect + enter a key on the sign-in page' text, decided before token = resolved", () => {
  const t = KEY_REJECTION_TEXT.oauth_key_rejected;
  assert.match(t.message, /Reconnect the Novada connector in your MCP client — re-authorize it/);
  assert.ok(t.message.includes(KEY_FROM) && t.instruction.includes(KEY_FROM));
  assert.doesNotMatch(`${t.message} ${t.instruction}`, /Bearer token|paste/i, "an OAuth connector cannot send a key as the Bearer token");
  const fh = MCP_TS.slice(MCP_TS.indexOf("async function fetchHandler"));
  const decided = fh.indexOf("const viaOAuth = isOAuthTokenShape(token);");
  const swapped = fh.indexOf("token = resolved;");
  assert.ok(decided > 0 && swapped > decided, "viaOAuth must be computed from the presented token, before it is swapped for the linked key");
  assert.match(fh, /const text = viaOAuth \? KEY_REJECTION_TEXT\.oauth_key_rejected : KEY_REJECTION_TEXT\[rejectReason\];/);
});

test("review 6: the /mcp MISSING_TOKEN instructions are built from KEY_FROM (key type + shape + page)", () => {
  assert.equal(KEY_FROM, `${NOVADA_KEY_SOURCE.keyType} (${NOVADA_KEY_SOURCE.shape}) from ${NOVADA_KEY_SOURCE.url} (${NOVADA_KEY_SOURCE.where})`);
  assert.equal((MCP_TS.match(/with YOUR_KEY replaced by your \$\{KEY_FROM\}/g) ?? []).length, 2, "both MISSING_TOKEN sites");
});

test("review 9: client_version is sanitized and capped like client_name", () => {
  const init = { request_id: "r", token_hash: null, plan: null, protocol_version: null, server_version: null, region: null, client_name: "c" };
  assert.equal(buildInitializeEvent({ ...init, client_version: "v".repeat(5000) }).client_version.length, 64);
  assert.equal(buildInitializeEvent({ ...init, client_version: "1.2\u0000.3\n" }).client_version, "1.2.3");
  assert.equal(buildInitializeEvent({ ...init, client_version: null }).client_version, null);
});

// ─── Lane M addendum: wording premise + OAuth discriminator ──────────────────
test("addendum 1: every key text says what IS accepted — a Novada API key (32 hex characters) + the page — and blames no product", () => {
  assert.equal(NOVADA_KEY_SOURCE.shape, "32 hex characters");
  const texts = [KEY_REJECTION_TEXT.upstream_rejected, KEY_REJECTION_TEXT.malformed];
  for (const t of texts) {
    assert.ok(t.message.includes(`${NOVADA_KEY_SOURCE.keyType} (${NOVADA_KEY_SOURCE.shape})`), t.message.slice(0, 40));
    assert.ok(t.instruction.includes(`${NOVADA_KEY_SOURCE.keyType} (${NOVADA_KEY_SOURCE.shape})`));
  }
  const all = [...texts.flatMap((t) => [t.message, t.instruction]), inspectPresentedCredential("YOUR_KEY").message, inspectPresentedCredential("YOUR_KEY").instruction];
  for (const t of all) assert.doesNotMatch(t, /scraper|unblocker|proxy|browser|product key|wrong (novada )?key/i, t.slice(0, 50));
});

test("addendum 2: oauth_unknown text says reconnect / re-authorize the connector, never 'paste an API key'", () => {
  const t = KEY_REJECTION_TEXT.oauth_unknown;
  assert.match(t.message, /Reconnect the Novada connector in your MCP client — re-authorize it/);
  assert.match(t.instruction, /reconnect \(re-authorize\) the Novada connector/);
  assert.match(t.instruction, /grant_type=refresh_token/);
  for (const s of [t.message, t.instruction]) assert.doesNotMatch(s, /paste|API key/i);
});

test("addendum 2: isOAuthTokenShape — every prefix this server mints is OAuth-shaped; no Novada API key (32 hex) can be", () => {
  const minted = [...OAUTH_TS.matchAll(/mintToken\("(nvo_[a-z]+_)"/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(minted)].sort(), ["nvo_ac_", "nvo_at_", "nvo_rt_"], "the minted prefixes (if a new one is added, extend isOAuthTokenShape)");
  for (const p of minted) assert.equal(isOAuthTokenShape(`${p}${fakeKey(43)}`), true, p);
  for (let i = 0; i < 500; i++) assert.equal(isOAuthTokenShape(randomBytes(16).toString("hex")), false, "a 32-hex key is never OAuth-shaped");
  for (const s of ["nvo_zz_abc", "NVO_AT_abc", "xnvo_at_abc", "nvo_at", "nvo-at-abc", ""]) assert.equal(isOAuthTokenShape(s), false, s);
  assert.match(MCP_TS, /const viaOAuth = isOAuthTokenShape\(token\);\s*if \(viaOAuth\) \{/, "the /mcp OAuth branch is entered by shape (no KV round-trip to decide)");
});

// ─── C6: consent page ───────────────────────────────────────────────────────
function makeDeps(verdict = { valid: true, verified: true }) {
  const store = new Map();
  const calls = { verifyKey: 0 };
  let ctr = 0;
  return {
    calls, store,
    kvGet: async (k) => store.get(k) ?? null,
    kvSet: async (k, v) => { store.set(k, v); return "OK"; },
    kvGetDel: async (k) => { const v = store.get(k) ?? null; store.delete(k); return v; },
    kvIncr: async (k) => { const n = (store.get(k) ?? 0) + 1; store.set(k, n); return n; },
    kvExpire: async () => 1,
    verifyKey: async () => { calls.verifyKey += 1; return verdict; },
    encKeyB64: Buffer.alloc(32, 7).toString("base64"),
    now: () => 1_760_000_000_000,
    randomBytes: (n) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (ctr + i * 7) % 256; ctr += 13; return b; },
  };
}
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
async function register(deps) {
  const res = await handleRegister(new Request("https://mcp.novada.com/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Consent Test", redirect_uris: [REDIRECT] }) }), deps);
  return (await res.json()).client_id;
}
async function submit(deps, apiKey) {
  const clientId = await register(deps);
  return handleAuthorizePost(new Request("https://mcp.novada.com/authorize", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ api_key: apiKey, client_id: clientId, redirect_uri: REDIRECT, code_challenge: RFC_CHALLENGE, code_challenge_method: "S256", state: "s" }).toString(),
  }), "1.2.3.4", deps);
}
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

test("C6 consent GET: 'Get a key' links the API-key page from the constant (not https://novada.com)", async () => {
  const deps = makeDeps();
  const clientId = await register(deps);
  const u = new URL("https://mcp.novada.com/authorize");
  for (const [k, v] of Object.entries({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: RFC_CHALLENGE, code_challenge_method: "S256" })) u.searchParams.set(k, v);
  const html = await (await handleAuthorizeGet(u, deps)).text();
  assert.match(html, /Get a key: copy your Novada API key \(32 hex characters\) from <a href="https:\/\/dashboard\.novada\.com\/api-key\/">/);
  assert.ok(html.includes(`<a href="${NOVADA_KEY_SOURCE.url}">`));
  assert.ok(!html.includes('href="https://novada.com"'), "the old generic link is gone");
  assert.ok(html.includes(`<label for="api_key">Your ${NOVADA_KEY_SOURCE.keyType}</label>`));
});

for (const [label, input, row] of [
  ["documentation placeholder", "YOUR_API_KEY", "documentation_placeholder"],
  ["unexpanded variable", "${env:NOVADA_API_KEY}", "vscode_env_variable"],
  ["doubled Bearer + placeholder", "Bearer your_key", "documentation_placeholder"],
  ["quoted key", `"${fakeKey()}"`, "surrounding_quotes"],
]) {
  test(`C6 consent POST: ${label} → re-render with the /mcp message, account API NOT called, no code minted`, async () => {
    const deps = makeDeps();
    const res = await submit(deps, input);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("location"), null);
    const html = await res.text();
    const v = inspectPresentedCredential(input);
    assert.equal(v.row, row);
    assert.ok(html.includes(`<p class="error">${esc(v.message)}</p>`), "the consent page shows exactly the /mcp message");
    assert.equal(deps.calls.verifyKey, 0, "deps.verifyKey (account API) must NOT be called for a placeholder");
    assert.equal([...deps.store.keys()].filter((k) => String(k).startsWith("oauthcode:")).length, 0);
  });
}

test("C6 consent POST: upstream-rejected key → the shared upstream_rejected message (key type + page), verifyKey called once", async () => {
  const deps = makeDeps({ valid: false, verified: true });
  const html = await (await submit(deps, fakeKey())).text();
  assert.ok(html.includes(esc(KEY_REJECTION_TEXT.upstream_rejected.message)));
  assert.equal(deps.calls.verifyKey, 1);
});

test("C6 consent POST: malformed key (format check, verified:false) → the shared malformed message", async () => {
  const deps = makeDeps({ valid: false, verified: false });
  const html = await (await submit(deps, "short key")).text();
  assert.ok(html.includes(esc(KEY_REJECTION_TEXT.malformed.message)));
});

test("C6 consent POST: empty key → asks for the key type and names the page", async () => {
  const html = await (await submit(makeDeps(), "   ")).text();
  assert.ok(html.includes(esc(`Enter your ${NOVADA_KEY_SOURCE.keyType} (${NOVADA_KEY_SOURCE.shape}) to authorize this client — copy it from ${NOVADA_KEY_SOURCE.url}`)));
});

test("C6 renderConsentPage: every interpolation of the key source is escaped (no raw markup from the constant)", () => {
  const html = renderConsentPage({ clientName: "x", redirectUri: REDIRECT, clientId: "c", codeChallenge: RFC_CHALLENGE, codeChallengeMethod: "S256" });
  assert.ok(html.includes(esc(NOVADA_KEY_SOURCE.where)));
});

// ─── ASSERT_INVARIANT: placeholder check BEFORE upstream verification ───────
test("invariant: /mcp runs inspectPresentedCredential after the pre-auth gate and BEFORE validateToken; POST /authorize BEFORE deps.verifyKey", () => {
  const fh = MCP_TS.slice(MCP_TS.indexOf("async function fetchHandler"));
  const gate = fh.indexOf('perIpMinuteCapExceeded("pre_auth"');
  const inspect = fh.indexOf("inspectPresentedCredential(token)");
  const validate = fh.indexOf("await validateToken(");
  assert.ok(gate > 0 && inspect > gate, "after the pre-auth gate (rows stay bounded per IP)");
  assert.ok(validate > inspect, "before validateToken (no upstream call for a placeholder)");
  const post = OAUTH_TS.slice(OAUTH_TS.indexOf("export async function handleAuthorizePost"));
  const pInspect = post.indexOf("inspectPresentedCredential(pastedKey)");
  const pVerify = post.indexOf("deps.verifyKey(");
  assert.ok(pInspect > 0 && pVerify > pInspect, "POST /authorize: before deps.verifyKey");
});

// ─── C1: client_name ────────────────────────────────────────────────────────
test("C1 UA table: known families map, unknown → unknown:<family>, none → unknown:none, never null", () => {
  const cases = [
    ["node", "node"], ["python-httpx/0.28.1", "python-httpx"], ["python-httpx2/2.18.1", "python-httpx"], ["claude-code/2.0.31", "claude-code"],
    ["claude-cli/2.0.31 (external, cli)", "claude-code"], ["Claude-User", "claude-ai"], ["openai-mcp/1.0.0", "chatgpt"],
    ["Mozilla/5.0 (X11; Linux x86_64)", "browser"], ["Cursor/1.7.3 (darwin)", "unknown:cursor"], ["curl/8.5.0", "unknown:curl"],
    ["(weird)", "unknown:unparsed"], ["   ", "unknown:none"], [null, "unknown:none"], ["\u0000\u0001", "unknown:none"],
    ["X".repeat(300), `unknown:${"x".repeat(32)}`],
  ];
  for (const [ua, want] of cases) assert.equal(clientNameFromUserAgent(ua), want, String(ua).slice(0, 20));
  for (const row of CLIENT_UA_TABLE) assert.ok(row.client && row.basis && row.match instanceof RegExp);
});

const baseTool = { request_id: "r", token_hash: null, plan: null, client_version: null, protocol_version: null, tool: "novada_search", args: {}, outcome: "ok", latency_ms: 1, charged: null, over_cap_allowed: null, quota_remaining: null, server_version: null, region: null };
const baseInit = { request_id: "r", token_hash: null, plan: null, client_version: "1", protocol_version: null, server_version: null, region: null };

test("C1 builders: tool_call rows derive client_name from the UA; initialize rows keep clientInfo.name (sanitized, capped)", () => {
  assert.equal(buildToolCallEvent({ ...baseTool, client_name: null, user_agent: "python-httpx/0.28.1" }).client_name, "python-httpx");
  assert.equal(buildToolCallEvent({ ...baseTool, client_name: null }).client_name, "unknown:none");
  assert.equal(buildInitializeEvent({ ...baseInit, client_name: "Visual Studio Code", user_agent: "node" }).client_name, "Visual Studio Code");
  assert.equal(buildInitializeEvent({ ...baseInit, client_name: "bad\u0000name\n" }).client_name, "badname");
  assert.equal(buildInitializeEvent({ ...baseInit, client_name: "n".repeat(500) }).client_name.length, 100);
  assert.equal(buildInitializeEvent({ ...baseInit, client_name: null, user_agent: "claude-code/2.0.1" }).client_name, "claude-code");
  assert.equal("reject_reason" in buildToolCallEvent({ ...baseTool, client_name: null }), false, "builders never add reject_reason (only auth-gate rows do)");
});

// ─── C5: migration ──────────────────────────────────────────────────────────
test("C5 migration: nullable text column + CHECK on exactly AUTH_REJECT_REASONS; NOT AUTO-APPLIED; deploy order documented", () => {
  assert.match(MIGRATION, /NOT AUTO-APPLIED/);
  assert.match(MIGRATION, /ADD COLUMN IF NOT EXISTS reject_reason text NULL/);
  const m = MIGRATION.match(/reject_reason IS NULL OR reject_reason IN \(([^)]*)\)/);
  assert.ok(m, "CHECK constraint present");
  assert.deepEqual(m[1].split(",").map((s) => s.trim().replace(/^'|'$/g, "")), [...AUTH_REJECT_REASONS]);
  assert.match(MIGRATION, /ORDER: apply BEFORE deploying 0\.9\.59-hosted/);
  assert.match(MIGRATION, /If the deploy goes first/);
  // review 3: never hold ACCESS EXCLUSIVE through the VALIDATE scan; fail fast instead of queueing inserts
  assert.match(MIGRATION, /SET lock_timeout = '2s';/);
  const sql = MIGRATION.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  assert.ok(sql.indexOf("VALIDATE CONSTRAINT") > sql.indexOf("NOT VALID"), "VALIDATE comes after the NOT VALID add");
  assert.ok(MIGRATION.indexOf("-- ── STEP 2") > 0 && MIGRATION.indexOf("-- ── STEP 2") < MIGRATION.lastIndexOf("VALIDATE CONSTRAINT"), "VALIDATE is its own STEP 2");
  assert.match(MIGRATION, /NEVER run both steps in one transaction/);
});
