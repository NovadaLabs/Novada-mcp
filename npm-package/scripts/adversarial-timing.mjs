#!/usr/bin/env node
/**
 * Adversarial timing table (round 8, the DoS class): EVERY exported function that processes raw
 * HTML / body text, run against the SAME hostile inputs at 1 MB and at the 10 MB body cap.
 * One table, class not instance: a new function or a new hostile shape is a new row.
 *
 *   node scripts/adversarial-timing.mjs --root <dir> [--sizes 1,10] [--only a,b | --only "a|b"] [--shapes x,y]
 *        [--jobs 3] [--skip-open] [--slow-ok] [--limit-ms-per-mb 2000] [--growth-min-ms 250] [--json out.json]
 * (--only splits on "|" when the value contains one; a value that is exactly one row label is that
 * row; otherwise it splits on ",". The tool-row labels contain commas.)
 *
 * <dir> is a BUILT tree laid out like npm-package/build (utils/html.js, utils/http.js, ...):
 *   npm-package/build                                (the built package)
 *   hosted-server/vercel/vendor/novada-mcp           (the hosted vendored build)
 *   <scratch>/node_modules/novada-mcp/build          (an `npm pack` tarball installed for real)
 * Imports resolve from that tree, so the run measures exactly the code (and the turndown) that
 * install path ships.
 *
 * Each function runs in its own child process (the parent never runs a hostile input itself).
 * A synchronous regex cannot be interrupted from inside its own thread, so the parent kills the
 * child when one input runs past its limit, records it, and restarts the child on the remaining
 * shapes. Limit: 2 s per MB of input (2 s at 1 MB, 20 s at the 10 MB cap) — linear parsers
 * (cheerio) need ~2 s for 10 MB on the dev VM, a quadratic needs minutes to hours.
 * Exit code 1 when any row is over its limit or crashed the process — except KNOWN_OPEN rows:
 * third-party HTML tree builders that are O(depth²) on deeply nested input, which no change of
 * ours can make linear without changing the parsed tree (owner tickets, see KNOWN_OPEN). Those
 * rows are still run and reported ("OPEN"); --skip-open leaves them out (CI: they only burn the
 * kill timer).
 *
 * Growth check (machine-independent): EVERY row that takes >= 250 ms (--growth-min-ms) or is over
 * its limit is re-run at a quarter of its size and at full size, each in a fresh child warmed on a
 * 16 KB input of the same shape. Linear code needs ~4x the time for 4x the input, a quadratic ~16x.
 * Ratio > 8 — or a quarter-size run past the full limit, or a full-size run past 6x the limit — is
 * "FAIL", under the line too (round 9, R5-2: a quadratic that still fits under 4 s at 1 MB is
 * caught). A ratio over 8 is sampled twice and the lower counts, so one noisy sample cannot fail.
 * A row over its limit with ratio <= 8 is "SLOW" (linear: a performance item, not the DoS class);
 * SLOW rows fail the exit code too, unless --slow-ok (CI, on slower shared runners).
 *
 * 0.9.57: the growth ratio is computed on OUR CODE's time, not on wall time. Each growth child runs
 * with --single-threaded-gc (all GC work on the main thread, none hidden in helper threads), every
 * child records V8's GC pauses (perf_hooks "gc" entries) inside each timed call, our-code time =
 * wall time minus those pauses, and the ratio that decides FAIL is our-code(full) / our-code(quarter).
 * The main run (the wall-clock limit) keeps Node's default GC, as production runs it. Why: the
 * whole-tool rows on 1 MB inputs (two parses + turndown) spent ~60% of their wall time in GC, and
 * GC cost grows with the live heap, so those LINEAR rows read x8.2-x9.4 on wall time (0.9.57
 * verify r1 F3). A real quadratic (regex backtracking, an O(n^2) loop or copy) is our own time, so
 * it still reads ~x16 and still fails (bite proofs in the 0.9.57 report: the 0.9.56 "[ run" rows,
 * and a scratch build with a quadratic injected into scoreExtraction). The subtraction can only
 * under-count GC: incremental-marking steps and lazy sweeping run outside the reported pauses and
 * stay in our-code time. NOTHING ELSE MOVED: the x8 threshold, the two samples, --slow-ok and
 * KNOWN_OPEN are unchanged, and the wall-clock limits and kill timers still apply to wall time;
 * every row prints its gc_ms and growth rows print both ratios (our code and wall).
 *
 * 0.9.57: every tool call gets a unique URL (BASE/p/<n>), and a tool row whose output says
 * "source: cache" (markdown) or "source": "cache" (JSON) FAILS. The 0.9.56 tool rows reused one
 * URL and key, so after the first shape every row timed a session-cache hit (0 ms for 1 MB of "["
 * while the real code needed > 24 s); the gate must never measure the cache again.
 */
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PerformanceObserver } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const MB = 1024 * 1024;
const KILL_GRACE_MS = 3000;

