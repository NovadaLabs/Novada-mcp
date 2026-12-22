/**
 * Byte-identity guard for the EXISTING surfaces (Claude-surface work, 2026-12-11).
 *
 * The fixtures under fixtures/surface-snapshots/ were captured from the
 * untouched base (origin/main 67db91ed) with WRITE_SURFACE_SNAPSHOT=1. This
 * test re-captures the same raw HTTP bodies from the current build and
 * requires them to be byte-identical:
 *   - default surface, API-key bearer:      initialize + tools/list on /mcp
 *   - default surface, OAuth (claude.ai):   initialize + tools/list on /mcp
 *   - openai surface, OAuth (chatgpt.com):  initialize + tools/list on /mcp
 * A change that drifts either surface (a shared description edit, a schema
 * tweak, a new instructions line) fails here. serverInfo.version is compared
 * as <VERSION> so release bumps do not fail it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DIST_SERVER, FAKE_API_KEY, CHATGPT_REDIRECT, CLAUDE_AI_REDIRECT, INIT_PARAMS,
  startHostedServer, oauthToken, rpc,
} from "./support/surface-harness.mjs";

// serverInfo.version ("X.Y.Z-hosted", or "X.Y.Z.t1-hosted" for a server-only
// HOSTED_BUILD deploy) changes on every release; compare it as
// <VERSION> (same convention as scripts/golden/baseline) so a version bump does
// not fail the byte-identity guard. Exactly one occurrence in initialize, none in
// tools/list — asserted, so the normalisation can never hide other drift.
const HOSTED_VERSION_RE = /"version":"\d+\.\d+\.\d+(?:\.[0-9A-Za-z]+)?-hosted"/g; // X.Y.Z-hosted or X.Y.Z.<HOSTED_BUILD>-hosted
function normaliseVersion(text, method) {
  const n = (text.match(HOSTED_VERSION_RE) || []).length;
  assert.equal(n, method === "initialize" ? 1 : 0, `${method}: expected ${method === "initialize" ? 1 : 0} serverInfo.version, got ${n}`);
  return text.replace(HOSTED_VERSION_RE, '"version":"<VERSION>"');
}

// 0.9.59 I6 (RV-review F2): Lane T's availability notices are dated. From day 31 after `since`
// (2027-01-21 for the 2026-12-21 rows) the same row renders in the "stale" wording, so a byte-identity
// guard read against the wall clock would go red with no code change. The stale head is compared as the
// active head; the date and reason stay verbatim, so every other drift still fails. The raw counts are
// asserted per pinned date below, so the normalisation can never hide a missing or extra notice.
const STALE_NOTICE_RE = /⚠️ Flagged temporarily unavailable on (\d{4}-\d{2}-\d{2}): ((?:[^"\\]|\\.)*?)\. Not re-checked since, so it may work again\./g;
const ACTIVE_NOTICE_RE = /⚠️ Temporarily unavailable since \d{4}-\d{2}-\d{2}: /g;
function normaliseAvailabilityNotice(text) {
  return text.replace(STALE_NOTICE_RE, "⚠️ Temporarily unavailable since $1: $2.");
}
const countOf = (text, re) => (text.match(re) || []).length;

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "surface-snapshots");
const FAKE_DATE = join(dirname(fileURLToPath(import.meta.url)), "support", "fake-date.mjs");
const WRITE = process.env.WRITE_SURFACE_SNAPSHOT === "1";

test("serverInfo.version normalisation covers release and server-only build versions", () => {
  for (const v of ["0.9.56-hosted", "0.9.32.t1-hosted"]) {
    assert.equal(
      normaliseVersion(`{"serverInfo":{"name":"novada-mcp","version":"${v}"}}`, "initialize"),
      '{"serverInfo":{"name":"novada-mcp","version":"<VERSION>"}}',
    );
  }
  assert.throws(() => normaliseVersion('{"version":"0.9.56-hosted"}', "tools/list"));
  assert.throws(() => normaliseVersion('{"a":{"version":"0.9.56-hosted"},"b":{"version":"0.9.56-hosted"}}', "initialize"));
});

test("I6: availability-notice normalisation maps the stale head to the active head, nothing else", () => {
  const reason = "web_search failed 5 of 5 live calls (upstream code 10000)";
  const active = `"description":"⚠️ Temporarily unavailable since 2026-12-21: ${reason}. Working alternative: x.\\n\\nBody"`;
  const stale = `"description":"⚠️ Flagged temporarily unavailable on 2026-12-21: ${reason}. Not re-checked since, so it may work again. Working alternative: x.\\n\\nBody"`;
  assert.equal(normaliseAvailabilityNotice(stale), active);
  assert.equal(normaliseAvailabilityNotice(active), active);
  assert.equal(normaliseAvailabilityNotice(stale.replace("2026-12-21", "2026-12-22")), active.replace("2026-12-21", "2026-12-22"), "the date is kept verbatim");
});

/** Re-capture the three surfaces from `srv` and compare with the fixtures. `onRaw` sees each raw body. */
async function compareSurfaces(t, srv, onRaw = () => {}) {
  const chatgpt = await oauthToken(srv.base, CHATGPT_REDIRECT);
  const claudeAi = await oauthToken(srv.base, CLAUDE_AI_REDIRECT);
  const cases = [
    ["default-apikey", FAKE_API_KEY],
    ["default-oauth-claudeai", claudeAi],
    ["openai-oauth-chatgpt", chatgpt],
  ];
  if (WRITE) mkdirSync(FIXTURES, { recursive: true });
  for (const [label, bearer] of cases) {
    for (const [method, params] of [["initialize", INIT_PARAMS], ["tools/list", {}]]) {
      const file = join(FIXTURES, `${label}.${method.replace("/", "-")}.json`);
      await t.test(`${label} ${method}`, async () => {
        const r = await rpc(srv.base, "/mcp", bearer, method, params);
        assert.equal(r.status, 200, r.text);
        onRaw({ label, method, raw: r.text, file });
        const got = normaliseAvailabilityNotice(normaliseVersion(r.text, method));
        if (WRITE) { writeFileSync(file, got); return; }
        assert.ok(existsSync(file), `missing fixture ${file}`);
        assert.equal(got, readFileSync(file, "utf8"), `${label} ${method} drifted from the base snapshot`);
      });
    }
  }
}

