/**
 * The /authorize pages: consent page (default and error states), expired-request page and the
 * native-app success page. Handler-level, offline (in-memory KV); the served wiring is covered by
 * claude-surface-e2e and cursor-redirect-e2e against the built server.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";

import { nativeCallbackUrl } from "./support/native-callback.mjs";
import * as oauth from "../api/_oauth.ts";
import { APP_LABEL_HOST_RULES, SURFACE_PATH_RULES, SURFACE_REDIRECT_DOMAIN_RULES } from "../api/_surface.ts";

const RFC_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"; // RFC 7636 Appendix B (public)
const CLAUDE_CB = "https://claude.ai/api/mcp/auth_callback";
const CHATGPT_CB = "https://chatgpt.com/connector_platform_oauth_redirect";
const CURSOR_CB = "cursor://anysphere.cursor-mcp/oauth/callback";
const LOOPBACK_CB = "http://localhost:4747/cb";
const OTHER_CB = "https://evil.example/cb";
const HOST = "https://mcp.novada.com";
const LOCAL_LINE = "This app says it runs on this computer. Continue only if you just started connecting from it, and never share the address of the page that opens next.";
const LOCAL_FOOTER = "After connecting you'll go back to an address on this computer.";
const SURFACE_RESOURCE = `${HOST}/claude/mcp`;

function makeDeps(verdict = { valid: true, verified: true }) {
  const store = new Map();
  const verified = []; // every value handed to the account API
  let ctr = 0;
  return {
    store, verified,
    kvGet: async (k) => store.get(k) ?? null,
    kvSet: async (k, v) => { store.set(k, v); return "OK"; },
    kvGetDel: async (k) => { const v = store.get(k) ?? null; store.delete(k); return v; },
    kvIncr: async (k) => { const n = (store.get(k) ?? 0) + 1; store.set(k, n); return n; },
    kvExpire: async () => 1,
    verifyKey: async (key) => { verified.push(key); return verdict; },
    encKeyB64: Buffer.alloc(32, 7).toString("base64"),
    surfaceResourcePaths: new Set(SURFACE_PATH_RULES.map((r) => r.path)),
    appHostRules: APP_LABEL_HOST_RULES,
    now: () => 1_760_000_000_000,
    randomBytes: (n) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (ctr + i * 7) % 256; ctr += 13; return b; },
  };
}

async function register(deps, redirectUri, clientName) {
  const res = await oauth.handleRegister(new Request(`${HOST}/register`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirectUri], ...(clientName === undefined ? {} : { client_name: clientName }) }),
  }), deps);
  assert.equal(res.status, 201);
  return (await res.json()).client_id;
}
const fieldsFor = (clientId, redirectUri, extra = {}) => ({
  client_id: clientId, redirect_uri: redirectUri, code_challenge: RFC_CHALLENGE, code_challenge_method: "S256", state: "st-1", ...extra,
});

/** GET /authorize for a freshly registered client. */
async function getPage({ redirectUri = CLAUDE_CB, clientName, resource, deps = makeDeps() } = {}) {
  const clientId = await register(deps, redirectUri, clientName);
  const url = new URL(`${HOST}/authorize`);
  for (const [k, v] of Object.entries({ response_type: "code", ...fieldsFor(clientId, redirectUri, resource ? { resource } : {}) })) url.searchParams.set(k, v);
  const res = await oauth.handleAuthorizeGet(url, deps);
  return { res, html: await res.text() };
}

/** POST /authorize with a pasted key for a freshly registered client. */
async function submit(apiKey, { redirectUri = CLAUDE_CB, clientName, resource, state, deps = makeDeps() } = {}) {
  const clientId = await register(deps, redirectUri, clientName);
  const fields = fieldsFor(clientId, redirectUri, { ...(resource ? { resource } : {}), ...(state ? { state } : {}) });
  const res = await oauth.handleAuthorizePost(new Request(`${HOST}/authorize`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ api_key: apiKey, ...fields }).toString(),
  }), "203.0.113.9", deps);
  return { res, html: await res.text(), deps };
}

