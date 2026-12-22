// monitoring/docs-drift/docs-drift.test.mjs
// Error paths and the workflow path: a network failure must be RED "could not run"
// and reach the DingTalk notifier (mocked); outside GitHub Actions the notifier is a stub.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { run, EXIT } from "./docs-drift.mjs";
import { notifyProblem, reportProblem, buildMessage } from "./notify.mjs";
import { REQUIRED_PAGES } from "./pages.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const NOW = new Date("2026-12-21T12:00:00Z");
const ACTIONS_ENV = { GITHUB_ACTIONS: "true", DINGTALK_WEBHOOK_URL: "https://oapi.dingtalk.com/robot/send?access_token=TEST_ONLY" };

const failingFetch = async () => {
  throw new TypeError("fetch failed (simulated network outage)");
};

function dingtalkMock() {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ errcode: 0, errmsg: "ok" }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, fetchFn };
}

test("network failure → RED 'could not run' (exit 2), every page listed as not checked", async () => {
  const { report, text } = await run({ args: { live: true }, fetchImpl: failingFetch, now: NOW });
  assert.equal(report.status, "could-not-run");
  assert.equal(report.exitCode, EXIT.COULD_NOT_RUN);
  assert.match(text, /status: RED — could not run/);
  assert.ok(report.findings.every((f) => f.rule === "R5"));
  assert.ok(report.findings.some((f) => /page index not loaded/.test(f.message)), "index failure reported");
  for (const req of REQUIRED_PAGES) {
    assert.ok(report.findings.some((f) => f.pagePath === req.path && /fetch failed/.test(f.message)), `${req.path} reported as not fetched`);
  }
  assert.equal(report.summary.fetched, 0);
});

test("network failure → the workflow's notifier sends one DingTalk 'could not run' message (mocked transport)", async () => {
  const { report } = await run({ args: { live: true }, fetchImpl: failingFetch, now: NOW });
  const mock = dingtalkMock();
  const res = await notifyProblem({ report, env: ACTIONS_ENV, fetchFn: mock.fetchFn, log: () => {} });
  assert.equal(res.ok, true);
  assert.equal(mock.calls.length, 1);
  assert.match(mock.calls[0].url, /^https:\/\/oapi\.dingtalk\.com\/robot\/send\?/);
  assert.match(mock.calls[0].body.markdown.title, /巡检未能运行/);
});

test("notifier outside GitHub Actions is a no-op stub: no transport call", async () => {
  const { report } = await run({ args: { live: true }, fetchImpl: failingFetch, now: NOW });
  const mock = dingtalkMock();
  const res = await notifyProblem({ report, env: { DINGTALK_WEBHOOK_URL: ACTIONS_ENV.DINGTALK_WEBHOOK_URL }, fetchFn: mock.fetchFn, log: () => {} });
  assert.equal(res.stubbed, true);
  assert.equal(mock.calls.length, 0);
});

test("notifier is problems-only: a green report sends nothing even inside Actions", async () => {
  const mock = dingtalkMock();
  const green = { status: "green", date: "2026-12-21", pages: [{ path: "/x" }], findings: [] };
  assert.equal(reportProblem(green), null);
  const res = await notifyProblem({ report: green, env: ACTIONS_ENV, fetchFn: mock.fetchFn, log: () => {} });
  assert.equal(res.skipped, "green");
  assert.equal(mock.calls.length, 0);
});

test("notifier fails loudly inside Actions when the webhook secret is missing", async () => {
  const res = await notifyProblem({ report: { status: "drift", pages: [{}], findings: [{ rule: "R1", page: "p", message: "m" }] }, env: { GITHUB_ACTIONS: "true" }, log: () => {} });
  assert.equal(res.ok, false);
  assert.equal(res.error, "missing-webhook-url");
});

