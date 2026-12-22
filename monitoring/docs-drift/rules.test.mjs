// monitoring/docs-drift/rules.test.mjs — every rule in RULES has a positive and a mirror test.
// Tool counts are never typed in here: they come from loadSurfaceTruth() (repo data).
import { test } from "node:test";
import assert from "node:assert/strict";

import { RULES, findCountClaims, maskSecrets } from "./rules.mjs";
import { extractPage } from "./extract.mjs";
import { checkPage, buildReport } from "./docs-drift.mjs";
import { loadSurfaceTruth } from "./surface-counts.mjs";

const TRUTH = loadSurfaceTruth();
const C = TRUTH.counts;

function run(ruleId, body, { pagePath = "/novada/ai/mcp-server/overview", truth = TRUTH } = {}) {
  const rule = RULES.find((r) => r.id === ruleId);
  const { lines, blocks, errors } = extractPage(`# Test page\n\n${body}\n`);
  assert.deepEqual(errors, [], "test page must parse");
  return rule.check({ page: { path: pagePath, url: `https://developer.novada.com${pagePath}`, role: "other" }, lines, blocks, truth });
}

const fence = (lang, code) => "```" + lang + "\n" + code + "\n```";

test("rule table: R1–R5, one row each, every row has a check()", () => {
  assert.deepEqual(RULES.map((r) => r.id), ["R1", "R2", "R3", "R4", "R5"]);
  for (const r of RULES) assert.equal(typeof r.check, "function", r.id);
});

// ── R1 credential in URL ──────────────────────────────────────────────────────
test("R1 positive: ?apikey= in a client config URL", () => {
  const f = run("R1", fence("json", `{ "mcpServers": { "novada": { "url": "https://mcp.novada.com/mcp?apikey=your_key" } } }`));
  assert.equal(f.length, 1);
  assert.match(f[0].message, /\?apikey=/);
});

test("R1 positive: every credential alias, bare prose mention, and /<key>/mcp path segment", () => {
  const f = run(
    "R1",
    [
      "Use `https://mcp.novada.com/mcp?api_key=<NOVADA_API_KEY>` or `https://mcp.novada.com/mcp?token=x`.",
      "Or `https://mcp.novada.com/mcp?pathKey=x&x=1`.",
      "Try the `?apikey=` query parameter.",
      "Or `https://mcp.novada.com/your_key/mcp`.",
    ].join("\n\n")
  );
  assert.deepEqual(
    f.map((x) => x.message.match(/\?(\w+)=|\/(\w+)\/mcp/)[0]),
    ["?api_key=", "?token=", "?pathKey=", "?apikey=", "/your_key/mcp"]
  );
});

test("R1 mirror: filter params, env vars, tool names, other products' URLs, surface paths", () => {
  const f = run(
    "R1",
    [
      "Add `?groups=core` or `?tools=search,extract` to the URL: `https://mcp.novada.com/mcp?groups=core`.",
      "`claude mcp add novada -e NOVADA_API_KEY=your_key -- npx -y novada-mcp`",
      "`novada_capture_apikey` retrieves the Capture API key.",
      "Scraper API: `https://scraperapi.novada.com/request?api_key=your_key` (a different product).",
      "Claude directory endpoint: `https://mcp.novada.com/claude/mcp`.",
    ].join("\n\n")
  );
  assert.deepEqual(f, []);
});

test("R1: a real-looking key in an excerpt is masked, a placeholder is kept", () => {
  const realish = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6";
  const f = run("R1", `\`https://mcp.novada.com/mcp?apikey=${realish}\``);
  assert.equal(f.length, 1);
  assert.ok(!f[0].excerpt.includes(realish), "excerpt must not carry the key");
  assert.match(maskSecrets("https://mcp.novada.com/mcp?apikey=your_key"), /apikey=your_key/);
});

// ── R2 endpoint ───────────────────────────────────────────────────────────────
test("R2 positive: wrong path, http, wrong host, missing /mcp", () => {
  const f = run(
    "R2",
    [
      "`https://mcp.novada.com/sse`",
      "`http://mcp.novada.com/mcp`",
      "`https://novada-mcp.vercel.app/mcp`",
      "Point the client at https://mcp.novada.com and save.",
      "`https://mcp.novada.com/mcp/`",
    ].join("\n\n")
  );
  assert.equal(f.length, 5, JSON.stringify(f.map((x) => x.message)));
});

test("R2 mirror: served endpoints, GitBook docs MCP, bare host, OAuth discovery, trailing punctuation", () => {
  const surfacePaths = TRUTH.endpointPaths.map((p) => `\`${TRUTH.endpointOrigin}${p}\``).join(" and ");
  const f = run(
    "R2",
    [
      surfacePaths,
      "Agents can read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).",
      "Connect your client directly to `mcp.novada.com` with nothing to install.",
      "Discovery: https://mcp.novada.com/.well-known/oauth-protected-resource/mcp",
      "地址为 https://mcp.novada.com/mcp。请向我询问。 Or https://mcp.novada.com/mcp.",
    ].join("\n\n")
  );
  assert.deepEqual(f, []);
});

