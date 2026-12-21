import { z } from "zod";
import { TOOL_REGISTRY, TOOL_CATEGORIES, POPULATED_TOOL_CATEGORIES, TOOL_GROUPS, GROUP_TOOL_NAMES, TOOL_LEDGERS, LEDGER_TOOL_NAMES, LEDGER_EXPLAINER, } from "./registry.js";
import { VERSION } from "../config.js";
import { availabilityStatusLabel, stripVerifiedWorkingClaim, utcDateString } from "../_core/description_surface.js";
/**
 * Tools the hosted endpoint never lists. MIRRORS HOSTED_HIDDEN in
 * hosted-server/vercel/api/mcp.ts (same 8 names) — keep the two in sync.
 * Used only for the hosted-vs-local note in novada_discover's group listing.
 *
 * novada_static_ip_mgmt was REMOVED from this list 2026-11-01 (owner decision
 * option A): its plain read-only actions ("list"/"export") are now served on
 * hosted. "open"/"renew" (billable WRITE actions) and, per a 2026-11-01
 * FOLLOW-UP FINAL decision, "reveal_credentials" (real credentials need a
 * human-in-the-loop confirmation the stateless hosted endpoint cannot
 * perform) are all refused, at the ACTION level inside the tool itself (see
 * static_ip_mgmt.ts's assertActionAvailableOnRuntime) — not via this
 * whole-tool hiding mechanism.
 */
export const HOSTED_HIDDEN_TOOLS = [
    "novada_browser_flow",
    "novada_browser",
    "novada_site_copy",
    "novada_ip_whitelist",
    "novada_capture_apikey",
    "novada_session_stats",
    "novada_search_feedback",
    "novada_verify",
];
import { CATALOG_BY_DOMAIN, CATALOG_DOMAINS, WORKING_PLATFORM_NAMES, WORKING_OP_COUNT } from "../data/scraper_catalog.js";
// ─── Tool Catalog ─────────────────────────────────────────────────────────────
// The catalog is DERIVED from the canonical registry (./registry.ts) — the single
// source of truth — so it can never list a tool that isn't registered, nor omit a
// tool that is. Drift is asserted by tests/tools/discover.test.ts.
// ─── Zod Schema ───────────────────────────────────────────────────────────────
export const DiscoverParamsSchema = z.object({
    category: z
        // Use POPULATED_TOOL_CATEGORIES (categories with >=1 registry entry) so that
        // zero-entry placeholders like "Auth" never appear in the enum, the inputSchema
        // description, or Zod validation-error hints shown to callers.
        .enum(POPULATED_TOOL_CATEGORIES)
        .optional()
        .describe(`Optional category filter. One of: ${POPULATED_TOOL_CATEGORIES.map((c) => `'${c}'`).join(", ")}. Omit to list all tools.`),
    platform: z
        .string()
        .optional()
        .describe(`Optional platform domain to look up (e.g. 'amazon.com', 'tiktok.com'). When provided, returns all operations for that platform from the scraper catalog — free, no API call, no credit cost. Mutually exclusive with category: if both are provided, platform takes priority.`),
});
/**
 * C-7/G-10 fix: no Novada backend exposes a per-call monetary cost today (the
 * hosted gateway's own footer prints the same "cost: unknown" admission). Print
 * this literal string for every billable tool's Cost cell instead of omitting
 * the column or inventing a number — never silence the fact that cost is unknown.
 */
const COST_NOT_REPORTED = "not reported (backend ③)";
export function validateDiscoverParams(args) {
    return DiscoverParamsSchema.parse(args ?? {});
}
// ─── Tool Implementation ──────────────────────────────────────────────────────
/**
 * List all available Novada tools, grouped by category.
 * Agents should call this first to understand what tools are available.
 * The listing is derived from the canonical TOOL_REGISTRY.
 *
 * @param visibleTools Optional allowlist of tool names to include. When provided,
 *   only registered tools whose name is in the set are listed — used by the hosted
 *   endpoint so the catalog reflects only the tools actually exposed there (e.g.
 *   browser tools and disk-writing tools are excluded on hosted). Names not in the
 *   registry are ignored; omit the arg to list the full registry (local MCP).
 */
