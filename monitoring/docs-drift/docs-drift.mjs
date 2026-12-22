#!/usr/bin/env node
/**
 * monitoring/docs-drift/docs-drift.mjs
 *
 * Weekly check that the public developer docs (developer.novada.com, AI/MCP
 * pages, English and 中文) still teach a set-up that works against the live
 * hosted server. Background: on 2026-10-13 the server stopped reading
 * credentials from the URL, but the docs kept teaching `?apikey=` until
 * 2026-12-19 — every new user who followed them got 401 for ~2 months.
 *
 * For every page: fetch (allow-listed hosts only, see fetch-guard.mjs) →
 * extract code + prose (extract.mjs) → evaluate the rule table (rules.mjs)
 * against the live truth computed from repo data (surface-counts.mjs).
 *
 *   node monitoring/docs-drift/docs-drift.mjs --live [--json-out r.json] [--save-snapshot dir]
 *   node monitoring/docs-drift/docs-drift.mjs --snapshot monitoring/docs-drift/fixtures/<dir>
 *
 * Exit: 0 GREEN (every page fetched and parsed, zero findings)
 *       1 RED — drift (findings R1–R4, every page checked)
 *       2 RED — could not run (any R5: a page/index not fetched or parsed, or the
 *         live truth could not be computed). Never reported as healthy.
 * The report is deterministic: findings sorted by page, line, column, rule.
 */
import { writeFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createGuardedFetch } from "./fetch-guard.mjs";
import { loadLive, loadSnapshot, saveSnapshot } from "./source.mjs";
import { extractPage } from "./extract.mjs";
import { RULES, maskSecrets } from "./rules.mjs";
import { loadSurfaceTruth } from "./surface-counts.mjs";

export const EXIT = Object.freeze({ GREEN: 0, DRIFT: 1, COULD_NOT_RUN: 2 });
const MARKDOWN_TYPES = /^(text\/markdown|text\/plain)\b/i;

function r5(pagePath, url, message) {
  return { rule: "R5", page: url, pagePath, line: 0, col: 0, message: `could not run: ${maskSecrets(message)}`, excerpt: "" };
}

/** Evaluate one loaded page. Never throws: any failure becomes an R5 finding. */
export function checkPage(page, truth, rules = RULES) {
  if (page.error) return [r5(page.path, page.url, page.error)];
  if (page.contentType && !MARKDOWN_TYPES.test(page.contentType)) {
    return [r5(page.path, page.url, `expected markdown, got ${page.contentType}`)];
  }
  try {
    const { lines, blocks, errors } = extractPage(page.body);
    if (errors.length > 0) return errors.map((e) => r5(page.path, page.url, `parse failed: ${e}`));
    const ctx = { page, lines, blocks, truth };
    const out = [];
    for (const rule of rules) {
      try {
        for (const f of rule.check(ctx)) out.push({ rule: rule.id, page: page.url, pagePath: page.path, ...f });
      } catch (err) {
        out.push(r5(page.path, page.url, `rule ${rule.id} failed: ${String(err?.message || err)}`));
      }
    }
    return out;
  } catch (err) {
    return [r5(page.path, page.url, `parse failed: ${String(err?.message || err)}`)];
  }
}

function sortFindings(findings) {
  return [...findings].sort(
    (a, b) =>
      String(a.pagePath).localeCompare(String(b.pagePath)) ||
      a.line - b.line ||
      a.col - b.col ||
      a.rule.localeCompare(b.rule) ||
      a.message.localeCompare(b.message)
  );
}

/**
 * @param {{loaded: {source: string, indexes: object[], pages: object[]}, truth?: object, truthError?: string, now?: Date, rules?: typeof RULES}} opts
 */
export function buildReport({ loaded, truth, truthError, now = new Date(), rules = RULES }) {
  const findings = [];
  const pages = [];
  if (!truth) {
    findings.push(r5("(live truth)", "(repo data)", `live surface counts unavailable — ${truthError ?? "unknown error"}`));
  }
  for (const ix of loaded.indexes ?? []) {
    if (ix.error) findings.push(r5(`(index ${ix.lang})`, ix.index, `page index not loaded — ${ix.error}`));
  }
  const loadedPages = loaded.pages ?? [];
  if (loadedPages.length === 0) findings.push(r5("(all pages)", "(none)", "zero pages to check"));
  for (const page of loadedPages) {
    const pageFindings = truth ? checkPage(page, truth, rules) : [];
    findings.push(...pageFindings);
    pages.push({
      path: page.path,
      url: page.url,
      role: page.role,
      required: Boolean(page.required),
      inIndex: Boolean(page.inIndex),
      fetched: !page.error,
      findings: pageFindings.length,
      ...(page.error ? { error: maskSecrets(page.error) } : {}),
    });
  }
  const sorted = sortFindings(findings);
  const byRule = {};
  for (const f of sorted) byRule[f.rule] = (byRule[f.rule] || 0) + 1;
  // highest severity first: could-not-run outranks drift outranks green
  const status = byRule.R5 ? "could-not-run" : sorted.length > 0 ? "drift" : "green";
  const exitCode = status === "could-not-run" ? EXIT.COULD_NOT_RUN : status === "drift" ? EXIT.DRIFT : EXIT.GREEN;
  return {
    status,
    exitCode,
    date: now.toISOString().slice(0, 10),
    generatedAt: now.toISOString(),
    source: loaded.source,
    truth: truth ? { counts: truth.counts, endpoints: truth.endpointPaths.map((p) => `${truth.endpointOrigin}${p}`) } : null,
    summary: { pages: pages.length, fetched: pages.filter((p) => p.fetched).length, failed: pages.filter((p) => !p.fetched).length, findings: sorted.length, byRule },
    rules: rules.map((r) => ({ id: r.id, title: r.title })),
    pages: pages.sort((a, b) => a.path.localeCompare(b.path)),
    findings: sorted,
  };
}