test("drift message lists the findings; zero pages is never reported as healthy", () => {
  const drift = { status: "drift", date: "2026-12-21", pages: [{}, {}], findings: [{ rule: "R1", pagePath: "/novada/ai/integrations/cursor", line: 29, message: "credential in URL query (?apikey=)", excerpt: '"url": "https://mcp.novada.com/mcp?apikey=your_key"' }] };
  const m = buildMessage(drift);
  assert.match(m.title, /文档教了错误配置 1 处/);
  assert.match(m.text, /\/novada\/ai\/integrations\/cursor:29/);
  assert.equal(reportProblem({ status: "green", pages: [], findings: [] }), "could-not-run");
});

test("one page failing while the rest load → still RED could-not-run, other pages still checked", async () => {
  const pageBody = "# Page\n\nAll good: `https://mcp.novada.com/mcp`\n";
  const index = REQUIRED_PAGES.map((p) => `- [x](https://developer.novada.com${p.path}.md)`).join("\n");
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith("llms.txt")) return new Response(index, { status: 200, headers: { "content-type": "text/markdown" } });
    if (u.includes("/cursor.md")) return new Response("not found", { status: 404, headers: { "content-type": "text/html" } });
    return new Response(pageBody, { status: 200, headers: { "content-type": "text/markdown; charset=utf-8" } });
  };
  const { report } = await run({ args: { live: true }, fetchImpl, now: NOW });
  assert.equal(report.status, "could-not-run");
  assert.deepEqual(report.findings.map((f) => `${f.rule} ${f.pagePath}`), REQUIRED_PAGES.filter((p) => p.path.endsWith("/cursor")).map((p) => `R5 ${p.path}`));
  assert.equal(report.summary.fetched, REQUIRED_PAGES.length - 2);
});

test("a redirect to a host off the allow-list is refused, not followed → R5", async () => {
  const fetchImpl = async () => new Response("", { status: 302, headers: { location: "https://evil.example.com/page.md" } });
  const { report } = await run({ args: { live: true }, fetchImpl, now: NOW });
  assert.equal(report.status, "could-not-run");
  assert.ok(report.findings.some((f) => /not on the docs-drift allow-list/.test(f.message)));
});

test("report date is the UTC calendar day of the run (today 2026-12-21)", async () => {
  const dir = path.join(HERE, "fixtures", "corrected-sample");
  const late = await run({ args: { snapshot: dir }, now: new Date("2026-12-21T23:59:59Z") });
  const next = await run({ args: { snapshot: dir }, now: new Date("2026-12-22T00:00:00Z") });
  assert.equal(late.report.date, "2026-12-21");
  assert.equal(next.report.date, "2026-12-22");
});

// ── the workflow path, as separate processes with the same commands the workflow runs ──
test("workflow path (CLI): network failure → exit 2 + report file → notify.mjs posts once to the mocked DingTalk", () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "docs-drift-"));
  const failStub = path.join(tmp, "fail-fetch.mjs");
  writeFileSync(failStub, 'globalThis.fetch = async () => { throw new TypeError("fetch failed (simulated)"); };\n');
  const captureFile = path.join(tmp, "dingtalk-calls.jsonl");
  const captureStub = path.join(tmp, "capture-fetch.mjs");
  writeFileSync(
    captureStub,
    `import { appendFileSync } from "node:fs";\n` +
      `globalThis.fetch = async (url, init) => { appendFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ url: String(url), body: JSON.parse(init.body) }) + "\\n"); ` +
      `return new Response(JSON.stringify({ errcode: 0, errmsg: "ok" }), { status: 200, headers: { "content-type": "application/json" } }); };\n`
  );
  const reportFile = path.join(tmp, "docs-drift-report.json");
  const baseEnv = { PATH: process.env.PATH, HOME: process.env.HOME };

  const check = spawnSync(process.execPath, ["--import", pathToFileURL(failStub).href, "monitoring/docs-drift/docs-drift.mjs", "--live", "--json-out", reportFile], { cwd: REPO, env: baseEnv, encoding: "utf8" });
  assert.equal(check.status, 2, check.stderr);
  assert.match(check.stdout, /could not run/);
  assert.ok(existsSync(reportFile));

  const notify = spawnSync(process.execPath, ["--import", pathToFileURL(captureStub).href, "monitoring/docs-drift/notify.mjs", "--report", reportFile], { cwd: REPO, env: { ...baseEnv, ...ACTIONS_ENV }, encoding: "utf8" });
  assert.equal(notify.status, 0, notify.stderr);
  const calls = readFileSync(captureFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(calls.length, 1);
  assert.match(calls[0].body.markdown.title, /巡检未能运行/);

  const stubRun = spawnSync(process.execPath, ["monitoring/docs-drift/notify.mjs", "--report", reportFile], { cwd: REPO, env: baseEnv, encoding: "utf8" });
  assert.equal(stubRun.status, 0);
  assert.match(stubRun.stdout, /STUB \(not running in GitHub Actions\)/);
});

