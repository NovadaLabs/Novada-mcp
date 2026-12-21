// monitoring/docs-drift/fetch-guard.test.mjs — the network allow-list refuses before any request leaves.
import { test } from "node:test";
import assert from "node:assert/strict";

import { assertAllowed, createGuardedFetch, NetworkPolicyError, NETWORK_ALLOWLIST } from "./fetch-guard.mjs";

function spyFetch(responses = []) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return responses.shift() ?? new Response("# ok", { status: 200, headers: { "content-type": "text/markdown" } });
  };
  return { calls, fetchImpl };
}

test("allow-list: only developer.novada.com (GET/HEAD) and mcp.novada.com", () => {
  assert.deepEqual(NETWORK_ALLOWLIST.map((r) => r.host), ["developer.novada.com", "mcp.novada.com"]);
});

test("refused before the request: other host, http, userinfo, method, credential header, credential query", async () => {
  const cases = [
    ["https://example.com/", {}],
    ["http://developer.novada.com/novada/ai/llms.txt", {}],
    ["https://user:pass@developer.novada.com/", {}],
    ["https://developer.novada.com/novada/ai/llms.txt", { method: "POST" }],
    ["https://developer.novada.com/novada/ai/llms.txt", { headers: { Authorization: "Bearer x" } }],
    ["https://developer.novada.com/novada/ai/llms.txt", { headers: new Headers({ "x-api-key": "x" }) }],
    ["https://mcp.novada.com/mcp?apikey=x", { method: "POST" }],
    ["https://mcp.novada.com/mcp?pathKey=x", { method: "POST" }],
  ];
  const spy = spyFetch();
  const guarded = createGuardedFetch({ fetchImpl: spy.fetchImpl });
  for (const [url, init] of cases) {
    await assert.rejects(guarded(url, init), NetworkPolicyError, url);
  }
  assert.equal(spy.calls.length, 0, "nothing reached the transport");
});

test("allowed: a plain GET of a docs page and an unauthenticated POST to the endpoint", async () => {
  const spy = spyFetch();
  const guarded = createGuardedFetch({ fetchImpl: spy.fetchImpl });
  await guarded("https://developer.novada.com/novada/ai/integrations/cursor.md");
  await guarded("https://mcp.novada.com/mcp", { method: "POST", headers: { "content-type": "application/json" } });
  assert.equal(spy.calls.length, 2);
  assert.equal(spy.calls[0].init.redirect, "manual", "redirects are followed by the guard, hop by hop");
  assert.doesNotThrow(() => assertAllowed("https://developer.novada.com/novada/ai/llms.txt"));
});

test("redirects: same allowed host is followed; off-list host is refused", async () => {
  const ok = spyFetch([new Response("", { status: 301, headers: { location: "/novada/ai/llms.txt" } })]);
  const res = await createGuardedFetch({ fetchImpl: ok.fetchImpl })("https://developer.novada.com/ai/llms.txt");
  assert.equal(res.status, 200);
  assert.deepEqual(ok.calls.map((c) => c.url), ["https://developer.novada.com/ai/llms.txt", "https://developer.novada.com/novada/ai/llms.txt"]);

  const bad = spyFetch([new Response("", { status: 302, headers: { location: "https://files.example.net/x.md" } })]);
  await assert.rejects(createGuardedFetch({ fetchImpl: bad.fetchImpl })("https://developer.novada.com/x.md"), NetworkPolicyError);
  assert.equal(bad.calls.length, 1);
});