const STATUS_LINE = {
  green: "GREEN — every page fetched and parsed, no findings",
  drift: "RED — docs teach a broken or stale setup",
  "could-not-run": "RED — could not run (some pages were not checked; this is NOT a healthy result)",
};

/** Plain-text report, deterministic for a given report object. */
export function renderText(report) {
  const out = [];
  out.push(`docs-drift report — ${report.date} (UTC) — source: ${report.source}`);
  out.push(`status: ${STATUS_LINE[report.status]} — exit ${report.exitCode}`);
  if (report.truth) {
    out.push(`live truth (${report.truthSource ?? "repo data"}): ${Object.entries(report.truth.counts).map(([k, v]) => `${k}=${v}`).join(" ")} · endpoints ${report.truth.endpoints.join(" ")}`);
  }
  const s = report.summary;
  out.push(`pages: ${s.pages} (fetched ${s.fetched}, failed ${s.failed}) · findings: ${s.findings}${s.findings ? ` (${Object.keys(s.byRule).sort().map((r) => `${r}×${s.byRule[r]}`).join(" ")})` : ""}`);
  out.push("");
  out.push("rules:");
  for (const r of report.rules) out.push(`  ${r.id}  ${r.title}`);
  out.push("");
  out.push("findings:");
  if (report.findings.length === 0) out.push("  (none)");
  for (const f of report.findings) {
    out.push(`  [${f.rule}] ${f.pagePath}${f.line ? `:${f.line}:${f.col + 1}` : ""} — ${f.message}`);
    if (f.excerpt) out.push(`         ${f.excerpt}`);
  }
  out.push("");
  out.push("pages:");
  for (const p of report.pages) {
    out.push(`  ${p.fetched ? "ok  " : "FAIL"} ${String(p.findings).padStart(3)}  ${p.path}${p.required ? `  [required:${p.role}]` : ""}${p.inIndex ? "" : "  [not in llms.txt index]"}${p.error ? `  — ${p.error}` : ""}`);
  }
  return out.join("\n") + "\n";
}

function parseArgs(argv) {
  const args = { live: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--live") args.live = true;
    else if (a === "--snapshot") args.snapshot = argv[++i];
    else if (a === "--save-snapshot") args.saveSnapshot = argv[++i];
    else if (a === "--json-out") args.jsonOut = argv[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  if (args.live === Boolean(args.snapshot)) throw new Error("pass exactly one of --live or --snapshot <dir>");
  return args;
}

/**
 * Whole run, injectable for tests. Returns {report, text}.
 * @param {{args: object, fetchImpl?: typeof fetch, truthLoader?: () => object, now?: Date}} opts
 */
export async function run({ args, fetchImpl = globalThis.fetch, truthLoader = loadSurfaceTruth, now = new Date() }) {
  let loaded;
  try {
    loaded = args.live ? await loadLive({ guardedFetch: createGuardedFetch({ fetchImpl }) }) : loadSnapshot(args.snapshot);
  } catch (err) {
    loaded = { source: args.live ? "live" : `snapshot:${args.snapshot}`, indexes: [{ lang: "all", index: "(load)", error: String(err?.message || err) }], pages: [] };
  }
  // A snapshot carries the truth of the day it was taken; live runs always use repo data.
  let truth = !args.live && loaded.truth ? loaded.truth : null;
  let truthError;
  const truthSource = truth ? "recorded in snapshot" : "repo data";
  if (!truth) {
    try {
      truth = truthLoader();
    } catch (err) {
      truthError = String(err?.message || err);
    }
  }
  if (args.saveSnapshot && args.live) saveSnapshot(args.saveSnapshot, loaded, { capturedAt: now.toISOString(), truth });
  const report = { ...buildReport({ loaded, truth, truthError, now }), truthSource };
  return { report, text: renderText(report) };
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[docs-drift] ${err.message}`);
    process.exit(EXIT.COULD_NOT_RUN);
  }
  const { report, text } = await run({ args });
  process.stdout.write(text);
  if (args.jsonOut) writeFileSync(args.jsonOut, JSON.stringify(report, null, 2) + "\n");
  process.exit(report.exitCode);
}

// 0.9.59 (I7, RV-review F3): compare REALPATHS on both sides. argv[1] is not resolved through
// symlinks (macOS /tmp -> /private/tmp, a symlinked checkout) but import.meta.url is, so a raw
// compare skipped main() and exited 0 with no output.
function invokedDirectly() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}
if (invokedDirectly()) {
  main().catch((err) => {
    console.error(`[docs-drift] FATAL (could not run): ${err?.stack || err}`);
    process.exit(EXIT.COULD_NOT_RUN);
  });
}