// ── hostile shapes: name → (n) => string of n chars (approximately) ─────────────────────────
const fill = (unit, n, head = "", tail = "") => head + unit.repeat(Math.max(0, Math.floor((n - head.length - tail.length) / unit.length))) + tail;
export const SHAPES = {
  "unclosed <script>": (n) => fill("<script>x", n),
  "unclosed <title>": (n) => fill("<title>x", n),
  "unclosed <style>": (n) => fill("<style>x", n),
  "<div without >": (n) => fill("<div", n),
  "< run": (n) => fill("<", n),
  "whitespace run": (n) => fill(" ", n, "", "x"),
  "whitespace in <pre>": (n) => fill(" ", n, "<html><body><pre>", "x</pre></body></html>"),
  "&nbsp; run": (n) => fill("&nbsp;", n, "<html><body><p>", "x</p></body></html>"),
  "newline run": (n) => fill("\n", n, "a", "x"),
  "[ run": (n) => fill("[", n),
  "long attribute value": (n) => fill("x", n, '<html><body><a href="', '">y</a></body></html>'),
  "attribute openers (src=\")": (n) => fill('src="', n),
  "nested inline tags": (n) => fill("<b><i>", n, "<html><body><p>", "x</p></body></html>"),
  "nested <div> blocks": (n) => fill("<div>x", n, "<html><body>"),
  "many <p> siblings": (n) => fill("<p>x</p>", n, "<html><body>", "</body></html>"),
  "unclosed <loc>": (n) => fill("<loc>x", n),
  // turndown internals (round 8): edgeWhitespace on an inline element, and the inline-code test.
  "inline ws + &nbsp; in <pre>": (n) => fill(" ", n, "<html><body><pre><b>x", "&nbsp;</b></pre></body></html>"),
  "inline <code> after <br>": (n) => fill("a", n, "<html><body><p>x<code><br>", "</code></p></body></html>"),
  // cheerio collection APIs (round 8): remove() splices per node, contents()/map() concat per element.
  "many comments": (n) => fill("<!--x-->", n, "<html><body>", "</body></html>"),
  "many <script> siblings": (n) => fill("<p>x</p><script></script>", n, "<html><body>", "</body></html>"),
  "many links in a <div>": (n) => fill('<a href="/a">link</a> ', n, "<html><body><div>", "</div></body></html>"),
  "many table cells": (n) => fill("<th>h</th><td>d</td>", n, "<html><body><table><tbody><tr>", "</tr></tbody></table></body></html>"),
};

