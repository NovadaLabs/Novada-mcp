import { z } from "zod";
import { isBlockedHost } from "../utils/ssrf.js";

// ─── snake_case Aliasing (NOV-327) ───────────────────────────────────────────

/**
 * Copy any present camelCase alias key onto its snake_case canonical key on a
 * shallow clone of `obj`. Shared by the object-level wrapper and the bespoke
 * browser preprocess (which also walks the nested `actions[]`).
 *
 * Rules:
 *  - canonical wins: if the snake_case key is already present, the alias is
 *    ignored — no silent overwrite.
 *  - non-destructive: input is shallow-cloned; unknown keys are left for Zod
 *    to strip as usual.
 *
 * @param aliases map of camelCaseAlias → snake_case_canonical
 */
function remapAliases(
  obj: Record<string, unknown>,
  aliases: Record<string, string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...obj };
  for (const [camel, snake] of Object.entries(aliases)) {
    if (camel in out && !(snake in out)) {
      out[snake] = out[camel];
      delete out[camel];
    }
  }
  return out;
}

/**
 * Backwards-compat shim: snake_case is the canonical wire format for every tool
 * param, but older callers (and the legacy SDK shape) sent camelCase keys
 * (maxChars, waitFor, maxPages, …). This wraps a Zod object in a `z.preprocess`
 * that maps the camelCase aliases to snake_case BEFORE validation, so those
 * callers keep working without the camelCase keys ever appearing in the
 * agent-facing JSON schema (`.toJSONSchema()` reflects only the inner object).
 * Non-object / nullish input is passed through untouched so Zod reports the
 * real type error.
 *
 * @param aliases map of camelCaseAlias → snake_case_canonical
 */
export function withCamelCaseAliases<T extends z.ZodTypeAny>(
  schema: T,
  aliases: Record<string, string>,
) {
  return z.preprocess((input) => {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      return input;
    }
    return remapAliases(input as Record<string, unknown>, aliases);
  }, schema);
}

// ─── URL Safety ─────────────────────────────────────────────────────────────

/**
 * Only allow HTTP/HTTPS URLs — block file://, ftp://, gopher://, internal IPs.
 *
 * The private/loopback/link-local host decision is delegated to `isBlockedHost` in
 * utils/ssrf.ts — the SAME helper the runtime fetch chokepoint uses — so the Zod boundary
 * and the fetch-time guard can never drift. That helper parses the host numerically
 * (net.isIP) and blocks by range, covering forms a string regex misses (0.0.0.0/8,
 * 100.64.0.0/10 CGNAT, fc00::/7 ULA, IPv4-mapped/compatible loopback).
 */
const safeUrl = z.string({
    // F-3/P3: without this, a wrong-type value (e.g. a number) reaching a
    // union of safeUrl branches (novada_extract's `url: z.union([safeUrl,
    // z.array(safeUrl)])`) surfaces Zod's bare, typeless "Invalid input" —
    // the agent learns WHICH field is wrong but not what to change it to.
    // This custom base-type message at least gives a self-contained fix even
    // before the union-aware formatter (utils/validate.ts formatZodIssue)
    // recovers the per-branch expected types.
    message: "Expected a URL string (e.g. \"https://example.com\") — received a non-string value.",
  })
  .url("A valid URL is required — must start with http:// or https://")
  .refine(
    (url) => /^https?:\/\//i.test(url),
    "Only HTTP and HTTPS URLs are supported"
  )
  .refine(
    (url) => {
      try {
        return !isBlockedHost(new URL(url).hostname);
      }
      catch { return false; }
    },
    "URLs pointing to localhost or private network ranges are not allowed"
  )
  .refine(
    (url) => !url.includes("\n") && !url.includes("\r"),
    "URL must not contain newline characters"
  );

// ─── Zod Schemas ────────────────────────────────────────────────────────────