export async function novadaDiscover(params, visibleTools) {
    const { category, platform } = params;
    // ─── Platform lookup shortcut (no API call, no credit cost) ─────────────────
    if (platform) {
        const platformOps = CATALOG_BY_DOMAIN.get(platform);
        if (!platformOps) {
            const validDomains = CATALOG_DOMAINS.join(", ");
            return (`Platform '${platform}' is not in the scraper catalog. ` +
                `Valid platform domains: ${validDomains}. ` +
                `For platforms not in this list, use novada_extract instead.`);
        }
        const lines = [
            `## ${platform} — Scraper Operations`,
            "",
            `**${platformOps.size} operations available.** Use with novada_scrape({ platform: "${platform}", operation: "<operation_id>", params: {...} })`,
            "",
            "| Operation | Required Params | Format |",
            "|-----------|-----------------|--------|",
        ];
        for (const [slug, op] of platformOps) {
            const reqParams = op.params
                .filter(p => p.required)
                .map(p => p.key)
                .join(", ") || "(none)";
            const statusNote = op.status === "backend_broken"
                ? ` ⚠️ backend-broken: ${op.broken_reason ?? "backend failure"}`
                : "";
            lines.push(`| \`${slug}\` | ${reqParams}${statusNote} | ${op.format} |`);
        }
        return lines.join("\n");
    }
    const visible = visibleTools
        ? TOOL_REGISTRY.filter((t) => visibleTools.has(t.name))
        : TOOL_REGISTRY;
    const entries = category
        ? visible.filter((t) => t.category === category)
        : visible;
    if (entries.length === 0) {
        // Determine why the result is empty:
        //   (a) the category exists in the full registry but is filtered out of the
        //       visible set → gated message with count + novada_account pointer
        //   (b) the category has zero entries in the full registry itself → truly
        //       unknown / empty category message
        const fullRegistryCount = TOOL_REGISTRY.filter((t) => t.category === category).length;
        if (fullRegistryCount > 0) {
            // Category is real but gated in this session
            const toolWord = fullRegistryCount === 1 ? "tool" : "tools";
            return (`Category "${category}" has ${fullRegistryCount} registered ${toolWord} ` +
                `but none are exposed in this session. ` +
                `Call \`novada_account\` to see your balance, plans, and entitlements ` +
                `and whether this category is available to you.`);
        }
        // Truly empty or unknown category (future-proofing: if a TOOL_CATEGORIES
        // entry has no registry entries yet).
        // Only advertise categories that actually have >= 1 registry entry so that
        // a zero-entry placeholder (e.g. "Auth") is never listed as a retry target
        // — an agent retrying category=Auth would loop forever.
        const nonEmptyCategories = TOOL_CATEGORIES.filter((c) => TOOL_REGISTRY.some((t) => t.category === c));
        const validCategories = nonEmptyCategories.join(", ");
        return (`No tools found for category: ${category}. ` +
            `Valid categories are: ${validCategories}.`);
    }
    // Group by category
    const grouped = new Map();
    for (const entry of entries) {
        const existing = grouped.get(entry.category) ?? [];
        existing.push(entry);
        grouped.set(entry.category, existing);
    }
    // 0.9.59 I12 (RV-review R2-2): the status cell and description read the
    // availability flag table, like every other surface that shows a tool.
    const today = utcDateString();
    const flaggedCount = entries.filter((t) => t.status === "active" && availabilityStatusLabel(t.name, today) !== undefined).length;
    const lines = [
        "## Novada MCP — Tool Catalog",
        "",
        `> ${category ? `Showing tools in category: **${category}**` : "All tools listed below, grouped by category."}`,
        flaggedCount > 0
            ? "> Status: ✅ active = available now  |  ⚠️ flagged = a recent live check failed, see the tool's description for the working alternative  |  🔜 todo = planned, not yet available"
            : "> Status: ✅ active = available now  |  🔜 todo = planned, not yet available",
        // Same NOVADA_SERVER_VERSION invariant as setup.ts: hosted injects HOSTED_VERSION here.
        `> server_version: ${process.env.NOVADA_SERVER_VERSION ?? VERSION}`,
        "",
    ];
    const activeCount = entries.filter((t) => t.status === "active").length;
    const todoCount = entries.filter((t) => t.status === "todo").length;
    lines.push(`**${activeCount} active**${flaggedCount > 0 ? ` (${flaggedCount} flagged)` : ""} | ${todoCount} planned | ${entries.length} total`);
    lines.push("");
    const orderedCategories = TOOL_CATEGORIES.filter((c) => grouped.has(c));
    for (const cat of orderedCategories) {
        const tools = grouped.get(cat);
        lines.push(`### ${cat}`);
        lines.push("");
        lines.push("| Tool | Description | Ledger | Cost | Status |");
        lines.push("|------|-------------|--------|------|--------|");
        for (const tool of tools) {
            const statusIcon = tool.status === "active"
                ? (availabilityStatusLabel(tool.name, today) ?? "✅ active")
                : "🔜 todo";
            const description = stripVerifiedWorkingClaim(tool.name, tool.description, today);
            // Truncate description to keep table readable
            const desc = description.length > 100
                ? description.slice(0, 97) + "..."
                : description;
            // C-7/G-10 fix: surface which ledger funds this tool, and be explicit
            // that per-call monetary cost is NOT known rather than silently omitting
            // a cost column — "unset" would only ever appear if a registry row shipped
            // without a ledger, which tests/consistency/registry-ledger-taxonomy.test.ts
            // fails the build over; it is not expected to render in practice.
            const ledgerCell = tool.ledger ?? "unset";
            const costCell = tool.ledger === "none" ? "free" : COST_NOT_REPORTED;
            lines.push(`| \`${tool.name}\` | ${desc} | ${ledgerCell} | ${costCell} | ${statusIcon} |`);
        }
        lines.push("");
    }
    // Derive which Next Steps bullets to include based on the visible tool set.
    const visibleNames = new Set(visible.map((t) => t.name));
    // ─── Tool Groups reference (F-1/F-7 audit, W-B1) ───────────────────────────
    // Class-driven from registry.ts's GROUP_TOOL_NAMES — a new tool automatically
    // appears here via its registry row's `group`, no per-tool edit needed. Counts
    // are narrowed to THIS session's visible set so the "hides" math is honest when
    // a NOVADA_TOOLS/NOVADA_GROUPS (local) or ?tools=/?groups= (hosted) filter is
    // already active. Rendered as prose (no `| \`name\` |` table cells) so it never
    // collides with the tools-table regex other callers/tests scan for.
    //
    // Copy note (W-B1, coordinator review): the 4-group partition below is a
    // REFERENCE classification — it is only wired to the identical `?groups=`/
    // `NOVADA_GROUPS` VALUE for "scrapers" (both surfaces) and "meta" (hosted only,
    // narrowed — see caveat below). Hosted's PRE-EXISTING "core"/"account" keys
    // return smaller, DIFFERENTLY-SCOPED sets and are called out explicitly so this
    // text stays true on both surfaces instead of implying `?groups=core` reproduces
    // the count below.
    lines.push("---");
    lines.push("## Tool Groups");
    lines.push("");
    lines.push("Canonical 4-group reference partition (registry-derived; every tool belongs to exactly one). " +
        "Wiring to an actual filter differs by surface — this list itself is always accurate for THIS session; " +
        "whether a given `?groups=`/`NOVADA_GROUPS` VALUE reproduces it depends on the surface:");
    lines.push("- **Always exact, either surface:** `NOVADA_TOOLS=<names>` (local) / `?tools=<names>` (hosted) — list the exact tool names from any group below.");
    lines.push("- **`scrapers`:** exact match on BOTH `NOVADA_GROUPS=scraper` (local, pre-existing key) and `?groups=scrapers` (hosted).");
    lines.push("- **`meta`:** hosted's `?groups=meta` returns a NARROWER 2-tool subset (novada_discover, novada_setup) — " +
        "novada_session_stats/novada_search_feedback are permanently hidden on hosted (in-memory state that resets every serverless call).");
    lines.push("- **`core` / `account`:** hosted already has its OWN, differently-scoped `?groups=core` (10 tools) and `?groups=account` (3 tools) — " +
        `these do NOT match the counts below. Hosted permanently hides ${HOSTED_HIDDEN_TOOLS.length} write/stateful tools total (${HOSTED_HIDDEN_TOOLS.join(", ")}). ` +
        "Call `novada_discover` on your actual endpoint to see this session's real filtered set — don't assume the counts below.");
    lines.push("");
    for (const group of TOOL_GROUPS) {
        const memberNames = GROUP_TOOL_NAMES[group].filter((n) => visibleNames.has(n));
        const hides = visible.length - memberNames.length;
        lines.push(`- **${group}** (${memberNames.length} tool${memberNames.length === 1 ? "" : "s"}): ` +
            memberNames.map((n) => `\`${n}\``).join(", ") +
            ` — filtering to only this group would hide ${hides} other tool${hides === 1 ? "" : "s"}.`);
    }
    lines.push("");
    // ─── Billing reference (C-7/G-10 audit, W-B4) ──────────────────────────────
    // Class-driven from registry.ts's LEDGER_TOOL_NAMES/LEDGER_EXPLAINER — a new
    // tool automatically appears under the right ledger here via its registry
    // row's `ledger` field, no per-tool edit needed. Counts are narrowed to THIS
    // session's visible set, mirroring the Tool Groups section above.
    lines.push("---");
    lines.push("## Billing");
    lines.push("");
    lines.push("The Ledger column above shows which balance a tool's call draws on. Per-call " +
        `monetary cost is NOT reported anywhere in this catalog — no Novada backend exposes ` +
        `a per-call price today — so the Cost column reads "${COST_NOT_REPORTED}" for every ` +
        "non-free tool rather than silently omitting it or inventing a number. Treat the Ledger " +
        "column as your cost-shape signal until a real per-call price is surfaced.");
    lines.push("");
    lines.push("Which ledger funds what (tool counts narrowed to this session's visible tools):");
    for (const l of TOOL_LEDGERS) {
        const memberNames = LEDGER_TOOL_NAMES[l].filter((n) => visibleNames.has(n));
        lines.push(`- **${l}** (${memberNames.length} tool${memberNames.length === 1 ? "" : "s"}): ${LEDGER_EXPLAINER[l]}`);
    }
    lines.push("");
    lines.push("Check your balances any time with `novada_account` — section=\"balance\" for Wallet, " +
        "section=\"plans\" for Capture and every other per-product ledger (both together via the " +
        "default section=\"summary\").");
    lines.push("");
    lines.push("---");
    lines.push("## Next Steps");
    lines.push("");
    lines.push("- **Start here:** Call `novada_account` to see your balance, plans, and entitlements.");
    lines.push("- **Search the web:** Use `novada_search` for queries, `novada_extract` for specific URLs.");
    lines.push(`- **Structured data:** Use \`novada_scrape\` for ${WORKING_PLATFORM_NAMES.length} active platforms (~${WORKING_OP_COUNT} operations) (${WORKING_PLATFORM_NAMES.slice(0, 3).join(", ")}, etc.).`);
    lines.push("- **Full research:** Use `novada_research` for multi-source synthesis.");
    if (visibleNames.has("novada_proxy")) {
        lines.push("- **Proxy access:** Use `novada_proxy` for geo-targeted IP rotation.");
    }
    if (visibleNames.has("novada_browser")) {
        lines.push("- **Browser automation:** Use `novada_browser` for interactive flows (login, click, screenshot).");
    }
    return lines.join("\n");
}
//# sourceMappingURL=discover.js.map