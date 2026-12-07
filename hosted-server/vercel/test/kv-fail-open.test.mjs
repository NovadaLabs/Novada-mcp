/**
 * KV fail-open coverage (claude-directory-exam S1-connector round 2, C1).
 *
 * Independent review of the round-1 golden-baseline regeneration (commit
 * 2ff7ddc) traced a real, reachable defect: decrementQuota/rateLimitExceeded/
 * preAuthRateLimitExceeded (now perIpMinuteCapExceeded) called `kv.incr`/`kv.expire` directly with NO
 * try/catch — the one class of KV call in this file inconsistent with its own
 * documented policy ("a KV hiccup here must never block the auth decision
 * already made", already honored by cacheTokenVerify, validateToken's cached-
 * verdict read, maybeGetFirstRunNoticeHosted). When KV throws (confirmed:
 * this is what actually happened capturing the round-1 baseline against a
 * KV-unreachable local harness), the exception propagated all the way out of
 * the CallTool handler, producing a bare, non-compliant
 * `{"code":-32603,"message":"fetch failed"}` transport error for EVERY
 * billable tool call — exactly what Anthropic's "generic errors... with no
 * detail fail review" rule targets.
 *
 * 2026-10-29 (owner decision): decrementQuota (and the monthly free-call cap
 * it enforced) was removed entirely — see npm-package/CHANGELOG.md. The
 * decrementQuota-specific tests that used to live in this file were deleted
 * (nothing left to extract: the function no longer exists in mcp.ts). The
 * rate-limit coverage below is UNCHANGED and still proves the shared
 * kvFailOpen fix works for the two functions that remain.
 *
 * Fix: one shared `kvFailOpen(evt, fallback, op)` wrapper, used by both
 * remaining call sites. This file extracts and EXECUTES the real kvFailOpen +
 * perIpMinuteCapExceeded + rateLimitExceeded (not reimplementations)
 * against both a THROWING kv mock (proving fail-open: the function returns
 * its documented fallback instead of throwing) and a HEALTHY kv mock (mirror
 * row: proving the fix didn't neuter the real behavior — rate limits still
 * count when KV works).
 *
 * Runs on plain Node (`node --test`) — same "extract-and-execute the real
 * source, don't import mcp.ts" convention as the rest of this test dir
 * (mcp.ts has module-load side effects: Sentry.init, @vercel/kv, env-var
 * stripping).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_TS = join(__dirname, "..", "api", "mcp.ts");
const mcpSrc = readFileSync(MCP_TS, "utf8");

/** Returns the slice from startAnchor UP TO (not including) endAnchor. */
function sliceUpTo(startAnchor, endAnchor, label) {
  const start = mcpSrc.indexOf(startAnchor);
  assert.ok(start !== -1, `anchor not found for ${label}: ${JSON.stringify(startAnchor)}`);
  const end = mcpSrc.indexOf(endAnchor, start + startAnchor.length);
  assert.ok(end !== -1, `end anchor not found for ${label}: ${JSON.stringify(endAnchor)}`);
  return mcpSrc.slice(start, end);
}

function extractKvFailOpen() {
  const SIG = "async function kvFailOpen<T>(evt: string, fallback: T, op: () => Promise<T>): Promise<T> {";
  const code = sliceUpTo(SIG, "\n}\n", "kvFailOpen")
    .replace(SIG, "async function kvFailOpen(evt, fallback, op) {");
  return new Function(`${code}\n}\nreturn kvFailOpen;`)();
}

// extractMonthKey was removed 2026-10-29 — monthKey() no longer exists in
// mcp.ts (it was decrementQuota/refundQuota's own KV-key helper, deleted
// along with the monthly free-call cap).

const CAP_SIG = "async function perIpMinuteCapExceeded(cap: PerIpMinuteCap, ip: string, env: Env): Promise<boolean> {";

/** S-F1: the pre-auth gate and the 429-telemetry cap are rows of one table
 *  (PER_IP_MINUTE_CAPS) served by perIpMinuteCapExceeded — extract both REAL
 *  declarations; the TypeScript compiler strips the types. */
function extractPerIpMinuteCapExceeded(kv, kvFailOpen) {
  const src = [
    sliceUpTo("const PER_IP_MINUTE_CAPS = {", "} as const;", "PER_IP_MINUTE_CAPS") + "} as const;",
    "type PerIpMinuteCap = keyof typeof PER_IP_MINUTE_CAPS;",
    sliceUpTo(CAP_SIG, "\n}\n", "perIpMinuteCapExceeded") + "\n}",
  ].join("\n");
  const js = ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function("kv", "kvFailOpen", `${js}\nreturn perIpMinuteCapExceeded;`)(kv, kvFailOpen);
}
const CAP_ROWS = ["pre_auth", "rate_limited_telemetry"];