export const SearchParamsSchema = withCamelCaseAliases(z.object({
  query: z.string().min(1, "Search query is required"),
  engine: z.enum(["google", "duckduckgo", "yandex"]).default("google")
    .describe("Search engine to use: 'google' (default), 'duckduckgo', or 'yandex' (Russian and Eastern European content)."),
  num: z.number().int().min(1).max(20).default(10),
  country: z.string().default(""),
  language: z.string().default(""),
  time_range: z.enum(["day", "week", "month", "year"]).optional()
    .describe("Limit results to a time window. 'day'=last 24h, 'week'=last 7 days, 'month'=last 30 days, 'year'=last 12 months."),
  start_date: z.string().optional()
    .describe("ISO date YYYY-MM-DD. Return results published on or after this date."),
  end_date: z.string().optional()
    .describe("ISO date YYYY-MM-DD. Return results published on or before this date."),
  include_domains: z.array(z.string()).optional()
    .describe("Only return results from these domains. E.g. ['github.com', 'arxiv.org']. Max 10."),
  exclude_domains: z.array(z.string()).optional()
    .describe("Exclude results from these domains. E.g. ['example.com', 'example.org']. Max 10."),
  source_type: z.enum(["any", "news", "research", "official", "social"]).optional()
    .describe("Bias result authority. 'research'/'official': rank government, academic, and reference sources higher and leave out social-media and press-release sites. 'social': keep social-media results at normal rank. 'news'/'any'/omitted: default ranking. Combines with automatic query-intent detection."),
  exclude_social: z.boolean().optional()
    .describe("When true, remove social-media, forum, and press-release sites from the results."),
  format: z.enum(["markdown", "json"]).default("markdown")
    .describe("Output format. 'markdown': human-readable (default). 'json': structured object for programmatic agent use."),
  enrich_top: z.boolean().optional()
    .describe("Auto-extract full content from the top result. Shorthand for extract_options.top_n=1. Adds ~2-4s latency. Default: false."),
  project: z.string().max(30).optional()
    .describe("Group outputs in a subfolder, e.g. 'france-vs-norway'. Local stdio only — no effect on hosted."),
  extract_options: withCamelCaseAliases(z.object({
    format: z.enum(["text", "markdown", "html", "json"]).optional().default("markdown")
      .describe("Output format. 'markdown' (default): structured readable output. 'json': structured JSON object with typed fields — best for programmatic agent consumption."),
    fields: z.array(z.string()).optional(),
    max_chars: z.number().int().min(1000).max(100000).optional(),
    top_n: z.number().int().min(1).max(10).optional().default(3)
      .describe("Number of top search results to auto-extract. Default: 3. Max: 10."),
  }), { maxChars: "max_chars", topN: "top_n" }).optional()
    .describe(
      "Auto-extracts content from the top top_n results and appends it — eliminates a separate " +
      "novada_extract call. Adds latency proportional to top_n; use top_n=1-3 for most queries."
    ),
}), {
  timeRange: "time_range",
  startDate: "start_date",
  endDate: "end_date",
  // T4: start_time/end_time are aliases for start_date/end_date (consistency with dev-api tools)
  start_time: "start_date",
  end_time: "end_date",
  includeDomains: "include_domains",
  excludeDomains: "exclude_domains",
  sourceType: "source_type",
  excludeSocial: "exclude_social",
  enrichTop: "enrich_top",
  extractOptions: "extract_options",
});

// Inner schema — validated after preprocess
const _ExtractParamsInner = z.object({
  url: z.union([
    safeUrl,
    z.array(safeUrl).min(1).max(10),
  ]).describe(
    "URL or array of URLs (max 10) to extract. " +
    "Batch mode processes in parallel and does not auto-escalate render=\"auto\" (see render). " +
    "Accepted shapes: single string, array of strings, or use the urls alias."
  ),
  urls: z.array(safeUrl).min(1).max(10).optional()
    .describe(
      "Array of URLs to extract in parallel (max 10). " +
      "Alias for url when passing multiple URLs. " +
      "Use for batch research workflows extracting from several pages in one call. " +
      "Returns a structured markdown document with one labeled section per URL (### [1/N] url). Single url param still returns a single markdown document."
    ),
  format: z.enum(["text", "markdown", "html", "json"]).default("markdown")
    .describe("Output format. 'markdown' (default): structured readable output. 'text': plain text. 'html': raw HTML (truncated at 100K chars by default; pass max_chars to adjust). 'json': structured JSON object with typed fields — best for programmatic agent consumption."),
  query: z.string().optional()
    .describe("Optional query for relevance context. Helps the calling agent focus on relevant sections."),
  render: z.enum(["auto", "static", "render", "js", "browser"]).default("auto")
    .describe("Rendering mode. 'auto' (default): tries static first, escalates if JS-heavy — single URL only; in batch mode (2+ URLs) 'auto' fetches each URL once at its starting tier (static, or the site's registered/remembered tier — render when that is browser and no browser is configured) and never switches tiers or tries the archive.org fallback on its own, flagging pages that needed another tier or came back near-empty with escalation_skipped:true. 'static': static HTML only. 'js' (or 'render'): force JS rendering via Web Unblocker (applies to every URL in a batch). 'browser': force full-browser rendering (Browser API)."),
  fields: z.array(z.string().min(1)).max(20).optional()
    .describe("Specific fields to extract (e.g. ['price','author','availability','rating']). ADVISORY/confidence-gated: each returns {value, source, confidence}. Source priority: JSON-LD → infobox/table/microdata → anchored pattern → loose scan (last resort). Below the confidence floor, the match is SUPPRESSED (value=null, low_confidence:true, raw candidate in low_confidence_value) instead of a confidently-wrong guess. Treat a resolved value as a hint, not ground truth — check source/confidence and retry with render='render' when null/low_confidence."),
  max_chars: z.number().int().min(1000).max(100000).optional()
    .describe(
      "Maximum characters to return (default 25000, max 100000). Truncated content emits " +
      "content_truncated:true + total_chars. Raise only when you need the full page."
    ),
  wait_for: z.string().optional()
    .describe("CSS selector to wait for before capturing content (browser mode only). E.g. '.price', '#product-title'. Delays capture until the element appears in the DOM. Max wait: 15s."),
  wait_ms: z.number().int().min(0).max(30000).optional()
    .describe("Fixed ms to wait after page load before capturing (browser mode only). Prefer wait_for (CSS selector) when possible — more reliable. Fallback for pages with no stable selector. Max 30000ms."),
  clean: z.boolean().optional()
    .describe("Set true to extract only main article content (strips nav, footer, ads). Default false returns full page markdown for maximum content coverage."),
  country: z.string().length(2).optional()
    .describe(
      "ISO 3166-1 alpha-2 country code (e.g. 'de','us','gb') to route the fetch through an exit IP " +
      "there — for localized pricing, geo-restricted content, or per-country comparisons. Only applies " +
      "to render/unblocker fetches (render=\"render\"|\"js\" or auto-escalation to render); no effect on a " +
      "pure static fetch. Batch mode (url array) applies the same country to all URLs; a batch with " +
      "render=\"auto\" does not auto-escalate, so pass render=\"render\" for country to take effect there."
    ),
  project: z.string().max(30).optional()
    .describe("Group outputs in a subfolder, e.g. 'france-vs-norway'. Local stdio only — no effect on hosted."),
});

