/**
 * Which tool errors reach the error monitor, end to end: the BUILT server with SENTRY_DSN pointing at
 * a local HTTP server that plays the monitor. A handled failure the caller has to act on (here: no
 * scraping credits left, SENTRY_SUPPRESS_CODES in api/mcp.ts) is not reported; an unexpected one is.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { gunzipSync } from "node:zlib";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FAKE_API_KEY, rpc, startHostedServer } from "./support/surface-harness.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

test("no credits: handled, not reported; an unknown upstream error: reported", async () => {
  const events = [];
  const monitor = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const text = (req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw).toString("utf8");
      const lines = text.split("\n");
      lines.forEach((line, i) => { if (/^\{"type":"event"/.test(line)) events.push(JSON.parse(lines[i + 1])); });
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise((r) => monitor.listen(0, "127.0.0.1", r));
  const scenario = join(mkdtempSync(join(tmpdir(), "alerts-")), "scenario");
  writeFileSync(scenario, "healthy");
  const srv = await startHostedServer({
    NODE_OPTIONS: `--import=${pathToFileURL(join(HERE, "support", "stub-balance-upstream.mjs")).href}`,
    BALANCE_SCENARIO_FILE: scenario,
    NOVADA_DISABLE_FIRST_RUN_NOTICE: "1",
    SENTRY_DSN: `http://example@127.0.0.1:${monitor.address().port}/1`,
  });
  try {
    const search = (query) => rpc(srv.base, "/mcp", FAKE_API_KEY, "tools/call", { name: "novada_search", arguments: { query } });
    const refused = (await search("no-balance")).json.result;
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /^Error \[INSUFFICIENT_BALANCE\]/);
    assert.deepEqual(events.map((e) => e.exception?.values?.[0]?.value), []);

    // The server flushes before it answers, so the report has arrived by now.
    const scrape = await rpc(srv.base, "/mcp", FAKE_API_KEY, "tools/call", {
      name: "novada_scrape_github", arguments: { operation: "repository_by_url", params: { url: "https://github.com/example/unknown-code" } },
    });
    assert.equal(scrape.json.result.isError, true);
    assert.equal(events.length, 1, "the unexpected error is reported, and only that one");
    assert.match(events[0].exception.values[0].value, /99999/);
    assert.equal(events[0].tags.tool, "novada_scrape_github");
  } finally {
    srv.stop();
    monitor.close();
  }
});