function extractRateLimitExceeded(kv, kvFailOpen) {
  // #43: the limiter reads a class table and a refund helper — extract the REAL
  // declarations and let the TypeScript compiler strip the types (no hand
  // regexes over TS syntax).
  const SIG = "async function rateLimitExceeded(ip: string, env: Env, charge: RateLimitCharge): Promise<RateLimitClass | null> {";
  const src = [
    sliceUpTo("const RATE_LIMIT_PROTOCOL_FACTOR = ", ";\n", "RATE_LIMIT_PROTOCOL_FACTOR") + ";",
    sliceUpTo("interface RateLimitCharge {", "\n}\n", "RateLimitCharge") + "\n}",
    sliceUpTo("const RATE_LIMIT_CLASSES = {", "} as const;", "RATE_LIMIT_CLASSES") + "} as const;",
    "type RateLimitClass = keyof typeof RATE_LIMIT_CLASSES;",
    sliceUpTo("const RATE_LIMIT_CLASS_ORDER", ";\n", "RATE_LIMIT_CLASS_ORDER") + ";",
    sliceUpTo("async function refundRateLimitCharge(", "\n}\n", "refundRateLimitCharge") + "\n}",
    sliceUpTo(SIG, "\n}\n", "rateLimitExceeded") + "\n}",
  ].join("\n");
  const js = ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function("kv", "kvFailOpen", `${js}\nreturn rateLimitExceeded;`)(kv, kvFailOpen);
}

const kvFailOpen = extractKvFailOpen();

/** A kv mock every one of whose methods unconditionally throws. */
function makeThrowingKv() {
  const boom = () => { throw new Error("simulated KV outage: fetch failed"); };
  return { incr: boom, incrby: boom, decrby: boom, expire: boom, decr: boom, get: boom, set: boom };
}

/** A healthy in-memory kv mock (same shape as g3-g5-n4's mock). */
function makeHealthyKv() {
  const store = new Map();
  return {
    async incr(key) {
      const next = (store.get(key) ?? 0) + 1;
      store.set(key, next);
      return next;
    },
    async expire() { /* TTL irrelevant within one synchronous test run */ },
    async incrby(key, by) {
      await Promise.resolve(); // yield, so concurrent callers interleave like real KV round-trips
      const next = (store.get(key) ?? 0) + by;
      store.set(key, next);
      return next;
    },
    async decrby(key, by) {
      const next = (store.get(key) ?? 0) - by;
      store.set(key, next);
      return next;
    },
    peek(key) { return store.get(key); },
    keys() { return [...store.keys()]; },
    async decr(key) {
      const next = (store.get(key) ?? 0) - 1;
      store.set(key, next);
      return next;
    },
  };
}

// Silence the expected console.error from kvFailOpen's failure-path logging —
// these tests deliberately trigger it; it is not a test failure signal here.
const realConsoleError = console.error;
async function withSilencedConsoleError(fn) {
  console.error = () => {};
  try { return await fn(); } finally { console.error = realConsoleError; }
}

// ─── perIpMinuteCapExceeded (pre-auth gate + 429 telemetry cap) ─────────────────────────────────────────────────

for (const row of CAP_ROWS) {
  test(`perIpMinuteCapExceeded(${row}): KV THROWING on incr -> fails open (returns false, never throws)`, async () => {
    const fn = extractPerIpMinuteCapExceeded(makeThrowingKv(), kvFailOpen);
    const result = await withSilencedConsoleError(() => fn(row, "203.0.113.1", { RATE_LIMIT_PER_MIN: "60" }));
    assert.equal(result, false, "a KV outage must never falsely rate-limit a legitimate caller");
  });

  test(`MIRROR: perIpMinuteCapExceeded(${row}): KV HEALTHY -> still counts and gates at the real threshold`, async () => {
    const kv = makeHealthyKv();
    const fn = extractPerIpMinuteCapExceeded(kv, kvFailOpen);
    const env = { RATE_LIMIT_PER_MIN: "2" };
    const results = [];
    for (let i = 0; i < 3; i++) results.push(await fn(row, "203.0.113.2", env));
    assert.deepEqual(results, [false, false, true], "fail-open must not weaken real counting when KV is healthy");
    assert.equal(kv.keys().length, 1, "each cap row charges exactly one counter");
  });
}

