/**
 * surface-harness.mjs — shared test support for the per-surface e2e tests:
 * spawns the BUILT EC2 entrypoint (dist/server.mjs) against a local KV stub
 * (support/kv-stub.mjs), seeds the key-verification cache for a fake key so
 * validateToken never calls the real Novada API, and offers raw-HTTP helpers
 * (OAuth DCR -> authorize -> token, JSON-RPC POST). Test support only.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(__dirname, "..", "..");
export const DIST_SERVER = join(ROOT, "dist", "server.mjs");
const KV_STUB = join(__dirname, "kv-stub.mjs");

export const ENC_KEY_B64 = Buffer.alloc(32, 9).toString("base64");
export const FAKE_API_KEY = "surfaceSnapshotKey0123456789"; // format-valid, never sent upstream
export const RFC_VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
export const RFC_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
export const CHATGPT_REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
export const CLAUDE_AI_REDIRECT = "https://claude.ai/api/mcp/auth_callback";
export const CLAUDE_CODE_REDIRECT = "http://localhost:53682/callback";

export async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export function waitForLog(child, pattern, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let out = "";
    const onData = (chunk) => {
      out += chunk.toString();
      if (pattern.test(out)) { cleanup(); resolve(); }
    };
    const onExit = (code) => { cleanup(); reject(new Error(`process exited (code=${code}) before ${pattern}; out=${out}`)); };
    const timer = setTimeout(() => { cleanup(); reject(new Error(`timed out waiting for ${pattern}; out=${out}`)); }, timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.off("exit", onExit);
    }
    child.stdout.on("data", onData);
    child.on("exit", onExit);
  });
}

export async function kvCommand(kvBase, cmd) {
  const res = await fetch(kvBase, {
    method: "POST",
    headers: { authorization: "Bearer stub", "content-type": "application/json" },
    body: JSON.stringify(cmd),
  });
  return (await res.json()).result;
}

/**
 * Start KV stub + built server. `extraEnv` is merged into the server env.
 * Returns { base, kvBase, stop, serverOutput() }.
 */
export async function startHostedServer(extraEnv = {}) {
  const kvPort = await getFreePort();
  const kv = spawn(process.execPath, [KV_STUB], { env: { PATH: process.env.PATH, KV_STUB_PORT: String(kvPort) }, stdio: ["ignore", "pipe", "pipe"] });
  await waitForLog(kv, /listening on/);
  const kvBase = `http://127.0.0.1:${kvPort}`;
  const keyHash = createHash("sha256").update(FAKE_API_KEY).digest("hex");
  await kvCommand(kvBase, ["set", `tokver:${keyHash}`, JSON.stringify({ valid: true, verified: true }), "ex", 3600]);
  const port = await getFreePort();
  let output = "";
  const server = spawn(process.execPath, [DIST_SERVER], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      HOST: "127.0.0.1",
      PORT: String(port),
      RATE_LIMIT_PER_MIN: "60",
      WEB_CONCURRENCY: "1",
      STUB_AUTH_WARNING_ACCEPTED: "true",
      KV_REST_API_URL: kvBase,
      KV_REST_API_TOKEN: "stub",
      CRON_SECRET: "dummy-test-cron-secret-not-real",
      OAUTH_ENC_KEY: ENC_KEY_B64,
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (c) => { output += c.toString(); });
  server.stderr.on("data", (c) => { output += c.toString(); });
  await waitForLog(server, /listening on/);
  return {
    base: `http://127.0.0.1:${port}`,
    kvBase,
    serverOutput: () => output,
    stop: () => { server.kill("SIGTERM"); kv.kill("SIGTERM"); },
  };
}

/** Full OAuth, returning only the access token (see oauthGrant). */
export async function oauthToken(base, redirectUri, opts) {
  return (await oauthGrant(base, redirectUri, opts)).access_token;
}

/** Full OAuth: DCR -> POST /authorize (paste key) -> POST /token. Returns the token response + clientId. */
export async function oauthGrant(base, redirectUri, { resource } = {}) {
  const reg = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "surface-test", redirect_uris: [redirectUri] }),
  });
  if (reg.status !== 201) throw new Error(`register: ${reg.status} ${await reg.text()}`);
  const clientId = (await reg.json()).client_id;
  const authz = await fetch(`${base}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      api_key: FAKE_API_KEY,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: RFC_CHALLENGE,
      code_challenge_method: "S256",
      state: "surface",
      ...(resource ? { resource } : {}),
    }).toString(),
  });
  if (authz.status !== 302) throw new Error(`authorize: ${authz.status} ${await authz.text()}`);
  const code = new URL(authz.headers.get("location")).searchParams.get("code");
  const tok = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: RFC_VERIFIER, redirect_uri: redirectUri, client_id: clientId, ...(resource ? { resource } : {}) }).toString(),
  });
  if (tok.status !== 200) throw new Error(`token: ${tok.status} ${await tok.text()}`);
  return { ...(await tok.json()), clientId };
}

/** Raw JSON-RPC POST; returns { status, headers, text, json }. */
export async function rpc(base, path, bearer, method, params = {}, extraHeaders = {}) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, headers: res.headers, text, json };
}

export const INIT_PARAMS = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "surface-snapshot", version: "1.0.0" } };
