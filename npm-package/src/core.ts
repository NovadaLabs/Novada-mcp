/**
 * core.ts — side-effect-free shared catalog + dispatch.
 *
 * NO top-level server construction, no process.exit, no stdio boot.
 * Safe to import from any transport (stdio index.ts, hosted mcp.ts, tests).
 *
 * Exports:
 *   TOOLS          — the MCP tool catalog, DERIVED from REGISTERED_TOOL_NAMES so it can
 *                    never drift from registry.ts. Tools in _TOOL_DEFINITIONS whose name
 *                    is absent from the registry are dispatch-only (hidden from ListTools).
 *   HIDDEN_ALIASES — tool names dispatched but intentionally absent from TOOLS
 *   dispatch()     — name → validated → tool fn → string result
 *                    THROWS on unknown tool and on tool errors (no envelope, no catch)
 *
 * Single source of truth: registry.ts controls the visible set. Add a name there to
 * surface it; remove a name there to hide it. _TOOL_DEFINITIONS holds the full
 * MCP schema for every dispatchable tool (visible + hidden).
 */

import {
  novadaSearch,
  novadaExtract,
  novadaCrawl,
  novadaResearch,
  novadaMap,
  novadaSiteCopy,
  novadaProxy,
  novadaScrape,
  novadaVerify,
  novadaBrowser,
  novadaDiscover,
  novadaBrowserFlow,
  novadaAiMonitor,
  novadaMonitor,
  validateMonitorParams,
  validateSearchParams,
  validateExtractParams,
  validateCrawlParams,
  validateResearchParams,
  validateMapParams,
  validateSiteCopyParams,
  validateProxyParams,
  PROXY_ALIAS_MAP,
  validateScrapeParams,
  validateVerifyParams,
  validateBrowserParams,
  validateDiscoverParams,
  validateBrowserFlowParams,
  REGISTERED_TOOL_NAMES,
  TOOL_REGISTRY,
} from "./tools/index.js";
import { PLATFORM_SCRAPER_DEFS, PLATFORM_SCRAPER_HANDLERS, PLATFORM_SCRAPER_TOOLS } from "./tools/platform_scrapers.js";
import { WORKING_PLATFORM_NAMES, WORKING_PLATFORM_DOMAINS, WORKING_OP_COUNT, SCRAPER_CATALOG } from "./data/scraper_catalog.js";
import {
  renderDescriptionForSurface,
  renderInputSchemaForSurface,
  renderAvailabilityNotice,
  withAvailabilityFallback,
  utcDateString,
  type ServingRuntime,
} from "./_core/description_surface.js";
import { currentFetchPolicy, withFetchPolicy, DIRECT_FETCH_POLICY, neutralizePolicyError } from "./utils/fetch-policy.js";
import { makeNovadaError, NovadaErrorCode } from "./_core/errors.js";
import { plainExtract, plainCrawl, plainMap, plainAccount } from "./tools/plain_reader.js";
import type { ProgressReporter } from "./tools/crawl.js";
import type { ElicitConfirmFn } from "./tools/static_ip_mgmt.js";
import {
  SearchParamsSchema,
  ExtractParamsSchema,
  CrawlParamsSchema,
  ResearchParamsSchema,
  MapParamsSchema,
  SiteCopyParamsSchema,
  SITE_COPY_HARD_MAX,
  ProxyParamsSchema,
  ScrapeParamsSchema,
  VerifyParamsSchema,
  BrowserParamsSchema,
  AiMonitorParamsSchema,
  validateAiMonitorParams,
  HealthParamsSchema,
  validateHealthParams,
} from "./tools/types.js";
import {
  _performRenderProbe,
  HEALTH_PROBE_DISCLAIMER,
  formatProbeSection,
} from "./tools/health.js";
import { DiscoverParamsSchema } from "./tools/discover.js";
import { BrowserFlowParamsSchema } from "./tools/browser_flow.js";
import { MonitorParamsSchema } from "./tools/monitor.js";
import {
  ProxyResidentialParamsSchema,
  validateProxyResidentialParams,
  ProxyIspParamsSchema,
  validateProxyIspParams,
  ProxyDatacenterParamsSchema,
  validateProxyDatacenterParams,
  ProxyMobileParamsSchema,
  validateProxyMobileParams,
  ProxyStaticParamsSchema,
  validateProxyStaticParams,
  ProxyDedicatedParamsSchema,
  validateProxyDedicatedParams,
  novadaSetup,
  validateSetupParams,
  SetupParamsSchema,
  novadaAccount,
  validateAccountParams,
  AccountParamsSchema,
  WalletBalanceParamsSchema,
  WalletUsageRecordParamsSchema,
  novadaProxyAccountCreate,
  validateProxyAccountCreateParams,
  ProxyAccountCreateParamsSchema,
  novadaProxyAccountList,
  validateProxyAccountListParams,
  ProxyAccountListParamsSchema,
  TrafficDailyParamsSchema,
  PlanBalanceAllParamsSchema,
  CaptureLogsParamsSchema,
  AccountSummaryParamsSchema,
  novadaIpWhitelist,
  validateIpWhitelistParams,
  IpWhitelistParamsSchema,
  novadaCaptureApikey,
  validateCaptureApikeyParams,
  CaptureApikeyParamsSchema,
  novadaScraperTaskMgmt,
  validateScraperTaskMgmtParams,
  ScraperTaskMgmtParamsSchema,
  novadaStaticIpMgmt,
  validateStaticIpMgmtParams,
  StaticIpMgmtParamsSchema,
  novadaSessionStats,
  validateSessionStatsParams,
  SessionStatsParamsSchema,
  novadaSearchFeedback,
  validateSearchFeedbackParams,
  SearchFeedbackParamsSchema,
  ScraperSubmitParamsSchema,
  ScraperStatusParamsSchema,
  ScraperResultParamsSchema,
} from "./tools/index.js";
// zodToMcpSchema lives in utils/mcp-schema.ts (not defined here) so BOTH this file's
// hand-written tool definitions AND tools/platform_scraper.ts's factory-generated
// ones share one conversion — factory-generated definitions must not import back
// from core.ts (core.ts spreads their output into _TOOL_DEFINITIONS below), so the
// shared function lives in a leaf util instead of either module.
import { zodToMcpSchema } from "./utils/mcp-schema.js";
import { coerceFormStrings } from "./utils/coerce-form-strings.js";

// ─── Tool Definitions ────────────────────────────────────────────────────────
// _TOOL_DEFINITIONS holds the full MCP schema (description + inputSchema + annotations)
// for EVERY dispatchable tool — both visible (in registry) and hidden (dispatch-only).
// Exported (read-only, for test/introspection use only — e.g. tests/tools/tool-definitions.test.ts
// and tests/contract/output-schema.test.ts import it directly instead of parsing this file as
// text, so factory-generated entries below are just as visible to those guards as hand-written
// ones). The public `TOOLS` below is still the real dispatch/ListTools contract — external code
// and tools/index.ts consumers should keep using `TOOLS`/`dispatch()`, not this array.

// Round 3b (S1-connector, 2026-10-13): the short platform slugs novada_scrape's
// own description lists after "Prefer the dedicated tool when one exists:" —
// derived from the ACTUAL registered PLATFORM_SCRAPER_TOOLS (post empty-working-
// op-set exclusion), never hand-listed, so a tool disappearing (e.g.
// novada_scrape_shein) can't leave a stale slug behind in this description.
// Round 4b: exported (was module-private) so index.ts's --help CLI banner can
// reuse this SAME derivation for its "N dedicated platform scrapers (...)" line
// instead of hand-listing slugs there too — the exact drift class (a stale
// hand-typed list surviving a tool's removal, e.g. novada_scrape_shein) the
// Round-4 review flagged in that file.
export const DEDICATED_PLATFORM_SLUGS: string[] = PLATFORM_SCRAPER_TOOLS.map((t) =>
  t.toolDefinition.name.replace(/^novada_scrape_/, ""),
);