/**
 * Public ExtractParamsSchema — wraps the inner schema with two preprocess layers:
 *
 * 1. urls → url promotion (F11): when `urls` is present and `url` is absent,
 *    copy `urls` into `url` so the required `url` field is satisfied. This lets
 *    callers pass ONLY `urls=[...]` as the documented alias without hitting a
 *    ZodError on the `url` required field.
 *
 * 2. camelCase → snake_case aliasing (NOV-327): maxChars → max_chars, etc.
 *
 * Both layers run inside a single z.preprocess so Zod sees the normalised input.
 */
export const ExtractParamsSchema = z.preprocess((input) => {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return input;
  }
  const obj = input as Record<string, unknown>;

  // Layer 1: urls → url promotion — copy urls into url when url is missing
  let out: Record<string, unknown> = { ...obj };
  if ("urls" in out && !("url" in out)) {
    out = { ...out, url: out["urls"] };
  }

  // Layer 2: camelCase → snake_case (NOV-327) aliases
  out = remapAliases(out, {
    maxChars: "max_chars",
    waitFor: "wait_for",
    waitMs: "wait_ms",
  });

  return out;
}, _ExtractParamsInner);

export const CrawlParamsSchema = withCamelCaseAliases(z.object({
  url: safeUrl,
  max_pages: z.number().int().min(1).max(20).default(5),
  strategy: z.enum(["bfs", "dfs"]).default("bfs")
    .describe("Crawl traversal order. 'bfs' (default): breadth-first — visits all pages at current depth before going deeper, good for broad discovery. 'dfs': depth-first — follows links deeply before backtracking, good for exploring specific paths."),
  instructions: z.string().optional()
    .describe("Natural language hint for which pages to prioritize, e.g. 'only API reference pages', 'skip blog and changelog'. Echoed back in the output as a hint — it does NOT filter which pages get crawled; use select_paths/exclude_paths for actual filtering, or act on this hint yourself when choosing follow-up calls."),
  select_paths: z.array(z.string().min(1).max(200)).max(20).optional()
    .describe("Glob patterns to restrict crawled URL paths. '*' matches within a path segment, '**' matches across segments, '?' matches one char. E.g. ['/docs/**', '/api/**']."),
  exclude_paths: z.array(z.string().min(1).max(200)).max(20).optional()
    .describe("Glob patterns for URL paths to skip entirely. '*' matches within a path segment, '**' matches across segments. E.g. ['/blog/**', '/changelog/**']."),
  format: z.enum(["markdown", "json"]).default("markdown")
    .describe("Output format. 'markdown': human-readable (default). 'json': structured object for programmatic agent use."),
  render: z.enum(["auto", "static", "render"]).default("auto")
    .describe("Rendering mode. 'auto': uses static, escalates to render on first JS-heavy page detection. 'static': always static. 'render': always render (adds rendering time; handles JS sites)."),
  // NOV-673: `limit` (alias for max_pages) and `mode` (alias for strategy) removed.
  // Both were dead: Zod's .default() on max_pages/strategy always filled those fields,
  // making the `??` fallbacks in crawl.ts unreachable. Removing them from the schema
  // closes the false contract — the schema no longer advertises params that are silently
  // ignored. Canonical fields: max_pages and strategy.
}), {
  maxPages: "max_pages",
  selectPaths: "select_paths",
  excludePaths: "exclude_paths",
});

export const ResearchParamsSchema = z.object({
  question: z.string().min(5, "Research question must be at least 5 characters").optional()
    .describe("REQUIRED — provide either `question` or `query`. The research question to answer (min 5 characters)."),
  query: z.string().optional()
    .describe("REQUIRED — provide either `question` or `query`. Alias for `question` — use either."),
  depth: z.enum(["quick", "deep", "auto", "comprehensive"]).default("auto")
    .describe("'quick'=3 searches, 'deep'=6, 'comprehensive'=8-9, 'auto' (default)=picks quick or deep by question length — never comprehensive."),
  focus: z.string().optional()
    .describe("Optional focus area to guide sub-query generation. E.g. 'technical implementation', 'business impact', 'recent news only'."),
  project: z.string().max(30).optional()
    .describe("Group outputs in a subfolder, e.g. 'france-vs-norway'. Local stdio only — no effect on hosted."),
  time_range: z.enum(["day", "week", "month", "year"]).optional()
    .describe("Limit results to a time window. 'day'=last 24h, 'week'=last 7 days, 'month'=last 30 days, 'year'=last 12 months."),
  start_date: z.string().optional()
    .describe("ISO date YYYY-MM-DD. Return results published on or after this date."),
  end_date: z.string().optional()
    .describe("ISO date YYYY-MM-DD. Return results published on or before this date."),
}).refine(data => !!(data.question || data.query), {
  message: "Either 'question' or 'query' must be provided",
});