test("default + openai surfaces are byte-identical to the base snapshot", { skip: !existsSync(DIST_SERVER) && "dist/server.mjs missing — run npm run build:server" }, async (t) => {
  const srv = await startHostedServer();
  try {
    await compareSurfaces(t, srv);
  } finally {
    srv.stop();
  }
});

// I6: the same comparison with the SERVER's clock pinned (fake-date preload in the spawned process; the
// harness env is fixed, so nothing else leaks in and it stays offline on the KV stub). Mirror = the day the
// rows were set (active wording); the other date is the first stale day. Raw notice counts are asserted
// against the fixture's own notice count, so neither run can pass with a notice dropped or doubled.
for (const [fakeNow, wording] of [["2026-12-21T12:00:00Z", "active"], ["2027-01-21T00:00:00Z", "stale"]]) {
  test(`I6: surfaces stay byte-identical with the server clock pinned to ${fakeNow} (${wording} notice wording)`, { skip: (!existsSync(DIST_SERVER) && "dist/server.mjs missing — run npm run build:server") || (WRITE && "fixtures are written by the real-clock test") }, async (t) => {
    const srv = await startHostedServer({ NODE_OPTIONS: `--import=${pathToFileURL(FAKE_DATE).href}`, FAKE_NOW: fakeNow });
    try {
      await compareSurfaces(t, srv, ({ label, method, raw, file }) => {
        if (method !== "tools/list") return;
        const expected = countOf(readFileSync(file, "utf8"), ACTIVE_NOTICE_RE);
        assert.ok(expected > 0, `${label}: fixture has no availability notice`);
        if (label.startsWith("default")) assert.equal(expected, 6, `${label}: the default surface lists all 6 flagged tools`);
        const stale = countOf(raw, STALE_NOTICE_RE);
        const active = countOf(raw, ACTIVE_NOTICE_RE);
        assert.deepEqual({ stale, active }, wording === "stale" ? { stale: expected, active: 0 } : { stale: 0, active: expected }, `${label} raw notice counts on ${fakeNow}`);
      });
    } finally {
      srv.stop();
    }
  });
}