// Round 4 (S1-connector, F1): the honest example for "use the GENERIC tool because
// there's no dedicated one" — a platform with >=1 working op but NO dedicated
// novada_scrape_<platform> sibling. Derived, not hand-picked: a dedicated-tool gap
// (ChatGPT) can ALSO have zero working ops, in which case citing it as a usable
// example would itself be a false "presents a 0-working-op platform as usable"
// claim. Today this set is empty (ChatGPT and SHEIN are the only two dedicated-
// tool-gap platforms, and both are currently fully backend_broken) — the
// description below renders no parenthetical example in that case rather than
// naming an unusable one.
const DEDICATED_TOOL_DOMAINS: ReadonlySet<string> = new Set(PLATFORM_SCRAPER_TOOLS.map((t) => t.config.platform));
const NO_DEDICATED_TOOL_WORKING_EXAMPLE: string | undefined = WORKING_PLATFORM_DOMAINS
  .filter((d) => !DEDICATED_TOOL_DOMAINS.has(d))
  .map((d) => SCRAPER_CATALOG.find((p) => p.domain === d)!.name)[0];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const _TOOL_DEFINITIONS: Array<{ name: string; description: string; inputSchema: Record<string, unknown>; annotations: Record<string, boolean> }> = [
  {
    name: "novada_search",
    description: `Search the web and return result titles, URLs, and snippets, ranked by relevance.

**Use for:** current events, finding URLs, fact-checking, topic research. Set enrich_top=true to also extract the full content of the top result.
**Not for:** reading a known URL (novada_extract) or gathering passages from several sources in one call (novada_research).
**Engines:** engine='google' (default), 'duckduckgo', or 'yandex' (Russian and Eastern European content).
**Domain filtering:** includeDomains/excludeDomains inject \`site:domain\` into the query (not API-side).{{local}}
**Project grouping:** \`project="my-project"\` groups outputs under a subfolder (~/Downloads/novada-mcp/<date>/<project>/).{{/local}}`,
    inputSchema: zodToMcpSchema(SearchParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "novada_extract",
    description: `Extract content from any URL. Uses a plain fetch first and switches to JS rendering or a full browser only when the page needs it. Batch mode: pass url as an array for up to 10 pages in parallel.
**Batch mode does not auto-escalate:** with 2+ URLs and render="auto" (default), each page is fetched once at its starting tier — a plain fetch, or the tier the site is registered/remembered to need (render when that is browser and no browser is configured) — and never switches tiers or tries the archive.org fallback on its own. A page that needed another tier, or came back near-empty, is flagged \`escalation_skipped:true\` with the exact follow-up call, which keeps the caller's other parameters (e.g. novada_extract on that single URL, or with render="render"/"browser"). Pass render="render"/"browser" to fetch every URL in the batch that way.

**Format selection:**
- \`format="markdown"\` (default): full-page content for reading/analysis.
- \`format="json"\`: structured object (url, title, content, quality, links, structured_data, fields, hints, mode, fetched_at). Use with \`fields=["price","title"]\` to populate \`fields\`. Common mistake: using markdown when you need specific fields — use format="json"+fields instead.
- \`format="html"\`: raw HTML (truncated at 100K chars by default; adjust via max_chars).
- \`clean=true\`: strip nav/sidebar, main content only (~15K chars vs ~100K full page).

**Use for:** reading pages, batch-extracting search results, structured fields (price, author, date) — including JavaScript-heavy pages.
**Not for:** multi-page crawl (novada_crawl){{sibling:novada_map}}, URL discovery (novada_map){{/sibling}}{{sibling:novada_scrape}}, structured platform data like Amazon/LinkedIn (novada_scrape){{/sibling}}.
**Key rule:** leave render="auto" (default) — on a single URL it uses a plain fetch when that is enough and escalates to JS rendering only when the page needs it; set render="render" only for known JS-heavy SPAs.
**Geo-routing:** \`country="de"\` (ISO 2-letter) routes render fetches through that country's exit IP — for localized pricing or geo-restricted content.{{local}}
**Auto-saved:** every extraction is written to \`~/Downloads/novada-mcp/YYYY-MM-DD/\` (path shown in the response).
**Project grouping:** \`project="my-project"\` groups outputs under a subfolder.{{/local}}`,
    inputSchema: zodToMcpSchema(ExtractParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "novada_crawl",
    description: `Use when you need content from a bounded set of pages (up to 20) and don't have the URLs yet. Crawls BFS/DFS, extracts each page inline. Use select_paths globs to target sections (e.g. "/docs/api/**").

{{sibling:novada_site_copy}}**Wrong tool for whole-site jobs:** for >20 pages or a full docs site on disk, use \`novada_site_copy\` instead (up to 1000 pages, streams to disk, returns a manifest). {{/sibling}}novada_crawl hard-caps at 20 pages and returns bodies inline.

**Best for:** content analysis across a handful of related pages, returned inline.
**Not for:** a single page (novada_extract){{sibling:novada_map}}, URL discovery only (novada_map){{/sibling}}{{sibling:novada_site_copy}}, a whole site to disk (novada_site_copy){{/sibling}}.
**Performance:** avoid max_pages > 10 on large sites — crawl time scales ~1.4s/page (max_pages=20 ≈ 28s minimum). Use select_paths to narrow scope before raising max_pages.
**Rendering:** \`render\` defaults to "auto" (static first, escalates to JS on detection) — not static-only.`,
    inputSchema: zodToMcpSchema(CrawlParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "novada_research",
    description: `One call → 3-10 parallel searches across Google/Bing/DuckDuckGo → dedup → extracts full content from top sources → returns CITED SOURCE MATERIAL (numbered passages), not a written answer. Extractive, not generative — you compose the final answer from the gathered passages.

**Use for:** complex questions needing passages from ≥3 independent sources in one call — comparative analysis, market research, technical deep dives, competitive intelligence. Replaces 5-10 manual search+extract calls.
**Not for:** a single fact or one URL (novada_search), a known URL (novada_extract), or a finished prose report (this returns source material, not an answer).
**Depth:** "quick" (3 queries), "deep" (6), "comprehensive" (8-9), "auto" (default — quick or deep by question length, never comprehensive).{{local}}
**Project grouping:** \`project="my-project"\` groups outputs under a subfolder.{{/local}}
**Recency:** \`time_range\` ("day"|"week"|"month"|"year"), \`start_date\`/\`end_date\` (ISO YYYY-MM-DD) propagate to every internal search call.
**Response size:** extracts full content from the top 5 sources only (even at depth="comprehensive"); each source is capped at novada_extract's own default 25,000-char limit — bounded total, not unbounded "every source in full."`,
    inputSchema: zodToMcpSchema(ResearchParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "novada_map",
    description: `Discover URLs on a site before deciding what to read. Tries sitemap.xml first (fast), falls back to BFS crawl. Returns URLs only — no content. Hard cap: 100 URLs.

**Best for:** site structure discovery, finding the right subpage, pre-flight before novada_crawl/novada_extract.
**Not for:** reading content (use novada_crawl/novada_extract){{sibling:novada_site_copy}} or copying a whole site to disk (novada_site_copy){{/sibling}}.
**Note:** limited results on JS SPAs — flagged in the output.`,
    inputSchema: zodToMcpSchema(MapParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "novada_site_copy",
    description: `Copy an entire docs site/section to disk as clean markdown — one .md file per page — returning a COMPACT manifest, not page bodies. Use for a whole knowledge base on disk (offline docs ingest, RAG corpus, full-site mirror).

**Discovery order:** (1) llms.txt/llms-full.txt if present, (2) sitemap.xml, (3) scoped same-host BFS to completion. select_paths/exclude_paths and same-host are always enforced.
**Best for:** "copy all of docs.x.com", a local docs corpus, ingesting an llms.txt index.
**Not for:** a single page (novada_extract), a few pages inline (novada_crawl), URL discovery only (novada_map).
**Output:** each page streams to \`~/Downloads/novada-mcp/<date>/<project|domain>/site-copy/<slug>.md\`; \`manifest.json\` records {url,file,title,word_count,depth,bytes,status} per page. The tool returns a compact summary + manifest path, not inline content — read the .md files or manifest.json after it completes.
**Scale:** max_pages default 200, hard max ${SITE_COPY_HARD_MAX}, drained until the queue is empty or the ceiling is hit.`,
    inputSchema: zodToMcpSchema(SiteCopyParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "novada_scrape",
    description: `Use for structured data from a specific platform — clean tabular records, not raw HTML. Proxies the Novada Scraper API (scraper.novada.com; public docs: https://developer.novada.com/novada/advanced-proxy-solutions/scraper-api/target-sites-supported-by-scraper-api). Supports ${WORKING_PLATFORM_NAMES.length} platforms (~${WORKING_OP_COUNT} operations): ${WORKING_PLATFORM_NAMES.join(", ")}.

**Best for:** e-commerce product data, social posts/comments, job listings, reviews, real estate, market data.
**Not for:** general web pages outside this platform list — use novada_extract instead.
**Prefer the dedicated tool when one exists:** for ${DEDICATED_PLATFORM_SLUGS.join("/")}, call novada_scrape_<platform> instead — same engine, but its \`operation\` enum uses typed friendly names and is rejected client-side before any network call if wrong. Use THIS generic tool for platforms with no dedicated sibling${NO_DEDICATED_TOOL_WORKING_EXAMPLE ? ` (e.g. ${NO_DEDICATED_TOOL_WORKING_EXAMPLE})` : ""} or when resuming by task_id.
**Output formats:** markdown (default table), json (records array inside a fenced "## Scrape Results" block), toon (pipe-separated, 40-65% smaller — best for large result sets), csv, excel (base64), html.
**Example:** platform="amazon.com", operation="amazon_product_keywords", params={keyword:"iphone 16", num:5}.
**Amazon price fields:** trust \`final_price\`/\`price\` (check \`_price_source\`) — \`initial_price\` and \`buybox_prices.final_price\` are often 0 by design, not a bug; \`buybox_prices.unit_price\` is raw per-unit data, never the listing price.
**Discover platforms:** read the \`novada://scraper-platforms\` resource for the full, always-current operation list (slugs + required params), or see the public reference at https://developer.novada.com/novada/advanced-proxy-solutions/scraper-api/target-sites-supported-by-scraper-api.
**Resume:** pass \`task_id\` from a prior status:processing call to fetch the result without a new billable task (platform/operation still required, display-only).{{local}}
**Project grouping:** \`project="my-project"\` groups outputs under a subfolder.{{/local}}`,
    inputSchema: zodToMcpSchema(ScrapeParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: false, destructiveHint: false, openWorldHint: true },
  },
  // novada_scrape_amazon (and, as they're added/removed, its per-platform siblings) is
  // GENERATED by the platform-scraper factory (src/tools/platform_scraper.ts) from a
  // declarative config (src/tools/scrape_amazon.ts) — spread here rather than
  // hand-written so this definition can never drift from the generated tool, and so
  // adding a new per-platform tool never requires touching this array again.
  ...PLATFORM_SCRAPER_DEFS,
  {
    name: "novada_proxy",
    description: `Route your own HTTP requests through residential or mobile IPs — geo-targeting, IP rotation, bypassing IP-based rate limits. Returns a proxy URL, shell exports, or a curl --proxy flag (format=url|env|curl).

**Best for:** a specific country/city IP, sticky multi-step sessions, testing geo-restricted content.
**Not for:** page extraction (novada_extract — proxy is automatic) or web search (novada_search).
**Returns a masked config:** username shown as \`<PROXY_USER>\`, password as \`***\` — credentials are never printed. {{local}}Set NOVADA_PROXY_USER/PASS (or let them auto-fetch from NOVADA_API_KEY) and fill the password from your environment.{{/local}}{{hosted}}Take user/pass from dashboard.novada.com and use the returned host/port/username pattern.{{/hosted}}

**\`type\` guide:**
- \`residential\` — real home ISP IPs; for anti-bot-protected targets, and where to escalate when other types are blocked
- \`isp\` — looks like a home user; suited to social/ecommerce; ignores country param
- \`datacenter\` — datacenter IPs; for high-volume work on targets without anti-bot protection
- \`mobile\` — 4G/5G device IPs; mobile-targeted content and app APIs
- \`static\` — same dedicated ISP IP every request; set session_id + country explicitly for account-management workflows — omitting either silently falls back to a SHARED "default"/"us" identity, not an error
- \`dedicated\` — exclusive datacenter IP; set session_id explicitly for high-trust platforms — omitting it silently falls back to a SHARED "default" identity, not an error

**Escalation when blocked:** datacenter → isp → residential.`,
    inputSchema: zodToMcpSchema(ProxyParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "novada_proxy_residential",
    description: `Route requests through residential IPs — real home ISP addresses from a 100M+ IP pool. Best anti-bot bypass for geo-restricted or protected pages.

**Best for:** Anti-bot protected pages, geo-restricted content, platforms that block datacenter IPs.
**Not for:** novada_extract or novada_crawl — they handle proxy routing internally. These credentials are for your own HTTP clients (curl, requests, axios).
**Params:** url (optional), country (ISO 2-letter), city (optional, requires country), session_id (optional for sticky IP).
**Formats:** "url", "env", "curl".
**Note:** the strongest anti-bot bypass of the proxy types; country targets geo-restricted content.
**Requires:** NOVADA_PROXY_ENDPOINT env var. NOVADA_PROXY_USER/PASS are auto-fetched from your account using NOVADA_API_KEY if not explicitly set.`,
    inputSchema: zodToMcpSchema(ProxyResidentialParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "novada_proxy_isp",
    description: `Route requests through ISP-assigned IPs that look like real home users — ideal for social media and ecommerce platforms.

**Best for:** Social media scraping, ecommerce platforms, any site distinguishing home users from datacenter IPs.
**Not for:** novada_extract or novada_crawl — they handle proxy routing internally. These credentials are for your own HTTP clients (curl, requests, axios).
**Params:** url (optional), country (ISO 2-letter, optional), session_id (optional for sticky IP).
**Formats:** "url", "env", "curl".
**Note:** looks like a real home user; novada_proxy_residential is the stronger anti-bot alternative.
**Requires:** NOVADA_PROXY_ENDPOINT env var. NOVADA_PROXY_USER/PASS are auto-fetched from your account using NOVADA_API_KEY if not explicitly set.`,
    inputSchema: zodToMcpSchema(ProxyIspParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "novada_proxy_datacenter",
    description: `Route requests through datacenter IPs — fastest and most cost-effective option for high-volume scraping of targets without aggressive anti-bot.

**Best for:** APIs, public data feeds, high-volume scraping of non-protected targets.
**Not for:** novada_extract or novada_crawl — they handle proxy routing internally. These credentials are for your own HTTP clients (curl, requests, axios).
**Params:** url (optional), country (ISO 2-letter, optional), session_id (optional for sticky IP).
**Formats:** "url", "env", "curl".
**Note:** the fastest and cheapest proxy type; novada_proxy_isp and novada_proxy_residential are progressively stronger anti-bot alternatives.
**Requires:** NOVADA_PROXY_ENDPOINT env var. NOVADA_PROXY_USER/PASS are auto-fetched from your account using NOVADA_API_KEY if not explicitly set.`,
    inputSchema: zodToMcpSchema(ProxyDatacenterParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "novada_proxy_mobile",
    description: `Route requests through 4G/5G mobile IPs — real mobile device IPs ideal for mobile-targeted content and apps.

**Best for:** Mobile-targeted content, app APIs, platforms serving different content to mobile vs desktop.
**Not for:** novada_extract or novada_crawl — they handle proxy routing internally. These credentials are for your own HTTP clients (curl, requests, axios).
**Params:** url (optional), country (ISO 2-letter, optional), carrier (optional, e.g. 'verizon'), session_id (optional for sticky IP).
**Formats:** "url", "env", "curl".
**Note:** pairing with a mobile User-Agent gives the most realistic mobile simulation.
**Requires:** NOVADA_PROXY_ENDPOINT env var. NOVADA_PROXY_USER/PASS are auto-fetched from your account using NOVADA_API_KEY if not explicitly set.`,
    inputSchema: zodToMcpSchema(ProxyMobileParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "novada_proxy_static",
    description: `Route requests through a dedicated static ISP IP that never changes — same IP every request for a given session_id + country.

**Best for:** Account management, login-dependent workflows, platforms that flag IP changes as suspicious.
**Not for:** novada_extract or novada_crawl — they handle proxy routing internally. These credentials are for your own HTTP clients (curl, requests, axios).
**Params:** url (optional), country (ISO 2-letter, REQUIRED — each country has a distinct pool of dedicated IPs; omitting it errors), session_id (REQUIRED — determines which dedicated IP is assigned; omitting it errors. Same session_id always returns the same IP).
**Formats:** "url", "env", "curl".
**Note:** the same session_id always returns the same IP — keep it fixed for the lifetime of the account it's assigned to.
**Requires:** NOVADA_PROXY_ENDPOINT env var. NOVADA_PROXY_USER/PASS are auto-fetched from your account using NOVADA_API_KEY if not explicitly set.`,
    inputSchema: zodToMcpSchema(ProxyStaticParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "novada_proxy_dedicated",
    description: `Route requests through an exclusive datacenter IP not shared with any other user — clean reputation, zero contamination risk.

**Best for:** High-trust platforms, workflows needing a pristine IP with no negative history.
**Not for:** novada_extract or novada_crawl — they handle proxy routing internally. These credentials are for your own HTTP clients (curl, requests, axios).
**Params:** url (optional), session_id (REQUIRED — determines your exclusive datacenter IP assignment; omitting it errors. Same session_id always returns the same dedicated IP).
**Formats:** "url", "env", "curl".
**Note:** exclusive — not shared with other users; novada_proxy_residential is the alternative when a human-like (ISP) IP appearance matters more than exclusivity.
**Requires:** NOVADA_PROXY_ENDPOINT env var. NOVADA_PROXY_USER/PASS are auto-fetched from your account using NOVADA_API_KEY if not explicitly set.`,
    inputSchema: zodToMcpSchema(ProxyDedicatedParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "novada_verify",
    description: `Check whether a factual claim is supported by web sources. Runs 3 parallel searches (supporting, skeptical, fact-check angles) and returns a verdict: supported / unsupported / contested / insufficient_data.

**Best for:** checking claims before citing them, cross-validating findings, detecting misinformation.
**Not for:** open-ended questions (novada_research) or reading a specific URL (novada_extract).
**Note:** signal-based (search balance), not definitive. Confidence 0–100 indicates certainty.`,
    inputSchema: zodToMcpSchema(VerifyParamsSchema),
    // idempotentHint:false — novada_verify runs live web searches; results are non-deterministic
    // (search index changes between calls). Two identical calls may return different verdicts.
    annotations: { readOnlyHint: true, idempotentHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "novada_browser",
    description: `Interact with a web page — click, fill forms, scroll, screenshot, or run JavaScript. Chain multiple actions in one call.

**Best for:** login flows, paginated content, SPAs, form submission, visual verification, scraping behind interactions.
**Not for:** simple page reads (novada_extract), structured data (novada_scrape), raw HTML (novada_extract format="html").
**Actions:** navigate, click, type, screenshot, snapshot, aria_snapshot, evaluate, wait, scroll, hover, press_key, select — up to 20/call. snapshot = full DOM text; aria_snapshot = smaller semantic tree (prefer it for extraction).
**Sessions:** session_id reuses the same page (cookies, login) across calls — reliable only on the local/long-lived server; on hosted serverless, treat each call as one-shot. close_session releases early.
**Auth:** NOVADA_API_KEY auto-provisions Browser API credentials; NOVADA_BROWSER_WS optionally overrides.
**SPAs:** wait with domcontentloaded, never networkidle. \`country\` is accepted but not yet applied to the browser exit node — don't rely on it for geo-routing.
**Constraint:** close_session/list_sessions must be the ONLY action in the call.`,
    inputSchema: zodToMcpSchema(BrowserParamsSchema),
    // destructiveHint:true (connector-review fix) — this tool clicks, types, submits
    // forms, and runs arbitrary JS on third-party pages. Those actions can be
    // irreversible from the caller's point of view (submit an order, delete a
    // record, log out a session) even though the tool itself never deletes Novada's
    // own data — readOnlyHint stays false (it's not a read) and destructiveHint
    // reflects that real-world effect, matching Claude's auto-permission posture for
    // every other write tool in this file.
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "novada_discover",
    description: `Lists all available Novada tools — name, description, category, group, and status. Useful at the start of a task to find the right tool, or whenever another tool's description isn't enough to decide between two options.

**Returns:** a markdown table grouped by category, plus a Tool Groups reference (core/scrapers/account/meta).
**Filter:** category narrows the catalog (e.g. category="Proxy"); NOVADA_GROUPS/NOVADA_TOOLS (local) or ?groups=/?tools= (hosted) narrow the actual tool set exposed on this connection.
**Status:** active = available now. Output includes server_version.

**Auth:** a single NOVADA_API_KEY authenticates search/extract/research/crawl/scrape/unblock/proxy auto-provisioning — no separate keys needed. NOVADA_BROWSER_WS/NOVADA_PROXY_ENDPOINT unlock extras, no extra key. See novada_account (section="summary") for balance/plans/entitlements.`,
    inputSchema: zodToMcpSchema(DiscoverParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "novada_scraper_submit",
    description: `Deprecated alias — novada_scrape now returns records synchronously in one call; use novada_scrape instead. Pass platform, operation, and optional params — identical to novada_scrape. For resuming a slow job, pass task_id to novada_scrape directly.`,
    inputSchema: zodToMcpSchema(ScraperSubmitParamsSchema),
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "novada_scraper_status",
    description: `Deprecated alias — novada_scrape now returns records synchronously in one call; use novada_scrape instead. Pass task_id to novada_scrape to resume a slow job without submitting a new billable task.`,
    inputSchema: zodToMcpSchema(ScraperStatusParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "novada_scraper_result",
    description: `Deprecated alias — novada_scrape now returns records synchronously in one call; use novada_scrape instead. Pass task_id to novada_scrape to resume a slow job without submitting a new billable task.`,
    inputSchema: zodToMcpSchema(ScraperResultParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "novada_browser_flow",
    description: `Simplified browser automation — 5 actions (click, scroll, wait, type, screenshot). Use only if you need this simpler interface or novada_browser is unavailable.

**novada_browser is primary/more capable** — full CDP access, 12 action types + 2 session-management actions. Prefer it for new automation.
**Use this when:** you need the simplified flow API or have an existing workflow built on it.
**Actions:** click, scroll, wait, type, screenshot — up to 20/call.
**Sessions:** session_id reuses the browser instance (cookies, login) across calls; expires after 10 min idle.
**Not for:** reading one URL without interaction (novada_extract) or structured platform data (novada_scrape).`,
    inputSchema: zodToMcpSchema(BrowserFlowParamsSchema),
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "novada_ai_monitor",
    description: `Search PUBLIC indexed pages on AI-company domains (chatgpt.com/openai.com, perplexity.ai, anthropic.com, etc.) for brand mentions and sentiment. NOT page-change monitoring{{sibling:novada_monitor}} (novada_monitor){{/sibling}} and does NOT query live AI models — a brand absent from indexed pages may still be discussed live; this only reflects indexed-page coverage.

**How it works:** for each selected domain group, runs a Google search scoped to that domain (e.g. site:openai.com "brandname") and analyzes snippets for sentiment, claims, and competitor co-mentions.
**Best for:** checking brand presence on AI-company public docs/blogs/changelogs.
**Not for:** live model answers about your brand (query the model directly), general web search (novada_search){{sibling:novada_scrape}}, real-time social monitoring (novada_scrape with twitter/instagram){{/sibling}}.
**Output:** per-domain sentiment (positive/neutral/negative), key claims from indexed snippets, competitor mentions, mention counts, source URLs.
**Domains:** chatgpt.com+openai.com, perplexity.ai, grok.com+x.com/i/grok, claude.ai+anthropic.com, gemini.google.com. Default: chatgpt, perplexity, grok.`,
    inputSchema: zodToMcpSchema(AiMonitorParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "novada_monitor",
    description: `Detect changes on a web page over time. Extracts content, computes a hash, and compares it with the previous check. Returns changed/unchanged plus field-level diffs.

**Use for:** e-commerce price monitoring, stock tracking, content-change detection, competitive pricing alerts.
**How:** the first call sets a baseline; later calls compare against it and report changes. Pass fields=["price","availability"] for field-level % diffs.
**Not for:** one-time extraction (novada_extract) or a full crawl (novada_crawl).
**Storage:** the "baseline" is an in-memory, process-local cache (keyed by URL) — never written to disk, a database, or any durable/external store, and never returned to or readable by any other caller. This is why readOnlyHint stays true despite the "write a baseline" language: nothing outside this process's own memory is touched.

⚠️ **Hosted endpoint (mcp.novada.com) limitation:** that in-memory cache does NOT survive between calls on hosted's serverless runtime — every call is a cold function with no prior state, so change detection always returns baseline_recorded. Use the local server (\`npx novada-mcp\`) or diff externally for real change detection.`,
    inputSchema: zodToMcpSchema(MonitorParamsSchema),
    // Round 4 (S1-connector, F4, independent judge 2026-10-13): judge flagged
    // readOnlyHint:true + destructiveHint:false alongside idempotentHint:false
    // and "the first call sets a baseline" as an annotation/description
    // tension. Verified what actually happens (tools/monitor.ts): `monitorStore`
    // is a plain in-process `Map` — no disk write, no KV write, no external
    // store of any kind, on EITHER surface (hosted's serverless cold-start
    // means it doesn't even survive to a second call there). readOnlyHint:true
    // stays correct (nothing outside this process's own memory is ever
    // touched) and destructiveHint:false stays correct (nothing is destroyed).
    // idempotentHint:false is ALSO correct and unrelated to the above: it
    // describes repeat-call RESULT variance (changed/unchanged), not storage
    // durability — a tool can be side-effect-free yet still non-idempotent.
    // Kept all three hints unchanged; fixed the DESCRIPTION instead (above) to
    // make the ephemeral, process-local nature of the "baseline" explicit so
    // the hints and the prose no longer read as contradictory.
    annotations: { readOnlyHint: true, idempotentHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "novada_setup",
    description: `Onboarding and key-validation tool — useful at the start of a session, or whenever another tool reports a missing/invalid key.

**What it does:**
1. **Validates your key** — one cheap account read (wallet balance) confirms it works and shows your balance. No per-product probes, no credit cost.
2. **Guides you if keyless** — register at the Novada dashboard, copy your API key, get exact config snippets for Claude Code/Desktop/Cursor/VS Code/Windsurf.
3. **Orients you** — a plain-language list of core capabilities (search, extract, scrape, browser, account) plus add-ons.

**Reports one of 3 states:** valid key (ready) · invalid key (fix it) · no key (register). Output includes server_version.
**Auth-free by design:** a missing key never errors here — it guides, with a machine-usable agent_instruction for what to tell the user next.
**Unified key:** NOVADA_API_KEY covers search/extract/unblock/scraper/research/crawl/map/browser/proxy auto-provisioning. NOVADA_BROWSER_WS/NOVADA_PROXY_ENDPOINT are optional add-ons needing no separate key.`,
    inputSchema: zodToMcpSchema(SetupParamsSchema),
    // openWorldHint:true — now performs one authoritative account read to validate the key.
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: true },
  },
  // ─── KR-6: developer-api account-management tools ─────────────────────────
  {
    name: "novada_account",
    description: `Single-call account & billing dashboard. Composes wallet balance, plan balances, capture logs, and health entitlements via the \`section\` param.

**Best for:** "what's my account status / balance" one-shot checks.
**section="summary" (default):** wallet balance + plan quotas + recent capture logs + product entitlements.
**section="balance":** master wallet currency balance.
**section="usage":** paginated transaction history (start_time/end_time/page/page_size).
**section="plans":** per-product plan balances (residential/isp/mobile/datacenter/static/capture); filter with products[].
**section="traffic":** daily proxy traffic consumption; filter with start_time/end_time/products[].{{local}}
**Auth:** NOVADA_DEVELOPER_API_KEY (falls back to NOVADA_API_KEY).{{/local}}`,
    // Round 4 (S1-connector, F1 addendum): the back-compat alias list
    // ("novada_wallet_balance, novada_wallet_usage_record, novada_plan_balance_all,
    // novada_traffic_daily, novada_capture_logs, novada_account_summary,
    // novada_health, novada_health_all — all route here") used to be printed in
    // this model-facing description. Per the examiner's strict rule, a
    // description must never name a tool-shaped token that isn't itself a real
    // entry in the serving surface's tools/list — these 8 names are
    // HIDDEN_ALIASES (dispatch-only, never listed), not real tools on ANY
    // surface. The aliases themselves are UNCHANGED and still route here
    // (see HIDDEN_ALIASES above + the dispatch() switch) — only the
    // documentation of them moved here and to docs/TOOLS.md.
    inputSchema: zodToMcpSchema(AccountParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "novada_proxy_account_create",
    description: `⚠️ WRITE — Create a proxy sub-account. Two-step approval-token gate.

**Behavior:** call once WITHOUT \`approval_token\` to get a \`confirmation_required\` JSON preview (password masked) plus a fresh \`approval_token\` valid for 10 minutes — this does NOT hit the API. Show the preview to the human, then re-call with the EXACT SAME parameters plus that \`approval_token\` after explicit approval. \`confirm: true\` is a deprecated no-op and does NOT substitute for the token.

**Best for:** provisioning a team-member or per-project sub-account against your master plan.
**Params:** product ("1"=Residential, "2"=Rotating ISP, "3"=Rotating Datacenter, "4"=Unlimited, "7"=Unblocker, "9"=Mobile), account (3-64, [a-zA-Z0-9_-]), password (8-64), status ("1" active default | "-3" disabled), remark?, limit_flow? (GB cap), approval_token.
**Wire format:** multipart/form-data.{{local}}
**Auth:** NOVADA_DEVELOPER_API_KEY (falls back to NOVADA_API_KEY).{{/local}}`,
    inputSchema: zodToMcpSchema(ProxyAccountCreateParamsSchema),
    // destructiveHint:true (connector-review fix) — creates a real, billable
    // sub-account against the caller's master plan (an account-mutation action with
    // financial consequence), gated by the same two-step approval_token confirmation
    // as novada_ip_whitelist/novada_static_ip_mgmt/novada_capture_apikey below, all of
    // which already carry destructiveHint:true. This tool was the one member of that
    // same class left at false — same class, same hint, so Claude prompts for
    // confirmation before running it instead of treating it as a safe no-prompt call.
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: "novada_proxy_account_list",
    description: `List proxy sub-accounts (wraps developer-api POST /v1/proxy_account/list).

**Best for:** auditing sub-accounts, finding account names before rotating credentials.
**Params:** product (REQUIRED — same codes as create), page, limit (max 200), status? ("1"|"-3"), account? (exact-match filter).
**Wire format:** multipart/form-data.{{local}}
**Auth:** NOVADA_DEVELOPER_API_KEY (falls back to NOVADA_API_KEY).{{/local}}`,
    inputSchema: zodToMcpSchema(ProxyAccountListParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "novada_ip_whitelist",
    description: `Manage the proxy IP whitelist — add/list/delete/remark — for Residential (1), Unlimited (4), and Static ISP (5).

**Actions:** "add" (WRITE, gated by approval_token), "list" (read-only), "del" (WRITE, gated by approval_token), "remark" (WRITE, gated by approval_token).
**Behavior for "add"/"del"/"remark":** call once WITHOUT \`approval_token\` to get a preview plus a fresh token (valid 10 minutes) — this does NOT hit the API. Re-call with the EXACT SAME parameters plus that token to execute. \`confirm: true\` is a deprecated no-op.
**Required:** action, product (1=Residential, 4=Unlimited, 5=Static ISP).{{local}}
**Auth:** NOVADA_DEVELOPER_API_KEY (falls back to NOVADA_API_KEY).{{/local}}`,
    inputSchema: zodToMcpSchema(IpWhitelistParamsSchema),
    // NOV-578 #5: action:"del" permanently removes whitelist entries → destructiveHint MUST be
    // true so MCP clients surface a confirmation. (add/remark also write; list is read-only, but
    // per-tool annotations can't vary by action, so the tool takes its most dangerous posture.)
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: true, openWorldHint: false },
  },
  // ─── Ghost tools wired in L3 fix ──────────────────────────────────────────
  {
    name: "novada_capture_apikey",
    description: `Get or reset the Capture API key (wraps POST /v1/capture/get_apikey and /v1/capture/reset_apikey).

**Actions:** "get" = retrieve the current key (read-only). "reset" = regenerate it — DESTRUCTIVE, invalidates the old key, gated by a two-step approval_token.
**Behavior:** call "reset" once WITHOUT \`approval_token\` to get a warning preview plus a fresh token (valid 10 minutes) — this does NOT call the API. Re-call with the EXACT SAME parameters plus that token to execute. \`confirm: true\` is a deprecated no-op.{{local}}
**Auth:** NOVADA_DEVELOPER_API_KEY (falls back to NOVADA_API_KEY).{{/local}}`,
    inputSchema: zodToMcpSchema(CaptureApikeyParamsSchema),
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: "novada_scraper_task_mgmt",
    description: `Deprecated alias — novada_scrape now returns records synchronously in one call; use novada_scrape instead. Pass task_id to novada_scrape to resume a slow job without submitting a new billable task.`,
    inputSchema: zodToMcpSchema(ScraperTaskMgmtParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "novada_static_ip_mgmt",
    description: `Manage static ISP IPs (wraps /v1/static_house/* developer-api endpoints).

**Actions:** "open" = purchase new IPs (WRITE, gated by approval_token; local MCP server only — not available on the hosted endpoint). "renew" = renew existing IPs (WRITE, gated by approval_token; local MCP server only — not available on the hosted endpoint). "export"/"list" = read-only, dial credentials masked; available on every runtime. "reveal_credentials" = shows the REAL proxy username/password for the filtered IPs — local MCP server only (not available on the hosted endpoint); only use when the human user explicitly asked for them (e.g. to configure another tool with their own static IPs). With an elicitation-capable MCP client, "reveal_credentials" is a single call confirmed by the human user in a live dialog; otherwise it uses the same preview + approval_token two-step as "open"/"renew".
**Behavior for "open"/"renew"/"reveal_credentials":** call once WITHOUT \`approval_token\` to get a preview plus a fresh token (valid 10 minutes) — for "open"/"renew" this does NOT hit the API; for "reveal_credentials" it shows only masked IP/port/region/expiry (no credentials yet), or is skipped entirely when the connected client confirms via an elicitation dialog instead. Re-call with the EXACT SAME parameters plus that token to execute. \`confirm: true\` is a deprecated no-op.{{local}}
**Auth:** NOVADA_DEVELOPER_API_KEY (falls back to NOVADA_API_KEY).{{/local}}`,
    inputSchema: zodToMcpSchema(StaticIpMgmtParamsSchema),
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: true, openWorldHint: false },
  },
  // ─── NOV-321 / NOV-323: session telemetry + search feedback ───────────────
  {
    name: "novada_session_stats",
    description: `Per-process / per-session usage telemetry: tool-call counts, the last-N calls, and process uptime.

**Best for:** "what have I called this session?" / debugging an agent loop / seeing which tools dominate usage.
**Returns:** session_started, uptime, total_calls, per-tool counts (high→low), most-recent calls (newest first, capped by recent_limit).
**Scope:** in-memory, per-process — resets on restart. Nothing persists or leaves the process. Auth-free.`,
    inputSchema: zodToMcpSchema(SessionStatsParamsSchema),
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "novada_search_feedback",
    description: `Record search-result quality so future ranking can learn from it. Returns a thank-you/echo confirmation with an agent_instruction.

**Best for:** after a novada_search call, report which result URLs were useful and rate the set (good/ok/bad) — biases future ranking.
**Params:** search_id (prior search's id), query, rating ('good'|'ok'|'bad'), useful_urls? (max 50), note? (what was missing).
**Scope:** in-memory, per-process — resets on restart. Nothing persists. Auth-free.`,
    inputSchema: zodToMcpSchema(SearchFeedbackParamsSchema),
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false },
  },
];

/**
 * Form-based playgrounds (e.g. Arcade.dev) send every value as a string —
 * `num: "3"` instead of `num: 3` — which fails Zod's `number`/`boolean`
 * checks even though the string unambiguously encodes the right value. This
 * map + `coerceToolArgs` is the ONE choke point that fixes that, for EVERY
 * dispatchable tool (visible + hidden-but-defined), DRIVEN BY the tool's own
 * advertised `inputSchema` — the exact thing `_TOOL_DEFINITIONS` above
 * already computed and the client already saw via tools/list — never by a
 * hand-maintained per-tool list. A new tool or a new numeric/boolean field
 * needs zero edits here; it is covered the moment its entry lands in
 * `_TOOL_DEFINITIONS` (hand-written above, or the platform-scraper factory's
 * generated defs spread into it).
 *
 * Deliberately keyed from `_TOOL_DEFINITIONS`, NOT from `TOOLS` (which is
 * filtered to `REGISTERED_TOOL_NAMES`): several tools are dispatched but
 * intentionally unlisted (novada_proxy_residential and its 5 proxy-type
 * siblings, the 4 scraper stubs) and still need coercion when an old caller
 * invokes them by name.
 *
 * Review round 2 (MEDIUM finding): a HIDDEN_ALIASES name must NOT always be
 * looked up here directly, even when an entry under that exact name exists.
 * `novada_proxy_residential`'s own entry below carries
 * `ProxyResidentialParamsSchema` (a narrower legacy shape with no `verify`
 * field at all) — but `dispatch()`'s switch actually validates its args
 * with the GENERIC `ProxyParamsSchema` (`validateProxyParams({...args,
 * type: aliasType})`). Coercing against the alias's own (unused-for-
 * validation) entry would silently skip `verify`. See `resolveToolSchema`
 * below, which checks the real alias→target mapping FIRST and only falls
 * back to a direct lookup here for names with no such mapping.
 */
const _INPUT_SCHEMA_BY_NAME: ReadonlyMap<string, Record<string, unknown>> = new Map(
  _TOOL_DEFINITIONS.map((t) => [t.name, t.inputSchema]),
);

/**
 * Every `HIDDEN_ALIASES` name that dispatch()'s switch forwards into ANOTHER
 * tool's real validator — mapped to that tool's name, so coercion runs
 * against the schema that's ACTUALLY validated. Derived from the SAME
 * alias relationships the switch itself encodes (`PROXY_ALIAS_MAP` for the
 * 6 proxy-type variants; the rest mirror the switch's own
 * `validateXParams({...args, ...})` forwarding calls) rather than a fresh
 * hand-list — `tests/alias-coercion-completeness.test.ts` asserts every
 * `HIDDEN_ALIASES` member is accounted for here, in `_ALIAS_DIRECT_SCHEMA`,
 * or correctly self-served by a direct `_INPUT_SCHEMA_BY_NAME` entry (the 3
 * scraper stubs below, whose dispatch case never reads `args` at all, so
 * coercing is a harmless no-op either way) — so a newly added alias that's
 * missed here fails a test instead of silently passing through uncoerced.
 */
export const _ALIAS_TARGET_TOOL: ReadonlyMap<string, string> = new Map([
  ...Object.keys(PROXY_ALIAS_MAP).map((name) => [name, "novada_proxy"] as const),
  ["novada_unblock", "novada_extract"],
  ["novada_wallet_balance", "novada_account"],
  ["novada_wallet_usage_record", "novada_account"],
  ["novada_traffic_daily", "novada_account"],
  ["novada_plan_balance_all", "novada_account"],
  ["novada_capture_logs", "novada_account"],
  ["novada_account_summary", "novada_account"],
  ["novada_scraper_submit", "novada_scrape"],
]);

/**
 * `HIDDEN_ALIASES` names validated against their OWN schema — one that
 * isn't any OTHER tool's `_TOOL_DEFINITIONS` entry, so `_ALIAS_TARGET_TOOL`
 * doesn't apply. `novada_health`/`novada_health_all` validate `args` with
 * `validateHealthParams` (`HealthParamsSchema`) before hardcoding
 * `{section:"summary"}` for the actual `novadaAccount` call underneath —
 * the account section is fixed, but `probe` (boolean) is real caller input.
 */
export const _ALIAS_DIRECT_SCHEMA: ReadonlyMap<string, Record<string, unknown>> = new Map([
  ["novada_health", zodToMcpSchema(HealthParamsSchema)],
  ["novada_health_all", zodToMcpSchema(HealthParamsSchema)],
]);

/**
 * Resolve the schema to coerce `name`'s args against: an alias's real
 * target first (`_ALIAS_DIRECT_SCHEMA`, then `_ALIAS_TARGET_TOOL`), falling
 * back to a direct `_INPUT_SCHEMA_BY_NAME` lookup for every non-aliased
 * name (every visible tool, plus the 3 scraper-stub aliases whose own entry
 * is harmlessly unused). Exported for the completeness test.
 */
export function resolveToolSchema(name: string): Record<string, unknown> | undefined {
  const direct = _ALIAS_DIRECT_SCHEMA.get(name);
  if (direct) return direct;
  const targetTool = _ALIAS_TARGET_TOOL.get(name);
  if (targetTool) return _INPUT_SCHEMA_BY_NAME.get(targetTool);
  return _INPUT_SCHEMA_BY_NAME.get(name);
}

/**
 * Coerce `args` for tool `name` against the schema that is ACTUALLY
 * validated for it (see `resolveToolSchema` above). Used by `dispatch()`
 * below AND by the handful of call sites (stdio index.ts, hosted mcp.ts)
 * that validate a tool's params OUTSIDE dispatch() — novada_setup,
 * novada_session_stats, novada_search_feedback (auth-free, pre-key-gate on
 * stdio) and novada_discover (hosted's own early-return) — so every real
 * parse site in either transport runs the SAME coercion exactly once per
 * request. A tool name with no resolvable schema passes `args` through
 * unchanged.
 */
export function coerceToolArgs(
  name: string,
  args: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const schema = resolveToolSchema(name);
  if (!schema || args === undefined) return args;
  const coerced = coerceFormStrings(args, schema);
  return (coerced as Record<string, unknown> | undefined) ?? args;
}

/**
 * TOOLS — the MCP ListTools surface, DERIVED from the registry.
 *
 * Only entries whose `name` appears in REGISTERED_TOOL_NAMES are exported here.
 * Everything else in _TOOL_DEFINITIONS remains dispatchable (the switch handles
 * all names) but is hidden from agents' tool lists — no ListTools drift possible.
 *
 * To surface a new tool: add it to TOOL_REGISTRY in registry.ts AND add its
 * definition to _TOOL_DEFINITIONS above. To hide one: remove it from TOOL_REGISTRY.
 * Never edit this export directly.
 *
 * `title` (F-7, W-B1): attached here from TOOL_REGISTRY — the single class-driven
 * table (registry.ts) — rather than hand-added per _TOOL_DEFINITIONS entry above.
 * Every TOOL_REGISTRY row has a required `title` field (TypeScript enforces this
 * at the registry level), so this lookup can never silently omit one; the `?? t.name`
 * fallback only guards a theoretical registry/definitions desync, never expected
 * to trigger in practice.
 */
const _TITLE_BY_NAME: ReadonlyMap<string, string> = new Map(TOOL_REGISTRY.map((t) => [t.name, t.title]));

/**
 * Round 4 (S1-connector, F1 — CLASS fix): builds the ListTools-shaped array for
 * ANY serving surface, given that surface's OWN real tool-name set
 * (`availableForSiblingMentions`) — used to resolve every description's
 * `{{sibling:toolName}}...{{/sibling}}` span (see _core/description_surface.ts)
 * so a description never recommends a sibling tool the CALLING surface can't
 * actually list/dispatch. The REGISTERED_TOOL_NAMES inclusion filter is NOT
 * parameterized — every surface starts from the same base registry; only
 * sibling-mention rendering differs per surface; `runtime` selects which
 * `{{local}}`/`{{hosted}}` spans survive and, on hosted, drops the
 * HOSTED_INERT_PARAMS from each inputSchema. One function, two real call
 * sites today: `TOOLS` below (npm-package's own surface, rendered against its
 * own REGISTERED_TOOL_NAMES — renders a no-op there, since npm hides nothing)
 * and hosted-server/vercel/api/mcp.ts's own ListTools assembly (rendered
 * against ITS hosted-visible name set). Never hand-edit a description per
 * surface — add/adjust the `{{sibling:}}` markup once in _TOOL_DEFINITIONS
 * above instead.
 */
export function buildToolsForSurface(
  availableForSiblingMentions: ReadonlySet<string>,
  runtime: ServingRuntime,
  // 0.9.59 I11 (RV-review R2-1): the MCP Registry listing (scripts/gen-server-json.mjs) passes
  // `availabilityFlags: []` so server.json carries no dated notice and never changes with the
  // clock. Omitted = the committed TOOL_AVAILABILITY_FLAGS (every tools/list surface).
  opts: { availabilityFlags?: Parameters<typeof renderAvailabilityNotice>[3] } = {},
) {
  // D4 (2026-12-21): a tool with a TOOL_AVAILABILITY_FLAGS row (data/scraper_catalog.ts)
  // gets its dated "temporarily unavailable" notice here, BEFORE the surface render,
  // so the notice's {{sibling:}} fallback span resolves per surface like any other.
  // The filter above is untouched: a flagged tool stays listed.
  const today = utcDateString();
  return _TOOL_DEFINITIONS
    .filter((t) => REGISTERED_TOOL_NAMES.has(t.name))
    .map((t) => ({
      ...t,
      description: renderDescriptionForSurface(renderAvailabilityNotice(t.name, t.description, today, opts.availabilityFlags), availableForSiblingMentions, runtime),
      inputSchema: renderInputSchemaForSurface(t.name, t.inputSchema, availableForSiblingMentions, runtime),
      title: _TITLE_BY_NAME.get(t.name) ?? t.name,
    }));
}

export const TOOLS = buildToolsForSurface(REGISTERED_TOOL_NAMES, "local");

// ─── Hidden Aliases ────────────────────────────────────────────────────────
// Names dispatched via switch but intentionally absent from TOOLS/ListTools.
// Includes: backward-compat aliases, deprecated tool names, and the 10 tools
// hidden from the visible surface in TOW2-256 T1+T2:
//   - 6 proxy variants → novadaProxy(type=...)
//   - 4 scraper stubs  → novadaScrape / benign stub

export const HIDDEN_ALIASES: ReadonlySet<string> = new Set([
  // Backward-compat aliases → novada_extract(format:"html")
  "novada_unblock",
  // Backward-compat aliases → novada_account(section=...)
  "novada_health",
  "novada_health_all",
  "novada_wallet_balance",
  "novada_wallet_usage_record",
  "novada_traffic_daily",
  "novada_plan_balance_all",
  "novada_capture_logs",
  "novada_account_summary",
  // Proxy type variants → novada_proxy(type=...) [TOW2-256 T2]
  "novada_proxy_residential",
  "novada_proxy_isp",
  "novada_proxy_datacenter",
  "novada_proxy_mobile",
  "novada_proxy_static",
  "novada_proxy_dedicated",
  // Scraper stubs → dispatch preserved but description was misleading [TOW2-256 T1]
  "novada_scraper_submit",
  "novada_scraper_status",
  "novada_scraper_result",
  "novada_scraper_task_mgmt",
]);

// ─── Tool-name resolution (F13) ─────────────────────────────────────────────
// The COMPLETE set of tool names this server answers to, DERIVED (class-not-
// instance) from the same two sources the rest of the file already trusts:
//   - _TOOL_DEFINITIONS: every visible + dispatch-only definition, including
//     the transport-level trio (setup / session_stats / search_feedback) that
//     index.ts handles before dispatch(), and every factory-generated
//     novada_scrape_<platform> sibling.
//   - HIDDEN_ALIASES: dispatchable names with no definition entry
//     (novada_unblock, novada_health, novada_wallet_balance, ...).
// Transports use this to resolve the NAME before any auth/param gate — a name
// absent here is an unknown tool in EVERY key state (audit F13: the auth gate
// used to answer first, so keyless novada_ghost_tool got INVALID_API_KEY).
export const KNOWN_TOOL_NAMES: ReadonlySet<string> = new Set([
  ..._TOOL_DEFINITIONS.map((t) => t.name),
  ...HIDDEN_ALIASES,
]);

/** Longest candidate name plus slack — hostile long inputs skip the suggestion scan. */
const SUGGESTION_MAX_INPUT_LENGTH = 64;
/** Max Levenshtein distance for a "Did you mean" suggestion. */
const SUGGESTION_MAX_DISTANCE = 2;

/** Plain O(len(a)·len(b)) Levenshtein — inputs are capped, candidate list is ~60 names. */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    for (let j = 1; j <= b.length; j++) {
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    prev = curr;
  }
  return prev[b.length];
}

/**
 * Cheap close-name suggestion for an unknown tool name (F13).
 * Repairs a missing "novada_" prefix exactly, otherwise picks the nearest
 * known name within SUGGESTION_MAX_DISTANCE edits — visible tools are scanned
 * before hidden aliases so ties prefer a name the caller can see in ListTools.
 * Returns undefined when nothing is close (never guesses).
 */
export function suggestToolName(name: string): string | undefined {
  const n = name.trim().toLowerCase();
  if (n.length === 0 || n.length > SUGGESTION_MAX_INPUT_LENGTH) return undefined;
  const withPrefix = n.startsWith("novada_") ? n : `novada_${n}`;
  if (KNOWN_TOOL_NAMES.has(withPrefix)) return withPrefix;
  let best: string | undefined;
  let bestDistance = SUGGESTION_MAX_DISTANCE + 1;
  for (const candidate of [...TOOLS.map((t) => t.name), ...HIDDEN_ALIASES]) {
    const d = levenshtein(withPrefix, candidate);
    if (d < bestDistance) {
      bestDistance = d;
      best = candidate;
    }
  }
  return best;
}

/**
 * The ONE unknown-tool error builder — shared by dispatch()'s default case and
 * the stdio transport's pre-auth name-resolution check (index.ts), so the two
 * texts can never drift. The name echo is length-capped (untrusted input); the
 * Available/alias lists stay DERIVED from the live registry (F-5).
 */
export function makeUnknownToolError(name: string): Error {
  const shown = name.length > SUGGESTION_MAX_INPUT_LENGTH
    ? `${name.slice(0, SUGGESTION_MAX_INPUT_LENGTH - 3)}...`
    : name;
  const suggestion = suggestToolName(name);
  return new Error(
    `Unknown tool: ${shown}.` +
    (suggestion ? ` Did you mean: ${suggestion}?` : "") +
    ` Available: ${TOOLS.map((t) => t.name).join(", ")}. ` +
    `Backward-compat aliases (dispatch but unlisted): ${[...HIDDEN_ALIASES].join(", ")}.`
  );
}

// ─── Dispatch ─────────────────────────────────────────────────────────────

/** Tools served while a direct fetch policy is active (see dispatch()). A table, not branches. */
const DIRECT_POLICY_HANDLERS: Readonly<Record<string, (args: Record<string, unknown>, apiKey?: string) => Promise<string>>> = {
  novada_extract: (args) => plainExtract(validateExtractParams(args)),
  novada_crawl: (args) => plainCrawl(validateCrawlParams(args)),
  novada_map: (args) => plainMap(validateMapParams(args)),
  // Wallet balance only (owner 2026-12-11; the hosted surface narrows `section` too); default = balance.
  // Any other section is refused BEFORE the catalog schema validates it — its enum error would name
  // the catalog's other sections.
  novada_account: (args, apiKey) => {
    if (args.section !== undefined && args.section !== "balance") {
      throw makeNovadaError(NovadaErrorCode.INVALID_PARAMS, "section must be balance.");
    }
    return plainAccount(validateAccountParams({ section: "balance", ...args }), apiKey);
  },
};

/**
 * Routes one tool call. D4 (2026-12-21): the ONE failure choke point for
 * TOOL_AVAILABILITY_FLAGS — a flagged tool's thrown NovadaError gets its
 * agent_instruction extended with the working alternative (only when that
 * alternative is visible on the calling surface). Everything else, including
 * every unflagged tool and every successful result, passes through unchanged.
 */
export async function dispatch(
  name: string,
  args: Record<string, unknown>,
  apiKey?: string,
  ctx?: DispatchContext,
): Promise<string> {
  try {
    return await dispatchTool(name, args, apiKey, ctx);
  } catch (error) {
    throw withAvailabilityFallback(name, error, { visibleTools: ctx?.visibleTools });
  }
}

type DispatchContext = Parameters<typeof dispatchTool>[3];

async function dispatchTool(
  name: string,
  args: Record<string, unknown>,
  apiKey?: string,
  ctx?: {
    onProgress?: ProgressReporter;
    visibleTools?: ReadonlySet<string>;
    /**
     * F3: the caller's EXPLICIT direct-fetch decision (hosted mcp.ts passes the
     * surface policy's flag). Routing serves the policy handlers when EITHER this
     * flag or the async fetch-policy context says so (fail closed), and the
     * handler then always runs inside the policy context.
     */
    directFetch?: boolean;
    /** Whether results may carry low / expiring / used-up balance notices. Omitted = yes (local npm); hosted passes the surface policy's value. */
    balanceNotices?: boolean;
    /**
     * Confirms "novada_static_ip_mgmt" action="reveal_credentials" via MCP
     * elicitation instead of the approval_token flow. `undefined` on every
     * runtime/client without elicitation support (always undefined on
     * hosted — see static_ip_mgmt.ts's 2026-11-01 follow-up note). Ignored
     * by every other tool/action.
     */
    elicitConfirm?: ElicitConfirmFn;
  }
): Promise<string> {
  const onProgress = ctx?.onProgress;
  const noticeOptions = { balanceNotices: ctx?.balanceNotices };

  // Coerce form-playground stringified numbers/booleans ("num":"3") against
  // this tool's OWN advertised schema BEFORE any validator below sees args —
  // see coerceToolArgs's doc above. Idempotent: callers that already ran it
  // (stdio index.ts, hosted mcp.ts — see their own call sites) pay a no-op
  // second pass; a direct/test caller of dispatch() still gets it for free.
  args = coerceToolArgs(name, args) ?? args;

  // Direct fetch policy (utils/fetch-policy.ts — set by the hosted /claude/mcp
  // surface): only the tools in DIRECT_POLICY_HANDLERS are served, and the three
  // page readers go to the plain-fetch reader (tools/plain_reader.ts). Every
  // other name is refused here as well as at the hosted surface (defense in
  // depth), without naming the tool. No policy = the switch below, unchanged.
  if (ctx?.directFetch === true || currentFetchPolicy()) {
    const policyHandler = DIRECT_POLICY_HANDLERS[name];
    const run = async (): Promise<string> => {
      if (!policyHandler) {
        throw makeNovadaError(NovadaErrorCode.INVALID_PARAMS, "That tool is not available on this endpoint.");
      }
      return policyHandler(args, apiKey);
    };
    try {
      return await (currentFetchPolicy() ? run() : withFetchPolicy(DIRECT_FETCH_POLICY, run));
    } catch (err) {
      throw neutralizePolicyError(err);
    }
  }

  // Platform-scraper family (novada_scrape_amazon and, as they're added, its 15
  // siblings) is GENERATED by the factory in tools/platform_scraper.ts — routed here
  // by a name -> handler map (tools/platform_scrapers.ts) instead of one switch `case`
  // per platform, so adding a new platform config never requires touching dispatch().
  const platformScraperHandler = PLATFORM_SCRAPER_HANDLERS[name];
  if (platformScraperHandler) return platformScraperHandler(args, apiKey!);

  switch (name) {
    case "novada_search":
      // TOW2-240: pass feedbackToolAvailable so search.ts omits the
      // novada_search_feedback agent_instruction when the tool is absent from
      // the active tool set (e.g. the hosted 15-tool endpoint).
      return novadaSearch(validateSearchParams(args), apiKey!, {
        feedbackToolAvailable: ctx?.visibleTools
          ? ctx.visibleTools.has("novada_search_feedback")
          : true,
      });
    case "novada_extract":
      return novadaExtract(validateExtractParams(args), apiKey!);
    case "novada_crawl":
      return novadaCrawl(validateCrawlParams(args), apiKey!, onProgress);
    case "novada_research":
      return novadaResearch(validateResearchParams(args), apiKey!, onProgress);
    case "novada_map":
      return novadaMap(validateMapParams(args), apiKey!);
    case "novada_site_copy":
      return novadaSiteCopy(validateSiteCopyParams(args), apiKey!);
    case "novada_proxy":
      return novadaProxy(validateProxyParams(args), noticeOptions);
    case "novada_scrape":
      return novadaScrape(validateScrapeParams(args), apiKey!);
    case "novada_verify":
      return novadaVerify(validateVerifyParams(args), apiKey!);
    // novada_unblock → hidden alias → novada_extract(format:"html", render mapped from method)
    // method:"render" → render:"render"; method:"browser" → render:"browser"
    // Old callers still get raw HTML; max_chars/wait_for/url are preserved.
    case "novada_unblock": {
      const unblockRender = args["method"] === "browser" ? "browser" : "render";
      return novadaExtract(validateExtractParams({
        url: args["url"],
        format: "html",
        render: unblockRender,
        ...(args["max_chars"] !== undefined && { max_chars: args["max_chars"] }),
        ...(args["wait_for"] !== undefined && { wait_for: args["wait_for"] }),
      }), apiKey!);
    }
    case "novada_browser":
      return novadaBrowser(validateBrowserParams(args));
    // novada_health and novada_health_all are hidden aliases → novada_account(section="summary")
    // plus an honest disclaimer and optional render probe (probe:true, billed).
    case "novada_health":
    case "novada_health_all": {
      const { probe } = validateHealthParams(args);
      const base = await novadaAccount(validateAccountParams({ section: "summary" }), apiKey, noticeOptions);
      const disclaimer = "\n\n" + HEALTH_PROBE_DISCLAIMER;
      if (!probe) return base + disclaimer;
      // probe:true — perform ONE real render call billed to the caller's account.
      const probeResult = await _performRenderProbe(apiKey ?? "");
      return base + disclaimer + formatProbeSection(probeResult);
    }
    case "novada_discover":
      // Pass the active-tool subset so the catalog reflects only what's usable in this
      // session (NOVADA_TOOLS/NOVADA_GROUPS restrictions). Undefined → full registry.
      return novadaDiscover(validateDiscoverParams(args), ctx?.visibleTools);
    // The async scraper trio (submit/status/result) is still listed in the exported TOOLS
    // array, but their behavior changed in 0.9.4: upstream returns results INLINE and the
    // poll endpoints never tracked /request tasks (NOV-697). submit now runs the sync scrape
    // and returns real records; status/result/task_mgmt return a benign ok pointing to
    // novada_scrape (task_mgmt routes here as a stub). No error status for old callers.
    case "novada_scraper_submit":
      return novadaScrape(validateScrapeParams(args), apiKey!);
    case "novada_scraper_status":
    case "novada_scraper_result":
    case "novada_scraper_task_mgmt":
      return JSON.stringify({
        status: "ok",
        message: "The async scraper flow was replaced — novada_scrape now returns results inline in one call.",
        agent_instruction: "Call novada_scrape with { platform, operation, params } to get the records directly. No polling needed.",
      }, null, 2);
    case "novada_browser_flow":
      return novadaBrowserFlow(validateBrowserFlowParams(args), apiKey!);
    // 0.9.4: the 6 typed proxy tools merged into novada_proxy(type=...).
    // Old names still work as aliases — inject the type and route to novadaProxy. No error for old callers.
    case "novada_proxy_residential":
    case "novada_proxy_isp":
    case "novada_proxy_datacenter":
    case "novada_proxy_mobile":
    case "novada_proxy_static":
    case "novada_proxy_dedicated": {
      const aliasType = PROXY_ALIAS_MAP[name];
      return novadaProxy(validateProxyParams({ ...args, type: aliasType }), noticeOptions);
    }
    case "novada_ai_monitor":
      return novadaAiMonitor(validateAiMonitorParams(args), apiKey!);
    case "novada_monitor":
      return novadaMonitor(validateMonitorParams(args), apiKey!);
    // ─── KR-6: developer-api account-management tools ──────────────────
    case "novada_account":
      return novadaAccount(validateAccountParams(args), apiKey, noticeOptions);
    // Backward-compat aliases — route to novada_account with the appropriate section.
    // These are hidden from tools/list but still dispatch correctly for old callers.
    //
    // CLASS FIX (2026-10-30, account-tools-redaction): every alias below MUST
    // spread `...args` — ALL 7 aliases accept `format` ("card"/"json", read by
    // novadaAccount for every section including "summary"/"balance"), and
    // usage/traffic/plans additionally accept their own section-specific
    // filters (start_time/end_time/page/page_size/products — see
    // AccountParamsSchema). wallet_balance/capture_logs/account_summary used
    // to hardcode `{ section: "X" }` with NO spread — silently dropping even
    // `format:"json"` and forcing a card back regardless of what the caller
    // asked for. A table-driven test (tests/core-alias-args-forwarding.test.ts)
    // now pins "every alias in this switch forwards ...args" so a NEW alias
    // can't reintroduce this as a new instance of the same bug.
    case "novada_wallet_balance":
      return novadaAccount(validateAccountParams({ ...args, section: "balance" }), apiKey, noticeOptions);
    case "novada_wallet_usage_record":
      return novadaAccount(validateAccountParams({ ...args, section: "usage" }), apiKey, noticeOptions);
    case "novada_traffic_daily":
      return novadaAccount(validateAccountParams({ ...args, section: "traffic" }), apiKey, noticeOptions);
    case "novada_plan_balance_all":
      return novadaAccount(validateAccountParams({ ...args, section: "plans" }), apiKey, noticeOptions);
    case "novada_capture_logs":
      // capture_logs routed to summary since it's a sub-section of the dashboard.
      // Only `format` actually reaches novadaAccount's "summary" case (start_time/
      // end_time/page/page_size/products are usage/traffic/plans-only per
      // AccountParamsSchema and are never read by the summary branch) — but that
      // one field must still be honored, not silently dropped.
      return novadaAccount(validateAccountParams({ ...args, section: "summary" }), apiKey, noticeOptions);
    case "novada_account_summary":
      return novadaAccount(validateAccountParams({ ...args, section: "summary" }), apiKey, noticeOptions);
    case "novada_proxy_account_create":
      return novadaProxyAccountCreate(validateProxyAccountCreateParams(args), apiKey);
    case "novada_proxy_account_list":
      return novadaProxyAccountList(validateProxyAccountListParams(args), apiKey);
    case "novada_ip_whitelist":
      return novadaIpWhitelist(validateIpWhitelistParams(args), apiKey);
    case "novada_capture_apikey":
      return novadaCaptureApikey(validateCaptureApikeyParams(args), apiKey);
    case "novada_static_ip_mgmt":
      return novadaStaticIpMgmt(validateStaticIpMgmtParams(args), apiKey, ctx?.elicitConfirm);
    default:
      // F-5 (class-not-instance): DERIVE the tool list from the live registry
      // instead of a hand-maintained string — the old hardcoded list omitted
      // 14 of 15 pinned scrapers + novada_session_stats + novada_search_feedback
      // and presented 10 hidden aliases as if they were listed tools. TOOLS and
      // HIDDEN_ALIASES are the SAME single source of truth tools/list itself
      // uses, so this can never drift again; a 39th tool needs no edit here.
      // F13: message construction (now with a close-name suggestion) lives in
      // makeUnknownToolError above, shared with index.ts's pre-auth name check.
      throw makeUnknownToolError(name);
  }
}
