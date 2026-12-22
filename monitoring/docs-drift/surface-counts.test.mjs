// monitoring/docs-drift/surface-counts.test.mjs
// R4's numbers are read from repo data on every run — proven by reading the data
// independently, by editing a copy of it, and by scanning the rule source for literals.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadSurfaceTruth, REPO_ROOT } from "./surface-counts.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SURFACES = path.join(REPO_ROOT, "config", "surfaces.json");
const SURFACE_TS = path.join(REPO_ROOT, "hosted-server", "vercel", "api", "_surface.ts");

test("counts equal an independent read of config/surfaces.json and _surface.ts", () => {
  const { counts, endpointPaths } = loadSurfaceTruth();
  const manifest = JSON.parse(readFileSync(SURFACES, "utf8"));
  assert.equal(counts.hosted, manifest.surfaces.hosted.tools.length);
  assert.equal(counts.openai, manifest.surfaces.openai.tools.length);
  const ts = readFileSync(SURFACE_TS, "utf8");
  const claudeBlock = ts.slice(ts.indexOf("export const CLAUDE_SURFACE_TOOLS"), ts.indexOf("]);", ts.indexOf("export const CLAUDE_SURFACE_TOOLS")));
  assert.equal(counts.claude, (claudeBlock.match(/"novada_[a-z0-9_]+"/g) || []).length);
  assert.ok(endpointPaths.includes("/mcp"));
  const rulesStart = ts.indexOf("export const SURFACE_PATH_RULES");
  const rulesBlock = ts.slice(rulesStart, ts.indexOf("];", rulesStart));
  const declared = [...rulesBlock.matchAll(/\{\s*path:\s*"(\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(declared.length > 0);
  assert.deepEqual(endpointPaths, ["/mcp", ...declared]);
});

test("registry invariant: local = hosted + hosted-hidden (surfaces.json $comment)", () => {
  const { counts } = loadSurfaceTruth();
  assert.equal(counts.local, counts.hosted + counts.hostedHidden);
});

test("editing a copy of the repo data changes the truth: counts come from data, not code", () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "docs-drift-truth-"));
  mkdirSync(path.join(tmp, "config"), { recursive: true });
  mkdirSync(path.join(tmp, "hosted-server", "vercel", "api"), { recursive: true });
  const manifest = JSON.parse(readFileSync(SURFACES, "utf8"));
  manifest.surfaces.hosted.tools = manifest.surfaces.hosted.tools.slice(1);
  manifest.surfaces.openai.tools = manifest.surfaces.openai.tools.slice(2);
  writeFileSync(path.join(tmp, "config", "surfaces.json"), JSON.stringify(manifest));
  const ts = readFileSync(SURFACE_TS, "utf8").replace(
    /(export const SURFACE_PATH_RULES[^=]*=\s*\[)/,
    `$1\n  { path: "/test-surface/mcp", surface: "claude" },`
  );
  writeFileSync(path.join(tmp, "hosted-server", "vercel", "api", "_surface.ts"), ts);

  const real = loadSurfaceTruth();
  const edited = loadSurfaceTruth({ root: tmp });
  assert.equal(edited.counts.hosted, real.counts.hosted - 1);
  assert.equal(edited.counts.openai, real.counts.openai - 2);
  assert.ok(edited.endpointPaths.includes("/test-surface/mcp"));
});

test("no live tool count is typed into the rule or runner source", () => {
  const { counts } = loadSurfaceTruth();
  for (const file of ["rules.mjs", "docs-drift.mjs", "extract.mjs", "pages.mjs"]) {
    const src = readFileSync(path.join(HERE, file), "utf8");
    for (const [name, value] of Object.entries(counts)) {
      if (value < 10) continue; // single digits appear as ordinary code constants
      assert.ok(!new RegExp(`(?<![\\w.])${value}(?![\\w.])`).test(src), `${file} contains the literal ${value} (${name} count)`);
    }
  }
});
