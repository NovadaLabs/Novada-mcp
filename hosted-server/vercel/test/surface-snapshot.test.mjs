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
import { fileURLToPath } from "node:url";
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

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "surface-snapshots");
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

test("default + openai surfaces are byte-identical to the base snapshot", { skip: !existsSync(DIST_SERVER) && "dist/server.mjs missing — run npm run build:server" }, async (t) => {
  const srv = await startHostedServer();
  try {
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
          const got = normaliseVersion(r.text, method);
          if (WRITE) { writeFileSync(file, got); return; }
          assert.ok(existsSync(file), `missing fixture ${file}`);
          assert.equal(got, readFileSync(file, "utf8"), `${label} ${method} drifted from the base snapshot`);
        });
      }
    }
  } finally {
    srv.stop();
  }
});
