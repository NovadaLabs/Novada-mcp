/**
 * End-to-end: balance notices per surface, through the BUILT server (dist/server.mjs) over HTTP.
 *
 * fixtures/balance-surfaces.base.json was captured from the build BEFORE the notices existed
 * (WRITE_BALANCE_BASE=1), with a frozen clock and a stubbed account API. It holds, per surface,
 * tool call and account state: the result content and the upstream requests that were made.
 *   - openai and claude: results equal the base byte for byte, except the two Capture-zero
 *     corrections below, each pinned with its old and new text.
 *   - default: the notices appear; the upstream requests are the base's, in the same order.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DIST_SERVER, FAKE_API_KEY, CHATGPT_REDIRECT, startHostedServer, oauthToken, rpc } from "./support/surface-harness.mjs";
import { SCENARIOS } from "./support/balance-scenarios.mjs";
import { SURFACE_POLICIES } from "../api/_surface.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE_FILE = join(HERE, "fixtures", "balance-surfaces.base.json");
const WRITE = process.env.WRITE_BALANCE_BASE === "1";
const skip = !existsSync(DIST_SERVER) && "dist/server.mjs missing — run npm run build:server";

const acct = (section, format) => ["novada_account", { section, format }];
const ACCOUNT_CALLS = ["summary", "plans", "balance"].flatMap((s) => [acct(s, "card"), acct(s, "json")]);
const CALLS = {
  default: [...ACCOUNT_CALLS, ["novada_setup", {}], ["novada_proxy", { type: "residential", verify: false }]],
  openai: [...ACCOUNT_CALLS, ["novada_proxy_account_list", {}]],
  claude: [acct("balance", "card"), acct("balance", "json")],
};
const PATHS = { default: "/mcp", openai: "/mcp", claude: "/claude/mcp" };

const dir = mkdtempSync(join(tmpdir(), "balance-e2e-"));
const SCENARIO_FILE = join(dir, "scenario");
const LOG_FILE = join(dir, "upstream.log");
let srv;
let bearers;
const base = existsSync(BASE_FILE) ? JSON.parse(readFileSync(BASE_FILE, "utf8")) : {};
const captured = {};
const caseId = (surface, scenario, [tool, args]) => [surface, scenario, tool, ...Object.values(args).filter((v) => typeof v === "string")].join(" ");

async function call(surface, scenario, [tool, args]) {
  writeFileSync(SCENARIO_FILE, scenario);
  writeFileSync(LOG_FILE, "");
  const r = await rpc(srv.base, PATHS[surface], bearers[surface], "tools/call", { name: tool, arguments: args });
  assert.equal(r.status, 200, r.text);
  const { result } = r.json;
  // The parallel fan-out starts in a fixed order, so the log order is comparable.
  return { result, requests: readFileSync(LOG_FILE, "utf8").trim().split("\n").filter(Boolean) };
}
const textOf = (r) => r.result.content[0].text;

before(async () => {
  if (skip) return;
  writeFileSync(SCENARIO_FILE, "healthy");
  srv = await startHostedServer({
    NODE_OPTIONS: `--import=${pathToFileURL(join(HERE, "support", "stub-balance-upstream.mjs")).href}`,
    BALANCE_SCENARIO_FILE: SCENARIO_FILE,
    UPSTREAM_LOG: LOG_FILE,
    RATE_LIMIT_PER_MIN: "100000",
    NOVADA_DISABLE_FIRST_RUN_NOTICE: "1", // another feature's text
    NOVADA_PROXY_ENDPOINT: "proxy.example.com:7777",
  });
  bearers = { default: FAKE_API_KEY, claude: FAKE_API_KEY, openai: await oauthToken(srv.base, CHATGPT_REDIRECT) };
  // The server looks proxy credentials up once and caches them: do that here, so the upstream
  // requests of the cases below do not depend on their order.
  await call("default", "healthy", acct("summary", "card"));
});
after(() => srv?.stop());

if (WRITE) {
  test("capture the base", { skip }, async () => {
    for (const [surface, calls] of Object.entries(CALLS)) {
      for (const scenario of Object.keys(SCENARIOS)) {
        for (const c of calls) {
          const r = await call(surface, scenario, c);
          // default results change on purpose; only their upstream requests are pinned
          captured[caseId(surface, scenario, c)] = surface === "default" ? { requests: r.requests } : r;
        }
      }
    }
    writeFileSync(BASE_FILE, JSON.stringify(captured, null, 1) + "\n");
  });
} else {
  /** [case id, old text, new text] — the only results on openai/claude that differ from the base. */
  const UNCHECKED = "0.00 credits — UNVERIFIED (the balance read 0 and that could not be confirmed; verify at dashboard.novada.com)";
  const UNCHECKED_NOTE = " NOTE: the Capture balance endpoint read 0, but the checks that would confirm it could not run — do NOT report Capture as exhausted or push a top-up; tell the user to verify the real balance at https://dashboard.novada.com.";
  const SNAPSHOT_HINT = "Account snapshot — Wallet and Capture are SEPARATE ledgers (see headline for both); plans are per-product MB quotas funded by wallet purchases; recent capture activity is included.";
  const CAPTURE_ZERO_HINT = "Capture balance is 0.00 — novada_search, novada_scrape (+ every platform scraper), novada_verify, novada_ai_monitor, and the JS-render/Browser escalation inside novada_extract/crawl/research/site_copy/monitor will fail with insufficient funds even though Wallet has 120.50. Wallet and Capture are DIFFERENT ledgers — top up Capture specifically at https://dashboard.novada.com; Wallet funds do not cover it.";
  const EXCEPTIONS = {
    // (b) a confirmed Capture 0 (a bare number) now triggers the existing warning
    "openai capture_zero_confirmed novada_account summary json": [[SNAPSHOT_HINT, CAPTURE_ZERO_HINT]],
  };
  // (a) a Capture 0 that could not be checked is unverified, not exhausted
  for (const s of ["capture_zero_reread_failed", "capture_zero_activity_failed", "capture_zero_both_failed"]) {
    const row = [["| Capture | ⚠️ exhausted | 0.00 credits | — |", "| Capture | ❓ unverified (possible transient balance read) | 0.00 credits (unverified) | — |"]];
    EXCEPTIONS[`openai ${s} novada_account summary card`] = row;
    EXCEPTIONS[`openai ${s} novada_account plans card`] = row;
    EXCEPTIONS[`openai ${s} novada_account summary json`] = [[
      `"status": "exhausted",\n        "balance_human": "0.00 credits",\n        "expires_at": null\n`,
      `"status": "unverified",\n        "balance_human": "0.00 credits (unverified — possible transient balance read; verify at dashboard.novada.com)",\n        "expires_at": null,\n        "balance_unverified": true\n`,
    ]];
    EXCEPTIONS[`openai ${s} novada_account plans json`] = [
      [`"exhausted": true,\n      "balance_human": "0.00 credits"`, `"balance_unverified": true,\n      "balance_unverified_reason": "check_failed",\n      "balance_human": "${UNCHECKED}"`],
      [`use novada_account(section=\\"balance\\")."`, `use novada_account(section=\\"balance\\").${UNCHECKED_NOTE}"`],
    ];
  }

  for (const surface of ["openai", "claude"]) {
    test(`${surface}: every result equals the base, except the pinned Capture-zero corrections`, { skip }, async (t) => {
      for (const scenario of Object.keys(SCENARIOS)) {
        for (const c of CALLS[surface]) {
          const id = caseId(surface, scenario, c);
          await t.test(id, async () => {
            const now = await call(surface, scenario, c);
            const want = structuredClone(base[id]);
            assert.ok(want, `no base capture for ${id}`);
            for (const [oldText, newText] of EXCEPTIONS[id] ?? []) {
              assert.equal(want.result.content[0].text.split(oldText).length - 1, 1, `the base has the old text once: ${oldText}`);
              want.result.content[0].text = want.result.content[0].text.replace(oldText, () => newText);
            }
            assert.deepEqual(now, want);
            assert.doesNotMatch(textOf(now), /### Notices|"notices"/);
          });
        }
      }
    });
  }
  test("the policy allows notices on the default surface only", () => {
    assert.deepEqual(Object.fromEntries(Object.entries(SURFACE_POLICIES).map(([k, p]) => [k, p.balanceNotices])), { default: true, openai: false, claude: false });
  });
  test("the pinned exceptions name real cases", { skip }, () => {
    for (const id of Object.keys(EXCEPTIONS)) assert.ok(base[id], id);
    assert.ok(!Object.keys(EXCEPTIONS).some((id) => id.startsWith("claude")), "claude has none");
  });

  test("default: no tool makes a new, missing or reordered upstream request", { skip }, async () => {
    for (const scenario of Object.keys(SCENARIOS)) {
      for (const c of CALLS.default) {
        const id = caseId("default", scenario, c);
        assert.deepEqual((await call("default", scenario, c)).requests, base[id].requests, id);
      }
    }
  });

  test("default: a Capture zero that did not go through the zero check yields no notice", { skip }, async () => {
    for (const scenario of ["capture_zero_object", "capture_negative"]) {
      for (const c of [...ACCOUNT_CALLS, ["novada_setup", {}]]) {
        assert.doesNotMatch(textOf(await call("default", scenario, c)), /Scraping credits/, caseId("default", scenario, c));
      }
    }
    assert.match(textOf(await call("default", "capture_zero_confirmed", acct("plans", "card"))), /Scraping credits are used up/);
  });

  test("default: novada_account, novada_setup and novada_proxy carry the notices; JSON stays JSON", { skip }, async () => {
    const LOW = "Residential proxy traffic is running low: 1.5 GB left. Tell the user they can add more at https://dashboard.novada.com.";
    for (const c of [acct("summary", "card"), acct("plans", "card"), ["novada_setup", {}], ["novada_proxy", { type: "residential", verify: false }]]) {
      const text = textOf(await call("default", "low", c));
      assert.equal(text.split(LOW).length - 1, 1, `${c}: ${text}`);
    }
    const json = JSON.parse(textOf(await call("default", "low", acct("summary", "json"))));
    assert.deepEqual(json.notices.map((n) => `${n.product}:${n.kind}`), ["wallet:low", "residential:low", "isp:expiring", "datacenter:low_and_expiring", "capture:low", "static:expiring"]);
    assert.deepEqual(JSON.parse(textOf(await call("default", "healthy", acct("summary", "json")))).notices, []);
    assert.doesNotMatch(textOf(await call("default", "healthy", acct("summary", "card"))), /Notices/);
  });
}