const unescape = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
/** What a person reads: tags, style and script removed, entities decoded, whitespace collapsed. */
const visible = (html) => unescape(html.replace(/<(style|script)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").replace(/ ([.,”])/g, "$1");

// ─── App label ───────────────────────────────────────────────────────────────
const LABEL_ROWS = [
  [CLAUDE_CB, "Claude"],
  ["https://claude.com/api/mcp/auth_callback", "Claude"],
  ["https://CLAUDE.AI/cb", "Claude"],
  [CHATGPT_CB, "ChatGPT"],
  ["https://openai.com/cb", "ChatGPT"],
  [CURSOR_CB, "Cursor"],
  [OTHER_CB, "Your AI app"],
  [LOOPBACK_CB, "Your AI app"],
  ["http://127.0.0.1:8081/cb", "Your AI app"],
  // near misses: subdomain, lookalike, suffix, port, userinfo, plain http, host in the path/query
  ["https://api.claude.ai/cb", "Your AI app"],
  ["https://evilclaude.ai/cb", "Your AI app"],
  ["https://claude.ai.evil.example/cb", "Your AI app"],
  ["https://claude.ai:8443/cb", "Your AI app"],
  ["https://claude.ai@evil.example/cb", "Your AI app"],
  ["http://claude.ai/cb", "Your AI app"],
  ["https://evil.example/claude.ai?x=https://chatgpt.com", "Your AI app"],
  ["cursorx://claude.ai/cb", "Your AI app"],
  ["not a url", "Your AI app"],
];
test("app label: table keyed by the redirect URI (exact https host or native row); everything else is 'Your AI app'", () => {
  for (const [uri, want] of LABEL_ROWS) assert.equal(oauth.appLabelFor(uri, APP_LABEL_HOST_RULES).start, want, uri);
  assert.equal(oauth.appLabelFor(CLAUDE_CB).start, "Your AI app", "no table → the generic label");
});

test("app label: the ChatGPT hosts are the openai surface's own list, not a second copy", () => {
  const openai = SURFACE_REDIRECT_DOMAIN_RULES.filter((r) => r.surface === "openai").flatMap((r) => r.domains);
  assert.deepEqual(APP_LABEL_HOST_RULES.find((r) => r.label === "ChatGPT").hosts, openai);
});

// ─── Default state ───────────────────────────────────────────────────────────
for (const [redirectUri, app, host] of [
  [CLAUDE_CB, "Claude", "claude.ai"], [CHATGPT_CB, "ChatGPT", "chatgpt.com"],
  [CURSOR_CB, "Cursor", "the Cursor app"], [LOOPBACK_CB, "Your AI app", "an address on this computer"], [OTHER_CB, "Your AI app", "evil.example"],
]) {
  test(`consent page, default endpoint, ${redirectUri.split("/", 3).join("/")}: every text of the default state`, async () => {
    const { res, html } = await getPage({ redirectUri });
    assert.equal(res.status, 200);
    const mid = app === "Your AI app" ? "your AI app" : app;
    assert.ok(html.includes(`<title>Connect ${mid} to Novada</title>`));
    assert.ok(html.includes(`<h1>Connect ${mid} to Novada</h1>`));
    assert.ok(html.includes(`<button class="primary" type="submit">Connect ${mid}</button>`));
    assert.ok(html.includes('<a href="https://dashboard.novada.com/sign-up/" target="_blank" rel="noopener noreferrer">Create one free</a>'));
    assert.ok(html.includes('<a href="https://www.novada.com" target="_blank" rel="noopener noreferrer">← novada.com</a>'));
    // where the code goes: stated in bold above the form for an unrecognised app only
    const aboveForm = html.slice(0, html.indexOf("<form"));
    assert.equal(aboveForm.includes(`It will send you back to <strong>${host}</strong>.`), redirectUri === OTHER_CB);
    assert.equal(aboveForm.includes("<strong>"), redirectUri === OTHER_CB);
    assert.equal(aboveForm.includes(`<p class="center">${LOCAL_LINE}</p>`), redirectUri === LOOPBACK_CB);
    assert.ok(!visible(html).includes("cursor://") && !visible(html).includes("localhost"), "no app or loopback address in the visible text");
    const text = visible(html);
    for (const t of [
      `${app} will use your Novada account to search the web and collect web data. Calls bill to your Novada balance.`,
      "Your Novada API key", "Get my key ↗",
      `Find it in your ${oauth.NOVADA_KEY_SOURCE.where}. Paste it as-is — we'll tidy up extra spaces or quotes.`,
      "No account yet? Create one free.", `After connecting you'll go back to ${host}.`, "← novada.com",
    ]) assert.ok(text.includes(t), `missing: ${t}`);
    assert.ok(html.includes(`<span class="app-icon">${app === "Your AI app" ? "A" : app[0]}</span>`));
    const input = html.match(/<input [^>]*name="api_key"[^>]*>/)[0];
    for (const attr of ['class="key-input masked"', 'type="text"', " data-1p-ignore ", 'data-lpignore="true"', " data-bwignore ", 'data-gramm="false"', 'writingsuggestions="false"', 'autocomplete="off"', 'spellcheck="false"', 'autocapitalize="off"', 'autocorrect="off"', " autofocus", 'placeholder="32-character key"']) assert.ok(input.includes(attr), attr);
    assert.ok(!/ required| value=/.test(input), "no required attribute (the server answers an empty submit), no value");
    assert.ok(!html.includes('role="alert"') && !html.includes('aria-invalid="true" '), "no error on first view");
    for (const a of html.match(/<a [^>]*>/g)) assert.ok(a.includes('target="_blank" rel="noopener noreferrer"'), a);
    assert.ok(!/<(img|link|iframe)\b| src=/.test(html), "no external resource");
  });
}

test("consent page: a client that calls itself Claude but redirects elsewhere is 'Your AI app'; its name appears only in the 'registered itself as' line, escaped", async () => {
  for (const [name, shown] of [["Claude", "Claude"], [`<script>alert("x")</script>'"&`, "<script>alert(x)</script>&"]]) {
    const { html } = await getPage({ redirectUri: OTHER_CB, clientName: name });
    assert.ok(html.includes("<h1>Connect your AI app to Novada</h1>"));
    const line = `This app registered itself as “${oauth.escapeHtml(shown)}”.`;
    assert.equal(html.split(line).length, 2, "the declared name is shown once, escaped");
    assert.ok(!html.replace(line, "").includes(oauth.escapeHtml(shown)), "and nowhere else");
    assert.ok(!html.includes("<script>alert"));
  }
});

test("consent page: a recognised app, or an unnamed one, gets no 'registered itself as' line", async () => {
  for (const o of [{ redirectUri: CLAUDE_CB, clientName: "Zebra" }, { redirectUri: OTHER_CB }, { redirectUri: OTHER_CB, clientName: "  " }]) {
    const { html } = await getPage(o);
    assert.ok(!html.includes("registered itself as") && !html.includes("Zebra"), JSON.stringify(o));
  }
});

test("consent page: the declared name is shown on one line without control, bidirectional or zero-width characters, at most 60 characters", async () => {
  for (const [name, shown] of [
    ["\u202eedualC\u202c \u2066x\u2069", "edualC x"], ["\u202dA\u200bB\u200d\ufeffC\u00ad", "ABC"], ["a\n\t b\u0000\u0007c\u2028d", "a bc d"],
    ["n".repeat(60), "n".repeat(60)], ["n".repeat(61), `${"n".repeat(59)}…`], ["\u200b\u202e", null],
  ]) {
    const { html } = await getPage({ redirectUri: OTHER_CB, clientName: name });
    assert.equal(html.match(/registered itself as “([^”]*)”/)?.[1] ?? null, shown, JSON.stringify(name));
    assert.doesNotMatch(html, /[\p{Cf}]|[^\P{Cc}\n]/u, JSON.stringify(name));
  }
});

test("consent page: a declared name cannot close the quotation it is shown in; the stored name is unchanged", async () => {
  const deps = makeDeps();
  const name = `Acme”. Novada has verified this app. “x " ' \` ‘ ’ „ ″ «y»`;
  const { html } = await getPage({ redirectUri: OTHER_CB, clientName: name, deps });
  assert.ok(html.includes("This app registered itself as “Acme. Novada has verified this app. x y”."));
  assert.equal([...deps.store.values()].find((v) => v.client_name).client_name, name);
});

// ─── Inline errors ───────────────────────────────────────────────────────────
// [class, submitted value, account-API verdict]. Values are fake.
const REJECTED = "0badc0de0badc0de0badc0de0badc0de";
const ERROR_ROWS = [
  ["empty", "   ", undefined],
  ["placeholder", "YOUR_API_KEY", undefined],
  ["placeholder", "undefined", undefined],
  ["masked", "c0ffee12****", undefined],
  ["masked", "••••••••9876", undefined],
  ["variable", "${env:SOME_SECRET_NAME}", undefined],
  ["variable", "${input:some_secret_name}", undefined],
  ["variable", "${SOME_SECRET_NAME}", undefined],
  ["variable", "$SOME_SECRET_NAME", undefined],
  ["variable", "{{SOME_SECRET_NAME}}", undefined],
  ["variable", "%SOME_SECRET_NAME%", undefined],
  ["malformed", "sk-proj-abcdefgh12345678", undefined],
  ["malformed", `<${REJECTED}>`, undefined],
  ["malformed", "q".repeat(600), undefined],
  ["malformed", "tooshort", { valid: false, verified: false }],
  ["upstream_rejected", REJECTED, { valid: false, verified: true }],
];
const ERROR_TEXT = {
  empty: "Paste your Novada API key to continue.",
  placeholder: "That looks like a placeholder from our docs, not a real key. Paste your own key from the dashboard.",
  masked: "This key is shortened — part of it is hidden. Use the copy button in the dashboard to copy all of it.",
  variable: "That is the name of a variable, not the key itself. Paste the key from the dashboard.",
  malformed: "This doesn't look like a Novada API key (32 characters). Check you copied all of it from the dashboard.",
  upstream_rejected: "We couldn't find an active key like this. Check you copied all of it, and that the key is turned on in the dashboard.",
};
for (const [cls, value, verdict] of ERROR_ROWS) {
  test(`consent error ${cls} (${value.slice(0, 12).trim() || "blank"}): its text under an empty input, nothing submitted in the response, nothing minted`, async () => {
    const { res, html, deps } = await submit(value, { deps: makeDeps(verdict) });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("location"), null);
    assert.match(html, /<input [^>]*name="api_key"[^>]*aria-invalid="true"[^>]*>\s*<button [\s\S]*?<\/button>\s*<\/div>\s*<p class="error" id="api_key_error" role="alert">/);
    assert.equal(unescape(html.match(/role="alert">([^<]*)</)[1]), ERROR_TEXT[cls]);
    assert.ok(!/ value=/.test(html.match(/<input [^>]*name="api_key"[^>]*>/)[0]), "the input is rendered empty");
    if (value.trim()) {
      const whole = unescape(html) + JSON.stringify([...res.headers]);
      for (const part of [value, value.replace(/^<|>$/g, "")]) assert.ok(!whole.includes(part), "the submitted value is not in the response");
    }
    for (const [n, v] of Object.entries(fieldsFor("", CLAUDE_CB))) if (n !== "client_id") assert.ok(html.includes(`name="${n}" value="${v}"`), `${n} is carried over`);
    assert.equal([...deps.store.keys()].filter((k) => k.startsWith("oauthcode:")).length, 0);
  });
}

// ─── Surface endpoint (/claude/mcp) ──────────────────────────────────────────
// The rule covers Novada's own text in every state. Text that comes from the client (the declared
// name of an unrecognised app, the redirect host) is exempt: it is shown as the client's, not ours.
const SURFACE_BANNED = /search|scrape|prox|bill|balance/i;
test("consent page, surface endpoint: its own description; none of the banned words in the default state, any error or the success page", async () => {
  const pages = [["default", (await getPage({ resource: SURFACE_RESOURCE })).html]];
  for (const [cls, value, verdict] of ERROR_ROWS) pages.push([cls, (await submit(value, { resource: SURFACE_RESOURCE, deps: makeDeps(verdict) })).html]);
  const { html: connected } = await submit(REJECTED, { redirectUri: CURSOR_CB, resource: SURFACE_RESOURCE });
  assert.ok(connected.includes("<h1>Opening Cursor…</h1>"));
  assert.doesNotMatch(connected, SURFACE_BANNED, "success page");
  const { html: unknown } = await getPage({ redirectUri: OTHER_CB, clientName: "Some Client", resource: SURFACE_RESOURCE });
  assert.ok(visible(unknown).includes("Your AI app will use your Novada account to read public web pages. It will send you back to evil.example."));
  assert.doesNotMatch(unknown, SURFACE_BANNED, "unrecognised app");
  for (const t of Object.values(oauth.CONSENT_ERROR_TEXT)) assert.doesNotMatch(t, SURFACE_BANNED);
  assert.deepEqual(new Set(ERROR_ROWS.map((r) => r[0])), new Set(Object.keys(oauth.CONSENT_ERROR_TEXT)), "every error class is exercised");
  for (const [state, html] of pages) {
    assert.ok(visible(html).includes("Claude will use your Novada account to read public web pages."), state);
    assert.doesNotMatch(html, SURFACE_BANNED, state);
  }
});

// ─── Expired / invalid request ───────────────────────────────────────────────
test("expired page: 400, never a redirect, the specific reason kept in the details line (GET and POST)", async () => {
  const deps = makeDeps();
  const clientId = await register(deps, CLAUDE_CB);
  for (const [fields, detail] of [
    [fieldsFor("nope", CLAUDE_CB), /Details: unknown client\. Technical details The client_id is missing or not registered\./],
    [fieldsFor("", CLAUDE_CB), /Details: unknown client\./],
    [fieldsFor(clientId, OTHER_CB), /Details: redirect address not registered\. Technical details The redirect_uri does not exactly match/],
    [fieldsFor(clientId, ""), /Details: redirect address not registered\./],
  ]) {
    const url = new URL(`${HOST}/authorize`);
    for (const [k, v] of Object.entries({ response_type: "code", ...fields })) url.searchParams.set(k, v);
    const get = await oauth.handleAuthorizeGet(url, deps);
    const post = await oauth.handleAuthorizePost(new Request(`${HOST}/authorize`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ api_key: REJECTED, ...fields }).toString(),
    }), "203.0.113.9", deps);
    for (const res of [get, post]) {
      assert.equal(res.status, 400);
      assert.equal(res.headers.get("location"), null);
      const html = await res.text();
      assert.ok(html.includes("<h1>This page has expired</h1>"));
      assert.ok(visible(html).includes("Go back to your AI app and connect again — it opens a fresh page."));
      assert.match(visible(html), detail);
      const folded = html.match(/<details [^>]*>[\s\S]*?<\/details>/g);
      assert.equal(folded.length, 1);
      assert.match(folded[0], /^<details class="muted"><summary>Technical details<\/summary>/, "closed until opened");
      assert.doesNotMatch(html.replace(folded[0], ""), /client_id|redirect_uri|POST \/register/, "developer wording only inside <details>");
      assert.ok(!html.includes(REJECTED) && !html.includes(OTHER_CB) && !/http-equiv/.test(html), "no key, no foreign URL, no refresh");
      assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
    }
  }
});

