/**
 * monitoring/docs-drift/pages.mjs
 *
 * Which public docs pages the check reads, and how it gets them.
 *
 * Pages are DISCOVERED from GitBook's per-section llms.txt index (one row per
 * section in DISCOVERY_INDEXES), so a page the docs team adds to the AI section
 * is checked without touching this file. REQUIRED_PAGES lists the pages the
 * check must always cover (the client set-up pages, quickstarts, tools
 * reference, agent set-up page); a required page that is missing from the
 * index is still fetched, and if it cannot be fetched that is an R5
 * "could not run" finding — never a silent skip.
 *
 * GitBook serves every page as markdown at "<page>.md" (stated at the top of
 * each page), which keeps code blocks inside tabs/steppers intact.
 */

export const DOCS_ORIGIN = "https://developer.novada.com";

/** One row per docs section to crawl. `prefix` limits discovery to that section. */
export const DISCOVERY_INDEXES = Object.freeze([
  Object.freeze({ lang: "en", index: `${DOCS_ORIGIN}/novada/ai/llms.txt`, prefix: "/novada/ai/" }),
  Object.freeze({ lang: "zh", index: `${DOCS_ORIGIN}/novada/zh/ai-shu-ju-jie-ru/llms.txt`, prefix: "/novada/zh/ai-shu-ju-jie-ru/" }),
]);

/** Pages that must be checked every run (path without ".md"). */
export const REQUIRED_PAGES = Object.freeze([
  // English — client set-up pages
  { path: "/novada/ai/integrations/claude-desktop", role: "client" },
  { path: "/novada/ai/integrations/cursor", role: "client" },
  { path: "/novada/ai/integrations/vs-code", role: "client" },
  { path: "/novada/ai/integrations/claude-code", role: "client" },
  { path: "/novada/ai/integrations/windsurf", role: "client" },
  { path: "/novada/ai/integrations/chatgpt-and-openai-api", role: "client" },
  // English — MCP server pages
  { path: "/novada/ai/mcp-server/hosted-quickstart", role: "quickstart" },
  { path: "/novada/ai/mcp-server/local-quickstart", role: "quickstart" },
  { path: "/novada/ai/mcp-server/tools-reference", role: "tools-reference" },
  { path: "/novada/ai/get-started/set-up-with-an-ai-agent", role: "for-agents" },
  // 中文 — the same pages
  { path: "/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/claude-desktop", role: "client" },
  { path: "/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/cursor", role: "client" },
  { path: "/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/vs-code", role: "client" },
  { path: "/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/claude-code", role: "client" },
  { path: "/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/windsurf", role: "client" },
  { path: "/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/chatgpt-yu-openai-api", role: "client" },
  { path: "/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/tuo-guan-kuai-su-ru-men", role: "quickstart" },
  { path: "/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/ben-di-kuai-su-ru-men", role: "quickstart" },
  { path: "/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/gong-ju-can-kao", role: "tools-reference" },
  { path: "/novada/zh/ai-shu-ju-jie-ru/kai-shi-shi-yong/shi-yong-ai-zhi-neng-ti-zi-dong-pei-zhi", role: "for-agents" },
]);

/**
 * Parse a GitBook llms.txt index into page paths (without ".md") under `prefix`.
 * Only markdown links to `${DOCS_ORIGIN}<prefix>...md` count.
 */
export function parseLlmsIndex(text, prefix) {
  const out = [];
  const seen = new Set();
  const re = /\]\((https:\/\/developer\.novada\.com(\/[^)\s]+?)\.md)\)/g;
  for (const m of String(text).matchAll(re)) {
    const p = m[2];
    if (!p.startsWith(prefix)) continue;
    if (seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

/** Merge discovered paths with REQUIRED_PAGES into a sorted, de-duplicated page list. */
export function mergePages(discovered, required = REQUIRED_PAGES) {
  const roleByPath = new Map(required.map((r) => [r.path, r.role]));
  const all = new Set([...discovered, ...required.map((r) => r.path)]);
  return [...all].sort().map((p) => ({
    path: p,
    url: `${DOCS_ORIGIN}${p}`,
    mdUrl: `${DOCS_ORIGIN}${p}.md`,
    role: roleByPath.get(p) ?? "other",
    required: roleByPath.has(p),
    inIndex: discovered.includes(p),
  }));
}