// ── every exported function that processes raw HTML / body text ──────────────────────────────
// [label, module (relative to the root), export, call(fn, input)]
const BASE = "https://x.example.com/";
export const FUNCTIONS = [
  ["html.extractMainContent", "utils/html.js", "extractMainContent", (f, s) => f(s, BASE, Number.MAX_SAFE_INTEGER)],
  ["html.extractFullPageContent", "utils/html.js", "extractFullPageContent", (f, s) => f(s, BASE)],
  ["html.extractStructuredData", "utils/html.js", "extractStructuredData", (f, s) => f(s)],
  ["html.stripBoilerplate", "utils/html.js", "stripBoilerplate", (f, s) => f(s)],
  ["html.hasSubstantiveContent", "utils/html.js", "hasSubstantiveContent", (f, s) => f(s)],
  // 0.9.57 (verify r1 F1): the link count in here was a quadratic regex the tool rows hid behind the cache.
  ["html.scoreExtraction", "utils/html.js", "scoreExtraction", (f, s) => f(s, s, "static", false)],
  ["html.extractTitle", "utils/html.js", "extractTitle", (f, s) => f(s)],
  ["html.extractDescription", "utils/html.js", "extractDescription", (f, s) => f(s)],
  ["html.extractLinks", "utils/html.js", "extractLinks", (f, s) => f(s, BASE)],
  ["html.truncatePreservingTable", "utils/html.js", "truncatePreservingTable", (f, s) => f(s, 25_000)],
  // The HTML→markdown converter html.ts runs (the vendored copy when the tree has one, else the
  // installed turndown package), with html.ts's options.
  ["turndown (as the tree ships it)", "vendor/turndown.js", "default", (T, s) => new T({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" }).turndown(s)],
  ["http.detectJsHeavyContent", "utils/http.js", "detectJsHeavyContent", (f, s) => f(s)],
  ["http.hasJsShellMarker", "utils/http.js", "hasJsShellMarker", (f, s) => f(s)],
  ["http.detectDefinitiveBotChallenge", "utils/http.js", "detectDefinitiveBotChallenge", (f, s) => f(s)],
  ["http.detectBotChallenge", "utils/http.js", "detectBotChallenge", (f, s) => f(s)],
  ["http.structuralChallengeSignals", "utils/http.js", "structuralChallengeSignals", (f, s) => f(s)],
  ["http.identifyAntiBot", "utils/http.js", "identifyAntiBot", (f, s) => f(s)],
  ["sitemap.extractSitemapUrls", "utils/sitemap.js", "extractSitemapUrls", (f, s) => f(s, [], 1000, "x.example.com")],
  ["plain_reader.markdownToText", "tools/plain_reader.js", "markdownToText", (f, s) => f(s)],
  ["extract.looksLikeMarkdown", "tools/extract.js", "looksLikeMarkdown", (f, s) => f(s)],
  ["extract.bodyLooksLikeHtml", "tools/extract.js", "bodyLooksLikeHtml", (f, s) => f(s)],
  ["extract.deriveTitleFromMarkdown", "tools/extract.js", "deriveTitleFromMarkdown", (f, s) => f(s)],
  ["fields.matchHeadingSectionWithReason", "utils/fields.js", "matchHeadingSectionWithReason", (f, s) => f(s, "price")],
  ["fields.extractFields (html)", "utils/fields.js", "extractFields", (f, s) => f(["price", "author"], null, "", s)],
  ["untrusted.wrapUntrusted", "utils/untrusted.js", "wrapUntrusted", (f, s) => f(s, "web")],
  ["untrusted.wrapUntrustedInline", "utils/untrusted.js", "wrapUntrustedInline", (f, s) => f(s, "web")],
  ["untrusted.unwrapUntrusted", "utils/untrusted.js", "unwrapUntrusted", (f, s) => f(s)],
  ["errors.redactSecrets", "_core/errors.js", "redactSecrets", (f, s) => f(s)],
  ["errors.sanitizeServerMsg", "_core/errors.js", "sanitizeServerMsg", (f, s) => f(s)],
  ["scrape.descriptionHasChrome", "tools/scrape.js", "descriptionHasChrome", (f, s) => f(s)],
  ["google_redirect.extractGoogleRedirectToken", "utils/google_redirect.js", "extractGoogleRedirectToken", (f, s) => f(s)],
  ["google_redirect.extractGoogleRedirectQuery", "utils/google_redirect.js", "extractGoogleRedirectQuery", (f, s) => f(s)],
  // Whole tools over a stubbed HTTP adapter: everything the page passes through, exported or not.
  ["tool: novada_extract (default /mcp, render static)", "core.js", "dispatch", null],
  ["tool: novada_extract (claude surface reader)", "core.js", "dispatch", null],
];

// ── known third-party quadratics (STOP items: fixing them would change output) ──────────────
// parse5 (cheerio) and domino (turndown) build the HTML tree with per-element scope checks that
// walk the open-element stack, so nesting depth d costs O(d²) (64 KB of "<div>x" ≈ 1.8 s in
// parse5 alone); css-select's descendant walk over that tree is O(d²) too. A linear fix needs a
// nesting-depth cap, which changes the parsed tree — an owner decision, not a rewrite.
const TREE_PARSERS = new Set([
  "html.extractMainContent", "html.extractFullPageContent", "html.extractStructuredData",
  "html.extractTitle", "html.extractDescription", "html.extractLinks", "turndown (as the tree ships it)",
  "tool: novada_extract (default /mcp, render static)", "tool: novada_extract (claude surface reader)",
  // cheerio.load alone: 453 ms at 32 KB, 2.5 s at 64 KB, 10.4 s at 128 KB of nested <div> (round 8 probe).
  "fields.extractFields (html)",
]);
const NESTED_SHAPES = new Set(["nested <div> blocks", "nested inline tags", "unclosed <loc>"]);
export const isKnownOpen = (fn, shape) => TREE_PARSERS.has(fn) && NESTED_SHAPES.has(shape);

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : "1"]] : acc), []));
const root = resolve(args.root ?? "build");
// 2 s per MB (the release gate, on the dev VM). CI passes --limit-ms-per-mb 4000: GitHub's 2-vCPU
// runners are slower than the VM and the linear converters need ~1.3 s/MB there idle; every
// quadratic this table has caught runs far past 7 s at 1 MB, so the class is still caught.
const LIMIT_MS_PER_MB = Number(args["limit-ms-per-mb"] ?? 2000);