test("CLI exit codes: today's snapshot 1, corrected sample 0, bad arguments 2", () => {
  const cli = (args) => spawnSync(process.execPath, ["monitoring/docs-drift/docs-drift.mjs", ...args], { cwd: REPO, encoding: "utf8" });
  assert.equal(cli(["--snapshot", "monitoring/docs-drift/fixtures/live-2026-12-21"]).status, 1);
  assert.equal(cli(["--snapshot", "monitoring/docs-drift/fixtures/corrected-sample"]).status, 0);
  assert.equal(cli(["--bogus"]).status, 2);
  assert.equal(cli(["--snapshot", "/nonexistent/dir"]).status, 2);
});

// ── 0.9.59 integration fix I8 (RV-review F4) ─────────────────────────────────────────────
// An excerpt is raw docs text wrapped in ONE markdown code span in the DingTalk alert. A backtick
// inside it closed the span early, so markdown after it (a link) rendered live.
const I8_RULE_LINE = (f) => `- **${f.rule}** ${f.pagePath ?? f.page}${f.line ? `:${f.line}` : ""} — ${f.message}${f.excerpt ? ` \`${f.excerpt}\`` : ""}`; // pre-fix format, reference only
function i8Rendered(f) {
  const text = buildMessage({ status: "drift", date: "2026-12-21", pages: [{}], findings: [f] }).text;
  return text.split("\n").find((l) => l.startsWith(`- **${f.rule}**`));
}

test("I8: a docs line with its own backticks and a markdown link stays inside ONE code span in the alert", async () => {
  const { excerptOf } = await import("./rules.mjs");
  const docsLine = "Use `https://mcp.novada.com/mcp?apikey=YOUR_KEY` or [Fix it here](https://example.invalid/phish) @all";
  const message = "credential in URL query (?apikey=)";
  const f = { rule: "R1", pagePath: "/x.md", line: 1, message, excerpt: excerptOf(docsLine, 0) };
  const rendered = i8Rendered(f);
  const span = rendered.slice(rendered.indexOf(` — ${message} `) + ` — ${message} `.length);
  assert.match(span, /^`[^`]*`$/, `excerpt must be exactly one code span: ${span}`);
  assert.ok(span.includes("[Fix it here](https://example.invalid/phish)"), "the link text is inside the span (inert), not after it");
  assert.equal((rendered.match(/`/g) || []).length, 2, "only the two span delimiters remain");
});