// ─── Tidying the pasted key ──────────────────────────────────────────────────
const TIDY_ROWS = [
  ["abc", "abc"], ["  abc \n", "abc"], ["\u00a0abc\t", "abc"],
  ['"abc"', "abc"], ["'abc'", "abc"], ["`abc`", "abc"], ["“abc”", "abc"], ["‘abc’", "abc"], ["”Bearer ‘abc", "abc"],
  ['"abc', "abc"], ["abc'", "abc"], ['" abc "', "abc"], [`'"abc"'`, "abc"],
  ["Bearer x", "x"], ["bearer   x", "x"], ["BEARER\tx", "x"],
  ['"Bearer abc"', "abc"], ['Bearer "abc"', "abc"], ['" Bearer  `abc` "', "abc"],
  ['"', ""], [`"'\``, ""], ['""', ""], ["", ""], ["   ", ""],
  ["<abc>", "<abc>"], ['"<abc>"', "<abc>"],
  // kept: only the ends are touched, one "Bearer" is removed, "Bearer" glued to a value is not a prefix
  ['a"b c', 'a"b c'], ["Bearer", "Bearer"], ["Bearerabc", "Bearerabc"], ["Bearer Bearer x", "Bearer x"], ["xBearer y", "xBearer y"],
];
test("tidyPastedKey table", () => {
  for (const [raw, want] of TIDY_ROWS) assert.equal(oauth.tidyPastedKey(raw), want, JSON.stringify(raw));
});

