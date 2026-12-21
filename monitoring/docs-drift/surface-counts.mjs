/**
 * monitoring/docs-drift/surface-counts.mjs
 *
 * The live truth the docs are compared against, computed from repo data on
 * every run — never typed in as numbers:
 *
 *   local        npm-package's registered tools (REGISTERED_TOOL_NAMES, read by
 *                scripts/check-hosted-drift.mjs's loader — same data the hosted
 *                drift gate already checks)
 *   hosted       config/surfaces.json  surfaces.hosted.tools
 *   openai       config/surfaces.json  surfaces.openai.tools (ChatGPT/OpenAI OAuth clients)
 *   claude       hosted-server/vercel/api/_surface.ts  CLAUDE_SURFACE_TOOLS (/claude/mcp)
 *   hostedHidden npm-package/src/tools/discover.ts  HOSTED_HIDDEN_TOOLS (local-only tools)
 *
 * and the endpoint paths the hosted server answers on: "/mcp" plus every row
 * of _surface.ts's SURFACE_PATH_RULES.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractToolNames, loadRegisteredToolNames, loadHostedHiddenNames } from "../../scripts/check-hosted-drift.mjs";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const ENDPOINT_ORIGIN = "https://mcp.novada.com";
export const DEFAULT_ENDPOINT_PATH = "/mcp";

function surfaceToolCount(manifest, name) {
  const tools = manifest?.surfaces?.[name]?.tools;
  if (!Array.isArray(tools) || tools.length === 0) {
    throw new Error(`config/surfaces.json has no non-empty surfaces.${name}.tools array`);
  }
  return tools.length;
}

/** Parse SURFACE_PATH_RULES' `path: "/x/mcp"` rows out of _surface.ts text. */
export function parseSurfacePaths(surfaceTs) {
  const start = surfaceTs.indexOf("export const SURFACE_PATH_RULES");
  if (start === -1) throw new Error("_surface.ts: SURFACE_PATH_RULES not found");
  const end = surfaceTs.indexOf("];", start);
  if (end === -1) throw new Error("_surface.ts: SURFACE_PATH_RULES has no closing ];");
  const paths = [...surfaceTs.slice(start, end).matchAll(/path:\s*"(\/[^"]+)"/g)].map((m) => m[1]);
  if (paths.length === 0) throw new Error("_surface.ts: SURFACE_PATH_RULES lists zero paths");
  return paths;
}

/**
 * @param {{root?: string, registered?: () => Set<string>, hidden?: () => Set<string>}} [opts]
 *   `root` points at a repo checkout (tests use a temp copy with edited data).
 * @returns {{counts: {local: number, hosted: number, openai: number, claude: number, hostedHidden: number}, endpointPaths: string[], endpointOrigin: string, sources: Record<string, string>}}
 */
export function loadSurfaceTruth({ root = REPO_ROOT, registered = loadRegisteredToolNames, hidden = loadHostedHiddenNames } = {}) {
  const manifest = JSON.parse(readFileSync(path.join(root, "config", "surfaces.json"), "utf8"));
  const surfaceTs = readFileSync(path.join(root, "hosted-server", "vercel", "api", "_surface.ts"), "utf8");
  const claude = extractToolNames(surfaceTs, "export const CLAUDE_SURFACE_TOOLS", "]);", "_surface.ts CLAUDE_SURFACE_TOOLS");
  const counts = {
    local: registered().size,
    hosted: surfaceToolCount(manifest, "hosted"),
    openai: surfaceToolCount(manifest, "openai"),
    claude: new Set(claude).size,
    hostedHidden: hidden().size,
  };
  return {
    counts,
    endpointOrigin: ENDPOINT_ORIGIN,
    endpointPaths: [DEFAULT_ENDPOINT_PATH, ...parseSurfacePaths(surfaceTs)],
    sources: {
      local: "npm-package/src/tools/registry.ts (+ platform scraper configs) via scripts/check-hosted-drift.mjs",
      hosted: "config/surfaces.json surfaces.hosted.tools",
      openai: "config/surfaces.json surfaces.openai.tools",
      claude: "hosted-server/vercel/api/_surface.ts CLAUDE_SURFACE_TOOLS",
      hostedHidden: "npm-package/src/tools/discover.ts HOSTED_HIDDEN_TOOLS",
    },
  };
}