test("I8 mirror: today's 36 live findings render unchanged, except a backtick inside an excerpt becomes '", async () => {
  const { report } = await run({ args: { snapshot: path.join(HERE, "fixtures", "live-2026-12-21") }, now: NOW });
  assert.equal(report.findings.length, 36);
  let identical = 0;
  let substituted = 0;
  for (const f of report.findings) {
    const rendered = i8Rendered(f);
    if (!String(f.excerpt ?? "").includes("`")) {
      assert.equal(rendered, I8_RULE_LINE(f));
      identical += 1;
    } else {
      assert.equal(rendered, I8_RULE_LINE({ ...f, excerpt: f.excerpt.replace(/`/g, "'") }));
      assert.match(rendered, /`[^`]*`$/);
      substituted += 1;
    }
  }
  assert.equal(identical + substituted, 36);
  assert.ok(identical > 0 && substituted > 0, `identical=${identical} substituted=${substituted}`);
});

// ── 0.9.59 integration fix I14 (RV-review R2-4) ──────────────────────────────────────────
// Same class as I8, outside the code span: R3 puts a header value taken from the docs page
// into f.message, and buildMessage wrote f.message as live markdown, so a docs line
// {"Authorization": "[Fix it](https://example.invalid/p)"} became a live link in the alert.
// Every finding field written outside the excerpt span is now inert ([ ] become ［ ］, ` becomes ').
const I14_INERT = (s) => String(s).replace(/`/g, "'").replace(/\[/g, "［").replace(/\]/g, "］");

test("I14: a docs header value with a markdown link renders no live link in the alert (synthetic R3 line, full run)", async () => {
  const pageBody = [
    "# Page",
    "",
    "```json",
    '{"Authorization": "[Fix it](https://example.invalid/p)"}',
    "```",
    "",
  ].join("\n");
  const index = REQUIRED_PAGES.map((p) => `- [x](https://developer.novada.com${p.path}.md)`).join("\n");
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith("llms.txt")) return new Response(index, { status: 200, headers: { "content-type": "text/markdown" } });
    return new Response(pageBody, { status: 200, headers: { "content-type": "text/markdown; charset=utf-8" } });
  };
  const { report } = await run({ args: { live: true }, fetchImpl, now: NOW });
  const r3 = report.findings.filter((f) => f.rule === "R3");
  assert.ok(r3.length > 0, "the synthetic line is an R3 finding");
  assert.ok(r3[0].message.includes("[Fix it](https://example.invalid/p)"), "the page text reaches f.message (precondition)");
  const text = buildMessage(report).text;
  const lines = text.split("\n").filter((l) => l.startsWith("- **R3**"));
  assert.ok(lines.length > 0);
  for (const line of lines) {
    const outside = line.replace(/ `[^`]*`$/, ""); // everything but the excerpt code span
    assert.ok(!outside.includes("["), `no '[' outside the code span: ${line}`);
    assert.ok(!outside.includes("]("), `no '](' outside the code span: ${line}`);
    assert.ok(!outside.includes("`"), `no backtick outside the code span: ${line}`);
    assert.ok(outside.includes("［Fix it］(https://example.invalid/p)"), "the text stays readable, inert");
    assert.match(line, / `[^`]*`$/, "the excerpt is still exactly one code span at the end");
  }
});

test("I14 mirror: today's 36 live findings render unchanged apart from the neutralised characters", async () => {
  const { report } = await run({ args: { snapshot: path.join(HERE, "fixtures", "live-2026-12-21") }, now: NOW });
  assert.equal(report.findings.length, 36);
  let changed = 0;
  for (const f of report.findings) {
    const rendered = i8Rendered(f);
    const expected = I8_RULE_LINE({
      ...f,
      rule: I14_INERT(f.rule),
      pagePath: I14_INERT(f.pagePath ?? f.page),
      message: I14_INERT(f.message),
      excerpt: f.excerpt == null ? f.excerpt : String(f.excerpt).replace(/`/g, "'"),
    });
    assert.equal(rendered, expected);
    if (I14_INERT(f.message) !== f.message || I14_INERT(f.pagePath ?? f.page) !== (f.pagePath ?? f.page)) changed += 1;
  }
  // Report how many lines the neutralisation touched (0 is fine: then the 36 lines are byte-identical to I8's).
  console.log(`I14 mirror: ${changed} of 36 findings had a neutralised character outside the code span`);
});
