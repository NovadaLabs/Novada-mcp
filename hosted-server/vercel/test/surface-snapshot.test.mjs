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
 * tweak, a new instructions line) fails here.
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

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "surface-snapshots");
const WRITE = process.env.WRITE_SURFACE_SNAPSHOT === "1";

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
          if (WRITE) { writeFileSync(file, r.text); return; }
          assert.ok(existsSync(file), `missing fixture ${file}`);
          assert.equal(r.text, readFileSync(file, "utf8"), `${label} ${method} drifted from the base snapshot`);
        });
      }
    }
  } finally {
    srv.stop();
  }
});