// ─── rateLimitExceeded ────────────────────────────────────────────────────────

const T = (n) => ({ toolCalls: n, messages: n });       // n tool calls, nothing else
const P = (n) => ({ toolCalls: 0, messages: n });       // n protocol messages
const bucketOf = (kv, prefix) => kv.peek(kv.keys().find((k) => k.startsWith(`${prefix}:`)));

test("rateLimitExceeded: KV THROWING -> fails open (returns null, never throws) for both classes", async () => {
  const fn = extractRateLimitExceeded(makeThrowingKv(), kvFailOpen);
  for (const charge of [T(1), P(1), { toolCalls: 2, messages: 5 }]) {
    const result = await withSilencedConsoleError(() => fn("203.0.113.3", { RATE_LIMIT_PER_MIN: "60" }, charge));
    assert.equal(result, null, "a KV outage must never falsely rate-limit a legitimate caller");
  }
});

test("MIRROR: rateLimitExceeded: KV HEALTHY -> still counts tool calls and gates at the real threshold", async () => {
  const kv = makeHealthyKv();
  const fn = extractRateLimitExceeded(kv, kvFailOpen);
  const env = { RATE_LIMIT_PER_MIN: "2" };
  const results = [];
  for (let i = 0; i < 3; i++) results.push(await fn("203.0.113.4", env, T(1)));
  assert.deepEqual(results, [null, null, "tool_call"]);
});

test("#43 rateLimitExceeded: protocol requests never spend the tool-call budget, and have their own (x4) ceiling", async () => {
  const kv = makeHealthyKv();
  const fn = extractRateLimitExceeded(kv, kvFailOpen);
  const env = { RATE_LIMIT_PER_MIN: "2" };
  const proto = [];
  for (let i = 0; i < 9; i++) proto.push(await fn("203.0.113.5", env, P(1)));
  assert.deepEqual(proto, [...Array(8).fill(null), "protocol"], "protocol ceiling = 2 x 4 = 8");
  assert.equal(await fn("203.0.113.5", env, T(1)), null, "tool-call budget untouched by 9 protocol requests");
  assert.equal(await fn("203.0.113.5", env, T(1)), null);
  assert.equal(await fn("203.0.113.5", env, T(1)), "tool_call", "the tool-call budget still ends at 2");
});

test("#43 rateLimitExceeded: a tool-call batch is charged per call, in ONE atomic increment, refunded when rejected", async () => {
  const kv = makeHealthyKv();
  const fn = extractRateLimitExceeded(kv, kvFailOpen);
  const env = { RATE_LIMIT_PER_MIN: "3" };
  assert.equal(await fn("203.0.113.6", env, T(4)), "tool_call", "a batch of 4 exceeds a budget of 3");
  assert.equal(bucketOf(kv, "rl"), 0, "F4: the rejected batch was refunded");
  assert.equal(await fn("203.0.113.6", env, T(2)), null);
  assert.equal(await fn("203.0.113.6", env, T(2)), "tool_call", "2 + 2 > 3");
  assert.equal(await fn("203.0.113.6", env, T(1)), null, "the rejected 2 did not burn the last unit");
  assert.equal(bucketOf(kv, "rl"), 3);
});

test("#43 F3 rateLimitExceeded: protocol messages are charged per message (batch of N = N), capped at ceiling+1", async () => {
  const kv = makeHealthyKv();
  const fn = extractRateLimitExceeded(kv, kvFailOpen);
  const env = { RATE_LIMIT_PER_MIN: "2" }; // protocol ceiling 8
  assert.equal(await fn("203.0.113.7", env, P(9)), "protocol", "a batch of 9 notifications exceeds 8");
  assert.equal(bucketOf(kv, "rlp"), 0, "refunded");
  assert.equal(await fn("203.0.113.7", env, P(8)), null, "exactly the ceiling passes");
  assert.equal(await fn("203.0.113.7", env, P(1)), "protocol");
  const kv2 = makeHealthyKv();
  const fn2 = extractRateLimitExceeded(kv2, kvFailOpen);
  let maxSeen = 0;
  const realIncrby = kv2.incrby;
  kv2.incrby = async (k, by) => { maxSeen = Math.max(maxSeen, by); return realIncrby(k, by); };
  await fn2("203.0.113.8", env, P(100000));
  assert.equal(maxSeen, 9, "a huge batch is charged at most ceiling+1 in one increment");
});

