/**
 * #43 — the per-IP tool-call budget counts tool calls, not protocol overhead.
 *
 * Before: two calendar-minute buckets per IP (pre-auth `pra:` + post-auth `rl:`)
 * both counted EVERY non-OPTIONS request — initialize, notifications/initialized,
 * tools/list, prompts/list, resources/list, GET — so a session's handshake ate
 * into the budget and a client running several sessions behind one IP hit 429
 * on a handful of parallel tool calls. The limit was also undocumented anywhere
 * an agent reads before it fails.
 *
 * After (the one rule): the tool-call budget (RATE_LIMIT_PER_MIN, per IP, per
 * calendar minute) counts `tools/call` messages only — a JSON-RPC batch counts
 * each one. Protocol requests from a verified key have their own, larger
 * ceiling (so they are still bounded, never free) and never touch the tool
 * budget. The pre-auth gate still bounds UNVERIFIED work (unknown keys) at
 * RATE_LIMIT_PER_MIN; a key with a cached positive verdict is not charged there.
 *
 * End-to-end through the BUILT EC2 entrypoint (dist/server.mjs) with a REAL
 * redis-server (redis-memory-server devDependency), the wallet probe stubbed
 * (support/stub-upstream.mjs) and tool calls aimed at an unknown tool name, so
 * nothing leaves 127.0.0.1. Every scenario uses its own client IP (x-real-ip)
 * and starts at least WINDOW_GUARD_MS before a minute boundary, so the
 * calendar-minute reset can never land mid-scenario.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { createClient } from "redis";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { tryStartRedis } from "./support/redis-fixture.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const DIST_SERVER = join(ROOT, "dist", "server.mjs");
// Accepts every key except ones containing "REJECT" (explicit invalid-key answer → cached valid:false).
const STUB_UPSTREAM = pathToFileURL(join(__dirname, "support", "stub-upstream-rejecting.mjs")).href;

const LIMIT = 5;
const PROTOCOL_FACTOR = 4; // must match RATE_LIMIT_PROTOCOL_FACTOR in api/mcp.ts
const KEY = "i43-test-key-not-real"; // format-valid (16+ chars, [A-Za-z0-9_-]); the probe is stubbed
const BAD_KEY = "i43-REJECT-test-key-not-real"; // format-valid; the stub answers "invalid key"
const UNKNOWN_TOOL = "novada_i43_unknown_tool"; // a tools/call that never reaches the network
const WINDOW_GUARD_MS = 20_000;

async function freePort() {
  return await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

// Every spawned server is tracked so that NO failure path (start timeout,
// early exit, a throwing assertion, the runner's own timeout) can leave an
// orphan whose stdio pipes keep this test file — and `npm test` — alive forever
// (integration verify 2026-11-29: a load-31 start timeout hung CI for 30 min).
const liveChildren = new Set();
function killHard(child) {
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  }
  liveChildren.delete(child);
}
process.on("exit", () => { for (const c of liveChildren) killHard(c); });

function waitForLog(child, pattern, timeoutMs) {
  return new Promise((resolve, reject) => {
    let out = "";
    const onData = (c) => { out += c.toString(); if (pattern.test(out)) { cleanup(); resolve(); } };
    const onExit = (code) => { cleanup(); reject(new Error(`exited (${code}) before ${pattern}; out=${out}`)); };
    const timer = setTimeout(() => { cleanup(); reject(new Error(`timeout waiting for ${pattern} after ${timeoutMs} ms; out=${out}`)); }, timeoutMs);
    const onError = (err) => { cleanup(); reject(err); };
    function cleanup() { clearTimeout(timer); child.stdout.off("data", onData); child.off("exit", onExit); child.off("error", onError); }
    child.stdout.on("data", onData);
    child.on("exit", onExit);
    child.on("error", onError);
  });
}

const START_TIMEOUT_MS = 45_000; // generous: the VM saw >15 s starts at load 31

async function startServer(redisUrl, extraEnv = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [DIST_SERVER], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      NODE_OPTIONS: `--import ${STUB_UPSTREAM}`,
      HOST: "127.0.0.1",
      PORT: String(port),
      WEB_CONCURRENCY: "1",
      STUB_AUTH_WARNING_ACCEPTED: "true",
      REDIS_URL: redisUrl,
      CRON_SECRET: "dummy-test-cron-secret-not-real",
      RATE_LIMIT_PER_MIN: String(LIMIT),
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  liveChildren.add(child);
  child.stderr.resume(); // never let an unread stderr pipe fill and stall the child
  try {
    await waitForLog(child, /listening on/, START_TIMEOUT_MS);
  } catch (err) {
    killHard(child); // start timeout / early exit / spawn error: no orphan
    throw err;
  }
  return {
    base: `http://127.0.0.1:${port}`,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) { liveChildren.delete(child); return; }
      const exited = new Promise((r) => child.once("exit", r));
      child.kill("SIGTERM");
      const forced = setTimeout(() => killHard(child), 5000); // graceful drain, then force
      await exited;
      clearTimeout(forced);
      liveChildren.delete(child);
    },
  };
}

/** Sleep into the next calendar minute if fewer than WINDOW_GUARD_MS remain in this one. */
async function freshWindow() {
  const remaining = 60_000 - (Date.now() % 60_000);
  if (remaining < WINDOW_GUARD_MS) await new Promise((r) => setTimeout(r, remaining + 250));
}