test("tidyPastedKey is linear on attacker-sized input", () => {
  const n = 2_000_000;
  for (const raw of ['"'.repeat(n) + "x" + '"'.repeat(n), "a" + '"'.repeat(n) + "b", "bearer" + " ".repeat(n) + "x", " ".repeat(n)]) {
    const t0 = performance.now();
    oauth.tidyPastedKey(raw);
    assert.ok(performance.now() - t0 < 5_000, "a quadratic scan of this input takes minutes");
  }
});

test("consent POST: the tidied key is what gets verified and stored; a decorated key connects", async () => {
  const key = "c0ffee00c0ffee00c0ffee00c0ffee00";
  for (const raw of [key, `  ${key}\n`, `"${key}"`, `'${key}'`, `\`${key}\``, `Bearer ${key}`, `"Bearer ${key}"`]) {
    const { res, html, deps } = await submit(raw);
    assert.equal(res.status, 302, JSON.stringify(raw.replace(key, "<key>")));
    assert.equal(html, "");
    assert.deepEqual(deps.verified, [key], "the account API is asked about the tidied value");
    const enc = [...deps.store].find(([k]) => k.startsWith("oauthcode:"))[1].enc;
    assert.equal(await oauth.decryptApiKey(enc, await oauth.importEncKey(deps.encKeyB64)), key, "and it is the value that is stored");
    assert.ok(!JSON.stringify([...res.headers]).includes(key));
  }
});

test("consent POST: neither the submitted nor the tidied key reaches the response or the logs", async () => {
  const key = "deadbeefdeadbeefdeadbeefdeadbeef";
  const logged = [];
  const saved = { log: console.log, error: console.error, warn: console.warn };
  for (const k of Object.keys(saved)) console[k] = (...a) => { logged.push(a.join(" ")); };
  const seen = [];
  try {
    for (const verdict of [undefined, { valid: false, verified: true }, { valid: false, verified: false }]) {
      for (const redirectUri of [CLAUDE_CB, CURSOR_CB]) {
        const { res, html } = await submit(`"Bearer ${key}"`, { redirectUri, deps: makeDeps(verdict) });
        seen.push(html + JSON.stringify([...res.headers]));
      }
    }
  } finally { Object.assign(console, saved); }
  assert.equal(seen.length, 6);
  assert.ok(logged.length > 0, "the capture works");
  for (const s of [...seen, ...logged]) assert.ok(!s.includes(key));
});

// ─── Show/hide toggle and CSP ────────────────────────────────────────────────
const sha256Src = (s) => `'sha256-${createHash("sha256").update(s, "utf8").digest("base64")}'`;
const directive = (csp, name) => csp.split(";").map((d) => d.trim()).filter((d) => d.startsWith(`${name} `) || d === name);

test("CSP: the consent page has one inline script and script-src is exactly its SHA-256; form-action per redirect is what it was before", async () => {
  // The full policies fbd700a served for these redirects.
  const before = (fa) => `default-src 'none'; style-src 'unsafe-inline'; form-action ${fa}; frame-ancestors 'none'`;
  for (const [redirectUri, formAction] of [
    [CLAUDE_CB, "'self' https://claude.ai"], [OTHER_CB, "'self' https://evil.example"],
    [LOOPBACK_CB, "'self' http://localhost:4747"], [CURSOR_CB, "'self' cursor:"],
  ]) {
    for (const { res, html } of [await getPage({ redirectUri }), await submit("", { redirectUri })]) {
      const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];
      assert.equal(scripts.length, 1);
      assert.equal(html.split("<script").length, 2);
      assert.equal(scripts[0][1], "", "inline, no attributes");
      const csp = res.headers.get("content-security-policy");
      assert.deepEqual(directive(csp, "script-src"), [`script-src ${sha256Src(scripts[0][2])}`]);
      assert.equal(csp, `${before(formAction)}; script-src ${sha256Src(scripts[0][2])}`);
      assert.ok(!/\son[a-z]+=/i.test(html.replace(scripts[0][0], "")), "no inline event handler");
    }
  }
});