export const MapParamsSchema = withCamelCaseAliases(z.object({
  url: safeUrl,
  search: z.string().optional()
    .describe("Keep only URLs whose path contains every word of this text (spaces, hyphens and underscores are equivalent). With search, map may crawl up to 100 URLs (up to ~45 s) to find matches."),
  limit: z.number().int().min(1).max(100).default(50),
  include_subdomains: z.boolean().default(false),
  max_depth: z.number().int().min(1).max(5).default(2)
    .describe("Link-hops from root to follow. Default 2. Higher = more pages found and a longer run."),
}), {
  includeSubdomains: "include_subdomains",
  maxDepth: "max_depth",
});

// ─── Site Copy Params ─────────────────────────────────────────────────────────

/** Hard ceiling on pages a single site_copy run will fetch (safety bound). */
export const SITE_COPY_HARD_MAX = 1000;

export const SiteCopyParamsSchema = withCamelCaseAliases(z.object({
  url: safeUrl,
  max_pages: z.number().int().min(1).max(SITE_COPY_HARD_MAX).default(200)
    .describe(`Maximum pages to copy. Default 200, hard max ${SITE_COPY_HARD_MAX}. The run drains the in-scope queue until empty or this ceiling is hit — it is a safety bound, not a target.`),
  select_paths: z.array(z.string().min(1).max(200)).max(20).optional()
    .describe("Glob patterns to restrict copied URL paths. '*' matches within a path segment, '**' matches across segments, '?' matches one char. E.g. ['/docs/**', '/api/**']. Same-host is always enforced."),
  exclude_paths: z.array(z.string().min(1).max(200)).max(20).optional()
    .describe("Glob patterns for URL paths to skip entirely. '*' matches within a path segment, '**' matches across segments. E.g. ['/blog/**', '/changelog/**']."),
  max_depth: z.number().int().min(1).max(10).default(5)
    .describe("BFS link-hops from root when no llms.txt/sitemap is found. Default 5. Ignored for llms.txt/sitemap discovery (which is flat)."),
  include_subdomains: z.boolean().default(false)
    .describe("When true, also copy pages on subdomains of the root host. Default false (same-host only)."),
  render: z.enum(["auto", "static", "render"]).default("auto")
    .describe("Rendering mode for each page fetch. 'auto' (default): static, escalate to render on JS-heavy detection. 'static': always static. 'render': always render (adds rendering time)."),
  project: z.string().max(30).optional()
    .describe("Optional project name to group outputs under ~/Downloads/novada-mcp/<date>/<project>/site-copy/. Defaults to the site domain. (local stdio only; no effect on the hosted endpoint)"),
}), {
  maxPages: "max_pages",
  selectPaths: "select_paths",
  excludePaths: "exclude_paths",
  maxDepth: "max_depth",
  includeSubdomains: "include_subdomains",
});

export type SiteCopyParams = z.infer<typeof SiteCopyParamsSchema>;

export function validateSiteCopyParams(args: Record<string, unknown> | undefined): SiteCopyParams {
  return SiteCopyParamsSchema.parse(args ?? {});
}

export const VerifyParamsSchema = z.object({
  claim: z.string().min(10).describe("The factual claim to verify (min 10 chars)"),
  context: z.string().optional().describe("Optional context to narrow the search (e.g. 'as of 2024', 'in the US')"),
});

// ─── Health Params ────────────────────────────────────────────────────────────

export const HealthParamsSchema = z.object({
  mode: z.enum(["quick", "full"]).default("quick")
    .describe("'quick' (default): wallet balance + proxy/browser entitlement from account data (no synthetic probes, no credit cost). 'full': quick + per-product proxy plan balances with expiry. Reports account state, not live tool status — to confirm a tool works, call it."),
  probe: z.boolean().optional().default(false)
    .describe("true = perform ONE real minimal render through your key to verify live capability (BILLS your account); default false = entitlement status only."),
});
export type HealthParams = z.infer<typeof HealthParamsSchema>;
export function validateHealthParams(args: Record<string, unknown> | undefined): HealthParams {
  return HealthParamsSchema.parse(args ?? {});
}

// ─── Inferred Types ─────────────────────────────────────────────────────────

export type SearchParams = z.infer<typeof SearchParamsSchema>;
export type ExtractParams = z.infer<typeof ExtractParamsSchema>;
/** Public crawl params + an internal-only ceiling override.
 *  `_maxPagesCeiling` is NOT part of CrawlParamsSchema, so MCP callers cannot set it
 *  (Zod strips unknown keys). Only in-process callers (site_copy) pass it to raise the
 *  flat 20-page cap; default novada_crawl behaviour is unchanged. */