let rpcId = 0;
function post(base, ip, body, key = KEY, extraHeaders = {}) {
  return fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-real-ip": ip,
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}
const rpc = (method, params = {}) => ({ jsonrpc: "2.0", id: ++rpcId, method, params });
const toolCall = () => rpc("tools/call", { name: UNKNOWN_TOOL, arguments: {} });

/** The handshake + discovery traffic a real client sends before its first tool call. */
async function sessionOverhead(base, ip, key = KEY) {
  const statuses = [];
  const send = async (body) => { const r = await post(base, ip, body, key); statuses.push(r.status); await r.text(); return r; };
  const init = await post(base, ip, rpc("initialize", {
    protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "i43-test", version: "1.0.0" },
  }), key);
  statuses.push(init.status);
  const initBody = await init.json();
  await send({ jsonrpc: "2.0", method: "notifications/initialized" });
  await send(rpc("tools/list"));
  await send(rpc("prompts/list"));
  await send(rpc("resources/list"));
  // The standalone GET SSE stream stays open by design — read the status, then hang up.
  const ac = new AbortController();
  const get = await fetch(`${base}/mcp`, { signal: ac.signal, headers: { authorization: `Bearer ${key}`, accept: "text/event-stream", "x-real-ip": ip } });
  statuses.push(get.status);
  ac.abort();
  return { statuses, initBody };
}

/** S-F1: a local stand-in for the telemetry Supabase REST endpoint — records
 *  every mcp_events row the server inserts (rows are captured AWAITED before the
 *  response returns, so they are all here once the response is read). */