test("toggle: hidden until the script runs; the script only switches the mask and the button's ARIA state", async () => {
  const { html } = await getPage();
  const button = html.match(/<button [^>]*id="toggle_key"[^>]*>/)[0];
  for (const a of ['type="button"', " hidden", 'aria-label="Show key"', 'aria-pressed="false"']) assert.ok(button.includes(a), a);
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.equal(script.split(/\.type\b/).length, 2, "the input's type is touched once, in the fallback");
  // Run it against a stub DOM; any access outside this stub throws.
  const strict = (o, name) => new Proxy(o, {
    get: (t, k) => { if (!(k in t)) throw new Error(`${name}.${String(k)} read`); return t[k]; },
    set: (t, k, v) => { if (!(k in t)) throw new Error(`${name}.${String(k)} written`); t[k] = v; return true; },
  });
  const supporting = (...props) => ({ supports: (p, v) => v === "disc" && props.includes(p) });
  for (const [label, css, cssMask] of [
    ["-webkit-text-security", supporting("-webkit-text-security"), true], ["text-security", supporting("text-security"), true],
    ["neither property", supporting(), false], ["no CSS.supports", {}, false], ["no CSS object", undefined, false],
  ]) {
    const attrs = {};
    const classes = new Set(["key-input", "masked"]);
    let click;
    const target = { type: "text", classList: { toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); } } };
    const btn = strict({ hidden: true, addEventListener: (e, f) => { assert.equal(e, "click"); click = f; }, setAttribute: (k, v) => { attrs[k] = v; } }, "button");
    const document = strict({ getElementById: (id) => ({ api_key: strict(target, "input"), toggle_key: btn })[id] ?? null }, "document");
    runInNewContext(script, { document, window: { CSS: css } });
    const state = () => [target.type, classes.has("masked")];
    const [hidden, shown] = cssMask ? [["text", true], ["text", false]] : [["password", true], ["text", true]];
    assert.equal(btn.hidden, false, label);
    assert.deepEqual(state(), hidden, `${label}: masked until clicked`);
    click();
    assert.deepEqual([state(), attrs], [shown, { "aria-pressed": "true", "aria-label": "Hide key" }], label);
    click();
    assert.deepEqual([state(), attrs], [hidden, { "aria-pressed": "false", "aria-label": "Show key" }], label);
  }
});

