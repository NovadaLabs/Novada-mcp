#!/usr/bin/env node
/**
 * monitoring/docs-drift/notify.mjs
 *
 * DingTalk alert for the weekly docs-drift check. Reuses
 * monitoring/dingtalk/send.mjs (signing, keyword, retry) — no second sender.
 *
 * Problems only (owner 2026-11-27, same as monitoring/dingtalk): the workflow
 * calls this ONLY when the check exited non-zero, and this module refuses to
 * send for a report that is green. "Could not run" is a problem and is sent.
 *
 * Outside GitHub Actions (GITHUB_ACTIONS !== "true") the notifier is a no-op
 * stub: it prints what it would have sent and returns without any network
 * call. That keeps local and VM runs from ever posting to the group.
 *
 * Usage (inside the workflow):
 *   node monitoring/docs-drift/notify.mjs --report docs-drift-report.json
 *   node monitoring/docs-drift/notify.mjs --fatal "<reason>"
 *
 * Env (same names as monitoring/dingtalk/run.mjs):
 *   DINGTALK_WEBHOOK_URL  required to send inside Actions — unset → exit 1 (fail loudly)
 *   DINGTALK_SECRET       optional — 加签 signing
 *   DINGTALK_KEYWORD      optional — keyword-security robots (auto-ensured by send.mjs)
 *   DRY_RUN=1             print the message instead of sending
 *   GITHUB_RUN_URL        optional — link to the run in the message
 *
 * Exit: 0 sent / stubbed / skipped-green / dry-run · 1 send failed or webhook missing.
 */
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sendDingTalk } from "../dingtalk/send.mjs";

export const MAX_FINDING_LINES = 20;

/**
 * 0.9.59 I14 (RV-review R2-4): page-derived text written OUTSIDE a code span in the
 * DingTalk markdown. Markdown link/image syntax and code-span delimiters are made inert
 * and stay readable: "[" and "]" become the full-width "［" "］", a backtick becomes "'".
 */
export function inertText(text) {
  return String(text).replace(/`/g, "'").replace(/\[/g, "［").replace(/\]/g, "］");
}

/**
 * An excerpt is raw docs text. A backtick inside it would close the code span early and let any
 * markdown after it (a link) render live in the alert, so each backtick becomes ' and the excerpt
 * stays inside ONE code span (0.9.59 I8, RV-review F4).
 */
export function excerptCodeSpan(excerpt) {
  return `\`${String(excerpt).replace(/`/g, "'")}\``;
}
export const SEND_TIMEOUT_MS = 15_000;

export function isGitHubActions(env = process.env) {
  return env.GITHUB_ACTIONS === "true";
}

/** fetch with a hard timeout so a stuck webhook cannot stall the job. */
function withTimeout(fetchImpl, ms = SEND_TIMEOUT_MS) {
  return (url, init = {}) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(ms) });
}

/**
 * Why this report is worth a message, or null when it is green.
 * Fail-closed: a missing/garbled report, zero pages checked, or any finding is a problem.
 */
export function reportProblem(report) {
  if (!report || typeof report !== "object") return "no-report";
  const pages = Array.isArray(report.pages) ? report.pages : [];
  const findings = Array.isArray(report.findings) ? report.findings : [];
  if (findings.some((f) => f?.rule === "R5")) return "could-not-run";
  if (pages.length === 0) return "could-not-run";
  if (findings.length > 0) return "drift";
  if (report.status !== "green") return "unknown-status";
  return null;
}

