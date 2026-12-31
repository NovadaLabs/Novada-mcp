/**
 * End-to-end: balance notices per surface, through the BUILT server (dist/server.mjs) over HTTP.
 *
 * fixtures/balance-surfaces.base.json was captured from the build BEFORE the notices existed
 * (WRITE_BALANCE_BASE=1), with a frozen clock and a stubbed account API. It holds, per surface,
 * tool call and account state: the result content and the upstream requests that were made.
 *   - openai: results equal the base byte for byte, except the two Capture-zero corrections, the
 *     traffic amounts and the results with no credits left below, each pinned with its old and new text.
 *   - claude: results equal the base byte for byte.
 *   - default: the notices appear; the account tools' upstream requests are the base's, in the same
 *     order. A tool that spends scraping credits makes one extra Capture read per key per hour.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DIST_SERVER, FAKE_API_KEY, kvCommand, CHATGPT_REDIRECT, startHostedServer, oauthToken, rpc } from "./support/surface-harness.mjs";
import { createHash } from "node:crypto";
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
/** Calls whose answer does not depend on the account state: run in the "healthy" state only. */
const ONCE = {
  openai: [acct("traffic", "card"), acct("traffic", "json"), ["novada_proxy_account_list", { product: "1" }],
    ["novada_ai_monitor", { brand: "no-balance" }], ["novada_ai_monitor", { brand: "search-down" }],
    ["novada_research", { question: "no-balance example" }], ["novada_research", { question: "search-down example" }], ["novada_search", { query: "no-balance example" }],
    ["novada_extract", { url: "https://blocked.example.com/no-balance", render: "render" }], ["novada_crawl", { url: "https://blocked.example.com/no-balance", render: "render" }]],
};
const casesOf = (surface, scenario) => [...CALLS[surface], ...(scenario === "healthy" ? ONCE[surface] ?? [] : [])];
const PATHS = { default: "/mcp", openai: "/mcp", claude: "/claude/mcp" };

const dir = mkdtempSync(join(tmpdir(), "balance-e2e-"));
const SCENARIO_FILE = join(dir, "scenario");
const LOG_FILE = join(dir, "upstream.log");
const ENV = {
  NODE_OPTIONS: `--import=${pathToFileURL(join(HERE, "support", "stub-balance-upstream.mjs")).href}`,
  BALANCE_SCENARIO_FILE: SCENARIO_FILE,
  UPSTREAM_LOG: LOG_FILE,
  RATE_LIMIT_PER_MIN: "100000",
  NOVADA_DISABLE_FIRST_RUN_NOTICE: "1", // another feature's text
  NOVADA_PROXY_ENDPOINT: "proxy.example.com:7777",
};
const LINK = "https://dashboard.novada.com?utm_source=mcp&utm_medium=alert";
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
  srv = await startHostedServer(ENV);
  bearers = { default: FAKE_API_KEY, claude: FAKE_API_KEY, openai: await oauthToken(srv.base, CHATGPT_REDIRECT) };
  // The server looks proxy credentials up once and caches them: do that here, so the upstream
  // requests of the cases below do not depend on their order.
  await call("default", "healthy", acct("summary", "card"));
});
after(() => srv?.stop());