async function startTelemetrySink() {
  const rows = [];
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      try { rows.push(JSON.parse(body)); } catch { /* not a row */ }
      res.writeHead(201).end();
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${srv.address().port}`,
    rows,
    count: (outcome, userAgent) => rows.filter((r) => r.outcome === outcome && r.user_agent === userAgent).length,
    stop: () => new Promise((r) => srv.close(r)),
  };
}

/** TTL (seconds) of a redis key; -2 = missing, -1 = no TTL. */
async function redisTtl(redisUrl, key) {
  const client = createClient({ url: redisUrl });
  await client.connect();
  try { return await client.ttl(key); } finally { client.destroy(); }
}

/** S-F1: expire a key's 90 s verification verdict now (what the TTL does in
 *  production) — deletes `tokver:<sha256(key)>`. Returns how many keys were
 *  deleted, so a test can prove the verdict really was cached beforehand. */
async function expireVerdict(redisUrl, key) {
  const client = createClient({ url: redisUrl });
  await client.connect();
  try {
    return await client.del(`tokver:${createHash("sha256").update(key).digest("hex")}`);
  } finally {
    client.destroy();
  }
}

const skipReason = !existsSync(DIST_SERVER) && "dist/server.mjs missing — run npm run build:server";

test("#43 per-IP rate limit counts tool calls, not protocol overhead (e2e, real redis)", { skip: skipReason, timeout: 300000 }, async (t) => {
  const redis = await tryStartRedis();
  if (!redis) return t.skip("NO REDIS BINARY — #43 rate-limit e2e NOT run");
  let server;
  let sink;
  try {
    sink = await startTelemetrySink();
    server = await startServer(redis.url, { TELEMETRY_SUPABASE_URL: sink.url, TELEMETRY_SUPABASE_KEY: "i43-sink" });
    const { base } = server;

    await t.test("(a) a session's initialize/notifications/tools/list/prompts/resources/GET leave the full tool-call budget: LIMIT parallel tool calls all pass", async () => {
      await freshWindow();
      const ip = "198.51.100.1";
      const { statuses } = await sessionOverhead(base, ip);
      assert.ok(statuses.every((s) => s !== 429), `no protocol request may be rate-limited, got ${statuses}`);
      const calls = await Promise.all(Array.from({ length: LIMIT }, () => post(base, ip, toolCall())));
      const codes = calls.map((r) => r.status);
      assert.deepEqual(codes, Array(LIMIT).fill(200), `all ${LIMIT} tool calls after a full handshake must pass, got ${codes}`);
    });

    await t.test("(b) more than LIMIT parallel tool calls from one IP: exactly LIMIT pass, the rest are 429 with a numeric retry_after_seconds", async () => {
      await freshWindow();
      const ip = "198.51.100.2";
      await sessionOverhead(base, ip);
      const calls = await Promise.all(Array.from({ length: LIMIT + 3 }, () => post(base, ip, toolCall())));
      const ok = calls.filter((r) => r.status === 200);
      const limited = calls.filter((r) => r.status === 429);
      assert.equal(ok.length, LIMIT, `exactly ${LIMIT} tool calls may pass, got ${calls.map((r) => r.status)}`);
      assert.equal(limited.length, 3);
      for (const r of limited) {
        const body = await r.json();
        assert.equal(body.error.data.code, "RATE_LIMITED");
        assert.equal(typeof body.error.data.retry_after_seconds, "number");
        assert.ok(body.error.data.retry_after_seconds > 0 && body.error.data.retry_after_seconds <= 60);
        assert.equal(r.headers.get("retry-after"), String(body.error.data.retry_after_seconds));
        assert.match(body.error.message, new RegExp(`${LIMIT} tool calls`));
      }

      // mirror: the exhausted tool budget does not take protocol traffic down with it
      const list = await post(base, ip, rpc("tools/list"));
      assert.equal(list.status, 200, "tools/list must still work after the tool-call budget is spent");
      // ...and a later tool call in the same minute is still refused (budget really is spent)
      const again = await post(base, ip, toolCall());
      assert.equal(again.status, 429);
    });

    await t.test("(b) a JSON-RPC batch is charged per tools/call message, not per HTTP request", async () => {
      await freshWindow();
      const ip = "198.51.100.3";
      const batch = await post(base, ip, Array.from({ length: LIMIT + 1 }, () => toolCall()));
      assert.equal(batch.status, 429, `a batch of ${LIMIT + 1} tool calls must exceed a ${LIMIT}/min budget`);
      // mirror: a batch within budget passes, and spends its full size
      const ip2 = "198.51.100.4";
      const small = await post(base, ip2, [toolCall(), toolCall(), rpc("tools/list")]);
      assert.equal(small.status, 200);
      const rest = await Promise.all(Array.from({ length: LIMIT - 1 }, () => post(base, ip2, toolCall())));
      assert.deepEqual(rest.map((r) => r.status).sort(), [...Array(LIMIT - 2).fill(200), 429].sort(),
        "after a 2-tool-call batch only LIMIT-2 more tool calls may pass");
    });

    await t.test("mirror: protocol requests are bounded too — their own ceiling is LIMIT x PROTOCOL_FACTOR", async () => {
      await freshWindow();
      const ip = "198.51.100.5";
      const ceiling = LIMIT * PROTOCOL_FACTOR;
      const res = [];
      for (let i = 0; i < ceiling + 1; i++) {
        const r = await post(base, ip, rpc("tools/list"));
        res.push(r.status);
        await r.text();
      }
      assert.deepEqual(res.slice(0, ceiling), Array(ceiling).fill(200), `the first ${ceiling} protocol requests pass`);
      assert.equal(res[ceiling], 429, "protocol request ceiling+1 is refused");
      // ...and it was the PROTOCOL ceiling that fired: tool calls from that IP still have their budget
      const call = await post(base, ip, toolCall());
      assert.equal(call.status, 200, "spending the protocol ceiling must not spend the tool-call budget");
    });

    await t.test("invariant: the pre-auth gate still bounds unverified keys at LIMIT per IP; a cached-verified key is not charged there", async () => {
      await freshWindow();
      // Verify KEY's cache entry exists (any request from any IP does it).
      await (await post(base, "198.51.100.6", rpc("tools/list"))).text();
      const ip = "198.51.100.7";
      const statuses = [];
      for (let i = 0; i < LIMIT * 2; i++) {
        const r = await post(base, ip, rpc("tools/list"), `i43FreshUnknownKey${i}${"0".repeat(16)}`);
        statuses.push(r.status);
        await r.text();
      }
      assert.ok(statuses.filter((s) => s !== 429).length <= LIMIT,
        `at most ${LIMIT} unverified keys may get past the pre-auth gate per IP per minute, got ${statuses}`);
      assert.equal(statuses[LIMIT], 429, `unverified request ${LIMIT + 1} must be refused pre-auth`);
      const cached = await post(base, ip, rpc("tools/list"));
      assert.equal(cached.status, 200, "a key with a cached positive verdict is not blocked by the saturated pre-auth counter");
      const call = await post(base, ip, toolCall());
      assert.equal(call.status, 200, "...and its tool-call budget is intact");
    });

    // ── S-F1 (2026-12-07 stress test): the post-auth 429 telemetry cap charged
    // the pre-auth counter, so after > LIMIT rejected requests the next request
    // whose key needed re-verification (90 s verdict cache expired) got a
    // pre-auth 429 "missing, invalid or not-yet-verified API key" — the whole IP
    // was locked out until the minute rolled over.
    const notYetVerified = /missing, invalid or not-yet-verified/;

    await t.test("S-F1: valid key over the tool-call limit, verification cache expires — tools/list (protocol budget left) → 200", async () => {
      await freshWindow();
      const ip = "198.51.100.40";
      const ok = await Promise.all(Array.from({ length: LIMIT }, () => post(base, ip, toolCall())));
      assert.deepEqual(ok.map((r) => r.status), Array(LIMIT).fill(200));
      await Promise.all(ok.map((r) => r.text()));
      const rejected = [];
      for (let i = 0; i < LIMIT + 2; i++) { const r = await post(base, ip, toolCall()); rejected.push(r.status); await r.text(); }
      assert.deepEqual(rejected, Array(LIMIT + 2).fill(429), "more tool-call 429s than the pre-auth ceiling");
      assert.equal(await expireVerdict(redis.url, KEY), 1, "the key's verdict was cached, and is now expired");
      const list = await post(base, ip, rpc("tools/list"));
      const body = await list.json();
      assert.equal(list.status, 200, `tools/list after the verdict expired must pass, got ${list.status}: ${body.error?.message}`);
      assert.equal(await expireVerdict(redis.url, KEY), 1, "...and the key was re-verified (verdict cached again)");
      const call = await post(base, ip, toolCall());
      assert.equal(call.status, 429, "mirror: the tool-call budget is still spent");
      assert.doesNotMatch((await call.json()).error.message, notYetVerified, "...and it is the tool-call limit that says so, not the pre-auth gate");
    });

    await t.test("S-F1: valid key over the protocol limit, verification cache expires — a tools/call with budget left → 200", async () => {
      await freshWindow();
      const ip = "198.51.100.41";
      const ceiling = LIMIT * PROTOCOL_FACTOR;
      const fill = await post(base, ip, Array.from({ length: ceiling }, () => rpc("tools/list")));
      assert.equal(fill.status, 200);
      await fill.text();
      const rejected = [];
      for (let i = 0; i < LIMIT + 2; i++) { const r = await post(base, ip, rpc("tools/list")); rejected.push(r.status); await r.text(); }
      assert.deepEqual(rejected, Array(LIMIT + 2).fill(429), "more protocol 429s than the pre-auth ceiling");
      assert.equal(await expireVerdict(redis.url, KEY), 1, "the key's verdict was cached, and is now expired");
      const call = await post(base, ip, toolCall());
      const body = await call.json();
      assert.equal(call.status, 200, `a tool call with 0/${LIMIT} used must pass after the verdict expired, got ${call.status}: ${body.error?.message}`);
    });

    await t.test("S-F1 mirror: 429 telemetry rows are still capped at LIMIT per IP per minute", async () => {
      await freshWindow();
      await (await post(base, "198.51.100.42", rpc("tools/list"))).text(); // verdict cached, so nothing below touches the pre-auth gate
      const ip = "198.51.100.43";
      const ua = "sf1-telemetry-cap-mirror";
      const statuses = [];
      for (let i = 0; i < LIMIT * 4; i++) { const r = await post(base, ip, toolCall(), KEY, { "user-agent": ua }); statuses.push(r.status); await r.text(); }
      assert.deepEqual(statuses, [...Array(LIMIT).fill(200), ...Array(LIMIT * 3).fill(429)]);
      assert.equal(sink.count("GATEWAY_RATE_LIMITED", ua), LIMIT, `${LIMIT * 3} rejected calls must write exactly ${LIMIT} telemetry rows`);
      // N2 (review round 2): the telemetry cap's minute key carries the 120 s TTL (never a key that lives forever).
      const ttl = await redisTtl(redis.url, `rlt:${ip}:${Math.floor(Date.now() / 60_000)}`);
      assert.ok(ttl > 0 && ttl <= 120, `rlt: minute key must have a TTL in (0, 120], got ${ttl}`);
    });

    await t.test("S-F1 mirror: invalid keys are still capped at LIMIT pre-auth per IP (401 + telemetry), also after the telemetry cap is saturated", async () => {
      await freshWindow();
      await (await post(base, "198.51.100.44", rpc("tools/list"))).text(); // verdict cached
      const ip = "198.51.100.45";
      for (let i = 0; i < LIMIT * 3; i++) { const r = await post(base, ip, toolCall()); await r.text(); } // saturates the telemetry cap
      const ua = "sf1-invalid-key-mirror";
      const statuses = [];
      const messages = [];
      for (let i = 0; i < LIMIT * 2; i++) {
        const r = await post(base, ip, rpc("tools/list"), `i43-REJECT-test-key-not-real-${i}`, { "user-agent": ua });
        statuses.push(r.status);
        messages.push((await r.json()).error?.message ?? "");
      }
      assert.deepEqual(statuses, [...Array(LIMIT).fill(401), ...Array(LIMIT).fill(429)], "exactly LIMIT unverified requests per IP reach validateToken");
      for (const m of messages.slice(LIMIT)) assert.match(m, notYetVerified);
      assert.equal(sink.count("INVALID_TOKEN", ua), LIMIT, "401 telemetry stays bounded by the pre-auth gate");
    });

    await t.test("S-F1 mirror: a key due for re-verification is still charged pre-auth — a saturated pre-auth gate refuses it", async () => {
      await freshWindow();
      const ip = "198.51.100.46";
      for (let i = 0; i < LIMIT; i++) {
        const r = await post(base, ip, rpc("tools/list"), `i43-REJECT-test-key-not-real-x${i}`);
        assert.equal(r.status, 401);
        await r.text();
      }
      await (await post(base, "198.51.100.47", rpc("tools/list"))).text(); // make sure a verdict exists to expire
      assert.equal(await expireVerdict(redis.url, KEY), 1);
      const r = await post(base, ip, rpc("tools/list"));
      assert.equal(r.status, 429, "re-verification is unverified work: the pre-auth gate still bounds it");
      assert.match((await r.json()).error.message, notYetVerified);
    });

    await t.test("F1: a key with a cached REJECTION is still charged pre-auth — at most LIMIT 401s per IP, then 429", async () => {
      await freshWindow();
      // Warm the rejection into the verdict cache from another IP.
      const warm = await post(base, "198.51.100.20", rpc("tools/list"), BAD_KEY);
      assert.equal(warm.status, 401);
      // 0.9.59: the 401 body carries the structured reason (message text is product copy, owned by KEY_REJECTION_TEXT).
      assert.equal((await warm.json()).error.data.reject_reason, "upstream_rejected", "stub must produce an explicit (cached) rejection");
      const ip = "198.51.100.21";
      const statuses = [];
      for (let i = 0; i < LIMIT * 3; i++) {
        const r = await post(base, ip, rpc("tools/list"), BAD_KEY);
        statuses.push(r.status);
        await r.text();
      }
      assert.deepEqual(statuses, [...Array(LIMIT).fill(401), ...Array(LIMIT * 2).fill(429)],
        "a cached valid:false verdict must not grant the pre-auth bypass (each 401 emits telemetry)");
    });

    await t.test("F3: protocol messages are charged per JSON-RPC message — a batch of N notifications/tools/list costs N", async () => {
      await freshWindow();
      const ip = "198.51.100.22";
      const ceiling = LIMIT * PROTOCOL_FACTOR;
      const over = await post(base, ip, Array.from({ length: ceiling + 1 }, () => ({ jsonrpc: "2.0", method: "notifications/initialized" })));
      assert.equal(over.status, 429, `a batch of ${ceiling + 1} notifications must exceed the ${ceiling}/min protocol ceiling`);
      const body = await over.json();
      assert.match(body.error.message, /protocol messages/);
      assert.equal(typeof body.error.data.retry_after_seconds, "number");
      // F4 mirror: the rejected batch was refunded — the full protocol ceiling is still there
      const fit = await post(base, ip, Array.from({ length: ceiling }, () => rpc("tools/list")));
      assert.equal(fit.status, 200, "a batch of exactly the ceiling passes after the rejected one was refunded");
      await fit.text();
      const next = await post(base, ip, rpc("tools/list"));
      assert.equal(next.status, 429, "...and it spent the whole ceiling");
      await next.text();
    });

    await t.test("F4: a rejected tool-call batch is refunded (does not burn the IP's minute); concurrent batches never exceed the budget", async () => {
      await freshWindow();
      const ip = "198.51.100.23";
      const big = await post(base, ip, Array.from({ length: 100 }, () => toolCall()));
      assert.equal(big.status, 429);
      await big.text();
      const singles = await Promise.all(Array.from({ length: LIMIT }, () => post(base, ip, toolCall())));
      assert.deepEqual(singles.map((r) => r.status), Array(LIMIT).fill(200), "the full budget survives a rejected batch");

      await freshWindow();
      const ip2 = "198.51.100.24";
      const sizes = [3, 3, 3, 2];
      const res = await Promise.all(sizes.map((n) => post(base, ip2, Array.from({ length: n }, () => toolCall()))));
      const admitted = res.reduce((sum, r, i) => sum + (r.status === 200 ? sizes[i] : 0), 0);
      assert.ok(admitted >= 3 && admitted <= LIMIT, `admitted tool calls must be within (3..${LIMIT}), got ${admitted} from ${res.map((r) => r.status)}`);
      // Refunds are exact: what is left is precisely LIMIT - admitted.
      let left = 0;
      for (;;) { const r = await post(base, ip2, toolCall()); await r.text(); if (r.status !== 200) break; left++; }
      assert.equal(left, LIMIT - admitted, "rejected concurrent batches left no residue on the counter");
    });

    await t.test("F5: GET (standalone SSE stream) is 405 for an authenticated caller; unauthenticated GET still 401 (OAuth discovery)", async () => {
      await freshWindow();
      const get = await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${KEY}`, accept: "text/event-stream", "x-real-ip": "198.51.100.25" } });
      assert.equal(get.status, 405);
      assert.equal(get.headers.get("allow"), "POST, OPTIONS");
      assert.equal((await get.json()).error.data.code, "METHOD_NOT_ALLOWED");
      const anon = await fetch(`${base}/mcp`, { headers: { accept: "text/event-stream", "x-real-ip": "198.51.100.26" } });
      assert.equal(anon.status, 401);
      await anon.text();
    });

    await t.test("fail-safe: an unparseable POST body is charged as protocol, runs nothing, and leaves the tool budget intact", async () => {
      await freshWindow();
      const ip = "198.51.100.9";
      const statuses = [];
      for (let i = 0; i < LIMIT + 1; i++) {
        const r = await fetch(`${base}/mcp`, {
          method: "POST",
          headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json", accept: "application/json, text/event-stream", "x-real-ip": ip },
          body: "{not json",
        });
        statuses.push(r.status);
        const body = await r.json();
        assert.equal(body.error?.code, -32700, `garbage body must be a JSON-RPC parse error, got ${JSON.stringify(body)}`);
      }
      assert.ok(statuses.every((s) => s !== 429), `garbage bodies are protocol-class (ceiling ${LIMIT * PROTOCOL_FACTOR}), got ${statuses}`);
      const calls = await Promise.all(Array.from({ length: LIMIT }, () => post(base, ip, toolCall())));
      assert.deepEqual(calls.map((r) => r.status), Array(LIMIT).fill(200), "tool budget untouched by unparseable bodies");
    });

    await t.test("(c) initialize instructions state the limit, its scope, what counts, and retry_after_seconds", async () => {
      await freshWindow();
      const { initBody } = await sessionOverhead(base, "198.51.100.8");
      const text = initBody.result?.instructions ?? "";
      assert.match(text, new RegExp(`${LIMIT} tool calls per minute`), "the configured number");
      assert.match(text, /per client IP/, "the scope");
      assert.match(text, /tools\/call/, "what counts");
      assert.match(text, /initialize.*tools\/list|tools\/list.*initialize/s, "what does not count");
      assert.match(text, /retry_after_seconds/, "how to back off");
      assert.match(text, new RegExp(`separate allowance of ${LIMIT * PROTOCOL_FACTOR} per minute`), "the protocol allowance");
      assert.match(text, /re-verified every 90 seconds/, "R2-2: the verdict is re-checked every 90 s (TOKEN_VERIFY_CACHE_TTL_S), not verified once for good");
      assert.match(text, /while key verification is temporarily unavailable, counts toward 5 requests per minute per IP/, "F7: the cold-key / verification-down exception");
      assert.doesNotMatch(text, /first successful request/, "no wording implying verification is permanent");
    });
  } finally {
    try { await server?.stop(); } finally {
      for (const c of liveChildren) killHard(c);
      await sink?.stop();
      await redis.stop();
    }
  }
});