// ── child: import once, run each shape, print one JSON line per shape ───────────────────────
async function child() {
  const [label, size] = [args.fn, Number(args.size)];
  const row = FUNCTIONS.find((r) => r[0] === label);
  let mod;
  if (row[1] === "vendor/turndown.js" && !existsSync(join(root, row[1]))) {
    // A tree from before the vendored copy: the installed turndown package, as html.ts required it.
    const { createRequire } = await import("node:module");
    mod = { default: createRequire(join(root, "utils", "html.js"))("turndown") };
  } else {
    mod = await import(pathToFileURL(join(root, row[1])).href);
  }
  let call;
  let isCacheHit = () => false;
  if (row[3]) {
    let fn = mod?.[row[2]];
    call = (s) => row[3](fn, s);
  } else {
    // Tool rows: stub the axios instance the built tree itself imports, then dispatch.
    let dir = root;
    while (!existsSync(join(dir, "node_modules", "axios", "index.js")) && dirname(dir) !== dir) dir = dirname(dir);
    const { default: axios } = await import(pathToFileURL(join(dir, "node_modules", "axios", "index.js")).href);
    let body = "";
    axios.defaults.adapter = async (config) => ({ data: Buffer.from(body), status: 200, statusText: "OK", headers: { "content-type": "text/html" }, config, request: { res: { responseUrl: config.url } } });
    globalThis.fetch = async () => new Response("{}", { status: 503 });
    const claude = label.includes("claude");
    const policy = claude ? await import(pathToFileURL(join(root, "utils/fetch-policy.js")).href) : null;
    const KEY = "fixture-api-key-0123456789"; // gitleaks:allow — synthetic, never sent anywhere
    // 0.9.57: a fresh URL per call (warm-up and timed run included), so no call can be served from
    // the session cache (keyed on url + caller); the stub answers every URL with the same body.
    let seq = 0;
    call = (s) => {
      body = s;
      const url = `${BASE}p/${++seq}`;
      const go = () => mod.dispatch("novada_extract", claude ? { url, format: "json" } : { url, render: "static", format: "markdown" }, KEY);
      return claude ? policy.withFetchPolicy(policy.DIRECT_FETCH_POLICY, go) : go();
    };
    isCacheHit = (out) => typeof out === "string" && (out.includes("source: cache") || out.includes('"source": "cache"'));
  }
  // 0.9.57: V8's GC pauses as [start, end] (performance.now() time base), subtracted from each timed
  // call to get our code's own time. The entries arrive on a later event-loop turn (gcSettled).
  const gcPauses = [];
  new PerformanceObserver((list) => { for (const e of list.getEntries()) gcPauses.push([e.startTime, e.startTime + e.duration]); }).observe({ entryTypes: ["gc"] });
  process.stdout.write("READY\n");
  for (const shape of args.shapes.split("|")) {
    // Growth runs (--warm): the same shape once at 16 KB first, untimed — lazy module loads and JIT
    // warm-up then sit outside BOTH sides of the ratio, so a fixed first-call cost cannot hide growth.
    if (args.warm) { try { await call(SHAPES[shape](WARM_CHARS)); } catch { /* the timed run reports it */ } }
    const input = SHAPES[shape](size * MB);
    const t = performance.now();
    let error = null;
    let out;
    try { out = await call(input); } catch (e) { error = `${e?.name ?? "Error"}: ${String(e?.message ?? e).slice(0, 80)}`; }
    const end = performance.now();
    // A tool row that timed a session-cache hit measured nothing: the parent fails it.
    const cache = isCacheHit(out);
    out = undefined;
    await gcSettled(gcPauses);
    // Only the part of each pause inside [t, end] counts (the warm-up's pauses end before t).
    const gc_ms = Math.round(gcPauses.reduce((sum, [s, e]) => sum + Math.max(0, Math.min(e, end) - Math.max(s, t)), 0));
    gcPauses.length = 0;
    process.stdout.write(`${JSON.stringify({ shape, ms: Math.round(end - t), gc_ms, error, ...(cache ? { cache } : {}) })}\n`);
  }
}