if (WRITE) {
  test("capture the base", { skip }, async () => {
    for (const surface of Object.keys(CALLS)) {
      for (const scenario of Object.keys(SCENARIOS)) {
        for (const c of casesOf(surface, scenario)) {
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
  const noCredits = (message) => [
    `Error [INSUFFICIENT_BALANCE]: ${message}`,
    "failure_class: permanent",
    "retry_recommended: false",
    `agent_instruction: "Your Novada balance for this product's ledger is insufficient — the upstream refused the request. Do NOT retry: this is a billing state, not a transient failure; retrying cannot succeed until the balance is topped up.`,
    "",
    "Action:",
    "  1. Top up at https://dashboard.novada.com — note that Wallet and Capture are SEPARATE ledgers: novada_search / novada_scrape / render escalation bill the Capture ledger, so a funded Wallet alone does not unblock them.",
    '  2. Verify per-product balances with novada_account(section="plans").',
    '  3. Retry the original call only after the matching ledger shows a positive balance."',
    'detail: "code 11004"',
  ].join("\n");
  const NO_CREDITS = noCredits("Scraper search submit error (code 11004): Insufficient balance");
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

  /**
   * Results replaced as a whole: with no scraping credits left, these tools gave a general failure
   * (novada_ai_monitor in a normal result). They now fail with the error the other credit-spending
   * tools give. novada_search is in the same cases and has no row: it already did.
   */
  const REPLACED = {
    "openai healthy novada_ai_monitor no-balance": { wasError: false, was: "**All 3 searches failed or timed out.** This is a service issue", now: NO_CREDITS },
    "openai healthy novada_research no-balance example": { wasError: true, was: "likely a temporary upstream issue", now: NO_CREDITS },
    "openai healthy novada_extract https://blocked.example.com/no-balance render": { wasError: true, was: "## Extract Failed", now: noCredits("Web Unblocker error (code 11004): Insufficient balance") },
    "openai healthy novada_crawl https://blocked.example.com/no-balance render": { wasError: true, was: "no pages could be fetched", now: noCredits("Web Unblocker error (code 11004): Insufficient balance") },
  };

  /**
   * Traffic amounts, base → now: the base divided by 1024, the outputs divide by 1000. Every amount in
   * an openai result of these scenarios is a row; one that is not fails the comparison.
   */
  const DECIMAL = {
    "40.0 GB": "42.9 GB", "20.0 GB": "21.5 GB", "12.0 GB": "12.9 GB", "9.0 GB": "9.7 GB", "5.0 GB": "5.4 GB", "2.0 GB": "2.1 GB", "1.5 GB": "1.6 GB", "512.0 MB": "536.9 MB",
    // section "traffic" (amounts arrive in MB) and sub-accounts
    "2.4 GB": "2.5 GB", "1010.0 MB": "1.0 GB", "2.9 GB": "3.0 GB", "6.5 GB": "6.6 GB", "100.0 MB": "100.0 MB",
    "2.24 GB": "2.40 GB", "9.31 GB": "10.00 GB", "476.84 MB": "500.00 MB", "23.84 MB": "25.00 MB",
    '"balance_mb": 40960': '"balance_mb": 42900', '"balance_mb": 20480': '"balance_mb": 21500', '"balance_mb": 12288': '"balance_mb": 12900', '"balance_mb": 9216': '"balance_mb": 9700',
    '"balance_mb": 5120': '"balance_mb": 5400', '"balance_mb": 2048': '"balance_mb": 2100', '"balance_mb": 1536': '"balance_mb": 1600', '"balance_mb": 512': '"balance_mb": 536.9',
  };
  const seen = new Set();
  const inDecimal = (text) => text.replace(/\b\d+\.\d+ [GM]B\b|"balance_mb": [\d.]+/g, (old) => {
    if (/^0\.0 MB$|: 0$/.test(old)) return old;
    assert.ok(DECIMAL[old], `no decimal row for ${old}`);
    seen.add(old);
    return DECIMAL[old];
  });

  for (const surface of ["openai", "claude"]) {
    test(`${surface}: every result equals the base, except the pinned corrections`, { skip }, async (t) => {
      for (const scenario of Object.keys(SCENARIOS)) {
        for (const c of casesOf(surface, scenario)) {
          const id = caseId(surface, scenario, c);
          await t.test(id, async () => {
            const now = await call(surface, scenario, c);
            const want = structuredClone(base[id]);
            assert.ok(want, `no base capture for ${id}`);
            if (REPLACED[id]) {
              const { was, wasError, now: text } = REPLACED[id];
              assert.ok(want.result.content[0].text.includes(was));
              assert.equal(want.result.isError === true, wasError);
              want.result = { content: [{ type: "text", text }], isError: true };
            }
            for (const [oldText, newText] of EXCEPTIONS[id] ?? []) {
              assert.equal(want.result.content[0].text.split(oldText).length - 1, 1, `the base has the old text once: ${oldText}`);
              want.result.content[0].text = want.result.content[0].text.replace(oldText, () => newText);
            }
            if (surface === "openai") want.result.content[0].text = inDecimal(want.result.content[0].text);
            assert.deepEqual(now, want);
            assert.doesNotMatch(textOf(now), /### Notices|"notices"/);
          });
        }
      }
    });
  }
  test("every decimal row was needed", { skip }, () => assert.deepEqual([...seen].sort(), Object.keys(DECIMAL).sort()));
  test("the policy allows notices on the default surface only", () => {
    assert.deepEqual(Object.fromEntries(Object.entries(SURFACE_POLICIES).map(([k, p]) => [k, p.balanceNotices])), { default: true, openai: false, claude: false });
  });
  test("the pinned exceptions name real cases", { skip }, () => {
    for (const id of Object.keys({ ...EXCEPTIONS, ...REPLACED })) assert.ok(base[id], id);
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
    const LOW = `Residential proxy traffic is running low: 1.6 GB left. Tell the user they can add more here: ${LINK}`;
    for (const c of [acct("summary", "card"), acct("plans", "card"), ["novada_setup", {}], ["novada_proxy", { type: "residential", verify: false }]]) {
      const text = textOf(await call("default", "low", c));
      assert.equal(text.split(LOW).length - 1, 1, `${c}: ${text}`);
    }
    const json = JSON.parse(textOf(await call("default", "low", acct("summary", "json"))));
    assert.deepEqual(json.notices.map((n) => `${n.product}:${n.kind}`), ["residential:low", "isp:expiring", "datacenter:low_and_expiring", "capture:low", "static:expiring"]);
    const { isp, datacenter } = Object.fromEntries(json.notices.map((n) => [n.product, n.message]));
    assert.equal(isp, `The Rotating ISP proxy traffic plan expires on 2026-06-13 UTC (in about 2 days) with 21.5 GB unused. Tell the user the unused traffic is kept: it carries over when they buy a new Rotating ISP plan here: ${LINK}`);
    assert.equal(datacenter, `Rotating datacenter proxy traffic is running low (536.9 MB left) and the plan expires on 2026-06-11 UTC (in about 30 hours). Tell the user the unused traffic is kept: it carries over when they buy a new Rotating datacenter plan here: ${LINK}`);
    assert.deepEqual(JSON.parse(textOf(await call("default", "healthy", acct("summary", "json")))).notices, []);
    assert.doesNotMatch(textOf(await call("default", "healthy", acct("summary", "card"))), /Notices/);
    // a wallet of 4.20 ("low") or 0 ("used_up") is no reason for a notice
    for (const scenario of ["low", "used_up"]) {
      assert.doesNotMatch(textOf(await call("default", scenario, acct("balance", "card"))), /Notices|Tell the user/);
      assert.ok(!("notices" in JSON.parse(textOf(await call("default", scenario, acct("balance", "json"))))));
    }
  });

  test("a 10 GB plan reads 10.0 GB on default and openai, and the notice shows the table's amount", { skip }, async () => {
    for (const surface of ["default", "openai"]) {
      for (const section of ["summary", "plans"]) {
        const card = textOf(await call(surface, "plan_10_gb", acct(section, "card")));
        assert.match(card, /\| Residential \| ✅ active \| 10\.0 GB \|/);
        assert.match(card, /\| ISP \| ✅ active \| 2\.4 GB \|/);
        assert.equal(card.includes("Rotating ISP proxy traffic is running low: 2.4 GB left."), surface === "default");
      }
      const residential = JSON.parse(textOf(await call(surface, "plan_10_gb", acct("summary", "json")))).plans.per_product.residential;
      assert.deepEqual([residential.balance_human, residential.balance_mb], ["10.0 GB", 10000]);
    }
  });

  // ─── Tools that spend scraping credits ──────────────────────────────────────

  const CREDITS_LOW = `Scraping credits are running low: USD 6.40 in scraping credits left. Tell the user they can add more here: ${LINK}`;
  const HOUR_KEY = `lowcredit:${createHash("sha256").update(FAKE_API_KEY).digest("hex")}`;
  const READ = "/v1/capture/get_balance";
  const newHour = () => kvCommand(srv.kvBase, ["del", HOUR_KEY]);
  let n = 0; // a new query each time: a cached search makes no request
  const search = (format) => ["novada_search", { query: `example ${++n}`, ...(format ? { format } : {}) }];
  const github = (format) => ["novada_scrape_github", { operation: "repository_by_url", params: { url: "https://github.com/example/repo" }, ...(format ? { format } : {}) }];
  const google = (format) => ["novada_scrape", { platform: "google.com", operation: "google_search", params: { q: "example" }, ...(format ? { format } : {}) }];
  const texts = (r) => r.result.content.map((b) => b.text);

  for (const [name, make, format] of [
    ["search, text", search], ["search, JSON", search, "json"], ["scrape, text", google], ["scrape, JSON", google, "json"], ["platform scraper, text", github], ["platform scraper, JSON", github, "json"],
  ]) {
    test(`default, ${name}: a separate last block, once an hour, for one extra read`, { skip }, async () => {
      await newHour();
      const first = await call("default", "credits_low", make(format));
      assert.ok(!first.result.isError, texts(first)[0]);
      assert.equal(texts(first).at(-1), CREDITS_LOW);
      assert.equal(texts(first).filter((t) => t.includes("running low")).length, 1);
      if (make === search && format === "json") assert.equal(JSON.parse(texts(first)[0]).status, "ok");
      assert.deepEqual([...first.requests].sort(), ["/request", READ]);
      const second = await call("default", "credits_low", make(format));
      assert.deepEqual(second.requests, ["/request"]);
      assert.equal(second.result.content.length, first.result.content.length - 1);
      const ttl = await kvCommand(srv.kvBase, ["ttl", HOUR_KEY]);
      assert.ok(ttl > 3500 && ttl <= 3600, `ttl ${ttl}`);
      await newHour(); // = the hour has passed
      assert.equal(texts(await call("default", "credits_low", make(format))).at(-1), CREDITS_LOW);
    });
  }

  test("default: calls at the same time share one read", { skip }, async () => {
    await newHour();
    writeFileSync(SCENARIO_FILE, "credits_low");
    writeFileSync(LOG_FILE, "");
    const replies = await Promise.all(Array.from({ length: 6 }, () => {
      const [name, args] = search();
      return rpc(srv.base, "/mcp", bearers.default, "tools/call", { name, arguments: args });
    }));
    assert.equal(replies.filter((r) => r.json.result.content.at(-1).text === CREDITS_LOW).length, 1);
    const requests = readFileSync(LOG_FILE, "utf8").trim().split("\n");
    assert.equal(requests.filter((p) => p === READ).length, 1);
    assert.equal(requests.length, 7);
  });

  test("default: enough credits, a zero, a failed read, or a failed call: no notice, and still one read at most", { skip }, async () => {
    for (const scenario of ["healthy", "credits_zero", "credits_unread"]) {
      await newHour();
      const r = await call("default", scenario, search());
      assert.ok(!r.result.isError);
      assert.doesNotMatch(texts(r).join("\n"), /Scraping credits/, scenario);
      assert.deepEqual([...r.requests].sort(), ["/request", READ], scenario);
      assert.deepEqual((await call("default", scenario, search())).requests, ["/request"], `${scenario}: the hour stays claimed`);
    }
    await newHour();
    const failed = await call("default", "credits_low", ["novada_search", { query: "no-balance" }]);
    assert.equal(failed.result.isError, true);
    assert.equal(failed.result.content.length, 1);
    assert.doesNotMatch(texts(failed)[0], /running low/);
    assert.ok(failed.requests.filter((p) => p === READ).length <= 1);
  });

  test("default: with no credits, and with every search failing, novada_verify and novada_ai_monitor carry no notice", { skip }, async () => {
    for (const [tool, arg] of [["novada_verify", "claim"], ["novada_ai_monitor", "brand"]]) {
      await newHour();
      const noCredits = await call("default", "credits_zero", [tool, { [arg]: "no-balance" }]);
      assert.equal(noCredits.result.isError, true);
      assert.deepEqual(texts(noCredits), [NO_CREDITS], tool);
      await newHour();
      const down = await call("default", "credits_low", [tool, { [arg]: "search-down" }]);
      assert.match(texts(down)[0], tool === "novada_verify" ? /likely a temporary upstream issue/ : /This is a service issue/);
      assert.doesNotMatch(texts(down).join("\n"), /running low/, tool);
      await newHour();
      assert.equal(texts(await call("default", "credits_low", [tool, { [arg]: "example claim" }])).at(-1), CREDITS_LOW, tool);
    }
  });

  test("default: with the store down there is no read and no notice, and the tool works", { skip }, async () => {
    const down = await startHostedServer({ ...ENV, REDIS_URL: "redis://127.0.0.1:9" });
    try {
      writeFileSync(SCENARIO_FILE, "credits_low");
      writeFileSync(LOG_FILE, "");
      const [name, args] = search();
      const r = await rpc(down.base, "/mcp", FAKE_API_KEY, "tools/call", { name, arguments: args });
      assert.ok(r.json?.result && !r.json.result.isError, r.text);
      assert.doesNotMatch(r.text, /running low/);
      const requests = readFileSync(LOG_FILE, "utf8").trim().split("\n");
      assert.ok(requests.includes("/request") && !requests.includes(READ), String(requests));
    } finally {
      down.stop();
    }
  });

  test("openai and claude: no read, no notice, and the hour is not claimed", { skip }, async () => {
    await newHour();
    for (const c of [search(), search("json"), github(), github("json")]) {
      const r = await call("openai", "credits_low", c);
      assert.ok(!r.result.isError, texts(r)[0]);
      assert.deepEqual(r.requests, ["/request"]);
      assert.doesNotMatch(texts(r).join("\n"), /running low/);
    }
    for (const c of [acct("balance", "card"), ["novada_search", { query: "example" }]]) {
      assert.ok(!(await call("claude", "credits_low", c)).requests.includes(READ));
    }
    assert.equal(await kvCommand(srv.kvBase, ["get", HOUR_KEY]), null);
  });
}
