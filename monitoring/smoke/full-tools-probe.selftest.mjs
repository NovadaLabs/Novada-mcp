#!/usr/bin/env node
/**
 * monitoring/smoke/full-tools-probe.selftest.mjs
 *
 * Dependency-free, OFFLINE self-test for full-tools-probe.mjs's pipeline.
 * Makes ZERO network calls and needs NO NOVADA_TEST_KEY — it injects a stub
 * callTool/listTools into full-tools-probe.mjs's exported `runAllProbes` and
 * asserts on the real classification pipeline (classifyFailure, the
 * processing→poll-AND-RESUME disambiguation, the write-guard, the
 * network-retry wrapper), not a re-implementation of it. The
 * processingPollIntervalMs dependency is zeroed out for this run (see the
 * runAllProbes call below) so the real ~10s-apart, up-to-4-attempt resume
 * loop (TOW2-257 Phase 4) still executes for real but completes in
 * milliseconds instead of tens of seconds.
 *
 * This exists because the CRITICAL bug found in code review (2026-07-24) —
 * an args-unaware write-guard throwing OUTSIDE any try/catch at probe #14,
 * FATAL-exiting the run with zero results for the remaining 16 scrapers —
 * would have been caught immediately by assertion (1) below. Run this after
 * ANY change to full-tools-probe.mjs:
 *
 *   node monitoring/smoke/full-tools-probe.selftest.mjs
 *
 * Assertions:
 *   1. Every probe in PROBES was attempted (results.length === PROBES.length)
 *      and every row has a well-formed {name, status, domain} shape — i.e.
 *      the run never silently drops tools or crashes partway through.
 *   2. preflightAssertAllProbesExecutable() does not throw for the real,
 *      committed PROBES list (confirms the args-aware carve-out for
 *      novada_proxy_account_create's no-confirm dry-run actually works).
 *   3. Fifteen scripted canned scenarios (a plain pass; an isolated backend
 *      520; processing→poll-completes-on-attempt-1; processing→resolves-only-
 *      on-attempt-3 (TOW2-257 Phase 4 fixture (a) — proves the resume LOOP
 *      actually iterates); processing→NEVER resolves, exhausts all 4 resume
 *      attempts on a non-flaky platform (fixture (b) — must be ASYNC, not a
 *      ③-backend FAIL); the SAME never-resolves case on a KNOWN-FLAKY
 *      platform (fixture (b) again — flakiness must not change the ASYNC
 *      outcome); processing→resumes to a genuine Failed outcome on attempt 2
 *      (fixture (c) — must be ③-backend FAIL, stopping immediately instead of
 *      waiting out the remaining attempts); processing-matched-but-no-
 *      task_id; a validation error we own; an INVALID_API_KEY auth error;
 *      httpStatus-0-then-retry-recovers; httpStatus-0-retry-exhausted; a
 *      scraper `50004: context deadline exceeded` backend timeout on a
 *      NON-flaky platform; a 2026-07-30 free-gateway-cap error on a CORE
 *      tool; the SAME free-gateway-cap error on a KNOWN-FLAKY platform) each
 *      classify to the EXACT status+domain+severity this script's
 *      2026-07-24/2026-07-28/2026-07-30/TOW2-257-Phase-4 review fixes
 *      specify. The `novada_scrape_google` scenario is the
 *      ratchet for the real-world mislabel found 2026-07-28:
 *      `scraper.novada.com/request` returning `{code:50004,
 *      msg:"context deadline exceeded"}` (a genuine BACKEND outage,
 *      reproduced with a raw curl, zero MCP involved) was, before the
 *      isBackendSignal fix, falling through every existing pattern (it is
 *      not a known-flaky platform, not a validation error, not an
 *      INVALID_API_KEY, not an HTTP 5xx/network failure, and did not match
 *      the old BACKEND_SIGNAL_RE's exact wording) all the way to step 8's
 *      ①-mcp-code fail-safe default — a false "our-code" P1 on every
 *      non-flaky platform during a pure backend outage. Confirmed by
 *      temporarily reverting the `isBackendSignal` check in classifyFailure
 *      and re-running this self-test: the scenario below classified
 *      `①-mcp-code`/P1 instead of `③-backend`/P2. The `novada_search` and
 *      `novada_scrape_yandex` scenarios are the ratchet for the 2026-07-30
 *      incident: before the FREE_CAP_RE fix, the CORE-tool case fell through
 *      to step 8's ①-mcp-code fail-safe (false "code bug" P0) and the
 *      known-flaky-platform case was swallowed by step 3's isFlaky branch
 *      (false ③-backend/P3) — both wrong, since a free-gateway-cap rejection
 *      is billing/test-infra, not a code bug or a backend outage.
 *   4. novada_proxy_account_create (no confirm) never crashes the run and
 *      classifies as a PASS/SLOW — the literal CRITICAL regression check.
 *   5. adviceFor() on the novada_search free-gateway-cap scenario returns
 *      advice text mentioning "free-gateway cap" (review round 1, 2026-07-30
 *      HIGH fix) — classifyFailure() alone is not enough; adviceFor()'s
 *      ②-gateway block must ALSO branch on the new note, or a cap-hit row's
 *      report advice silently falls through to the generic "check
 *      hosted-server Vercel function health..." fallthrough, which is the
 *      exact misdirection this whole fix targets.
 *
 * Exit code: non-zero on ANY assertion mismatch, or if the pipeline itself
 * throws uncaught (caught by the outer .catch() below and reported as FATAL
 * — that is ALSO a self-test failure, since the whole point is "the run
 * must never crash").
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  PROBES,
  assertExecutable,
  classifyFailure,
  runProbe,
  checkScraperSubstance,
  SUBSTANCE_TABLE,
  isUpstreamThrottle,
  throttleWaitMs,
  resumeWaitMs,
  runAllProbes,
  preflightAssertAllProbesExecutable,
  adviceFor,
  applySeverityEscalations,
  buildSummary,
} from "./full-tools-probe.mjs";

// ─── Stub callTool: canned responses for 10 scripted scenarios, a default
// PASS for every other probe, and generic-dispatcher poll routing keyed by
// task_id for the three processing→poll scenarios. ────────────────────────
const callLog = [];

function stubListTools() {
  // Every PROBES name is "live" — this self-test is about classification
  // logic, not the MISSING-tool path (which all-tools-smoke.mjs-style logic
  // already covers structurally: see runAllProbes' own liveNames.has check).
  return Promise.resolve(PROBES.map((p) => ({ name: p.name, annotations: null, inputSchema: null })));
}

function stubCallTool(name, args) {
  callLog.push({ name, args });

  // Generic-dispatcher poll calls: novada_scrape({ platform, operation, task_id }).
  if (name === "novada_scrape" && args && typeof args.task_id === "string") {
    // 2026-11-26 (Layer D 11-26 false "①-mcp-code P0" on tiktok/ig/fb/linkedin):
    // upstream RATE_LIMITED while the MCP polled the task status. The task was
    // accepted (task_id in the message) — the probe must wait + resume, not fail.
    if (args.task_id === "ddg-throttle-1") {
      const n = callLog.filter((c) => c.name === "novada_scrape" && c.args?.task_id === "ddg-throttle-1").length;
      if (n < 2) {
        return Promise.resolve({ ok: false, httpStatus: 200, timeMs: 300, text: null, error: { toolError: true, message: "Error [RATE_LIMITED]: Rate limit exceeded. API is throttling your requests. Resume with task_id=\"ddg-throttle-1\" instead of re-submitting — this does not incur a new charge.\nfailure_class: quota\nretry_recommended: true\nretry_after_ms: 30000" } });
      }
      return Promise.resolve({
        ok: true,
        httpStatus: 200,
        timeMs: 600,
        text:
          "## Scrape Results\nplatform: duckduckgo.com | operation: duckduckgo | records: 1 | source: live | format: json\n\n" +
          '```json\n[{"title": "Claude — Anthropic", "link": "https://claude.com"}]\n```',
        error: null,
      });
    }
    if (args.task_id === "g-throttle-1") {
      // Throttled on EVERY resume attempt -> upstream throttling, ③-backend, never ours.
      return Promise.resolve({ ok: false, httpStatus: 200, timeMs: 300, text: null, error: { toolError: true, message: "Error [RATE_LIMITED]: Rate limit exceeded. API is throttling your requests. Resume with task_id=\"g-throttle-1\" instead of re-submitting — this does not incur a new charge.\nfailure_class: quota\nretry_recommended: true\nretry_after_ms: 30000" } });
    }
    if (args.task_id === "walmart-task-1") {
      // Poll completes with real records -> SLOW, not a failure. V3-N1/C-2
      // fix: PROBES now requests format:"json" for every scraper, and
      // runProbe's substance gate parses the ```json fence — this stub must
      // carry a genuine, non-empty product record (title+price) or the new
      // gate correctly reclassifies it as ③-backend (bare-envelope shape).
      return Promise.resolve({
        ok: true,
        httpStatus: 200,
        timeMs: 800,
        text:
          "## Scrape Results\nplatform: walmart.com | operation: product_by_keyword | records: 3 | source: live | format: json\n\n" +
          '```json\n[{"title": "Running Shoes", "price": 39.99, "url": "https://www.walmart.com/ip/1"}]\n```',
        error: null,
      });
    }
    if (args.task_id === "linkedin-task-1" || args.task_id === "github-task-1") {
      // Poll is STILL processing/stuck (records: 0) on EVERY resume attempt —
      // same clean "pending" shape scrape.ts itself would render on any
      // poll. Unconditional (not gated by attempt count): TOW2-257 Phase 4
      // exercises what happens when a task genuinely never resolves within
      // the probe's whole poll-and-resume budget -> ASYNC, not a FAIL.
      return Promise.resolve({
        ok: true,
        httpStatus: 200,
        timeMs: 800,
        text: `## Scrape Results\nplatform: x | operation: y | records: 0 | source: live\n\nstatus: processing\n⏳ Task still running (task_id="${args.task_id}") after 45s.`,
        error: null,
      });
    }
    if (args.task_id === "bing-task-1") {
      // TOW2-257 Phase 4, fixture (a): stays processing for the first two
      // resume attempts, then resolves with real records on the 3rd — proves
      // the poll-and-resume LOOP actually iterates (not just a single poll)
      // before reporting a non-fail outcome.
      const pollAttempt = callLog.filter((c) => c.name === "novada_scrape" && c.args?.task_id === "bing-task-1").length;
      if (pollAttempt < 3) {
        return Promise.resolve({
          ok: true,
          httpStatus: 200,
          timeMs: 700,
          text: `## Scrape Results\nplatform: bing.com | operation: web_search | records: 0 | source: live\n\nstatus: processing\n⏳ Task still running (task_id="bing-task-1") after 45s.`,
          error: null,
        });
      }
      // V3-N1/C-2 fix: genuine organic hits (title+link on the first record)
      // so the new substance gate reads this as a REAL resolved SERP, not a
      // bare envelope.
      return Promise.resolve({
        ok: true,
        httpStatus: 200,
        timeMs: 700,
        text:
          "## Scrape Results\nplatform: bing.com | operation: web_search | records: 2 | source: live | format: json\n\n" +
          '```json\n[{"title": "Claude — Anthropic", "link": "https://claude.com"}, {"title": "Claude Product", "link": "https://claude.com/product"}]\n```',
        error: null,
      });
    }
    if (args.task_id === "tiktok-task-1") {
      // TOW2-257 Phase 4, fixture (c): stays processing on the first resume
      // attempt, then resolves to a genuine Failed outcome (isError, backend
      // 520 signal) on the 2nd — proves the loop stops IMMEDIATELY on a
      // Failed outcome instead of waiting out all remaining attempts.
      const pollAttempt = callLog.filter((c) => c.name === "novada_scrape" && c.args?.task_id === "tiktok-task-1").length;
      if (pollAttempt < 2) {
        return Promise.resolve({
          ok: true,
          httpStatus: 200,
          timeMs: 700,
          text: `## Scrape Results\nplatform: tiktok.com | operation: profile_by_url | records: 0 | source: live\n\nstatus: processing\n⏳ Task still running (task_id="tiktok-task-1") after 45s.`,
          error: null,
        });
      }
      return Promise.resolve({
        ok: false,
        httpStatus: 200,
        timeMs: 500,
        text: null,
        error: {
          toolError: true,
          message:
            "Error [API_DOWN]: Scraper task failed (520): upstream returned 520.\nfailure_class: backend\nretry_recommended: true",
        },
      });
    }
  }

  switch (name) {
    case "novada_scrape_duckduckgo":
      // Initial call: task accepted, status poll throttled upstream (11-26 shape).
      return Promise.resolve({ ok: false, httpStatus: 200, timeMs: 900, text: null, error: { toolError: true, message: "Error [RATE_LIMITED]: Rate limit exceeded. API is throttling your requests. Resume with task_id=\"ddg-throttle-1\" instead of re-submitting — this does not incur a new charge.\nfailure_class: quota\nretry_recommended: true\nretry_after_ms: 30000" } });
    case "novada_scrape":
      return Promise.resolve({ ok: false, httpStatus: 200, timeMs: 900, text: null, error: { toolError: true, message: "Error [RATE_LIMITED]: Rate limit exceeded. API is throttling your requests. Resume with task_id=\"g-throttle-1\" instead of re-submitting — this does not incur a new charge.\nfailure_class: quota\nretry_recommended: true\nretry_after_ms: 30000" } });
    case "novada_setup":
      // Scenario 1: a plain pass.
      return Promise.resolve({ ok: true, httpStatus: 200, timeMs: 50, text: "novada_setup ok", error: null });

    case "novada_scrape_amazon":
      // Scenario 2: an isolated backend 520 (amazon.com is NOT a
      // known-flaky platform — exercises BACKEND_SIGNAL_RE in isolation).
      return Promise.resolve({
        ok: false,
        httpStatus: 200,
        timeMs: 500,
        text: null,
        error: {
          toolError: true,
          message:
            "Error [API_DOWN]: Scraper task failed (520): upstream returned 520.\nfailure_class: backend\nretry_recommended: true",
        },
      });

    case "novada_scrape_walmart":
      // Scenario 3 (initial call): processing, resolves via poll above.
      return Promise.resolve({
        ok: true,
        httpStatus: 200,
        timeMs: 900,
        text: '## Scrape Results\nplatform: walmart.com | operation: product_by_keyword | records: 0 | source: live\n\nstatus: processing\n⏳ Task still running (task_id="walmart-task-1") after 45s.',
        error: null,
      });

    case "novada_scrape_linkedin":
      // Scenario 4 (initial call): processing, still stuck on a NON-flaky
      // platform after poll -> expect P2.
      return Promise.resolve({
        ok: true,
        httpStatus: 200,
        timeMs: 900,
        text: '## Scrape Results\nplatform: linkedin.com | operation: company_by_url | records: 0 | source: live\n\nstatus: processing\n⏳ Task still running (task_id="linkedin-task-1") after 45s.',
        error: null,
      });

    case "novada_scrape_github":
      // Scenario 5 (initial call): processing, still stuck on a
      // KNOWN-FLAKY platform (github is in BACKEND_KNOWN_FLAKY_PLATFORMS)
      // after poll -> expect P3, NOT P2 (the LOW fix).
      return Promise.resolve({
        ok: true,
        httpStatus: 200,
        timeMs: 900,
        text: '## Scrape Results\nplatform: github.com | operation: repository_by_url | records: 0 | source: live\n\nstatus: processing\n⏳ Task still running (task_id="github-task-1") after 45s.',
        error: null,
      });

    case "novada_scrape_bing":
      // TOW2-257 Phase 4, fixture (a) initial call: processing, resolves via
      // poll (on the 3rd resume attempt, see the bing-task-1 branch above).
      return Promise.resolve({
        ok: true,
        httpStatus: 200,
        timeMs: 900,
        text: '## Scrape Results\nplatform: bing.com | operation: web_search | records: 0 | source: live\n\nstatus: processing\n⏳ Task still running (task_id="bing-task-1") after 45s.',
        error: null,
      });

    case "novada_scrape_tiktok":
      // TOW2-257 Phase 4, fixture (c) initial call: processing, resumes to a
      // Failed outcome on the 2nd resume attempt (see the tiktok-task-1
      // branch above).
      return Promise.resolve({
        ok: true,
        httpStatus: 200,
        timeMs: 900,
        text: '## Scrape Results\nplatform: tiktok.com | operation: profile_by_url | records: 0 | source: live\n\nstatus: processing\n⏳ Task still running (task_id="tiktok-task-1") after 45s.',
        error: null,
      });

    case "novada_scrape_x":
      // Scenario 6: "processing" wording matched but NO task_id="..." is
      // present anywhere — simulates our extraction/format assumption
      // breaking. Must classify ①, must NOT attempt to poll. (Moved from
      // novada_scrape_shein 2026-11-25 — shein is no longer a hosted tool;
      // x is likewise a KNOWN-FLAKY platform, so the scenario is unchanged.)
      return Promise.resolve({
        ok: true,
        httpStatus: 200,
        timeMs: 900,
        text: "## Scrape Results\nplatform: x.com | operation: profile_by_username | records: 0 | source: live\n\nstatus: processing\n⏳ Task still running after 45s (no task id echoed).",
        error: null,
      });

    case "novada_map":
      // Scenario 7: a validation error we own (INVALID_PARAMS).
      return Promise.resolve({
        ok: false,
        httpStatus: 200,
        timeMs: 100,
        text: null,
        error: {
          toolError: true,
          message: "Error [INVALID_PARAMS]: Missing required parameters for novada_map.\nfailure_class: validation\nretry_recommended: false",
        },
      });

    case "novada_scrape_facebook":
      // Scenario 8: a genuine INVALID_API_KEY auth failure — must classify
      // ②-gateway/config, NOT ①-mcp-code (the MEDIUM fix).
      return Promise.resolve({
        ok: false,
        httpStatus: 200,
        timeMs: 300,
        text: null,
        error: {
          toolError: true,
          message:
            "Error [INVALID_API_KEY]: Invalid or missing NOVADA_API_KEY for platform scrapers.\n" +
            "failure_class: auth\nretry_recommended: false\n" +
            'agent_instruction: "Your API key is missing or invalid. Do not retry until the key is fixed."\n' +
            'detail: "HTTP 401"',
        },
      });

    case "novada_extract": {
      // Scenario 9: httpStatus 0 (non-timeout network blip) on the FIRST
      // attempt, RETRY recovers -> final result is a PASS.
      const attemptNumber = callLog.filter((c) => c.name === "novada_extract").length;
      if (attemptNumber <= 1) {
        return Promise.resolve({ ok: false, httpStatus: 0, timeMs: 3000, text: null, error: "connect ECONNRESET" });
      }
      return Promise.resolve({ ok: true, httpStatus: 200, timeMs: 200, text: "novada_extract ok (recovered on retry)", error: null });
    }

    case "novada_scrape_instagram":
      // Scenario 10: httpStatus 0 on BOTH attempts (retry does not recover)
      // -> must classify ②-gateway, NOT ①-mcp-code (the other MEDIUM fix).
      return Promise.resolve({ ok: false, httpStatus: 0, timeMs: 5000, text: null, error: "socket hang up" });

    case "novada_scrape_google":
      // Scenario 11: the scraper `50004: context deadline exceeded` backend
      // timeout (2026-07-28 real-world incident, reproduced with a raw curl
      // against scraper.novada.com/request — zero MCP involved) on a
      // NON-known-flaky platform (google is not in
      // BACKEND_KNOWN_FLAKY_PLATFORMS). Must classify ③-backend/P2 via the
      // shared isBackendSignal() helper, NOT ①-mcp-code — this is the exact
      // mislabel the isBackendSignal fix closes, and it must never
      // contribute to oursP0P1 (see the dedicated assertion below).
      return Promise.resolve({
        ok: false,
        httpStatus: 200,
        timeMs: 400,
        text: null,
        error: { toolError: true, message: "Scraper error (code 50004): context deadline exceeded" },
      });

    case "novada_search":
      // Scenario 12: the 2026-07-30 free-gateway-cap incident on a CORE tool
      // (novada_search is a CORE_TOOL_NAMES member) — must classify
      // ②-gateway/P0, NOT ①-mcp-code (which is what happened for real on
      // 2026-07-30 before this fix, misfiring TOW2-349). httpStatus 200
      // (a normal tool-result envelope carrying the cap error), see the
      // sibling httpStatus-0 case on novada_scrape_yandex below — both MUST
      // classify identically since FREE_CAP_RE only inspects the message.
      return Promise.resolve({
        ok: false,
        httpStatus: 200,
        timeMs: 300,
        text: null,
        error: {
          toolError: true,
          message:
            '## Free Gateway Cap Reached\n\nThis test key has used its free daily gateway quota.\n' +
            'agent_instruction: "free_gateway_cap_reached — top up the key or wait for the daily reset. Do not retry immediately."',
        },
      });

    case "novada_scrape_yandex":
      // Scenario 13: the SAME 2026-07-30 free-gateway-cap error, but on a
      // KNOWN-FLAKY platform (yandex is in BACKEND_KNOWN_FLAKY_PLATFORMS)
      // and delivered as httpStatus 0 (the network-level envelope some
      // hosted-gateway rejections arrive as). Must STILL classify
      // ②-gateway/P1 — the isFlaky branch must NOT swallow this into
      // ③-backend/P3 the way it did for real on 2026-07-30 for
      // youtube/github/perplexity. This is the ratchet for that exact bug:
      // FREE_CAP_RE is checked BEFORE isFlaky in classifyFailure.
      return Promise.resolve({ ok: false, httpStatus: 0, timeMs: 200, text: null, error: "free_gateway_cap_reached" });

    default:
      return Promise.resolve({ ok: true, httpStatus: 200, timeMs: 80, text: `${name} ok (default self-test stub)`, error: null });
  }
}

let failureCount = 0;
function expect(condition, message) {
  if (condition) {
    console.log(`  ✓ ${message}`);
  } else {
    failureCount += 1;
    console.error(`  ✗ FAIL: ${message}`);
  }
}

async function main() {
  console.log("[selftest] preflightAssertAllProbesExecutable() against the real, committed PROBES list...");
  let preflightThrew = null;
  try {
    preflightAssertAllProbesExecutable();
  } catch (err) {
    preflightThrew = err;
  }
  expect(
    preflightThrew === null,
    `preflightAssertAllProbesExecutable() does not throw for the real PROBES list${preflightThrew ? ` (threw: ${preflightThrew.message})` : ""}`
  );

  // ── 2026-11-25: PROBES must cover EXACTLY the live hosted surface ──────────
  // config/surfaces.json "hosted" is the checked-in hosted tool contract
  // (scripts/check-hosted-drift.mjs gates it as an exact set match against
  // mcp.ts's derived TOOLS). A PROBE for a tool hosted no longer serves
  // (novada_browser / novada_scrape_shein, until 2026-11-25) made every daily
  // run red with a phantom MISSING P0; a hosted tool with no PROBE
  // (novada_static_ip_mgmt) was silently never tested. Both directions fail here.
  console.log("\n[selftest] PROBES names === config/surfaces.json hosted surface...");
  const surfacesPath = fileURLToPath(new URL("../../config/surfaces.json", import.meta.url));
  const hostedTools = JSON.parse(readFileSync(surfacesPath, "utf8")).surfaces.hosted.tools;
  const probeNames = new Set(PROBES.map((p) => p.name));
  const hostedSet = new Set(hostedTools);
  const staleProbes = [...probeNames].filter((n) => !hostedSet.has(n));
  const uncovered = hostedTools.filter((n) => !probeNames.has(n));
  expect(staleProbes.length === 0, `no PROBE for a tool hosted does not serve (stale: ${JSON.stringify(staleProbes)})`);
  expect(uncovered.length === 0, `every hosted tool has a PROBE (uncovered: ${JSON.stringify(uncovered)})`);
  expect(probeNames.size === PROBES.length, `PROBES has no duplicate names (${PROBES.length} entries, ${probeNames.size} unique)`);
  // Layer B's drift baseline is the SAME class of inventory list (all-tools-smoke
  // flags a baseline tool missing from live as a REGRESSION) — it held the same
  // stale browser/shein pair from 2026-07-23 until 2026-11-25. Pin it too.
  const baselinePath = fileURLToPath(new URL("./baseline-tools.json", import.meta.url));
  const baselineTools = JSON.parse(readFileSync(baselinePath, "utf8")).tools;
  const baselineSorted = JSON.stringify([...baselineTools].sort());
  expect(
    baselineSorted === JSON.stringify([...hostedTools].sort()),
    `monitoring/smoke/baseline-tools.json tools === config/surfaces.json hosted (baseline ${baselineTools.length}, hosted ${hostedTools.length})`
  );

  // ── 2026-11-25: write-guard carve-out table — allowlist, fail closed ───────
  console.log("\n[selftest] assertExecutable carve-outs (read-only shapes pass, everything else throws)...");
  const guardCases = [
    { name: "novada_static_ip_mgmt", args: { action: "list", limit: 1 }, allowed: true },
    { name: "novada_static_ip_mgmt", args: { action: "list", page: 2, limit: 5, status: "1", region: "us", key_word: "x" }, allowed: true },
    { name: "novada_static_ip_mgmt", args: { action: "open", ip_type: "normal" }, allowed: false },
    { name: "novada_static_ip_mgmt", args: { action: "renew" }, allowed: false },
    { name: "novada_static_ip_mgmt", args: { action: "reveal_credentials" }, allowed: false },
    { name: "novada_static_ip_mgmt", args: { action: "export" }, allowed: false },
    { name: "novada_static_ip_mgmt", args: { action: "list", approval_token: "t" }, allowed: false },
    { name: "novada_static_ip_mgmt", args: { action: "list", confirm: true }, allowed: false },
    { name: "novada_static_ip_mgmt", args: {}, allowed: false },
    { name: "novada_proxy_account_create", args: { product: "1", account: "a", password: "p" }, allowed: true },
    { name: "novada_proxy_account_create", args: { product: "1", account: "a", password: "p", status: "1", remark: "r", limit_flow: "10" }, allowed: true },
    { name: "novada_proxy_account_create", args: { product: "1", confirm: true }, allowed: false },
    { name: "novada_proxy_account_create", args: { product: "1", confirm: false }, allowed: false },
    // review F1 (2026-11-25): approval_token is the REAL write trigger since 2026-09 — must be refused
    { name: "novada_proxy_account_create", args: { product: "1", account: "a", password: "p", approval_token: "t" }, allowed: false },
    { name: "novada_proxy_account_create", args: { product: "1", unknown_key: 1 }, allowed: false },
    { name: "novada_ip_whitelist", args: { action: "list" }, allowed: false },
    { name: "novada_capture_apikey", args: {}, allowed: false },
    { name: "novada_setup", args: {}, allowed: true },
  ];
  for (const c of guardCases) {
    let threw = false;
    try {
      assertExecutable(c.name, c.args);
    } catch {
      threw = true;
    }
    expect(threw === !c.allowed, `assertExecutable(${c.name}, ${JSON.stringify(c.args)}) ${c.allowed ? "allowed" : "refused"} (threw=${threw})`);
  }

  // ── 2026-11-26 review (H1, M1, M2, M3): throttle discrimination, unit level ─
  console.log("\n[selftest] upstream-throttle discrimination (review H1)...");
  const RL = (tid) => `Error [RATE_LIMITED]: Rate limit exceeded. API is throttling your requests.${tid ? ` Resume with task_id="${tid}" instead of re-submitting — this does not incur a new charge.` : ""}\nfailure_class: quota\nretry_recommended: true\nretry_after_ms: 30000`;
  const errRes = (msg, httpStatus = 200) => ({ ok: false, httpStatus, timeMs: 1, text: null, error: { toolError: true, message: msg } });
  const scraperProbe = PROBES.find((p) => p.name === "novada_scrape_amazon");
  const flakyProbe = PROBES.find((p) => p.name === "novada_scrape_x");
  const coreProbe = PROBES.find((p) => p.name === "novada_search");
  expect(isUpstreamThrottle(errRes(RL("t1"))) === true, "isUpstreamThrottle: HTTP 200 + leading [RATE_LIMITED] + task_id -> true");
  expect(isUpstreamThrottle(errRes(RL("t1")), "t2") === false, "isUpstreamThrottle: task_id mismatch -> false");
  expect(isUpstreamThrottle(errRes(RL(null))) === false, "isUpstreamThrottle: no task_id (could be our crash rewritten by classifyError) -> false");
  expect(isUpstreamThrottle(errRes(RL("t1"), 429)) === false, "isUpstreamThrottle: HTTP 429 (our gateway limiter) -> false");
  expect(isUpstreamThrottle(errRes(`Error [UNKNOWN]: boom. agent_instruction: see Error [RATE_LIMITED] docs task_id="t1"`)) === false, "isUpstreamThrottle: [RATE_LIMITED] not at a line start -> false (anchored)");
  const c1 = classifyFailure(coreProbe, errRes(RL(null)));
  expect(c1.domain === "①-mcp-code" && c1.severity === "P0", `classifyFailure: core tool, HTTP-200 RATE_LIMITED without task_id stays OURS P0 (got ${c1.domain}/${c1.severity})`);
  const c2 = classifyFailure(scraperProbe, errRes(RL(null)));
  expect(c2.domain === "①-mcp-code", `classifyFailure: scraper, RATE_LIMITED without task_id stays OURS (got ${c2.domain})`);
  const c1b = classifyFailure(coreProbe, errRes(RL("t1")));
  expect(c1b.domain === "①-mcp-code", `classifyFailure: NON-scraper tool stays OURS even if the text carries a task_id (review LOW-2) (got ${c1b.domain})`);
  const c3 = classifyFailure(coreProbe, errRes("Too many requests from your IP. Please slow down.", 429));
  expect(c3.domain !== "③-backend", `classifyFailure: gateway 429 stays ours (got ${c3.domain})`);
  const c4 = classifyFailure(scraperProbe, errRes(RL("t9")));
  expect(c4.domain === "③-backend" && c4.severity === "P2" && c4.throttled === true, `classifyFailure: scraper RATE_LIMITED WITH task_id -> ③ P2 throttled (got ${c4.domain}/${c4.severity})`);
  expect(throttleWaitMs(errRes(RL("t")), 30000) === 30000 && throttleWaitMs(errRes(RL("t").replace("30000", "5000")), 30000) === 5000, "throttleWaitMs parses retry_after_ms");
  expect(throttleWaitMs(errRes(RL("t").replace("30000", "90000")), 30000) === 30000, "throttleWaitMs caps at the cap");
  expect(throttleWaitMs(errRes("Error [RATE_LIMITED]: x"), 30000) === 30000, "throttleWaitMs falls back to the cap when retry_after_ms is missing");
  expect(resumeWaitMs({ lastThrottled: false, lastThrottleRes: null, processingPollIntervalMs: 10000, throttleWaitCapMs: 30000 }) === 10000, "resumeWaitMs: not throttled -> poll interval");
  expect(resumeWaitMs({ lastThrottled: true, lastThrottleRes: errRes(RL("t").replace("30000", "5000")), processingPollIntervalMs: 10000, throttleWaitCapMs: 30000 }) === 10000, "resumeWaitMs: throttled -> never shorter than the poll interval");

  // Sequence tests through the real runProbe with an injected sleep (exact waits).
  async function runSeq(probe, initial, polls) {
    const waits = [];
    let i = 0;
    const stub = (name) => Promise.resolve(name === "novada_scrape" ? polls[Math.min(i++, polls.length - 1)] : initial);
    const row = await runProbe(probe, { callToolFn: stub, delayMs: 0, networkRetryBackoffMs: 0, processingPollMaxAttempts: 4, processingPollIntervalMs: 10000, throttleWaitCapMs: 30000, sleepFn: async (ms) => { waits.push(ms); } });
    return { row, waits, polls: i };
  }
  const P = { ok: true, httpStatus: 200, timeMs: 1, text: 'status: processing\nrecords: 0\n⏳ Task still running (task_id="T").', error: null };
  const T = errRes(RL("T"));
  const T2 = errRes(RL("T").replace("30000", "5000"));
  {
    const { row, waits } = await runSeq(scraperProbe, T, [P, T, P, P]);
    expect(row.status === "ASYNC" && row.domain === "-", `seq T|P,T,P,P -> ASYNC (got ${row.status}/${row.domain})`);
    expect(JSON.stringify(waits) === JSON.stringify([30000, 10000, 30000, 10000]), `seq T|P,T,P,P waits = initial 30s, then 10s after P, 30s after T, 10s after P (got ${JSON.stringify(waits)})`);
  }
  {
    const { row } = await runSeq(scraperProbe, P, [T, T, T, T]);
    expect(row.status === "ASYNC", `review LOW-1: entry processing then 4 throttled resumes -> ASYNC (the task WAS seen processing) (got ${row.status}/${row.domain})`);
  }
  {
    const { row } = await runSeq(scraperProbe, P, [P, P, P, T]);
    expect(row.status === "ASYNC", `review M1: seq P|P,P,P,T (seen processing, throttled only at the end) -> ASYNC, not a backend FAIL (got ${row.status}/${row.domain})`);
  }
  {
    const { row, waits } = await runSeq(scraperProbe, T, [T, T, T, T2]);
    expect(row.status === "FAIL" && row.domain === "③-backend" && row.severity === "P2" && row.throttled === true, `seq T|T,T,T,T -> ③ P2 throttled (got ${row.status}/${row.domain}/${row.severity})`);
    expect(/all 4 resume attempt/.test(row.error), `throttled-to-the-end error states the true count (got ${row.error})`);
    expect(JSON.stringify(waits) === JSON.stringify([30000, 30000, 30000, 30000]), `seq T|T,T,T,T waits 30s before every resume (got ${JSON.stringify(waits)})`);
  }
  {
    const { row } = await runSeq(flakyProbe, T, [T, T, T, T]);
    expect(row.domain === "③-backend" && row.severity === "P3" && row.throttled === true, `review M2: known-flaky platform throttled to the end stays P3 (got ${row.domain}/${row.severity})`);
  }
  {
    const OTHER = errRes(RL("OTHER-TASK"));
    const { row } = await runSeq(scraperProbe, T, [OTHER, OTHER, OTHER, OTHER]);
    expect(row.status === "FAIL" && row.domain === "①-mcp-code" && !row.throttled, `a RATE_LIMITED poll naming a DIFFERENT task_id is not our task's throttle -> ours, fail closed (got ${row.status}/${row.domain}/throttled=${row.throttled})`);
  }

  // Review L1 (unit): escalation ignores throttled rows; a control set does escalate.
  {
    const mk = (platform, throttled) => ({ name: `t_${platform}`, platform, domain: "③-backend", severity: "P2", status: "FAIL", throttled, note: "x" });
    const thr = ["a.com", "b.com", "c.com", "d.com"].map((pl) => mk(pl, true));
    applySeverityEscalations(thr);
    expect(thr.every((r) => r.severity === "P2" && !r.note.includes("[escalated")), "4 THROTTLED ③ platforms do not trigger the systemic-outage escalation");
    const ctl = ["a.com", "b.com", "c.com", "d.com"].map((pl) => mk(pl, false));
    applySeverityEscalations(ctl);
    expect(ctl.every((r) => r.severity === "P1" && r.note.includes("[escalated")), "control: 4 non-throttled ③ platforms DO escalate to P1");
  }

  console.log("\n[selftest] running the full pipeline (runAllProbes) against a stubbed, offline callTool/listTools...");
  const { results } = await runAllProbes(PROBES, {
    callToolFn: stubCallTool,
    listToolsFn: stubListTools,
    delayMs: 0,
    networkRetryBackoffMs: 5,
    // TOW2-257 Phase 4: keep the REAL processingPollMaxAttempts (4) so the
    // multi-attempt loop is genuinely exercised end-to-end, but zero out the
    // ~10s inter-attempt sleep — this is an offline test, it must run in
    // milliseconds, not tens of seconds.
    processingPollMaxAttempts: 4,
    processingPollIntervalMs: 0,
    throttleWaitCapMs: 0,
  });

  console.log("");
  expect(results.length === PROBES.length, `all ${PROBES.length} probes were attempted (got ${results.length} result rows)`);
  expect(
    results.every((r) => typeof r.name === "string" && typeof r.status === "string" && typeof r.domain === "string"),
    "every result row has a well-formed {name, status, domain} shape — none crashed/malformed"
  );
  expect(
    results.filter((r) => r.status === "MISSING").length === 0,
    "no probe reported MISSING (stub tools/list echoes every probe name back as live)"
  );

  const byName = Object.fromEntries(results.map((r) => [r.name, r]));

  const scenarios = [
    { name: "novada_setup", status: "PASS", domain: "-", severity: null, why: "a plain pass" },
    { name: "novada_scrape_amazon", status: "FAIL", domain: "③-backend", severity: "P2", why: "an isolated backend 520 (non-flaky platform)" },
    { name: "novada_scrape_walmart", status: "SLOW", domain: "-", severity: null, why: "processing → poll completes with real records on the very 1st resume attempt" },
    { name: "novada_scrape_bing", status: "SLOW", domain: "-", severity: null, why: "TOW2-257 fixture (a): processing → resolves with real records only on the 3rd resume attempt — proves the poll-and-resume loop actually iterates, not just a single poll" },
    { name: "novada_scrape_linkedin", status: "ASYNC", domain: "-", severity: null, why: "TOW2-257 fixture (b): processing → stays processing on EVERY resume attempt (non-flaky platform) → exhausts all 4 attempts → ASYNC, NOT a ③-backend FAIL (the whole point of Phase 4: kills the recurring false daily red)" },
    { name: "novada_scrape_github", status: "ASYNC", domain: "-", severity: null, why: "TOW2-257 fixture (b), same as linkedin but on a KNOWN-FLAKY platform (github) — flakiness must NOT change the outcome: still-processing-after-all-attempts is ASYNC regardless of platform" },
    { name: "novada_scrape_tiktok", status: "FAIL", domain: "③-backend", severity: "P2", why: "TOW2-257 fixture (c): processing on attempt 1, resumes to a genuine Failed outcome (520) on attempt 2 — must stop IMMEDIATELY as ③-backend FAIL, not wait out the remaining attempts" },
    { name: "novada_scrape_x", status: "FAIL", domain: "①-mcp-code", severity: "P1", why: 'processing matched but no task_id extracted (HIGH fix: must be ①, not ③)' },
    { name: "novada_map", status: "FAIL", domain: "①-mcp-code", severity: "P1", why: "our own validation error (INVALID_PARAMS)" },
    { name: "novada_scrape_facebook", status: "FAIL", domain: "②-gateway", severity: "P1", why: "an INVALID_API_KEY auth error (MEDIUM fix: must be ②/config, not ①)" },
    { name: "novada_extract", status: "PASS", domain: "-", severity: null, why: "httpStatus 0 non-timeout on attempt 1, retry recovers" },
    { name: "novada_scrape_instagram", status: "FAIL", domain: "②-gateway", severity: "P1", why: "httpStatus 0 non-timeout, retry exhausted (MEDIUM fix: must be ②, not ①)" },
    { name: "novada_scrape_google", status: "FAIL", domain: "③-backend", severity: "P2", why: 'scraper 50004 "context deadline exceeded" backend timeout on a NON-flaky platform (2026-07-28 fix: must be ③, not ①)' },
    { name: "novada_search", status: "FAIL", domain: "②-gateway", severity: "P0", why: "2026-07-30 free-gateway-cap error on a CORE tool (must be ②/P0, not ①-mcp-code)" },
    { name: "novada_scrape_yandex", status: "FAIL", domain: "②-gateway", severity: "P1", why: "the SAME free-gateway-cap error on a KNOWN-FLAKY platform, httpStatus 0 (must be ②/P1, NOT swallowed into ③-backend/P3)" },
    { name: "novada_scrape_duckduckgo", status: "SLOW", domain: "-", severity: null, why: "2026-11-26: upstream RATE_LIMITED with task_id -> wait + resume; throttled once more, then resolves -> SLOW, never ①-mcp-code" },
    { name: "novada_scrape", status: "FAIL", domain: "③-backend", severity: "P2", why: "2026-11-26: throttled upstream on EVERY resume attempt -> upstream throttling ③/P2, never ①-mcp-code P0" },
  ];

  console.log("");
  for (const sc of scenarios) {
    const row = byName[sc.name];
    expect(Boolean(row), `${sc.name}: row present`);
    if (!row) continue;
    expect(row.status === sc.status, `${sc.name}: status === "${sc.status}" (got "${row.status}") — ${sc.why}`);
    expect(row.domain === sc.domain, `${sc.name}: domain === "${sc.domain}" (got "${row.domain}") — ${sc.why}`);
    expect(
      row.severity === sc.severity,
      `${sc.name}: severity === ${JSON.stringify(sc.severity)} (got ${JSON.stringify(row.severity)}) — ${sc.why}`
    );
  }

  // 2026-11-24/26: resume calls must carry the originating probe's format
  // (format:"json"); without it the resumed result renders as a markdown
  // table and the substance gate misreads it as "no parsable JSON record
  // array" -> false ③ on amazon/walmart/x.
  const pollCalls = callLog.filter((c) => c.name === "novada_scrape" && typeof c.args?.task_id === "string");
  expect(pollCalls.length > 0, `resume calls were exercised (${pollCalls.length})`);
  expect(
    pollCalls.every((c) => c.args.format === "json"),
    `every resume call carries format:"json" (missing on: ${JSON.stringify([...new Set(pollCalls.filter((c) => c.args.format !== "json").map((c) => c.args.task_id))])})`
  );

  const genericPolls = pollCalls.filter((c) => c.args.task_id === "g-throttle-1");
  expect(genericPolls.length > 0 && genericPolls.every((c) => c.args.limit === 1), `generic novada_scrape resumes carry limit:1 (got ${JSON.stringify(genericPolls.map((c) => c.args.limit))})`);
  expect(
    callLog.filter((c) => c.name === "novada_scrape" && c.args?.task_id === "walmart-task-1").every((c) => c.args.limit === 1),
    "walmart resumes carry limit:1"
  );

  // TOW2-257 Phase 4: run the SAME post-processing main() applies
  // (applySeverityEscalations, which also computes `.advice` via adviceFor,
  // then buildSummary) over these exact results, so the assertions below
  // exercise the real summary/exit-code path a live run would hit — not just
  // each row's raw classification. Mutates `results` in place; safe here
  // because every scenario assertion above already ran and does not re-read
  // these rows afterward.
  applySeverityEscalations(results);
  // Review L1: throttled rows never feed the "≥4 platforms = systemic outage"
  // escalation, and this fixture set is deliberately below that threshold.
  const throttledRows = results.filter((r) => r.throttled);
  expect(throttledRows.length >= 1 && throttledRows.every((r) => !String(r.note).includes("[escalated")), `throttled rows are never escalated (${throttledRows.map((r) => r.name).join(",")})`);
  const escalatableBackend = new Set(results.filter((r) => r.domain === "③-backend" && r.platform && r.platform !== "-" && !r.throttled).map((r) => r.platform));
  expect(escalatableBackend.size < 4 && !results.some((r) => String(r.note).includes("distinct backend platforms failing")), `fixture backend platforms (excl. throttled) stay below the escalation threshold: ${[...escalatableBackend].join(",")}`);
  const summary = buildSummary(results);
  const asyncRows = results.filter((r) => r.status === "ASYNC");

  console.log("");
  expect(asyncRows.length === 2, `exactly 2 rows are ASYNC this run (linkedin + github fixtures) — got ${asyncRows.length}`);
  expect(
    asyncRows.every((r) => r.domain === "-" && r.severity === null),
    "every ASYNC row has domain '-' and severity null — the same non-fault convention PASS/SLOW use, never ①/②/③"
  );
  expect(
    asyncRows.every((r) => typeof r.taskId === "string" && r.taskId.length > 0),
    "every ASYNC row carries the task_id it never resolved, so a human/agent can resume it manually later"
  );
  expect(
    (summary.byStatus.ASYNC || 0) === asyncRows.length,
    `summary.byStatus.ASYNC counts the still-processing-after-all-attempts rows (got ${JSON.stringify(summary.byStatus)})`
  );
  expect(
    summary.backendCount === results.filter((r) => r.domain === "③-backend").length && asyncRows.every((r) => r.domain !== "③-backend"),
    "summary.backendCount excludes ASYNC rows by construction (domain '-', not '③-backend') — TOW2-257 Phase 4's whole point: still-processing is not a backend failure"
  );
  const oursP0P1Equivalent = results.filter(
    (r) =>
      (r.domain === "①-mcp-code" || r.domain === "②-gateway") &&
      (r.severity === "P0" || r.severity === "P1") &&
      // Mirror main()'s exit gate exactly: configFault (test-key) rows are
      // excluded — see the 2026-08-27 test-key-degraded assertion block below.
      !r.configFault
  );
  expect(
    asyncRows.every((r) => !oursP0P1Equivalent.includes(r)),
    "no ASYNC row appears in the ours-domain P0/P1 set main() uses to decide the exit code — ASYNC never fails the run, same as backend-only findings"
  );
  for (const r of asyncRows) {
    expect(
      typeof r.advice === "string" && /async in progress|not a failure/i.test(r.advice),
      `adviceFor()-derived .advice on ASYNC row "${r.name}" explains it is in-progress, not a failure (got: ${JSON.stringify(r.advice)})`
    );
  }

  // Review round 1 (2026-07-30, HIGH): adviceFor() was not extended alongside
  // classifyFailure()'s new FREE_CAP_RE branch, so a cap-hit row's `.advice`
  // (the report's "给后端的建议" column) fell through to the generic ②-gateway
  // fallthrough ("Ours — check hosted-server Vercel function health, timeout
  // budget, and streaming behavior") — exactly the misdirection this whole
  // fix targets. Assert directly on adviceFor()'s output for the
  // novada_search cap scenario so this can never silently regress again.
  console.log("");
  const capAdviceRow = byName.novada_search;
  expect(Boolean(capAdviceRow), "novada_search: row present for adviceFor() check");
  if (capAdviceRow) {
    const advice = adviceFor(capAdviceRow);
    expect(
      typeof advice === "string" && advice.includes("free-gateway cap"),
      `novada_search (free-gateway-cap scenario): adviceFor() mentions "free-gateway cap" (got: ${JSON.stringify(advice)}) — must NOT fall through to the generic ②-gateway advice`
    );
  }

  // The literal ratchet for the 2026-07-28 mislabel: the 50004 backend-
  // timeout scenario above must never count toward oursP0P1 the way
  // main() computes it (domain ①-mcp-code or ②-gateway at severity P0/P1).
  console.log("");
  const backendTimeoutRow = byName.novada_scrape_google;
  expect(Boolean(backendTimeoutRow), "novada_scrape_google: row present");
  if (backendTimeoutRow) {
    const countsAsOursP0P1 =
      (backendTimeoutRow.domain === "①-mcp-code" || backendTimeoutRow.domain === "②-gateway") &&
      (backendTimeoutRow.severity === "P0" || backendTimeoutRow.severity === "P1");
    expect(
      !countsAsOursP0P1,
      "novada_scrape_google (50004 backend timeout): does NOT contribute to oursP0P1 — a pure backend outage must not fail the run"
    );
  }

  // ─── 2026-08-27: TEST-KEY CONFIG faults are excluded from the exit-1 set ──
  // A dead/unfunded/over-cap shared test key fails EVERY billable tool with an
  // INVALID_API_KEY or free-gateway-cap signal — test-infra state, not a
  // product regression. classifyFailure now marks those configFault:true, and
  // main()'s exit gate / escalation / oursCount all exclude them, so a bad key
  // can never cry-wolf a red wall. This is the ratchet for that behavior: the
  // three test-key scenarios must carry configFault:true and be EXCLUDED from
  // oursP0P1; the real ours-faults (map ①, x ①, instagram ②-network) must
  // NOT be configFault and MUST still be in oursP0P1 (real bugs still page).
  console.log("");
  const testKeyRows = ["novada_scrape_facebook", "novada_search", "novada_scrape_yandex"].map((n) => byName[n]);
  for (const r of testKeyRows) {
    expect(Boolean(r), `${r?.name ?? "?"}: row present for configFault check`);
    if (!r) continue;
    expect(r.configFault === true, `${r.name}: configFault === true (test-key fault) — got ${JSON.stringify(r.configFault)}`);
    expect(
      !oursP0P1Equivalent.includes(r),
      `${r.name}: EXCLUDED from oursP0P1 — a test-key fault must never fail the run`
    );
  }
  const realOursRows = ["novada_map", "novada_scrape_x", "novada_scrape_instagram"].map((n) => byName[n]);
  for (const r of realOursRows) {
    expect(Boolean(r), `${r?.name ?? "?"}: row present for real-ours check`);
    if (!r) continue;
    expect(!r.configFault, `${r.name}: configFault falsy (a REAL ours fault, not test-key) — got ${JSON.stringify(r.configFault)}`);
    expect(
      oursP0P1Equivalent.includes(r),
      `${r.name}: STILL in oursP0P1 — a real ①/②-server fault must keep paging after the configFault change`
    );
  }
  expect(
    summary.testKeyDegradedCount === testKeyRows.length,
    `summary.testKeyDegradedCount === ${testKeyRows.length} (facebook INVALID_API_KEY + search/yandex free-cap) — got ${summary.testKeyDegradedCount}`
  );
  expect(
    summary.monitoringDegraded === true,
    "summary.monitoringDegraded === true whenever any configFault row exists (loud degraded signal, not a silent green)"
  );
  // The configFault P0 (novada_search free-cap) must NOT become the aggregate
  // severity headline that linear-sync uses for alert-vs-heartbeat — else a
  // dead key just relocates the cry-wolf from the Actions exit code to a daily
  // phantom-P0 Linear alert. The real ours-faults (map/x/instagram, all
  // P1) are the worst NON-configFault severity, so both headlines are P1.
  expect(
    summary.maxOursSeverity === "P1",
    `maxOursSeverity === "P1" (configFault P0 from search must NOT headline) — got ${JSON.stringify(summary.maxOursSeverity)}`
  );
  expect(
    summary.maxSeverity === "P1",
    `maxSeverity === "P1" (configFault rows excluded from the aggregate severity headline) — got ${JSON.stringify(summary.maxSeverity)}`
  );

  // The literal CRITICAL regression check: novada_proxy_account_create (no
  // confirm) is ALSO in NEVER_EXECUTE_TOOL_NAMES by name. The old,
  // args-unaware guard threw for it unconditionally, outside any try/catch,
  // and FATAL-exited the whole run at this exact probe. If that ever comes
  // back, this assertion (or, failing that, the "all N probes attempted"
  // assertion above, or a FATAL exit from the outer .catch() below) will
  // catch it.
  console.log("");
  const proxyRow = byName.novada_proxy_account_create;
  expect(Boolean(proxyRow), "novada_proxy_account_create: row present (the run did not FATAL-exit at this probe)");
  if (proxyRow) {
    expect(
      proxyRow.status === "PASS" || proxyRow.status === "SLOW",
      `novada_proxy_account_create (no confirm): status is PASS/SLOW, not FAIL (got "${proxyRow.status}") — CRITICAL regression check`
    );
  }

  // ── 2026-12-01: github repository_by_url record shape (Layer D false FAIL) ──
  // LIVE EVIDENCE (orchestrator, real call 2026-12-01): repository_by_url for
  // https://github.com/gin-gonic/gin returned 20 records whose keys are exactly
  // GITHUB_LIVE_KEYS below — per-file rows, NO full_name/name/repo_name/
  // repository. The old github SUBSTANCE_TABLE row demanded one of those four,
  // so a healthy tool was reported FAIL "bare/schema-mismatched upstream
  // envelope". Key names are recorded; VALUES recorded on 12-01 (orchestrator,
  // round 2): url on github.com 20/20 (file URLs, never equal to the input),
  // user_name "gin-gonic" 20/20, user_url, error/error_code null, num_stared/
  // num_fork null. Other values are illustrative. The row asks "is this a real
  // record for this platform": a link on the platform host AND a non-empty
  // user_name (USERNAME_FIELDS) — the same AND-of-two-groups pattern the SERP
  // rows use (title AND link).
  console.log("\n[selftest] github repository_by_url record shape (2026-12-01 live) + mirror cases...");
  const GITHUB_LIVE_KEYS = ["breadcrumbs", "code", "code_language", "error", "error_code", "id", "input", "last_feature", "latest_update", "num_fork", "num_issues", "num_lines", "num_projects", "num_pull_requests", "num_stared", "size", "size_num", "size_unit", "url", "user_name", "user_url"];
  const githubLiveRecord = {
    breadcrumbs: "gin-gonic/gin/context_test.go",
    code: "package gin",
    code_language: "Go",
    error: null,
    error_code: null,
    id: "illustrative-id-1",
    input: { url: "https://github.com/gin-gonic/gin" },
    last_feature: "illustrative",
    latest_update: "illustrative",
    num_fork: null,
    num_issues: 100,
    num_lines: 3000,
    num_projects: 0,
    num_pull_requests: 100,
    num_stared: null,
    size: "90 KB",
    size_num: 90,
    size_unit: "KB",
    url: "https://github.com/gin-gonic/gin/blob/master/context_test.go",
    user_name: "gin-gonic",
    user_url: "https://github.com/gin-gonic",
  };
  expect(
    JSON.stringify(Object.keys(githubLiveRecord).sort()) === JSON.stringify([...GITHUB_LIVE_KEYS].sort()),
    "github fixture carries EXACTLY the 21 live 2026-12-01 keys (no invented full_name/name)"
  );
  const ghText = (records) =>
    `## Scrape Results\nplatform: github.com | operation: repository_by_url | records: ${records.length} | source: live | format: json\n\n\`\`\`json\n${JSON.stringify(records, null, 2)}\n\`\`\``;
  const GH = "github_repository_repo-url";
  {
    const res = checkScraperSubstance(GH, ghText([githubLiveRecord, { ...githubLiveRecord, url: "https://github.com/gin-gonic/gin/blob/master/gin.go" }]));
    expect(res.ok === true, `GREEN: 2026-12-01 live github record shape passes the substance gate (got ${JSON.stringify(res)})`);
  }
  {
    // Pipeline-level: the same shape through the real runProbe -> PASS, not ③ FAIL.
    const ghProbe = PROBES.find((p) => p.name === "novada_scrape_github");
    const stub = () => Promise.resolve({ ok: true, httpStatus: 200, timeMs: 5, text: ghText([githubLiveRecord]), error: null });
    const row = await runProbe(ghProbe, { callToolFn: stub, delayMs: 0, networkRetryBackoffMs: 0, sleepFn: async () => {} });
    expect(row.status === "PASS" && row.domain === "-", `GREEN (runProbe): novada_scrape_github with the live shape -> PASS (got ${row.status}/${row.domain} ${row.note ?? ""})`);
  }
  // Mirror cases — each must FAIL (the gate is not loosened to "any record").
  const ghMirror = [
    ["bare error envelope (error/error_code/input only, no url)", { error: "repository not found", error_code: "404", input: { url: "https://github.com/gin-gonic/gin" } }],
    ["live shape but url on another host (gitlab.com)", { ...githubLiveRecord, url: "https://gitlab.com/gin-gonic/gin/blob/master/context_test.go", user_url: "https://gitlab.com/gin-gonic" }],
    ["lookalike host github.com.evil.example", { ...githubLiveRecord, url: "https://github.com.evil.example/gin-gonic/gin" }],
    ["lookalike host evilgithub.com", { ...githubLiveRecord, url: "https://evilgithub.com/gin-gonic/gin" }],
    ["github.com only in the path", { ...githubLiveRecord, url: "https://evil.example/github.com/gin-gonic/gin" }],
    ["github.com only in the query", { ...githubLiveRecord, url: "https://evil.example/?u=https://github.com/gin-gonic/gin" }],
    ["github.com only in userinfo", { ...githubLiveRecord, url: "https://github.com@evil.example/gin-gonic/gin" }],
    ["scheme-less string", { ...githubLiveRecord, url: "github.com/gin-gonic/gin" }],
    ["non-http scheme", { ...githubLiveRecord, url: "javascript://github.com/%0aalert(1)" }],
    ["empty url string", { ...githubLiveRecord, url: "" }],
    ["url is a number", { ...githubLiveRecord, url: 42 }],
    ["url is an object", { ...githubLiveRecord, url: { href: "https://github.com/gin-gonic/gin" } }],
    ["url only nested (input.url), none top-level", { user_name: "gin-gonic", num_stared: 80000, input: { url: "https://github.com/gin-gonic/gin" } }],
  ];
  for (const [why, rec] of ghMirror) {
    const res = checkScraperSubstance(GH, ghText([rec]));
    expect(res.ok === false && /repository/.test(res.reason ?? ""), `MIRROR: ${why} -> FAIL naming "repository" (got ${JSON.stringify(res)})`);
  }
  // Round 2 (review F1): a record that only echoes a github.com URL must not pass.
  const GH_INPUT_URL = "https://github.com/gin-gonic/gin";
  const ghRound2 = [
    ["url only (echo of the probe input)", { url: GH_INPUT_URL }, false],
    ["url + error fields, no user_name", { url: GH_INPUT_URL, error: "", error_code: 300, input: { url: GH_INPUT_URL } }, false],
    ["url + user_name null (live keys, null values)", { ...githubLiveRecord, user_name: null }, false],
    ["url + user_name empty string", { ...githubLiveRecord, user_name: "  " }, false],
    ["user_name only, no url", { user_name: "gin-gonic" }, false],
    ["user_name + off-host url", { user_name: "gin-gonic", url: "https://gitlab.com/gin-gonic/gin" }, false],
    ["url on github + user_name (live 12-01 values)", { url: "https://github.com/gin-gonic/gin/blob/master/context_test.go", user_name: "gin-gonic", user_url: "https://github.com/gin-gonic", error: null, error_code: null, num_stared: null, num_fork: null }, true],
  ];
  for (const [why, rec, wantOk] of ghRound2) {
    const res = checkScraperSubstance(GH, ghText([rec]));
    expect(
      res.ok === wantOk && (wantOk || /repository/.test(res.reason ?? "")),
      `ROUND2 ${wantOk ? "GREEN" : "MIRROR"}: ${why} -> ${wantOk ? "PASS" : "FAIL"} (got ${JSON.stringify(res)})`
    );
  }
  // Round 2 (review F2): the live record arriving via the resume/poll path
  // (github is the slow async platform) -> SLOW; a bare record there -> ③ FAIL.
  {
    const ghProbe = PROBES.find((p) => p.name === "novada_scrape_github");
    const processing = { ok: true, httpStatus: 200, timeMs: 5, text: '## Scrape Results\nplatform: github.com | operation: repository_by_url | records: 0 | source: live\n\nstatus: processing\n⏳ Task still running (task_id=\"gh-r2\") after 45s.', error: null };
    const runPoll = async (pollText) => {
      const calls = [];
      const stub = (name, args) => {
        calls.push({ name, args });
        return Promise.resolve(name === "novada_scrape" && args?.task_id === "gh-r2" ? { ok: true, httpStatus: 200, timeMs: 5, text: pollText, error: null } : processing);
      };
      const row = await runProbe(ghProbe, { callToolFn: stub, delayMs: 0, networkRetryBackoffMs: 0, processingPollMaxAttempts: 4, processingPollIntervalMs: 0, throttleWaitCapMs: 0, sleepFn: async () => {} });
      return { row, polls: calls.filter((c) => c.args?.task_id === "gh-r2").length };
    };
    const good = await runPoll(ghText([githubLiveRecord]));
    expect(good.polls >= 1 && good.row.status === "SLOW" && good.row.domain === "-", `ROUND2 GREEN (resume path): live github record via poll -> SLOW (got ${good.row.status}/${good.row.domain}, polls=${good.polls}, ${good.row.note ?? ""})`);
    const bare = await runPoll(ghText([{ url: GH_INPUT_URL }]));
    expect(bare.polls >= 1 && bare.row.status === "FAIL" && bare.row.domain === "③-backend", `ROUND2 MIRROR (resume path): url-only record via poll -> FAIL ③-backend (got ${bare.row.status}/${bare.row.domain}, polls=${bare.polls})`);
  }
  // Positive host-boundary cases: a subdomain of the platform host and an
  // upper-case host are still the platform (URL parsing lower-cases hosts).
  for (const [why, url] of [["subdomain api.github.com", "https://api.github.com/repos/gin-gonic/gin"], ["upper-case host", "HTTPS://GitHub.com/gin-gonic/gin"], ["plain http", "http://github.com/gin-gonic/gin"]]) {
    const res = checkScraperSubstance(GH, ghText([{ ...githubLiveRecord, url }]));
    expect(res.ok === true, `GREEN host boundary: ${why} -> PASS (got ${JSON.stringify(res)})`);
  }
  // Class invariant: every host-anchored group in SUBSTANCE_TABLE names the
  // SAME host as the PROBES platform that exercises that catalogOpId — the
  // host is declared once per row and can never drift from the probe target.
  for (const [opId, rule] of Object.entries(SUBSTANCE_TABLE)) {
    for (const g of rule.groups.filter((x) => !Array.isArray(x))) {
      const platforms = [...new Set(PROBES.filter((p) => p.catalogOpId === opId).map((p) => p.platform))];
      expect(platforms.length > 0 && platforms.every((pl) => pl === g.host), `SUBSTANCE_TABLE["${opId}"] onHost host "${g.host}" === its PROBES platform(s) ${JSON.stringify(platforms)}`);
    }
  }
  expect(Object.values(SUBSTANCE_TABLE).some((r) => r.groups.some((x) => !Array.isArray(x))), "at least one SUBSTANCE_TABLE row uses a host-anchored group (github) — the invariant above is not vacuous");
  // Only the FIRST record is judged (unchanged contract): a bare first record fails even if later ones are real.
  {
    const res = checkScraperSubstance(GH, ghText([{ error: "x", error_code: "500" }, githubLiveRecord]));
    expect(res.ok === false, `MIRROR: bare FIRST record fails even when a later record is real (got ${JSON.stringify(res)})`);
  }

  console.log("");
  if (failureCount > 0) {
    console.error(`[selftest] FAILED: ${failureCount} assertion(s) did not hold.`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `[selftest] OK — ${scenarios.length + 8} assertion group(s) passed, ${results.length} probe(s) attempted, 0 crashes.`
  );
  process.exitCode = 0;
}

main().catch((err) => {
  console.error(`[selftest] FATAL (the pipeline crashed — this is exactly what this self-test exists to catch): ${err?.stack || err}`);
  process.exitCode = 1;
});