/** Wait (after the timed call, outside the measured time) until no more "gc" entries arrive; bounded. */
async function gcSettled(list) {
  for (let i = 0, n = -1; i < 20 && n !== list.length; i++) {
    n = list.length;
    await new Promise((r) => setTimeout(r, 10));
  }
}

// ── parent: one child per (function, size); kill on a stuck shape and continue ──────────────
function runChild(label, size, shapes, killAfterMs = LIMIT_MS_PER_MB * size + KILL_GRACE_MS, warm = false) {
  return new Promise((done) => {
    const results = [];
    const remaining = [...shapes];
    // 0.9.57: growth children (warm) run with --single-threaded-gc, so every GC pause is on the main
    // thread and wall - gc = our code; the main run keeps Node's default GC (what production runs).
    const proc = spawn(process.execPath, ["--max-old-space-size=6144", ...(warm ? ["--single-threaded-gc"] : []), fileURLToPath(import.meta.url), "--child", "1", "--root", root, "--fn", label, "--size", String(size), "--shapes", remaining.join("|"), ...(warm ? ["--warm", "1"] : [])], { stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    let timer = null;
    let stderr = "";
    const arm = () => { clearTimeout(timer); timer = setTimeout(() => { proc.kill("SIGKILL"); }, killAfterMs); };
    proc.stdout.on("data", (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (line === "READY") { arm(); continue; }
        const r = JSON.parse(line);
        results.push(r); remaining.shift(); arm();
      }
    });
    proc.stderr.on("data", (d) => { stderr = (stderr + d).slice(-400); });
    proc.on("exit", (code, signal) => {
      clearTimeout(timer);
      if (remaining.length > 0) {
        const killed = signal === "SIGKILL";
        results.push({ shape: remaining.shift(), ms: null, error: killed ? `killed after ${killAfterMs} ms` : `process exited (${code ?? signal}): ${stderr.trim().split("\n").pop()?.slice(0, 80) ?? ""}` });
      }
      done({ results, remaining });
    });
  });
}

// ── growth check: is a row linear, or super-linear (FAIL, the DoS class)? ────────────────────
const GROWTH_SLOW_MAX = 8; // per 4x input: linear ~4, quadratic ~16 — 8 is the midpoint in log scale
// Round 9 (R5-2): EVERY row that takes at least this long (or is over the limit) is growth-checked,
// not only rows over the line. Below it the quarter-size run is too short to time reliably.
const GROWTH_MIN_MS = Number(args["growth-min-ms"] ?? 250);
// The full-size growth run may take this many times the row's limit: a linear row over the line on
// a loaded runner still finishes; a quadratic is killed (ratio null → FAIL) either way.
const GROWTH_FULL_KILL_X = 6;
const WARM_CHARS = 16 * 1024;

/** Our code's time in one timed call: wall minus the GC pauses inside it (0.9.57). */
const oursMs = (r) => Math.max(1, r.ms - (r.gc_ms ?? 0));
const ratio1 = (a, b) => Math.round((a / b) * 10) / 10;
const xTxt = (x) => (x === null || x === undefined ? "n/a" : `x${x}`);
const gcTxt = (v) => (v === null || v === undefined ? "" : ` (gc ${v})`);

/**
 * One growth sample: the shape at size/4, then at size, each in a fresh child warmed on WARM_CHARS.
 * `ratio` (our code: wall minus GC pauses) decides; `wall_ratio` is printed next to it.
 */
async function growthSample(label, size, shape) {
  const limit = LIMIT_MS_PER_MB * size;
  const small = (await runChild(label, size / 4, [shape], limit + KILL_GRACE_MS, true)).results[0];
  if (!small || small.ms === null) return { ratio: null, wall_ratio: null, small_ms: null, small_gc_ms: null, full_ms: null, full_gc_ms: null };
  const fullRun = (await runChild(label, size, [shape], GROWTH_FULL_KILL_X * limit + KILL_GRACE_MS, true)).results[0];
  const cache = small.cache || fullRun?.cache ? { cache: true } : {};
  const sides = { small_ms: small.ms, small_gc_ms: small.gc_ms ?? null };
  if (!fullRun || fullRun.ms === null) return { ratio: null, wall_ratio: null, ...sides, full_ms: null, full_gc_ms: null, ...cache };
  return { ratio: ratio1(oursMs(fullRun), oursMs(small)), wall_ratio: ratio1(fullRun.ms, Math.max(1, small.ms)), ...sides, full_ms: fullRun.ms, full_gc_ms: fullRun.gc_ms ?? null, ...cache };
}

/**
 * Growth of one row. Ratio <= GROWTH_SLOW_MAX is linear. A ratio over it (or a full-size run that
 * did not finish) is sampled once more and the lower ratio counts — one noisy sample on a shared
 * runner cannot fail the job; a quadratic is ~16x both times. A quarter-size run past the FULL
 * limit is decisive (ratio null, no second sample).
 */
async function growth(label, size, shape) {
  const first = await growthSample(label, size, shape);
  if (first.small_ms === null || (first.ratio !== null && first.ratio <= GROWTH_SLOW_MAX)) return first;
  const second = await growthSample(label, size, shape);
  const pick = second.ratio !== null && (first.ratio === null || second.ratio < first.ratio) ? second : first;
  return { ...pick, samples: [first.ratio, second.ratio], wall_samples: [first.wall_ratio, second.wall_ratio], ...(first.cache || second.cache ? { cache: true } : {}) };
}

async function parent() {
  const sizes = (args.sizes ?? "1,10").split(",").map(Number);
  // "|" when present (the tool-row labels contain commas); one exact label as is; else "," (the original separator).
  const parseOnly = (v) => (v.includes("|") ? v.split("|") : FUNCTIONS.some((r) => r[0] === v) ? [v] : v.split(","));
  const only = args.only ? new Set(parseOnly(args.only)) : null;
  const unknown = only ? [...only].filter((l) => !FUNCTIONS.some((r) => r[0] === l)) : [];
  if (unknown.length > 0) {
    // A misspelt --only must not select nothing and exit 0.
    process.stderr.write(`--only: no such row: ${unknown.map((l) => JSON.stringify(l)).join(", ")}\n`);
    process.exitCode = 2;
    return;
  }
  const shapes = args.shapes ? args.shapes.split(",") : Object.keys(SHAPES);
  const skipOpen = Boolean(args["skip-open"]);
  const slowOk = Boolean(args["slow-ok"]);
  const jobs = Math.max(1, Number(args.jobs ?? 1));
  const tasks = [];
  for (const [label] of FUNCTIONS.filter((r) => !only || only.has(r[0]))) for (const size of sizes) tasks.push([label, size]);
  const rows = [];
  const runTask = async ([label, size]) => {
    let todo = shapes.filter((sh) => !(skipOpen && isKnownOpen(label, sh)));
    while (todo.length > 0) {
      const { results, remaining } = await runChild(label, size, todo);
      for (const r of results) {
        const limit = LIMIT_MS_PER_MB * size;
        const over = r.ms === null || r.ms > limit;
        const knownOpen = isKnownOpen(label, r.shape);
        const open = over && knownOpen;
        // Round 9 (R5-2): every measurable row is growth-checked, under the line too; known-open
        // rows (third-party tree builders, owner tickets) are reported, never measured.
        const measured = !knownOpen && (over || r.ms >= GROWTH_MIN_MS);
        const g = measured ? await growth(label, size, r.shape) : null;
        const linear = g !== null && g.ratio !== null && g.ratio <= GROWTH_SLOW_MAX;
        // 0.9.57: a timed call answered from the session cache measured nothing, so it FAILS.
        const cache = Boolean(r.cache || g?.cache);
        const slow = over && measured && linear && !cache;
        const fail = cache || (measured && !linear);
        if (cache) r.error = `${r.error ? `${r.error}; ` : ""}output says source: cache (timed the session cache, not the code)`;
        rows.push({ fn: label, size_mb: size, shape: r.shape, ms: r.ms, gc_ms: r.gc_ms ?? null, limit_ms: limit, error: r.error, fail, open, slow, cache, growth: g });
        const gTxt = g ? `  [growth: ${g.full_ms ?? `>${GROWTH_FULL_KILL_X * limit}`} ms${gcTxt(g.full_gc_ms)} vs ${g.small_ms ?? `>${limit}`} ms${gcTxt(g.small_gc_ms)} at ${size / 4} MB = our code ${xTxt(g.ratio)} (wall ${xTxt(g.wall_ratio)})${g.samples ? ` (samples ${g.samples.map(xTxt).join(", ")}; wall ${g.wall_samples.map(xTxt).join(", ")})` : ""}]` : "";
        process.stdout.write(`${fail ? "FAIL" : open ? "OPEN" : slow ? "SLOW" : "ok  "} ${label.padEnd(48)} ${String(size).padStart(2)} MB  ${r.shape.padEnd(26)} ${r.ms === null ? "      —" : String(r.ms).padStart(7)} ms${gcTxt(r.gc_ms)}${r.error ? `  (${r.error})` : ""}${gTxt}\n`);
      }
      todo = remaining;
    }
  };
  // `jobs` children at a time (each function × size is one child); limits are generous enough
  // for that much sharing on an 8-core machine.
  let next = 0;
  await Promise.all(Array.from({ length: jobs }, async () => { while (next < tasks.length) await runTask(tasks[next++]); }));
  const order = new Map(FUNCTIONS.map((r, i) => [r[0], i]));
  rows.sort((a, b) => order.get(a.fn) - order.get(b.fn) || a.size_mb - b.size_mb || shapes.indexOf(a.shape) - shapes.indexOf(b.shape));
  const failed = rows.filter((r) => r.fail);
  const opened = rows.filter((r) => r.open);
  const slowed = rows.filter((r) => r.slow);
  const checked = rows.filter((r) => r.growth !== null).length;
  process.stdout.write(`\nroot ${root}\nrows ${rows.length}, growth-checked (every row >= ${GROWTH_MIN_MS} ms or over the limit): ${checked}; super-linear (> x${GROWTH_SLOW_MAX} per 4x input, on our-code time = wall - GC pauses), crashed or timed a cache hit: ${failed.length}; over the limit but linear (SLOW): ${slowed.length}${slowOk ? " (--slow-ok)" : ""}; known-open (third-party tree builders, owner tickets): ${opened.length}${skipOpen ? " (known-open rows skipped)" : ""}\n`);
  for (const r of failed) process.stdout.write(`  FAIL ${r.fn} | ${r.size_mb} MB | ${r.shape} | ${r.ms ?? "—"} ms${r.error ? ` | ${r.error}` : ""}${r.growth ? ` | growth our code ${xTxt(r.growth.ratio)} (wall ${xTxt(r.growth.wall_ratio)})` : ""}\n`);
  for (const r of slowed) process.stdout.write(`  SLOW ${r.fn} | ${r.size_mb} MB | ${r.shape} | ${r.growth.full_ms} ms | our code ${xTxt(r.growth.ratio)} (wall ${xTxt(r.growth.wall_ratio)}) vs ${r.size_mb / 4} MB (${r.growth.small_ms} ms)\n`);
  for (const r of opened) process.stdout.write(`  OPEN ${r.fn} | ${r.size_mb} MB | ${r.shape} | ${r.ms ?? "—"} ms${r.error ? ` | ${r.error}` : ""}\n`);
  if (args.json) writeFileSync(args.json, JSON.stringify({ root, limit_ms_per_mb: LIMIT_MS_PER_MB, skip_open: skipOpen, slow_ok: slowOk, growth_slow_max: GROWTH_SLOW_MAX, growth_ratio_basis: "our code: wall ms minus V8 GC pause ms (perf_hooks gc entries; growth children run with --single-threaded-gc)", growth_min_ms: GROWTH_MIN_MS, growth_full_kill_x: GROWTH_FULL_KILL_X, rows }, null, 2));
  process.exitCode = failed.length > 0 || (!slowOk && slowed.length > 0) ? 1 : 0;
}

if (args.child) await child(); else await parent();