/** Compose the DingTalk markdown for a non-green report. */
export function buildMessage(report, { runUrl } = {}) {
  const problem = reportProblem(report);
  const date = String(report?.date || "").slice(0, 10) || "unknown-date";
  const findings = Array.isArray(report?.findings) ? report.findings : [];
  const pages = Array.isArray(report?.pages) ? report.pages : [];
  const couldNotRun = problem === "could-not-run" || problem === "no-report";
  const title = couldNotRun
    ? `📄 Novada MCP 文档巡检 — ${date} — ❌ 巡检未能运行`
    : `📄 Novada MCP 文档巡检 — ${date} — 🔴 文档教了错误配置 ${findings.length} 处`;
  const lines = [`### ${title}`, ""];
  if (problem === "no-report") {
    lines.push("**巡检未能运行：没有拿到报告文件。** 请看本次 Actions 运行日志。");
  } else {
    const byRule = {};
    for (const f of findings) byRule[f.rule] = (byRule[f.rule] || 0) + 1;
    const ruleSummary = Object.keys(byRule).sort().map((r) => `${r}×${byRule[r]}`).join(" · ") || "无";
    lines.push(`检查页面 ${pages.length} 个 · 发现 ${findings.length} 处（${ruleSummary}）`);
    if (couldNotRun) lines.push("", "**有页面没抓到或解析失败（R5）——这些页面本次没有被检查，不能算正常。**");
    lines.push("");
    for (const f of findings.slice(0, MAX_FINDING_LINES)) {
      // 0.9.59 I14 (RV-review R2-4): every finding field written outside the excerpt's code
      // span can carry page text (R3 puts a header value into f.message), so it goes through
      // inertText; the excerpt goes through excerptCodeSpan (I8).
      lines.push(`- **${inertText(f.rule)}** ${inertText(f.pagePath ?? f.page)}${f.line ? `:${inertText(f.line)}` : ""} — ${inertText(f.message)}${f.excerpt ? ` ${excerptCodeSpan(f.excerpt)}` : ""}`);
    }
    if (findings.length > MAX_FINDING_LINES) lines.push(`- …另有 ${findings.length - MAX_FINDING_LINES} 处，见运行日志/附件`);
  }
  lines.push("", `_每周文档巡检 · developer.novada.com AI/MCP 页面${runUrl ? ` · [运行记录](${runUrl})` : ""}_`);
  return { title, text: lines.join("\n") };
}

/**
 * Send (or stub) one problems-only message.
 * @returns {Promise<{ok: boolean, stubbed?: boolean, skipped?: string, dryRun?: boolean, error?: string}>}
 */
export async function notifyProblem({ report, env = process.env, sendFn = sendDingTalk, fetchFn = globalThis.fetch, log = console.log } = {}) {
  const problem = reportProblem(report);
  if (problem === null) {
    log("[docs-drift/notify] report is green — nothing to send (problems only)");
    return { ok: true, skipped: "green" };
  }
  const { title, text } = buildMessage(report, { runUrl: env.GITHUB_RUN_URL });
  if (!isGitHubActions(env)) {
    log(`[docs-drift/notify] STUB (not running in GitHub Actions) — no message sent. Would send: ${title}`);
    return { ok: true, stubbed: true, title, text };
  }
  if (env.DRY_RUN === "1") {
    return sendFn({ title, text, dryRun: true });
  }
  if (!env.DINGTALK_WEBHOOK_URL) {
    console.error("[docs-drift/notify] DINGTALK_WEBHOOK_URL is not set — the alert cannot be delivered (failing loudly)");
    return { ok: false, error: "missing-webhook-url" };
  }
  return sendFn({
    webhookUrl: env.DINGTALK_WEBHOOK_URL,
    secret: env.DINGTALK_SECRET || undefined,
    keyword: env.DINGTALK_KEYWORD || undefined,
    title,
    text,
    fetchFn: withTimeout(fetchFn),
  });
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--report") out.report = argv[++i];
    else if (argv[i] === "--fatal") out.fatal = argv[++i];
  }
  return out;
}

/** Load a report file; a missing or unparseable file becomes a could-not-run report. */
export function loadReport(path, fatal) {
  if (fatal) return { status: "could-not-run", date: new Date().toISOString(), pages: [], findings: [{ rule: "R5", page: "(whole run)", message: `could not run: ${fatal}` }] };
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    return { status: "could-not-run", date: new Date().toISOString(), pages: [], findings: [{ rule: "R5", page: "(whole run)", message: `could not run: report ${path ?? "(none)"} unreadable — ${String(err?.message || err).slice(0, 120)}` }] };
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const report = loadReport(args.report, args.fatal);
  const res = await notifyProblem({ report });
  process.exit(res.ok ? 0 : 1);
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
    console.error(`[docs-drift/notify] FATAL: ${err?.stack || err}`);
    process.exit(1);
  });
}