export type CrawlParams = z.infer<typeof CrawlParamsSchema> & {
  /** Internal: raise the hard page cap above the default 20 (site_copy only). */
  _maxPagesCeiling?: number;
};
export type ResearchParams = z.infer<typeof ResearchParamsSchema>;
export type MapParams = z.infer<typeof MapParamsSchema>;
export type VerifyParams = z.infer<typeof VerifyParamsSchema>;

// ─── Validation Functions ───────────────────────────────────────────────────

export function validateSearchParams(args: Record<string, unknown> | undefined): SearchParams {
  return SearchParamsSchema.parse(args ?? {});
}

export function validateExtractParams(args: Record<string, unknown> | undefined): ExtractParams {
  return ExtractParamsSchema.parse(args ?? {});
}

export function validateCrawlParams(args: Record<string, unknown> | undefined): CrawlParams {
  return CrawlParamsSchema.parse(args ?? {});
}

export function validateResearchParams(args: Record<string, unknown> | undefined): ResearchParams {
  return ResearchParamsSchema.parse(args ?? {});
}

export function validateMapParams(args: Record<string, unknown> | undefined): MapParams {
  return MapParamsSchema.parse(args ?? {});
}

export function validateVerifyParams(args: Record<string, unknown> | undefined): VerifyParams {
  return VerifyParamsSchema.parse(args ?? {});
}

// ─── API Response Types ─────────────────────────────────────────────────────

export interface NovadaSearchResult {
  title?: string;
  url?: string;
  link?: string;
  description?: string;
  snippet?: string;
  published?: string;
  date?: string;
  /** Upstream Google `/url?...` redirect link. Internal plumbing for
   *  google_redirect.ts's /url replay — resolveGoogleLinksInPlace removes it
   *  before results reach any renderer. */
  redirect_link?: string;
  /** 0.9.57: only on a row flagged url_unavailable whose Google redirect could
   *  not be resolved — the Google redirect that reaches the page when
   *  followed (google_redirect.ts followableGoogleRedirect). Never the
   *  destination address; `url` stays empty. */
  redirect_url?: string;
}

export interface NovadaApiResponse {
  code?: number;
  msg?: string;
  data?: { organic_results?: NovadaSearchResult[] };
  organic_results?: NovadaSearchResult[];
}

// ─── Proxy Params ────────────────────────────────────────────────────────────

export const ProxyParamsSchema = withCamelCaseAliases(z.object({
  type: z.enum(["residential", "isp", "datacenter", "mobile", "static", "dedicated"]).default("residential")
    .describe("Proxy type. 'residential' for most anti-bot scenarios, 'mobile' for app automation, 'isp' for sticky sessions, 'datacenter' for high-volume work on targets without anti-bot protection, 'static'/'dedicated' for a fixed IP — set session_id explicitly, or it silently falls back to a SHARED \"default\" identity (not an error)."),
  country: z.string().regex(/^[a-zA-Z]{2}$/, "country must be a 2-letter ISO code (e.g. 'us', 'gb', 'de')").optional()
    .describe("ISO 2-letter country code (e.g. 'us','gb','de'). Omit for any country. NOTE: silently ignored when type='isp'."),
  city: z.string().max(50).regex(/^[a-zA-Z\s\-]+$/, "city must contain only letters, spaces, or hyphens").optional()
    .describe("City name for city-level targeting. Requires country to be set."),
  session_id: z.string().max(64).regex(/^[a-zA-Z0-9_\-]+$/, "session_id must be alphanumeric, hyphens, or underscores only").optional()
    .describe("Session ID for sticky routing — same session_id returns same IP across requests."),
  format: z.enum(["url", "env", "curl"]).default("url")
    .describe("Output SHAPE of the returned proxy config — not a data content format. 'url': proxy URL string (default). 'env': shell export commands. 'curl': curl --proxy flag."),
  verify: z.boolean().optional()
    .describe("Verify the issued config with ONE live IP-echo request routed through the proxy (default true). Appends evidence — exit IP, org/ASN, country, latency — to the response; failures are classified (402 payment / 407 auth / timeout) WITHOUT withholding the config. Costs ~1 KB of metered proxy traffic and ~1s of latency per call — set false to skip. Local/stdio runtimes only; skipped automatically (and disclosed) on hosted runtimes."),
}), { sessionId: "session_id" });

export type ProxyParams = z.infer<typeof ProxyParamsSchema>;

/** Backward-compat: old typed-proxy tool name → the `type` value to inject into novada_proxy.
 * The 6 typed tools were merged into one novada_proxy(type=...) in 0.9.4; old names still route here. */
export const PROXY_ALIAS_MAP: Record<string, ProxyParams["type"]> = {
  novada_proxy_residential: "residential",
  novada_proxy_isp: "isp",
  novada_proxy_datacenter: "datacenter",
  novada_proxy_mobile: "mobile",
  novada_proxy_static: "static",
  novada_proxy_dedicated: "dedicated",
};

export function validateProxyParams(args: Record<string, unknown> | undefined): ProxyParams {
  return ProxyParamsSchema.parse(args ?? {});
}

// ─── Scrape Params ────────────────────────────────────────────────────────────

/** Shared regex for task_id validation across scraper tools (L-2: single source of truth) */
export const TASK_ID_REGEX = /^[a-zA-Z0-9_\-\.]{1,128}$/;
export const TASK_ID_REGEX_MSG = "task_id must be alphanumeric with underscores/hyphens/dots only";

