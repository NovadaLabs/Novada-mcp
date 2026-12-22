/**
 * Lane A (0.9.59) offline fence — proves support/net-guard.mjs refuses real hosts.
 *
 * The lane-A e2e tests preload net-guard (via support/stub-account-api.mjs) into the
 * spawned server, and the whole suite can be run with
 *   NODE_OPTIONS="--import <abs>/test/support/net-guard.mjs" npm test
 * so no test can reach https://mcp.novada.com or the Novada account API. This file is
 * the "tries and is refused" check: it attempts both hosts through the two client
 * stacks the server uses (global fetch/undici and node:https) and asserts each attempt
 * fails with the NET_GUARD error before any DNS lookup or connect — and that loopback
 * still works, so the fence cannot pass by breaking networking altogether.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { after } from "node:test";

const logPath = join(mkdtempSync(join(tmpdir(), "net-guard-")), "refused.jsonl");
process.env.NET_GUARD_LOG = logPath;
await import("./support/net-guard.mjs");

after(() => rmSync(dirname(logPath), { recursive: true, force: true }));

const refusedHosts = () => (existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).host) : []);

test("net-guard: global fetch to https://mcp.novada.com/mcp is refused before connect", async () => {
  await assert.rejects(
    fetch("https://mcp.novada.com/mcp", { method: "POST", body: "{}" }),
    (err) => /NET_GUARD/.test(String(err?.cause?.message ?? err?.message)),
  );
  assert.ok(refusedHosts().includes("mcp.novada.com"), `refusal not logged: ${JSON.stringify(refusedHosts())}`);
});

/** node:https request that can never hang the suite (3 s cap). */
function httpsAttempt(options) {
  return new Promise((resolve) => {
    const req = https.request({ ...options, timeout: 3000 }, (res) => { res.resume(); resolve({ response: res.statusCode }); });
    req.on("error", (e) => resolve({ error: e }));
    req.on("timeout", () => req.destroy(new Error("TIMEOUT (the guard did not refuse)")));
    req.end();
  });
}

test("net-guard: node:https to the Novada account API (api-m.novada.com) is refused before connect", async () => {
  const r = await httpsAttempt({ host: "api-m.novada.com", port: 443, path: "/v1/wallet/balance", method: "POST" });
  assert.ok(r.error, `the request must fail, got ${JSON.stringify(r)}`);
  assert.match(r.error.message, /^NET_GUARD: outbound connection to api-m\.novada\.com:443 refused/);
  assert.ok(refusedHosts().includes("api-m.novada.com"));
});

test("net-guard: node:https (TLS socket, path:null) to a non-Novada address is refused too — TEST-NET-3, never routed", async () => {
  const r = await httpsAttempt({ host: "203.0.113.1", port: 443, path: "/x", method: "POST" });
  assert.ok(r.error);
  assert.match(r.error.message, /^NET_GUARD: outbound connection to 203\.0\.113\.1:443 refused/);
});

test("net-guard second layer: DNS for *.novada.com fails on its own (callback and promise APIs)", async () => {
  const dns = (await import("node:dns")).default; // the object node:net reads dns.lookup from
  const { lookup: namedLookup } = await import("node:dns"); // ESM named binding (synced by the guard)
  const viaNamed = await new Promise((resolve) => namedLookup("mcp.novada.com", (e, a) => resolve(e ?? a)));
  assert.equal(viaNamed.code, "ENOTFOUND");
  const viaCb = await new Promise((resolve) => dns.lookup("api-m.novada.com", { all: true }, (e, a) => resolve(e ?? a)));
  assert.equal(viaCb.code, "ENOTFOUND");
  assert.match(viaCb.message, /^NET_GUARD: DNS lookup for api-m\.novada\.com refused/);
  await assert.rejects(dns.promises.lookup("mcp.novada.com"), /NET_GUARD: DNS lookup for mcp\.novada\.com refused/);
});

test("net-guard: loopback is still reachable (the fence does not pass by breaking networking)", async () => {
  const srv = http.createServer((_req, res) => res.end("ok"));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/`);
    assert.equal(await res.text(), "ok");
  } finally {
    srv.close();
  }
});