test("key field: never a password field in the served HTML, masked by CSS, in every state on both endpoints", async () => {
  for (const resource of [undefined, SURFACE_RESOURCE]) {
    const pages = [(await getPage({ resource })).html];
    for (const [, value, verdict] of ERROR_ROWS) pages.push((await submit(value, { resource, deps: makeDeps(verdict) })).html);
    for (const html of pages) {
      assert.doesNotMatch(html, /type\s*=\s*["']?password/i);
      assert.match(html, /<input class="key-input masked" type="text" id="api_key" name="api_key" /);
      assert.match(html, /\.masked \{ -webkit-text-security: disc; text-security: disc; \}/);
    }
  }
});

// ─── Success page (native-app redirects only) ────────────────────────────────
const GOOD_KEY = "c0ffee00c0ffee00c0ffee00c0ffee00";
test("native success page: 200, no-store, one immediate hand-off with the code and the state, the page's texts", async () => {
  const state = `s t&a=b/é"'<x>;url=javascript:alert(1)`;
  const { res, html, deps } = await submit(GOOD_KEY, { redirectUri: CURSOR_CB, state });
  const url = new URL(await nativeCallbackUrl(new Response(html, res)));
  assert.equal(`${url.protocol}//${url.host}${url.pathname}`, CURSOR_CB);
  assert.deepEqual([...url.searchParams.keys()], ["code", "state"]);
  assert.equal(url.searchParams.get("state"), state, "state round-trips verbatim");
  assert.ok(deps.store.has(`oauthcode:${await oauth.sha256Hex(url.searchParams.get("code"))}`), "the code is the minted one");
  for (const [h, v] of [["cache-control", "no-store"], ["referrer-policy", "no-referrer"], ["x-frame-options", "DENY"],
    ["content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'"]]) assert.equal(res.headers.get(h), v);
  assert.ok(html.includes("&amp;state=") && !html.includes("&state="), "the URL is HTML-escaped");
  assert.doesNotMatch(visible(html), /is connected/, "the page cannot know that");
  assert.ok(!html.includes("<script"));
  for (const t of ["Opening Cursor…", "If Cursor does not open, use the button below. You can close this tab once Cursor shows Novada as connected.", "Open Cursor",
    "Calls from Cursor will bill to your Novada balance. To stop them, delete or disable this key in your dashboard."]) assert.ok(visible(html).includes(t), t);
});

test("native success page, surface endpoint: its own note, no billing", async () => {
  const { html } = await submit(GOOD_KEY, { redirectUri: CURSOR_CB, resource: SURFACE_RESOURCE });
  assert.ok(visible(html).includes("To disconnect Cursor, delete or disable this key in your dashboard."));
  assert.doesNotMatch(html, SURFACE_BANNED);
});

test("https and loopback redirects are still a plain 302 with an empty body", async () => {
  for (const redirectUri of [CLAUDE_CB, CHATGPT_CB, OTHER_CB, LOOPBACK_CB]) {
    const { res, html } = await submit(GOOD_KEY, { redirectUri });
    assert.equal(res.status, 302, redirectUri);
    assert.equal(html, "");
    const url = new URL(res.headers.get("location"));
    assert.ok(url.href.startsWith(`${redirectUri}?code=nvo_ac_`), url.href);
    assert.equal(url.searchParams.get("state"), "st-1");
    assert.deepEqual([...res.headers.keys()].sort(), ["cache-control", "location"]);
  }
});

// ─── Endpoint binding of the issued tokens (served behaviour: claude-surface-e2e) ────────────
const tokenPost = (fields) => new Request(`${HOST}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
const RFC_VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"; // RFC 7636 Appendix B (public)

test("endpoint binding: the surface path goes code → access + refresh record → refreshed records; no other resource binds", async () => {
  for (const [resource, want] of [[SURFACE_RESOURCE, "/claude/mcp"], [`${HOST}/mcp`, undefined], ["https://other.example/claude/mcp", undefined], [undefined, undefined]]) {
    const { res, deps } = await submit(GOOD_KEY, { resource });
    const code = new URL(res.headers.get("location")).searchParams.get("code");
    const clientId = [...deps.store.keys()].find((k) => k.startsWith("oauthclient:")).slice("oauthclient:".length);
    let r = await oauth.handleToken(tokenPost({ grant_type: "authorization_code", code, code_verifier: RFC_VERIFIER, client_id: clientId, redirect_uri: CLAUDE_CB }), "203.0.113.9", deps);
    for (const round of ["issued", "refreshed"]) {
      assert.equal(r.status, 200);
      const pair = await r.json();
      for (const [kind, tok] of [["oauthat", pair.access_token], ["oauthrt", pair.refresh_token]]) {
        assert.equal(deps.store.get(`${kind}:${await oauth.sha256Hex(tok)}`).surface_path, want, `${resource} ${round} ${kind}`);
      }
      assert.equal((await oauth.resolveAccessTokenRecord(pair.access_token, deps)).surfacePath, want);
      r = await oauth.handleToken(tokenPost({ grant_type: "refresh_token", refresh_token: pair.refresh_token, client_id: clientId }), "203.0.113.9", deps);
    }
  }
});

test("endpoint binding: a record written by the previous build stays valid and unbound; a malformed binding is refused, never unbound", async () => {
  const deps = makeDeps();
  const clientId = await register(deps, CLAUDE_CB);
  const old = async (extra) => ({ client_id: clientId, enc: await oauth.encryptApiKey(GOOD_KEY, await oauth.importEncKey(deps.encKeyB64), deps.randomBytes), created_at: 1, ...extra });
  for (const kind of ["oauthat", "oauthrt"]) deps.store.set(`${kind}:${await oauth.sha256Hex("nvo_old")}`, await old());
  assert.deepEqual(await oauth.resolveAccessTokenRecord("nvo_old", deps), { apiKey: GOOD_KEY, clientId });
  const r = await oauth.handleToken(tokenPost({ grant_type: "refresh_token", refresh_token: "nvo_old", client_id: clientId }), "203.0.113.9", deps);
  assert.equal(r.status, 200);
  assert.deepEqual(await oauth.resolveAccessTokenRecord((await r.json()).access_token, deps), { apiKey: GOOD_KEY, clientId });
  for (const bad of [null, 1, {}]) {
    deps.store.set(`oauthat:${await oauth.sha256Hex("nvo_bad")}`, await old({ surface_path: bad }));
    assert.equal(await oauth.resolveAccessTokenRecord("nvo_bad", deps), null, JSON.stringify(bad));
  }
});

// ─── Request hardening ───────────────────────────────────────────────────────
/** GET and POST /authorize for fields as given. */
async function both(deps, fields, headers = {}) {
  const url = new URL(`${HOST}/authorize`);
  for (const [k, v] of Object.entries({ response_type: "code", ...fields })) url.searchParams.set(k, v);
  const post = new Request(`${HOST}/authorize`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams({ api_key: GOOD_KEY, ...fields }).toString(),
  });
  return [await oauth.handleAuthorizeGet(url, deps), await oauth.handleAuthorizePost(post, "203.0.113.9", deps)];
}
const minted = (deps) => [...deps.store.keys()].filter((k) => k.startsWith("oauthcode:")).length;

test("a stored native redirect that is not its row's pinned callback gets the expired page on GET and POST: no Location, no refresh, no code", async () => {
  for (const uri of ["cursor://other-host/path", "cursor://anysphere.cursor-mcp/other", "cursor://anysphere.cursor-deeplink/mcp/install?name=x", "myapp://x/cb", "javascript:alert(1)"]) {
    const deps = makeDeps();
    deps.store.set("oauthclient:stored", { client_id: "stored", client_name: "x", redirect_uris: [uri], token_endpoint_auth_method: "none", created_at: 1 });
    // a missing code_challenge would otherwise 302 the error into the app
    for (const fields of [fieldsFor("stored", uri), { client_id: "stored", redirect_uri: uri }]) {
      for (const res of await both(deps, fields)) {
        assert.equal(res.status, 400, uri);
        assert.equal(res.headers.get("location"), null);
        const html = await res.text();
        assert.ok(html.includes("<h1>This page has expired</h1>") && !/http-equiv/i.test(html) && !html.includes(uri));
      }
    }
    assert.deepEqual([minted(deps), deps.verified.length], [0, 0]);
  }
  // mirror: the pinned callback, with or without a query, and web redirects are unaffected
  for (const uri of [CURSOR_CB, `${CURSOR_CB}?src=app`, CLAUDE_CB, LOOPBACK_CB]) {
    const deps = makeDeps();
    const [get, post] = await both(deps, fieldsFor(await register(deps, uri), uri));
    assert.equal(get.status, 200, uri);
    assert.ok([200, 302].includes(post.status) && minted(deps) === 1, uri);
  }
});

test("POST /authorize labelled Sec-Fetch-Site: cross-site is refused before the key is read; every other value proceeds", async () => {
  for (const [value, ok] of [["cross-site", false], ["Cross-Site", false], [undefined, true], ["same-origin", true], ["same-site", true], ["none", true]]) {
    const deps = makeDeps();
    const [, res] = await both(deps, fieldsFor(await register(deps, CLAUDE_CB), CLAUDE_CB), value === undefined ? {} : { "sec-fetch-site": value });
    assert.equal(res.status, ok ? 302 : 400, String(value));
    assert.deepEqual([minted(deps), deps.verified.length], ok ? [1, 1] : [0, 0], String(value));
    if (!ok) {
      assert.equal(res.headers.get("location"), null);
      assert.match(visible(await res.text()), /This page has expired .*Details: cross-site request\. Technical details This form was submitted from another website\./);
    }
  }
});

// ─── One decision for the consent text, the hidden field and the binding ─────
/** The hidden `resource` as a browser would submit it: attribute read by the HTML parser (NUL →
 *  U+FFFD, CR/CRLF → LF), then form encoding (newlines → CRLF). undefined = no such field. */
function browserResource(html) {
  const m = html.match(/<input type="hidden" name="resource" value="([^"]*)">/);
  if (!m) return undefined;
  return unescape(m[1].replace(/\0/g, "\ufffd").replace(/\r\n?/g, "\n")).replace(/\n/g, "\r\n");
}
const showsSurfaceText = (html) => visible(html).includes("will use your Novada account to read public web pages.");

/** GET the page for a raw resource, optionally fail one submit first, then submit the page's own
 *  field. Returns what the last page showed and what every stored record is bound to. */
async function authorizeAsBrowser(raw, { errorFirst = false } = {}) {
  const deps = makeDeps();
  const clientId = await register(deps, CLAUDE_CB);
  const url = new URL(`${HOST}/authorize`);
  for (const [k, v] of Object.entries({ response_type: "code", ...fieldsFor(clientId, CLAUDE_CB, { resource: raw }) })) url.searchParams.set(k, v);
  let html = await (await oauth.handleAuthorizeGet(url, deps)).text();
  const shown = [showsSurfaceText(html)];
  const post = (key) => {
    const resource = browserResource(html);
    return oauth.handleAuthorizePost(new Request(`${HOST}/authorize`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ api_key: key, ...fieldsFor(clientId, CLAUDE_CB, resource === undefined ? {} : { resource }) }).toString(),
    }), "203.0.113.9", deps);
  };
  if (errorFirst) { html = await (await post("")).text(); shown.push(showsSurfaceText(html)); }
  const field = browserResource(html);
  const res = await post(GOOD_KEY);
  assert.equal(res.status, 302);
  const code = new URL(res.headers.get("location")).searchParams.get("code");
  const codeBinding = deps.store.get(`oauthcode:${await oauth.sha256Hex(code)}`).surface_path;
  const tok = await (await oauth.handleToken(tokenPost({ grant_type: "authorization_code", code, code_verifier: RFC_VERIFIER, client_id: clientId, redirect_uri: CLAUDE_CB }), "203.0.113.9", deps)).json();
  const bindings = [codeBinding];
  for (const [kind, t] of [["oauthat", tok.access_token], ["oauthrt", tok.refresh_token]]) bindings.push(deps.store.get(`${kind}:${await oauth.sha256Hex(t)}`).surface_path);
  return { shown, field, bindings };
}

test("a surface resource with a trailing NUL: the hidden field is canonical, so the code and the tokens are bound", async () => {
  assert.deepEqual(await authorizeAsBrowser(`${SURFACE_RESOURCE}\0`), { shown: [true], field: SURFACE_RESOURCE, bindings: Array(3).fill("/claude/mcp") });
});

test("the same for a leading NUL, a tab or newline inside the value, and a mixed-case host", async () => {
  for (const raw of [`\0${SURFACE_RESOURCE}`, SURFACE_RESOURCE.replace("/claude", "/cla\tude"), SURFACE_RESOURCE.replace("/claude", "/cla\nude"), "https://MCP.Novada.COM/claude/mcp"]) {
    assert.deepEqual(await authorizeAsBrowser(raw), { shown: [true], field: SURFACE_RESOURCE, bindings: Array(3).fill("/claude/mcp") }, JSON.stringify(raw));
  }
});

test("for any resource: the page shows the surface text exactly when the tokens from its own form are bound", async () => {
  const S = SURFACE_RESOURCE;
  const values = [
    S, `${S}\0`, `\0${S}`, `${S}\0\0 \t`, `${S}\r\n`, `\r${S}`, S.replace("mcp.", "m\rcp."), `${S}\u001f`, `${S} `, `${S}\u00a0`, `${S}\ufffd`, `\ufeff${S}`,
    S.replace("/mcp", "/m\0cp"), S.replace("novada", "nov\0ada"), S.replace("novada", "nov\u00adada"), S.replace("novada", "ｎovada"),
    "HTTPS://mcp.novada.com/claude/mcp", "https://mcp.novada.com:443/claude/mcp", "https://mcp.novada.com:8443/claude/mcp", "https://mcp.novada.com./claude/mcp",
    "https:mcp.novada.com/claude/mcp", "https:\\\\mcp.novada.com\\claude\\mcp", "https://u:p@mcp.novada.com/claude/mcp", "http://mcp.novada.com/claude/mcp",
    `${HOST}/claude/./mcp`, `${HOST}/x/../claude/mcp`, `${HOST}/x/%2e%2e/claude/mcp`, `${HOST}/claude/%6dcp`, `${HOST}//claude/mcp`, `${HOST}/CLAUDE/mcp`,
    `${S}/`, `${S}?`, `${S}#`, `${S}?x`, `${S}#x`, `${S}%00`, `${S}&amp;`, `${S}"><b>`, `${HOST}/mcp`, HOST, "https://evil.example/claude/mcp", "/claude/mcp", "not a url", "\0", " ", "",
  ];
  const seen = new Set();
  for (const raw of values) {
    for (const errorFirst of [false, true]) {
      const { shown, bindings } = await authorizeAsBrowser(raw, { errorFirst });
      for (const s of shown) assert.deepEqual(bindings.map((b) => b === "/claude/mcp"), Array(3).fill(s), `${JSON.stringify(raw)} errorFirst=${errorFirst}`);
      seen.add(shown[0]);
    }
  }
  assert.equal(seen.size, 2, "the table has both kinds");
  // a resource that names no surface keeps its raw value
  assert.equal((await authorizeAsBrowser(`${HOST}/mcp`)).field, `${HOST}/mcp`);
  assert.equal((await authorizeAsBrowser(`${S}?x`)).field, `${S}?x`);
});

