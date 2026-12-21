// monitoring/docs-drift/fixtures.test.mjs
// Today's saved pages (fixtures/live-2026-12-21) must be RED with the expected items;
// a corrected sample (fixtures/corrected-sample) must be GREEN — and not vacuously.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildReport, renderText } from "./docs-drift.mjs";
import { loadSnapshot } from "./source.mjs";
import { loadSurfaceTruth } from "./surface-counts.mjs";
import { REQUIRED_PAGES } from "./pages.mjs";
import { CREDENTIAL_PARAMS } from "./rules.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIVE = path.join(HERE, "fixtures", "live-2026-12-21");
const CORRECTED = path.join(HERE, "fixtures", "corrected-sample");
const TRUTH = loadSurfaceTruth();
const NOW = new Date("2026-12-21T12:00:00Z");

const SIX_CLIENTS = ["claude-desktop", "cursor", "vs-code", "claude-code", "windsurf", "chatgpt-and-openai-api"];

function report(dir, mutate) {
  const loaded = loadSnapshot(dir);
  if (mutate) loaded.pages = loaded.pages.map((p) => ({ ...p, body: p.body == null ? p.body : mutate(p.body, p) }));
  assert.ok(loaded.truth, `${path.basename(dir)}/pages.json records the truth of its capture day`);
  return buildReport({ loaded, truth: loaded.truth, now: NOW });
}

test("each snapshot records the truth of its capture day, in the shape loadSurfaceTruth() returns", () => {
  // Frozen pages are judged against frozen truth, so a later tool-count change does not
  // break these tests; the weekly --live run is what compares the docs with today's data.
  for (const dir of [LIVE, CORRECTED]) {
    const recorded = loadSnapshot(dir).truth;
    assert.deepEqual(Object.keys(recorded.counts).sort(), Object.keys(TRUTH.counts).sort());
    for (const v of Object.values(recorded.counts)) assert.ok(Number.isInteger(v) && v > 0);
    assert.equal(recorded.endpointOrigin, TRUTH.endpointOrigin);
  }
});

test("today's snapshot: RED (drift, exit 1), every page fetched and parsed", () => {
  const r = report(LIVE);
  assert.equal(r.status, "drift");
  assert.equal(r.exitCode, 1);
  assert.equal(r.summary.failed, 0);
  assert.equal(r.findings.filter((f) => f.rule === "R5").length, 0);
  for (const req of REQUIRED_PAGES) assert.ok(r.pages.some((p) => p.path === req.path), `required page ${req.path} in snapshot`);
});

test("today's snapshot: every credential-in-URL occurrence is an R1 item (independent count)", () => {
  const r = report(LIVE);
  const tokenRe = new RegExp(`[?&](?:${CREDENTIAL_PARAMS.join("|")})=`, "gi");
  let independent = 0;
  for (const f of readdirSync(path.join(LIVE, "pages"))) independent += (readFileSync(path.join(LIVE, "pages", f), "utf8").match(tokenRe) || []).length;
  const r1 = r.findings.filter((f) => f.rule === "R1");
  assert.ok(independent > 0, "the frozen snapshot contains ?apikey= occurrences");
  assert.equal(r1.length, independent);
});

test("today's snapshot: each ?apikey= line on the six client pages (EN) is listed", () => {
  const r = report(LIVE);
  const meta = JSON.parse(readFileSync(path.join(LIVE, "pages.json"), "utf8")).pages;
  for (const slug of SIX_CLIENTS) {
    const page = meta.find((p) => p.path === `/novada/ai/integrations/${slug}`);
    const lines = readFileSync(path.join(LIVE, "pages", page.file), "utf8").split("\n");
    const expected = lines.flatMap((l, i) => (l.match(/[?&]apikey=/g) || []).map(() => i + 1));
    assert.ok(expected.length > 0, `${slug} teaches ?apikey= today`);
    const got = r.findings.filter((f) => f.rule === "R1" && f.pagePath === page.path).map((f) => f.line);
    assert.deepEqual(got, expected, slug);
  }
});

test("today's snapshot: R4 flags the ChatGPT connector's 'roughly 30 tools' (EN + 中文), nothing else", () => {
  const r = report(LIVE);
  const r4 = r.findings.filter((f) => f.rule === "R4").map((f) => `${f.pagePath}:${f.line}`);
  assert.deepEqual(r4, [
    "/novada/ai/integrations/chatgpt-and-openai-api:90",
    "/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/chatgpt-yu-openai-api:90",
  ]);
  assert.ok(r.findings.filter((f) => f.rule === "R4").every((f) => f.message.includes(`live count is ${loadSnapshot(LIVE).truth.counts.openai}`)));
});

test("today's snapshot: report text is deterministic and names the could-not-run/RED state", () => {
  const a = renderText(report(LIVE));
  const b = renderText(report(LIVE));
  assert.equal(a, b);
  assert.match(a, /^docs-drift report — 2026-12-21 \(UTC\)/);
  assert.match(a, /status: RED — docs teach a broken or stale setup — exit 1/);
});

test("corrected sample: GREEN, exit 0, covers every required page", () => {
  const r = report(CORRECTED);
  assert.deepEqual(r.findings, []);
  assert.equal(r.status, "green");
  assert.equal(r.exitCode, 0);
  for (const req of REQUIRED_PAGES) assert.ok(r.pages.some((p) => p.path === req.path), `required page ${req.path} in corrected sample`);
});

test("corrected sample is not vacuously green: putting the old mistakes back turns it RED", () => {
  const noBearer = report(CORRECTED, (body) => body.replace(/"Bearer your_key"/g, '"your_key"'));
  assert.ok(noBearer.findings.filter((f) => f.rule === "R3").length >= 4, "R3 sees the Bearer headers in the corrected pages");
  const urlKey = report(CORRECTED, (body) => body.replace(/"https:\/\/mcp\.novada\.com\/mcp"/g, '"https://mcp.novada.com/mcp?apikey=your_key"'));
  assert.ok(urlKey.findings.filter((f) => f.rule === "R1").length >= 6, "R1 sees the endpoint URLs in the corrected pages");
  const sse = report(CORRECTED, (body) => body.replace(/https:\/\/mcp\.novada\.com\/mcp\b/g, "https://mcp.novada.com/sse"));
  assert.ok(sse.findings.filter((f) => f.rule === "R2").length >= 6, "R2 sees the endpoint URLs in the corrected pages");
});