test("R2: allowed endpoints come from _surface.ts, not from this file", () => {
  assert.ok(TRUTH.endpointPaths.includes("/mcp"));
  assert.ok(TRUTH.endpointPaths.length >= 2, "SURFACE_PATH_RULES rows are added to /mcp");
  const truth = { ...TRUTH, endpointPaths: ["/mcp"] };
  const extra = TRUTH.endpointPaths.find((p) => p !== "/mcp");
  const line = `\`https://mcp.novada.com${extra}\``;
  // Without the surface row, "/<x>/mcp" is indistinguishable from "/<key>/mcp": R1 reports it (R2 defers to R1).
  const without = [...run("R1", line, { truth }), ...run("R2", line, { truth })];
  assert.equal(without.length, 1, "without the surface row the path is flagged");
  assert.match(without[0].message, /path segment before \/mcp/);
  assert.deepEqual([...run("R1", line), ...run("R2", line)], [], "with the row from _surface.ts it is a served endpoint");
});

// ── R3 auth header ────────────────────────────────────────────────────────────
test("R3 positive: missing Bearer, other scheme, non-standard header, variable without Bearer", () => {
  const f = run(
    "R3",
    [
      fence("json", `{ "url": "https://mcp.novada.com/mcp", "headers": { "Authorization": "your_key" } }`),
      fence("bash", `claude mcp add --transport http novada https://mcp.novada.com/mcp --header "Authorization: Token abc"`),
      fence("json", `{ "url": "https://mcp.novada.com/mcp", "headers": { "X-API-Key": "your_key" } }`),
      fence("json", `{ "args": ["mcp-remote", "https://mcp.novada.com/mcp", "--header", "Authorization:\${AUTH_HEADER}"], "env": { "AUTH_HEADER": "your_key" } }`),
      fence("json", `{ "args": ["mcp-remote", "https://mcp.novada.com/mcp", "--header", "Authorization:\${UNSET_VAR}"] }`),
    ].join("\n\n")
  );
  assert.equal(f.length, 5, JSON.stringify(f.map((x) => x.message)));
});

test("R3 mirror: Bearer in JSON, CLI, prose, resolved variable, Python f-string, OpenAI raw-token field", () => {
  const f = run(
    "R3",
    [
      fence("json", `{ "url": "https://mcp.novada.com/mcp", "headers": { "Authorization": "Bearer your_key" } }`),
      fence("bash", `claude mcp add --transport http novada https://mcp.novada.com/mcp --header "Authorization: Bearer <key>"`),
      "The `Authorization: Bearer` header is malformed — commonly because the `Bearer` prefix is missing.",
      fence("json", `{ "args": ["mcp-remote", "https://mcp.novada.com/mcp", "--header", "Authorization:\${AUTH_HEADER}"], "env": { "AUTH_HEADER": "Bearer your_key" } }`),
      fence("python", `HEADERS = {"Authorization": f"Bearer {API_KEY}"}`),
      fence("json", `{ "type": "mcp", "server_url": "https://mcp.novada.com/mcp", "authorization": "<NOVADA_API_KEY>" }`),
      fence("bash", `curl https://api.openai.com/v1/responses -H "Authorization: Bearer $OPENAI_API_KEY"`),
    ].join("\n\n")
  );
  assert.deepEqual(f, []);
});

test("R3: the OpenAI raw-token exemption covers only the lowercase field, not a capitalised header", () => {
  const f = run("R3", fence("json", `{ "type": "mcp", "server_url": "https://mcp.novada.com/mcp", "headers": { "Authorization": "your_key" } }`));
  assert.equal(f.length, 1);
});

// ── R4 tool counts (values from repo data) ───────────────────────────────────
test("R4 positive: exact and approximate claims that differ from the live surface", () => {
  const cases = [
    [`Novada MCP provides **${C.local + 2} tools** on the local server and **${C.hosted + 2} tools** by default on the hosted server.`, 2],
    [`Novada should list roughly ${C.hosted * 2} tools.`, 1],
    [`These ${C.hostedHidden + 1} tools are not available on the hosted server.`, 1],
    [`托管版默认 ${C.hosted + 3} 个工具。`, 1],
    [`The Claude directory connector at /claude/mcp lists ${C.claude + 2} tools.`, 1],
    [`**Developer Mode connector:** ChatGPT shows exactly ${C.openai + 1} tools.`, 1],
  ];
  for (const [line, expected] of cases) {
    const f = run("R4", line, { pagePath: "/novada/ai/mcp-server/tools-reference" });
    assert.equal(f.length, expected, `${line} → ${JSON.stringify(f.map((x) => x.message))}`);
  }
});