const scrapeBase = {
  platform: z.string().min(1).max(100)
    .regex(/^[a-zA-Z0-9._\-]+$/, "platform must be a valid domain name (alphanumeric, dots, hyphens)")
    .describe("Platform domain to scrape. E.g. 'amazon.com', 'walmart.com', 'tiktok.com', 'linkedin.com', 'google.com'."),
  operation: z.string().min(1).max(100)
    .regex(/^[a-zA-Z0-9_\-]+$/, "operation must be alphanumeric with underscores/hyphens")
    .describe("Scraping operation ID. Examples: 'amazon_product_keywords', 'amazon_product_asin', 'tiktok_posts_url', 'linkedin_company_information_url', 'github_repository_repo-url', 'twitter_profile_username', 'youtube_video_search_label'. Read novada://scraper-platforms resource for the complete list with required params."),
  params: z.record(z.string(), z.unknown()).default({})
    .describe("Operation-specific parameters. E.g. { keyword: 'iphone 16', num: 5 } for keyword search, { url: 'https://...' } for URL-based ops, { asin: 'B09...' } for ASIN lookup."),
  limit: z.number().int().min(1).max(100).default(20)
    .describe("Max records to return. Default 20, max 100."),
  // Resume path: when task_id is provided, skip submitting a new task and go directly
  // to fetching the result for that task_id — NO new billable task is submitted.
  // Use this to resume a previous call that returned status:processing without re-charging.
  task_id: z.string()
    .regex(TASK_ID_REGEX, TASK_ID_REGEX_MSG)
    .optional()
    .describe(
      "Optional. When provided, skips submitting a new scrape task and fetches the result " +
      "of this existing task_id directly — no new billable task is created. " +
      "Use this to resume a previous novada_scrape call that returned status:processing " +
      "without incurring a duplicate charge. platform and operation are still required " +
      "(used for display only when resuming)."
    ),
};

// DE-1 / C-1 (P1, ledger-verified −0.18 duplicate charge): `taskId` (camelCase) was
// silently stripped by Zod's default strip-unknown-keys behavior because both scrape
// schemas below were bare z.object — the money-bearing key was the ONE alias missing
// from withCamelCaseAliases even though the shim already existed and covered 7 other
// schemas (search/extract/crawl/map/site_copy/proxy/unblock). Applied here at the ONLY
// two MCP/CLI-facing schema-definition sites for novada_scrape; the matching fix for
// all 15 pinned platform-scraper tools (novada_scrape_<platform>) lives at their OWN
// single shared factory site — platform_scraper.ts's `ParamsSchema` inside
// `createPlatformScraperTool()` — never hand-applied per platform.
const SCRAPE_CAMEL_ALIASES = { taskId: "task_id" };

/** MCP tool schema — agent-optimized formats only */
export const ScrapeParamsSchema = withCamelCaseAliases(z.object({
  ...scrapeBase,
  format: z.enum(["json", "csv", "excel", "html", "markdown", "toon"]).default("markdown")
    .describe("'markdown' (default): structured table. 'json': records array with key fields surfaced — returned inside a \"## Scrape Results\" wrapper as a fenced json block, NOT a bare object. 'csv': inline CSV, header + one row/record. 'excel': real .xlsx as inline base64 — decode or use the download hint. 'html': inline HTML <table>. 'toon': token-optimized pipe-separated (40-65% smaller than json/markdown)."),
  project: z.string().max(30).optional()
    .describe("Group outputs in a subfolder, e.g. 'france-vs-norway'. Local stdio only — no effect on hosted."),
}), SCRAPE_CAMEL_ALIASES);

/** CLI/SDK schema — all output formats */
export const ScrapeParamsFullSchema = withCamelCaseAliases(z.object({
  ...scrapeBase,
  format: z.enum(["markdown", "json", "toon", "csv", "excel", "html", "xlsx"]).default("markdown")
    .describe("Output format. 'markdown'/'json'/'toon' for agents/code. 'csv'/'excel'/'html'/'xlsx' for human download. 'excel' = alias for 'xlsx' (inline base64)."),
}), SCRAPE_CAMEL_ALIASES);

/** MCP-restricted type: only markdown/json/toon formats (matches ScrapeParamsSchema) */
export type ScrapeParams = z.infer<typeof ScrapeParamsSchema>;

/** Full type including CLI/SDK formats: csv/html/xlsx */
export type ScrapeParamsFullType = z.infer<typeof ScrapeParamsFullSchema>;

export function validateScrapeParams(args: Record<string, unknown> | undefined): ScrapeParams {
  return ScrapeParamsSchema.parse(args ?? {});
}

export function validateScrapeParamsFull(args: Record<string, unknown> | undefined): ScrapeParamsFullType {
  return ScrapeParamsFullSchema.parse(args ?? {});
}

// ─── Unblock Params ──────────────────────────────────────────────────────────