test("#43 F3 rateLimitExceeded: a mixed batch charges tool calls AND its other messages; any rejection refunds both", async () => {
  const kv = makeHealthyKv();
  const fn = extractRateLimitExceeded(kv, kvFailOpen);
  const env = { RATE_LIMIT_PER_MIN: "2" }; // tool 2, protocol 8
  assert.equal(await fn("203.0.113.9", env, { toolCalls: 1, messages: 10 }), "protocol", "1 tool call + 9 protocol messages: protocol over");
  assert.equal(bucketOf(kv, "rl"), 0, "the tool-call charge was refunded too");
  assert.equal(bucketOf(kv, "rlp"), 0);
  assert.equal(await fn("203.0.113.9", env, { toolCalls: 1, messages: 3 }), null);
  assert.equal(bucketOf(kv, "rl"), 1);
  assert.equal(bucketOf(kv, "rlp"), 2);
});

/** A KV mock whose every op takes a random 0-3 ms, so concurrent charges and
 *  refunds genuinely interleave (refund-then-admit orders included). Each op is
 *  still atomic, like a real Redis command. */
function makeJitteryKv() {
  const store = new Map();
  const jitter = () => new Promise((r) => setTimeout(r, Math.floor(Math.random() * 4)));
  return {
    async incrby(key, by) { await jitter(); const n = (store.get(key) ?? 0) + by; store.set(key, n); await jitter(); return n; },
    async decrby(key, by) { await jitter(); const n = (store.get(key) ?? 0) - by; store.set(key, n); await jitter(); return n; },
    async expire() { await jitter(); },
    peek(key) { return store.get(key); },
    keys() { return [...store.keys()]; },
  };
}

test("#43 F4 rateLimitExceeded: concurrent batches (jittered, 200 rounds) never admit more than the budget and leave no residue", async () => {
  const env = { RATE_LIMIT_PER_MIN: "5" };
  const sizes = [3, 3, 3, 2, 1, 1, 4, 2];
  let sawRefundThenAdmit = false;
  for (let round = 0; round < 200; round++) {
    const kv = makeJitteryKv();
    const fn = extractRateLimitExceeded(kv, kvFailOpen);
    const res = await Promise.all(sizes.map((n) => fn("203.0.113.10", env, T(n))));
    const admitted = res.reduce((sum, r, i) => sum + (r === null ? sizes[i] : 0), 0);
    assert.ok(admitted <= 5, `round ${round}: admitted ${admitted} > budget (${res})`);
    assert.equal(bucketOf(kv, "rl"), admitted, `round ${round}: counter must equal admitted (every rejected charge refunded)`);
    if (admitted > 3) sawRefundThenAdmit = true; // a later request fit only because an earlier rejection was refunded first
  }
  assert.ok(sawRefundThenAdmit, "the jitter must actually exercise refund-then-admit orderings at least once in 200 rounds");
});

test("#43 R2-1 rateLimitExceeded: a minute counter first created by a BATCH still gets its 120 s expiry (both buckets)", async () => {
  const kv = makeHealthyKv();
  const expired = [];
  kv.expire = async (key, seconds) => { expired.push([key.split(":")[0], seconds]); };
  const fn = extractRateLimitExceeded(kv, kvFailOpen);
  const env = { RATE_LIMIT_PER_MIN: "10" };
  assert.equal(await fn("203.0.113.13", env, { toolCalls: 3, messages: 7 }), null, "3 tool calls + 4 protocol messages, all within budget");
  assert.deepEqual(expired.sort(), [["rl", 120], ["rlp", 120]], "each counter created by a multi-unit charge gets its TTL");
  await fn("203.0.113.13", env, { toolCalls: 2, messages: 2 });
  assert.equal(expired.length, 2, "a later charge to an existing counter does not re-set the TTL");
});

test("#43 rateLimitExceeded: a failing EXPIRE does not un-record the charge (still checked against the ceiling, still refunded)", async () => {
  const kv = makeHealthyKv();
  kv.expire = async () => { throw new Error("simulated EXPIRE timeout"); };
  const fn = extractRateLimitExceeded(kv, kvFailOpen);
  const env = { RATE_LIMIT_PER_MIN: "2" };
  assert.equal(await fn("203.0.113.12", env, T(3)), "tool_call", "over the ceiling even though EXPIRE failed on the creating charge");
  assert.equal(bucketOf(kv, "rl"), 0, "and the charge was refunded");
  assert.equal(await fn("203.0.113.12", env, T(2)), null);
  assert.equal(await fn("203.0.113.12", env, T(1)), "tool_call");
});