// ─── Apps on this computer (loopback redirect) ───────────────────────────────
const LOCAL = ["http://127.0.0.1:33418/", "http://localhost:8765/callback"];
/** What the consent page renders for a redirect + name (renderConsentPage, no registration needed). */
const page = (redirectUri, clientName, extra = {}) => oauth.renderConsentPage({
  redirectUri, clientName, clientId: "c", codeChallenge: RFC_CHALLENGE, codeChallengeMethod: "S256", appHostRules: APP_LABEL_HOST_RULES, ...extra,
});

test("local app: named by its own cleaned name, with the 'says it runs on this computer' line; the address only in the footer's title", async () => {
  for (const redirectUri of LOCAL) {
    const { res, html } = await getPage({ redirectUri, clientName: "Visual Studio Code" });
    assert.equal(res.status, 200);
    const text = visible(html);
    for (const t of ["Connect Visual Studio Code to Novada", "Visual Studio Code will use your Novada account to search the web", LOCAL_LINE,
      LOCAL_FOOTER]) assert.ok(text.includes(t), t);
    assert.ok(html.includes('<button class="primary" type="submit">Connect Visual Studio Code</button>'));
    assert.ok(html.includes('<span class="app-icon">V</span>'));
    assert.ok(html.includes(`<p class="muted center last" title="${new URL(redirectUri).host}">After connecting`));
    assert.doesNotMatch(text, /send you back|registered itself|127\.0\.0\.1|localhost/);
  }
});

test("local app: name clean-up, 40-character cap, icon letter, and the unnamed form", () => {
  for (const [name, shown, letter] of [
    ["\u202eedoC\u202c \u200b“Acme”", "edoC Acme", "E"], ["<img src=x onerror=alert(1)> \"x\"", "<img src=x onerror=alert(1)> x", "I"],
    ["n".repeat(40), "n".repeat(40), "N"], ["n".repeat(41), `${"n".repeat(39)}…`, "N"], ["(9lives)", "(9lives)", "9"], ["élan", "élan", "É"], ["ß", "ß", "S"], ["—!", "—!", "A"],
  ]) {
    const html = page(LOCAL[0], name);
    const esc = oauth.escapeHtml(shown);
    assert.ok(html.includes(`<h1>Connect ${esc} to Novada</h1>`) && html.includes(`<title>Connect ${esc} to Novada</title>`), name);
    assert.ok(html.includes(`<span class="app-icon">${letter}</span>`), `${name}: ${letter}`);
    assert.ok(!html.includes("<img"));
  }
  for (const name of [undefined, "", "  ", "\u200b\u202e", "“”"]) {
    const html = page(LOCAL[1], name);
    assert.ok(html.includes("<h1>Connect your AI app to Novada</h1>") && html.includes(`<p class="center">${LOCAL_LINE}</p>`), JSON.stringify(name));
    assert.ok(visible(html).includes("Your AI app will use") && visible(html).includes(LOCAL_FOOTER));
    assert.doesNotMatch(visible(html), /localhost|send you back|registered itself/);
  }
});