export const UnblockParamsSchema = withCamelCaseAliases(z.object({
  url: safeUrl,
  method: z.enum(["render", "browser"]).default("render")
    .describe("Rendering method. 'render': JS rendering via Web Unblocker (requires NOVADA_WEB_UNBLOCKER_KEY). 'browser': full Chromium CDP (requires NOVADA_BROWSER_WS). Unlike novada_extract which uses 'render=', this tool uses 'method='."),
  country: z.string().length(2).optional()
    .describe("ISO 2-letter country code for geo-targeted rendering."),
  wait_for: z.string().optional()
    .describe("CSS selector to wait for before capturing HTML. E.g. '.price', '#product-title'."),
  timeout: z.number().int().min(5000).max(120000).default(30000)
    .describe("Timeout in ms. Default 30000, max 120000."),
  max_chars: z.number().int().min(1000).max(500000).optional()
    .describe(
      "Maximum characters of raw HTML to return (default: 100000, max: 500000). " +
      "When content exceeds this limit, it is truncated and a notice is appended. " +
      "Raw HTML is typically much larger than extracted text — increase this if you need the full DOM."
    ),
}), {
  waitFor: "wait_for",
  maxChars: "max_chars",
});

export type UnblockParams = z.infer<typeof UnblockParamsSchema>;

export function validateUnblockParams(args: Record<string, unknown> | undefined): UnblockParams {
  return UnblockParamsSchema.parse(args ?? {});
}

// ─── Browser Params ──────────────────────────────────────────────────────────

const BrowserActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("navigate"),
    url: safeUrl,
    wait_until: z.enum(["load", "domcontentloaded", "networkidle"]).default("domcontentloaded")
      .describe("Page load event. Default 'domcontentloaded' works for SPAs (X, TikTok). Avoid 'networkidle' for SPAs — they poll continuously and never idle, causing a 30s timeout."),
  }),
  z.object({ action: z.literal("click"), selector: z.string().min(1) }),
  z.object({ action: z.literal("type"), selector: z.string().min(1), text: z.string() }),
  z.object({ action: z.literal("screenshot") }),
  z.object({ action: z.literal("snapshot") }),
  z.object({ action: z.literal("aria_snapshot") }),
  z.object({
    action: z.literal("evaluate"),
    script: z.string().min(1).max(2000)
      // ASCII-only: blocks Unicode homoglyph substitution (e.g. Cyrillic е → "fetch" bypass)
      .refine(
        s => /^[\x20-\x7E\n\r\t]*$/.test(s),
        "evaluate script must contain only ASCII printable characters"
      )
      // Block network-access and dynamic-code-execution APIs (literal names)
      .refine(
        s => !/fetch|XMLHttpRequest|WebSocket|sendBeacon|EventSource|eval\s*\(|new\s+Function/i.test(s),
        "evaluate script must not make network requests or execute dynamic code (no fetch, XMLHttpRequest, WebSocket, sendBeacon, EventSource, eval, Function constructor)"
      )
      // Block bracket-property access on global objects (string-concat bypass: window["fe"+"tch"])
      .refine(
        s => !/\b(window|self|globalThis|frames|parent|top)\s*\[/.test(s),
        "evaluate script must not use bracket-property access on global objects"
      )
      .describe("JavaScript expression to evaluate in the page context. Max 2000 chars. ASCII only. Must not make network requests."),
  }),
  z.object({
    action: z.literal("wait"),
    selector: z.string().optional()
      .describe("CSS selector to wait for (e.g. '#results'). If omitted, waits for ms milliseconds."),
    ms: z.number().int().min(100).max(30000).optional()
      .describe("Milliseconds to wait (100–30000). Example: {action: \"wait\", ms: 2000}"),
    timeout: z.number().int().min(100).max(30000).optional()
      .describe("Alias for ms — prefer ms for clarity. Example: {action: \"wait\", timeout: 2000}"),
  }),
  z.object({
    action: z.literal("scroll"),
    direction: z.enum(["down", "up", "bottom", "top"]).default("down"),
  }),
  z.object({
    action: z.literal("hover"),
    selector: z.string().min(1).describe("CSS selector to hover over."),
  }),
  z.object({
    action: z.literal("press_key"),
    key: z.string().min(1).describe("Key to press. E.g. 'Enter', 'Tab', 'Escape', 'ArrowDown', 'Space'. Follows Playwright key names."),
    selector: z.string().optional().describe("Optional CSS selector to focus before pressing the key."),
  }),
  z.object({
    action: z.literal("select"),
    selector: z.string().min(1).describe("CSS selector for the <select> element."),
    value: z.string().min(1).describe("The option value (or label text) to select."),
  }),
  z.object({ action: z.literal("close_session") }),
  z.object({ action: z.literal("list_sessions") }),
]);

export type BrowserAction = z.infer<typeof BrowserActionSchema>;

/** camelCase aliases for keys nested inside a single browser action. */
const BROWSER_ACTION_ALIASES: Record<string, string> = { waitUntil: "wait_until" };

/**
 * Browser params need a bespoke alias step: `BrowserActionSchema` is a
 * z.discriminatedUnion, which rejects a preprocess-wrapped option (the
 * discriminator must be statically readable). So the top-level preprocess
 * both maps `sessionId`→`session_id` AND normalizes each action element's
 * camelCase keys (e.g. `waitUntil`→`wait_until`) before the union validates.
 */