test("#43 rateLimitExceeded: a failing REFUND never turns a rejection into an admission", async () => {
  const kv = makeHealthyKv();
  kv.decrby = async () => { throw new Error("simulated KV outage on refund"); };
  const fn = extractRateLimitExceeded(kv, kvFailOpen);
  const env = { RATE_LIMIT_PER_MIN: "1" };
  assert.equal(await fn("203.0.113.11", env, T(1)), null);
  const second = await withSilencedConsoleError(() => fn("203.0.113.11", env, T(1)));
  assert.equal(second, "tool_call", "rejected even though the refund failed");
});

// decrementQuota's C1 fix-verification tests (KV-throwing fail-open + healthy
// mirror) were removed 2026-10-29: decrementQuota itself was deleted along
// with the monthly free-call cap it enforced — there is no longer a function
// here to extract or test. See npm-package/CHANGELOG.md.

// ─── STATIC: every remaining call site actually routes through the shared helper ──

for (const row of CAP_ROWS) {
  test(`perIpMinuteCapExceeded(${row}): the charge that creates the minute key sets a 120 s TTL, later charges do not`, async () => {
    const kv = makeHealthyKv();
    const expires = [];
    kv.expire = async (key, ttl) => { expires.push([key, ttl]); };
    const fn = extractPerIpMinuteCapExceeded(kv, kvFailOpen);
    for (let i = 0; i < 3; i++) await fn(row, "203.0.113.3", { RATE_LIMIT_PER_MIN: "60" });
    assert.equal(expires.length, 1, `exactly one EXPIRE per minute key, got ${JSON.stringify(expires)}`);
    assert.equal(expires[0][1], 120);
    assert.equal(expires[0][0], kv.keys()[0], "the TTL is set on the key that was charged");
  });

  test(`perIpMinuteCapExceeded(${row}): a failing EXPIRE keeps the charge and is not reported as a KV failure (N2)`, async () => {
    const kv = makeHealthyKv();
    kv.expire = async () => { throw new Error("simulated EXPIRE failure"); };
    const fn = extractPerIpMinuteCapExceeded(kv, kvFailOpen);
    const logged = [];
    const realErr = console.error;
    console.error = (line) => { logged.push(String(line)); };
    let results;
    try {
      results = [];
      for (let i = 0; i < 3; i++) results.push(await fn(row, "203.0.113.4", { RATE_LIMIT_PER_MIN: "2" }));
    } finally { console.error = realErr; }
    assert.deepEqual(results, [false, false, true], "counting and gating are unaffected by a failed EXPIRE");
    assert.equal(logged.filter((l) => l.includes("kv_failed")).length, 0, `EXPIRE failure must not go through the KV fail-open path, logged: ${logged}`);
  });
}

test("STATIC: perIpMinuteCapExceeded/rateLimitExceeded each call kvFailOpen(", () => {
  for (const sig of [
    CAP_SIG,
    "async function rateLimitExceeded(ip: string, env: Env, charge: RateLimitCharge): Promise<RateLimitClass | null> {",
  ]) {
    const body = sliceUpTo(sig, "\n}\n", sig);
    assert.match(body, /kvFailOpen\(/, `${sig} must route its KV call(s) through kvFailOpen(...)`);
  }
});

test("STATIC: no bare (unwrapped) kv.incr call remains in either of the two fixed functions", () => {
  for (const sig of [
    CAP_SIG,
    "async function rateLimitExceeded(ip: string, env: Env, charge: RateLimitCharge): Promise<RateLimitClass | null> {",
  ]) {
    const body = sliceUpTo(sig, "\n}\n", sig);
    // The real kv.incr call must be INSIDE the kvFailOpen(...) callback, i.e.
    // textually after the kvFailOpen( call opens — a crude but effective proxy:
    // every kv.incr occurrence must appear after the first "kvFailOpen(" in the body.
    const failOpenIdx = body.indexOf("kvFailOpen(");
    const incrIdx = body.search(/kv\.incr(by)?\(/);
    assert.ok(failOpenIdx !== -1 && incrIdx > failOpenIdx, `${sig}: kv.incr must appear inside the kvFailOpen(...) callback`);
  }
});