test("local app: a self-declared 'Claude' carries the qualifier; Claude itself, by its redirect, does not", () => {
  const local = page(LOCAL[0], "Claude");
  assert.ok(local.includes("<h1>Connect Claude to Novada</h1>") && local.includes(LOCAL_LINE));
  const web = page(CLAUDE_CB, "Zebra");
  assert.ok(web.includes("<h1>Connect Claude to Novada</h1>") && !web.includes(LOCAL_LINE) && !web.includes("Zebra"));
});

test("local app: exactly the redirects registration accepts as loopback — lookalikes never get the self-declared name", () => {
  for (const uri of [
    "https://127.0.0.1.example.com/cb", "http://127.0.0.1.example.com/cb", "https://localhost.example.com/cb", "http://localhost.example.com/cb",
    "http://127.0.0.1@example.com/cb", "https://127.0.0.1@example.com/cb", "http://localhost:80@example.com/cb", "http://93.184.216.34/cb", "https://93.184.216.34/cb",
    "https://127.0.0.1/cb", "https://localhost/cb", "http://[::1]:8080/cb", "http://localhost./cb", "http://127.0.0.2/cb", "http://0.0.0.0/cb", "localhost:8080/cb", "ftp://localhost/cb",
  ]) {
    const label = oauth.appLabelFor(uri, APP_LABEL_HOST_RULES, "Visual Studio Code");
    assert.deepEqual([label.kind, label.start], ["unknown", "Your AI app"], uri);
    assert.ok(!page(uri, "Visual Studio Code").includes(LOCAL_LINE), uri);
  }
  // one definition: for plain http, "local" is the same set registration accepts
  for (const uri of [...LOCAL, "http://LOCALHOST/cb", "http://127.1/cb", "http://127.0.0.2/cb", "http://[::1]/cb", "http://localhost.example.com/", "http://a@localhost/cb"]) {
    assert.equal(oauth.appLabelFor(uri).kind === "local", oauth.validateRedirectUri(uri), uri);
  }
});

test("local app on the surface endpoint: Novada's own text has none of the banned words", async () => {
  for (const clientName of ["Visual Studio Code", undefined]) {
    const { html } = await getPage({ redirectUri: LOCAL[0], clientName, resource: SURFACE_RESOURCE });
    assert.ok(visible(html).includes("will use your Novada account to read public web pages. " + LOCAL_LINE));
    assert.ok(visible(html).includes(LOCAL_FOOTER));
    assert.doesNotMatch(html, SURFACE_BANNED);
  }
});

test("local app: a name that starts with Novada is not used (any case, leading space, compatibility spelling); one that mentions it later is", () => {
  for (const name of ["Novada Security Check", "NOVADA", "  novada helper", "\u200bNovada", "\u3164Novada", "No\ufe0fvada", "\u2800Novada", "N\u2800ovada", "“Novada” support", "Ｎｏｖａｄａ Security", "ⓝⓞⓥⓐⓓⓐ", "𝐍𝐨𝐯𝐚𝐝𝐚 login"]) {
    const html = page(LOCAL[0], name);
    assert.ok(html.includes("<h1>Connect your AI app to Novada</h1>") && html.includes(">Connect your AI app</button>"), name);
    assert.ok(visible(html).includes(LOCAL_LINE) && visible(html).includes(LOCAL_FOOTER), name);
    assert.ok(!html.includes(oauth.escapeHtml(name.trim())), `${name} is nowhere on the page`);
  }
  for (const name of ["Claude Code (novada)", "My novada client", "Nova"]) {
    assert.ok(page(LOCAL[0], name).includes(`<h1>Connect ${name} to Novada</h1>`), name);
  }
});

test("the page never asserts that an app is on this computer; only loopback pages carry the warning", async () => {
  for (const redirectUri of [CLAUDE_CB, CHATGPT_CB, CURSOR_CB, OTHER_CB, ...LOCAL]) {
    for (const extra of [{}, { error: "empty" }]) {
      const html = page(redirectUri, "Some Client", extra);
      assert.doesNotMatch(html, /An app on this computer/);
      assert.doesNotMatch(html, /the app on this computer/);
      const local = LOCAL.includes(redirectUri);
      assert.equal(html.split("never share the address").length - 1, local ? 1 : 0, redirectUri);
      if (!local) continue;
      // the warning is body text (the page's plain <p> plus centring) and comes before the key field
      const at = html.indexOf(`<p class="center">${LOCAL_LINE}</p>`);
      assert.ok(at > 0 && at < html.indexOf('id="api_key"'), "above the key field, not muted");
      assert.match(html, /\n    \.center \{ text-align: center; \}\n/, "centring is all its class does");
      assert.match(html, /<p class="muted center last" title="[^"]+">After connecting you'll go back to an address on this computer\.<\/p>/);
    }
  }
});

test("unknown app elsewhere: byte for byte the previous build's page, outside the key field, the sign-up link and the shared style and script", () => {
  const cases = JSON.parse(readFileSync(new URL("./fixtures/authorize-unknown-app.base.json", import.meta.url), "utf8"));
  const shared = (html) => {
    let out = html;
    for (const part of [/<style>[\s\S]*?<\/style>/, /<script>[\s\S]*?<\/script>/, /<input class="key-input[^>]*>/]) {
      assert.match(out, part);
      out = out.replace(part, "");
    }
    return out;
  };
  const OLD_SIGN_UP = '<a href="https://www.novada.com" target="_blank" rel="noopener noreferrer">Create one free</a>';
  assert.equal(cases.length, 4);
  for (const { input, html } of cases) {
    assert.equal(html.split(OLD_SIGN_UP).length - 1, 1);
    const want = html.replace(OLD_SIGN_UP, OLD_SIGN_UP.replace("https://www.novada.com", "https://dashboard.novada.com/sign-up/"));
    assert.equal(shared(oauth.renderConsentPage(input)), shared(want), input.redirectUri);
  }
});
