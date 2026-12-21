// monitoring/docs-drift/workflow.test.mjs
// Reads .github/workflows/docs-drift.yml as text (no YAML dependency, same convention as
// monitoring/dingtalk/workflow.test.mjs) and asserts the wiring the check depends on:
// weekly + manual only, alert only when RED, no Novada key anywhere in the job.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const WF = readFileSync(path.join(REPO, ".github", "workflows", "docs-drift.yml"), "utf8");
const TESTS_WF = readFileSync(path.join(REPO, ".github", "workflows", "dingtalk-monitor-tests.yml"), "utf8");

/** Split the steps of the single job into {name, body} chunks by "      - " items. */
function steps(raw) {
  const start = raw.indexOf("    steps:\n");
  assert.ok(start !== -1, "job has steps");
  return raw
    .slice(start)
    .split(/\n {6}- /)
    .slice(1)
    .map((body) => ({ name: (body.match(/^name:\s*(.+)$/m) || body.match(/^uses:\s*(.+)$/m) || [null, ""])[1].trim(), body }));
}

test("triggers: weekly schedule + manual dispatch, never push/pull_request", () => {
  const on = WF.slice(WF.indexOf("\non:"), WF.indexOf("\nconcurrency:"));
  assert.match(on, /workflow_dispatch:/);
  const crons = [...on.matchAll(/cron:\s*"([^"]+)"/g)].map((m) => m[1].split(/\s+/));
  assert.equal(crons.length, 1);
  const [min, hour, dom, mon, dow] = crons[0];
  assert.ok(/^\d+$/.test(min) && /^\d+$/.test(hour), "fixed minute and hour");
  assert.equal(dom, "*");
  assert.equal(mon, "*");
  assert.match(dow, /^[0-6]$/, "exactly one day per week");
  assert.ok(!/^\s*(push|pull_request):/m.test(on));
});

test("check step records the exit code and never fails the job by itself", () => {
  const check = steps(WF).find((s) => /docs-drift\.mjs/.test(s.body));
  assert.ok(check, "a step runs docs-drift.mjs");
  assert.match(check.body, /id:\s*check/);
  assert.match(check.body, /node monitoring\/docs-drift\/docs-drift\.mjs --live --json-out docs-drift-report\.json/);
  assert.match(check.body, /echo "exit=\$code" >> "\$GITHUB_OUTPUT"/);
});

test("DingTalk is called only when the check is not green, with the webhook secrets", () => {
  const notify = steps(WF).filter((s) => /notify\.mjs/.test(s.body));
  assert.equal(notify.length, 1);
  const body = notify[0].body;
  assert.match(body, /if:\s*\$\{\{\s*!cancelled\(\) && steps\.check\.outputs\.exit != '0'\s*\}\}/);
  assert.match(body, /node monitoring\/docs-drift\/notify\.mjs --report docs-drift-report\.json/);
  for (const v of ["DINGTALK_WEBHOOK_URL", "DINGTALK_SECRET", "DINGTALK_KEYWORD"]) assert.match(body, new RegExp(`${v}: \\$\\{\\{ secrets\\.${v} \\}\\}`));
});

test("a RED run also fails the job (visible in Actions), a green run does not", () => {
  const fail = steps(WF).find((s) => /exit 1/.test(s.body));
  assert.ok(fail);
  assert.match(fail.body, /if:\s*\$\{\{\s*!cancelled\(\) && steps\.check\.outputs\.exit != '0'\s*\}\}/);
});

test("no Novada key reaches this job; canonical-repo self-guard; read-only token", () => {
  assert.ok(!/NOVADA_[A-Z_]*KEY|secrets\.NOVADA/.test(WF), "no Novada API key in the workflow");
  assert.match(WF, /if: github\.repository == 'NovadaLabs\/Novada-mcp'/);
  assert.match(WF, /permissions:\n {2}contents: read/);
});

test("the offline tests run in CI on changes to this check or the data it reads", () => {
  assert.match(TESTS_WF, /node --test monitoring\/docs-drift\/\*\.test\.mjs/);
  for (const p of ["monitoring/docs-drift/**", ".github/workflows/docs-drift.yml", "config/surfaces.json", "hosted-server/vercel/api/_surface.ts", "scripts/check-hosted-drift.mjs"]) {
    assert.equal(TESTS_WF.split(`- "${p}"`).length - 1, 2, `${p} in both push and pull_request path filters`);
  }
});