export const BrowserParamsSchema = z.preprocess((input) => {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return input;
  }
  const out = remapAliases(input as Record<string, unknown>, { sessionId: "session_id" });
  if (Array.isArray(out.actions)) {
    out.actions = out.actions.map((a) =>
      a !== null && typeof a === "object" && !Array.isArray(a)
        ? remapAliases(a as Record<string, unknown>, BROWSER_ACTION_ALIASES)
        : a,
    );
  }
  return out;
}, z.object({
  actions: z.array(BrowserActionSchema).min(1).max(20)
    .describe(
      "Array of browser actions to execute sequentially (max 20/call). Each action MUST use the " +
      "discriminated union format {action: \"<type>\", ...fields}, e.g. " +
      "{action:\"navigate\",url:\"https://example.com\"} | {action:\"click\",selector:\"#btn\"} | " +
      "{action:\"wait\",ms:2000} | {action:\"screenshot\"}. " +
      "Do NOT use a bare string (\"navigate\") or object-key format ({navigate:\"url\"}) — both are invalid."
    ),
  country: z.string().length(2).optional()
    .describe("ISO 2-letter country code (e.g. 'us', 'gb'). NOTE: accepted but NOT yet applied — the browser exit node is not geo-routed by this param today. Do not rely on it for geo-restricted platforms."),
  timeout: z.number().int().min(5000).max(120000).default(60000)
    .describe("Total timeout for all actions in ms. Default 60000."),
  session_id: z.string().max(64).regex(/^[a-zA-Z0-9_\-]+$/, "session_id must be alphanumeric, hyphens, or underscores only").optional()
    .describe("Optional session ID for persistent browser state across calls. Reuses the same browser page (cookies, localStorage, login state). Warm reuse is ~5x faster (~1.5s vs ~8s cold start). Sessions expire after 10 minutes of inactivity."),
}).refine(
  // NOV-664: close_session and list_sessions are session-management actions that must be the
  // sole action in a call — mixing them with other actions causes undefined behaviour.
  (data) => {
    const SOLE_ACTIONS = new Set<string>(["close_session", "list_sessions"]);
    const hasSoleAction = data.actions.some((a) => SOLE_ACTIONS.has(a.action));
    return !hasSoleAction || data.actions.length === 1;
  },
  { message: "close_session / list_sessions must be the only action in the call — they cannot be combined with other actions (NOV-664)" },
));

export type BrowserParams = z.infer<typeof BrowserParamsSchema>;

export function validateBrowserParams(args: Record<string, unknown> | undefined): BrowserParams {
  return BrowserParamsSchema.parse(args ?? {});
}

// ─── AI Monitor ──────────────────────────────────────────────────────────────

/** Known AI-company domain groups ai_monitor can scope a search to. Must stay in
 *  sync with MODEL_DOMAINS in ai_monitor.ts. */
export const AI_MONITOR_MODELS = ["chatgpt", "perplexity", "grok", "claude", "gemini"] as const;

export const AiMonitorParamsSchema = z.object({
  // H5 / M8: cap length + strip quote chars so a `"` can't break the site: scoping
  // and inject search operators (result-manipulation only — transport is form-encoded).
  brand: z.string().min(1).max(200)
    .describe("Brand or product name to search for on AI-company public web domains. E.g. 'novada', 'acme', 'stripe'."),
  // H5: validate against the known model keys (lowercased) so an unknown value —
  // including prototype-pollution keys like "__proto__" — is rejected at the Zod
  // boundary with a clear INVALID_PARAMS message instead of crashing the runtime
  // (MODEL_DOMAINS["__proto__"] would return Object.prototype → uncaught TypeError)
  // or silently becoming a mislabeled unscoped global search.
  models: z.preprocess(
    (v) => Array.isArray(v) ? v.map(m => typeof m === "string" ? m.toLowerCase() : m) : v,
    z.array(z.enum(AI_MONITOR_MODELS)).min(1).max(5),
  ).optional()
    .describe("Domain groups to search (each key → a set of AI-company public web domains, e.g. 'chatgpt' → chatgpt.com + openai.com). This does NOT query the live AI models — it searches their indexed public pages. Options: 'chatgpt', 'perplexity', 'grok', 'claude', 'gemini'. Default: ['chatgpt', 'perplexity', 'grok']."),
  topics: z.array(z.string().max(200)).max(10).optional()
    .describe("Topic filter to narrow the search. Only the FIRST entry is used; the rest are ignored. E.g. ['pricing']. Default: general brand mentions."),
});

export type AiMonitorParams = z.infer<typeof AiMonitorParamsSchema>;

export function validateAiMonitorParams(args: Record<string, unknown> | undefined): AiMonitorParams {
  const parsed = AiMonitorParamsSchema.parse(args ?? {});
  // M8: strip quote chars so a `"`/`'` can't break site: scoping / inject search
  // operators. Done POST-parse (not via .transform() in the schema) because the
  // schema is converted to JSON Schema for the MCP inputSchema, and Zod transforms
  // cannot be represented there (they crash zodToMcpSchema at module load).
  const strip = (s: string) => s.replace(/["']/g, "").trim();
  return {
    ...parsed,
    brand: strip(parsed.brand),
    ...(parsed.topics ? { topics: parsed.topics.map(strip) } : {}),
  };
}