test("R4 mirror: the live counts per surface, tolerance on 'about', client caps and prices are not claims", () => {
  const f = run(
    "R4",
    [
      `Novada MCP provides **${C.local} tools** on the local server and **${C.hosted} tools** by default on the hosted server.`,
      `One key authenticates all tools (${C.local} on the local server, ${C.hosted} by default on the hosted server).`,
      `本地版提供 **${C.local} 个工具**，在托管版默认提供 **${C.hosted} 个工具**。以下 ${C.hostedHidden} 个工具在托管服务器（\`mcp.novada.com\`）上不可用。`,
      `The hosted server lists all ${C.hosted} hosted tools by default. The other ${C.hostedHidden} tools need the local server.`,
      `Novada should show its tools underneath (around ${C.hosted + 1} tools).`,
      `Cascade also caps active MCP tools at 100 across all connected servers combined; Novada's \\~${C.hosted + 1} leave plenty of room.`,
      `**Developer Mode connector:** ChatGPT lists the ${C.openai} tools of the Novada app.`,
      "New signups get $10 of scraping credit.",
    ].join("\n\n"),
    { pagePath: "/novada/ai/integrations/cursor" }
  );
  assert.deepEqual(f, []);
});

test("R4 reads the counts it is given (ctx.truth), never its own numbers", () => {
  const body = `Novada MCP provides **${C.local} tools** on the local server and **${C.hosted} tools** by default on the hosted server.`;
  assert.equal(run("R4", body).length, 0);
  const shifted = { ...TRUTH, counts: { ...C, hosted: C.hosted + 1, local: C.local + 1 } };
  const f = run("R4", body, { truth: shifted });
  assert.equal(f.length, 2);
  assert.match(f[1].message, new RegExp(`live count is ${C.hosted + 1}\\b`));
});

test("R4 claim finder: surface attribution by nearest words, clause, line, page", () => {
  const claims = findCountClaims(`(${C.local} on the local server, ${C.hosted} by default on the hosted server)`);
  assert.deepEqual(claims.map((c) => [c.n, c.surface]), [[C.local, "local"], [C.hosted, "hosted"]]);
});

// ── R5 could not run ──────────────────────────────────────────────────────────
const PAGE = { path: "/novada/ai/integrations/cursor", url: "https://developer.novada.com/novada/ai/integrations/cursor", role: "client", contentType: "text/markdown; charset=utf-8" };

test("R5 positive: fetch error, HTML instead of markdown, unclosed fence, no title", () => {
  const cases = [
    { ...PAGE, error: "fetch failed" },
    { ...PAGE, contentType: "text/html; charset=utf-8", body: "<html></html>" },
    { ...PAGE, body: "# Cursor\n\n```json\n{ \"url\": \"https://mcp.novada.com/mcp\" }\n" },
    { ...PAGE, body: "Just some text without a title" },
  ];
  for (const page of cases) {
    const f = checkPage(page, TRUTH);
    assert.equal(f.length, 1, JSON.stringify(f));
    assert.equal(f[0].rule, "R5");
    assert.match(f[0].message, /^could not run: /);
  }
});

test("R5 positive: index failure, zero pages, live truth unavailable — all RED could-not-run", () => {
  const a = buildReport({ loaded: { source: "t", indexes: [{ lang: "en", index: "x", error: "HTTP 503" }], pages: [{ ...PAGE, body: "# Cursor\n" }] }, truth: TRUTH });
  const b = buildReport({ loaded: { source: "t", indexes: [], pages: [] }, truth: TRUTH });
  const c = buildReport({ loaded: { source: "t", indexes: [], pages: [{ ...PAGE, body: "# Cursor\n" }] }, truth: null, truthError: "surfaces.json unreadable" });
  for (const r of [a, b, c]) {
    assert.equal(r.status, "could-not-run");
    assert.equal(r.exitCode, 2);
    assert.ok(r.findings.some((f) => f.rule === "R5"));
  }
});

test("R5 mirror: a well-formed page produces no R5", () => {
  const f = checkPage({ ...PAGE, body: "# Cursor\n\n```json\n{ \"url\": \"https://mcp.novada.com/mcp\" }\n```\n" }, TRUTH);
  assert.deepEqual(f, []);
});

test("R5: a rule that throws becomes R5 for that page, never a silent skip", () => {
  const boom = [{ id: "RX", title: "boom", check() { throw new Error("kaput"); } }];
  const f = checkPage({ ...PAGE, body: "# Cursor\n" }, TRUTH, boom);
  assert.equal(f.length, 1);
  assert.equal(f[0].rule, "R5");
  assert.match(f[0].message, /rule RX failed: kaput/);
});