// ─── STATIC: post-auth 429 telemetry stays capped (code review HIGH, 2026-11-28) ──
// A cached-verified key skips the pre-auth counter, so the post-auth 429's
// emitGuardRejection (AES encrypt + Supabase insert) needs its own cap —
// otherwise one valid key over its ceiling emits without bound. S-F1
// (2026-12-07): that cap has its OWN counter; charging the pre-auth one locked
// the IP out of key re-verification.
test("#43 / S-F1 STATIC: the post-auth GATEWAY_RATE_LIMITED emit is capped by its own counter, never the pre-auth one", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(join(ROOT, "api", "mcp.ts"), "utf8");
  const start = src.indexOf("const limitedClass = await rateLimitExceeded(ip, env, {");
  assert.ok(start !== -1, "post-auth limiter call site must exist");
  const end = src.indexOf('return jsonError(429, "RATE_LIMITED",', start);
  const block = src.slice(start, end);
  const emits = [...block.matchAll(/await emitGuardRejection\(/g)];
  assert.equal(emits.length, 1, "exactly one emit in the post-auth 429 block");
  assert.match(block, /if \(!\(await perIpMinuteCapExceeded\("rate_limited_telemetry", ip, env\)\)\) \{\s*await emitGuardRejection\(\{ requestId, token, outcome: "GATEWAY_RATE_LIMITED"/,
    'the emit must sit inside an `if (!(await perIpMinuteCapExceeded("rate_limited_telemetry", ip, env)))` guard');
  assert.doesNotMatch(block, /"pre_auth"/, "the 429 block must not charge the pre-auth counter");
});
