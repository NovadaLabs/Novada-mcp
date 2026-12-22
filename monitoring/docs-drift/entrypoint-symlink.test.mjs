/**
 * 0.9.59 integration fix I7 (RV-review F3): the "run main() only when executed directly" guards
 * in scripts/check-hosted-drift.mjs, docs-drift.mjs and notify.mjs compared the raw argv path
 * with the realpath in import.meta.url. Invoked through a symlinked path (macOS /tmp ->
 * /private/tmp, a symlinked checkout) main() never ran and the process exited 0 with NO output:
 * the drift gate "passed" without checking, docs-drift said 0 for a RED input.
 * Each script is run here through a symlink to the repo root; mirror: the real path gives the
 * same exit code and output. Offline: --snapshot input, notify outside GitHub Actions (stub).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, symlinkSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");
const SNAPSHOT = join(HERE, "fixtures", "live-2026-12-21");
let dir, link, report;

before(() => {
  dir = mkdtempSync(join(tmpdir(), "i0959-symlink-"));
  link = join(dir, "repo-link");
  symlinkSync(REPO, link, "dir");
  report = join(dir, "report.json");
});
after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

function runVia(root, rel, args = []) {
  const env = { ...process.env };
  delete env.GITHUB_ACTIONS; // notify.mjs must stay a stub here
  const r = spawnSync(process.execPath, [join(root, rel), ...args], { encoding: "utf8", env, timeout: 120_000 });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

test("I7: scripts/check-hosted-drift.mjs through a symlinked path runs the gate (output, exit 0) — same as the real path", () => {
  const viaLink = runVia(link, "scripts/check-hosted-drift.mjs");
  const viaReal = runVia(REPO, "scripts/check-hosted-drift.mjs");
  assert.equal(viaReal.code, 0, viaReal.out);
  assert.match(viaReal.out, /\[check-hosted-drift\] OK/);
  assert.equal(viaLink.code, viaReal.code);
  assert.match(viaLink.out, /\[check-hosted-drift\] OK/, `symlinked invocation produced: ${JSON.stringify(viaLink.out.slice(0, 200))}`);
  assert.equal(viaLink.out, viaReal.out);
});

test("I7: docs-drift.mjs --snapshot live-2026-12-21 through a symlinked path still exits 1 (RED) with findings — same as the real path", () => {
  assert.ok(existsSync(SNAPSHOT));
  const viaLink = runVia(link, "monitoring/docs-drift/docs-drift.mjs", ["--snapshot", SNAPSHOT, "--json-out", report]);
  const viaReal = runVia(REPO, "monitoring/docs-drift/docs-drift.mjs", ["--snapshot", SNAPSHOT]);
  assert.equal(viaReal.code, 1, viaReal.out.slice(0, 400));
  assert.equal(viaLink.code, 1, `symlinked invocation exit ${viaLink.code}, output ${JSON.stringify(viaLink.out.slice(0, 200))}`);
  assert.ok(viaLink.out.length > 0 && viaLink.out === viaReal.out, "same report text through both paths");
  assert.ok(existsSync(report), "the symlinked run wrote its --json-out report");
});

test("I7: notify.mjs through a symlinked path runs (stub outside Actions) — same as the real path", () => {
  if (!existsSync(report)) runVia(REPO, "monitoring/docs-drift/docs-drift.mjs", ["--snapshot", SNAPSHOT, "--json-out", report]);
  const viaLink = runVia(link, "monitoring/docs-drift/notify.mjs", ["--report", report]);
  const viaReal = runVia(REPO, "monitoring/docs-drift/notify.mjs", ["--report", report]);
  assert.match(viaReal.out, /STUB/, viaReal.out.slice(0, 300));
  assert.match(viaLink.out, /STUB/, `symlinked invocation produced: ${JSON.stringify(viaLink.out.slice(0, 200))}`);
  assert.equal(viaLink.code, viaReal.code);
});
