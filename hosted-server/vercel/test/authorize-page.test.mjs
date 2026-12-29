/**
 * The /authorize pages: consent page (default and error states), expired-request page and the
 * native-app success page. Handler-level, offline (in-memory KV); the served wiring is covered by
 * claude-surface-e2e and cursor-redirect-e2e against the built server.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import * as oauth from "../api/_oauth.ts";
import { APP_LABEL_HOST_RULES, SURFACE_PATH_RULES, SURFACE_REDIRECT_DOMAIN_RULES } from "../api/_surface.ts";

const RFC_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"; // RFC 7636 Appendix B (public)
const CLAUDE_CB = "https://claude.ai/api/mcp/auth_callback";
const CHATGPT_CB = "https://chatgpt.com/connector_platform_oauth_redirect";
const CURSOR_CB = "cursor://anysphere.cursor-mcp/oauth/callback";
const LOOPBACK_CB = "http://localhost:4747/cb";
const OTHER_CB = "https://evil.example/cb";
const HOST = "https://mcp.novada.com";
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
  for (const [uri, want] of LABEL_ROWS) assert.equal(oauth.appLabelFor(uri, APP_LABEL_HOST_RULES), want, uri);
  assert.equal(oauth.appLabelFor(CLAUDE_CB), "Your AI app", "no table → the generic label");
});

test("app label: the ChatGPT hosts are the openai surface's own list, not a second copy", () => {
  const openai = SURFACE_REDIRECT_DOMAIN_RULES.filter((r) => r.surface === "openai").flatMap((r) => r.domains);
  assert.deepEqual(APP_LABEL_HOST_RULES.find((r) => r.label === "ChatGPT").hosts, openai);
});
