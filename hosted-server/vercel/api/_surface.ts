/**
 * Client-specific tool surfaces for the hosted endpoint (2026-11-05).
 *
 * One URL (https://mcp.novada.com/mcp) serves every client. A client that
 * connected through OAuth is mapped to a SURFACE by the redirect URIs it
 * registered at POST /register. The mapping is resolved per request from the
 * access token's client_id (see _oauth.ts resolveClientSurface), not frozen
 * into the token, so a client that is already connected moves to its surface
 * as soon as the server ships — no reconnect needed. API-key callers and OAuth
 * clients that match no rule keep the default hosted surface, unchanged.
 *
 * Today there is one non-default surface, "openai" — the OpenAI plugin review
 * (ChatGPT apps). It lists a narrower set of tools (see OPENAI_SURFACE_TOOLS),
 * marks the platform scrapers as not read-only (they queue upstream scrape
 * jobs), drops cross-references to tools it does not list (the sibling-span
 * mechanism in npm-package's _core/description_surface.ts, rendered against
 * this surface's own tool set), and leaves out the onboarding notice that
 * advertises free credits.
 *
 * Side-effect-free by design (no KV, no env, no vendor import) so tests import
 * it directly, same convention as _oauth.ts.
 */

export type HostedSurface = "default" | "openai" | "claude";

/**
 * URL path -> surface (2026-12-11). A request to one of these paths is served
 * that surface for EVERY auth path (API key or any OAuth client) — the path
 * wins over the OAuth-client mapping below. One row per path.
 */
export const SURFACE_PATH_RULES: ReadonlyArray<{ path: string; surface: Exclude<HostedSurface, "default"> }> = [
  { path: "/claude/mcp", surface: "claude" },
];

/** The surface a URL path selects, or null when the path selects none (then the client decides). */
export function surfaceForPath(pathname: string): HostedSurface | null {
  return SURFACE_PATH_RULES.find((r) => r.path === pathname)?.surface ?? null;
}

/**
 * One row per non-default surface: the redirect-URI domains that select it.
 * A URI matches when it is https and its host IS a listed domain or a
 * subdomain of one — never a substring (evilchatgpt.com and
 * chatgpt.com.example.net do not match). First matching row wins.
 */
export const SURFACE_REDIRECT_DOMAIN_RULES: ReadonlyArray<{
  surface: Exclude<HostedSurface, "default">;
  domains: readonly string[];
}> = [
  { surface: "openai", domains: ["chatgpt.com", "openai.com"] },
];

/**
 * App names the consent page may show, by the https host of the VALIDATED redirect URI (the place
 * the authorization code is sent). One row per app, exact host match. The client's self-declared
 * client_name never selects a row: any client can register itself under any name. Native-app
 * callbacks are named by their own table (_oauth.ts NATIVE_REDIRECT_SCHEMES).
 */
export const APP_LABEL_HOST_RULES: ReadonlyArray<{ label: string; hosts: readonly string[] }> = [
  { label: "Claude", hosts: ["claude.ai", "claude.com"] },
  { label: "ChatGPT", hosts: SURFACE_REDIRECT_DOMAIN_RULES.filter((r) => r.surface === "openai").flatMap((r) => r.domains) },
];

function hostMatchesDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** Map a registered client's redirect URIs to its surface ("default" when no rule matches). */
export function classifyRedirectUris(redirectUris: readonly string[]): HostedSurface {
  for (const rule of SURFACE_REDIRECT_DOMAIN_RULES) {
    for (const uri of redirectUris) {
      let parsed: URL;
      try {
        parsed = new URL(uri);
      } catch {
        continue;
      }
      if (parsed.protocol !== "https:") continue;
      const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
      if (rule.domains.some((d) => hostMatchesDomain(host, d))) return rule.surface;
    }
  }
  return "default";
}

/** The 15 tools the OpenAI surface lists (plugin review scope, 2026-11-04 spec §2;
 *  novada_proxy and novada_scrape_perplexity dropped 2026-11-12 after the
 *  OpenAI review held both for further review — proxy configuration is of no
 *  use inside ChatGPT, and scraping another AI product's answers is the
 *  policy-sensitive kind of tool the review exists to catch).
 *  Everything else — the generic novada_scrape executor and its catalog
 *  (novada_discover), stateful/one-off tools (novada_monitor, novada_setup,
 *  novada_map), account writes (novada_proxy_account_create,
 *  novada_static_ip_mgmt), and the social-platform scrapers — is neither listed
 *  nor callable there. */
export const OPENAI_SURFACE_TOOLS: ReadonlySet<string> = new Set([
  "novada_search",
  "novada_extract",
  "novada_crawl",
  "novada_research",
  "novada_scrape_google",
  "novada_scrape_bing",
  "novada_scrape_duckduckgo",
  "novada_scrape_yandex",
  "novada_scrape_amazon",
  "novada_scrape_walmart",
  "novada_scrape_youtube",
  "novada_scrape_github",
  "novada_ai_monitor",
  "novada_account",
  "novada_proxy_account_list",
]);

export type ToolAnnotations = Record<string, boolean>;

export interface AnnotationRule {
  /** Which tools the rule applies to. */
  appliesTo: (toolName: string) => boolean;
  /** Annotation values that replace the tool's own. */
  set: ToolAnnotations;
  /** Why — kept next to the rule so the override is never unexplained. */
  reason: string;
}

/** How one tool is presented on a surface that rewrites it (see SurfacePolicy.toolPresentation). */
export interface ParamPresentation {
  /** Replaces the param's own description. */
  description?: string;
  /** Narrows the param's enum — listed AND enforced (a value outside it is rejected). */
  enum?: readonly string[];
  /** Replaces the param's advertised default. */
  default?: unknown;
}
export interface ToolPresentation {
  description: string;
  /** Replaces the catalog title (undefined = keep it). */
  title?: string;
  /** The ONLY params listed and accepted on this surface (null = keep the tool's own presentation). Any other param is rejected before dispatch. */
  params: Readonly<Record<string, ParamPresentation | null>>;
}

export interface SurfacePolicy {
  /** Tools listed and callable; null = the default hosted set (core catalog minus HOSTED_HIDDEN). */
  tools: ReadonlySet<string> | null;
  annotationRules: readonly AnnotationRule[];
  /**
   * Whether tools/list also carries each tool's title as `annotations.title` (the MCP spec's optional
   * annotation field), next to the top-level `title`. The Claude directory's submission check reads it
   * from there ("Missing title annotation", 2026-12-27). Off = annotations are the hints only.
   */
  titleInAnnotations?: boolean;
  /** Whether npm's backward-compat hidden aliases (novada_health, novada_unblock, …) stay callable by name. */
  routeHiddenAliases: boolean;
  /** Whether the one-time onboarding notice (it advertises free credits) may be appended to results. */
  firstRunNotice: boolean;
  /**
   * Whether account, setup and proxy results may say that a balance is low, used up or expiring, with a
   * link to top up or renew, and whether tools that spend scraping credits may say those are low. Off
   * also means: no balance read for that notice.
   */
  balanceNotices: boolean;
  /** Whether prompts/resources are advertised alongside tools. */
  promptsAndResources: boolean;
  /** Whether error guidance may point the user at the local npm server (`npx novada-mcp`) — i.e. at another client. */
  mentionLocalServer: boolean;
  /** MCP `instructions` returned from initialize, if any. */
  instructions?: string;
  /** Whether initialize `instructions` also state the per-IP tool-call rate limit (#43; text built in mcp.ts from RATE_LIMIT_PER_MIN). */
  rateLimitNotice: boolean;
  /** Text returned when a client calls a tool this surface does not list; undefined = mcp.ts's default text. */
  notOnSurfaceMessage?: (toolName: string) => string;
  /**
   * R2: when a ?tools=/?groups= filter refuses a name this surface does not list AT ALL, answer
   * with notOnSurfaceMessage instead of the filter text (which echoes the name and suggests adding
   * it to the filter — impossible for an unlisted tool). A listed name always gets the filter text.
   * undefined = origin/main behaviour (the filter text in every case).
   */
  offSurfaceNameBeatsFilter?: boolean;
  /** Per-tool description/param rewrite; tools without a row keep the catalog presentation. */
  toolPresentation?: Readonly<Record<string, ToolPresentation>>;
  /** Run every dispatch under the vendored DIRECT fetch policy (npm-package utils/fetch-policy.ts). */
  directFetch: boolean;
  /** Whether the gateway status footer (billing line) is appended to results. */
  gatewayFooter: boolean;
  /** 401 MISSING_TOKEN text override (message + agent_instruction); undefined = mcp.ts's default.
   *  `instruction` receives _oauth.ts KEY_FROM (key type, shape and key page) from mcp.ts, so the
   *  key-page URL keeps ONE home (0.9.59 I2). This file stays import-free: tests import it as raw
   *  .ts, where a value import of "./_oauth.js" would not resolve. */
  missingTokenText?: { message: string; instruction: (keyFrom: string) => string };
  /** Value written to telemetry rows' `surface` column; undefined = the column is not written (rows unchanged). */
  telemetryTag?: string;
}

const OPENAI_INSTRUCTIONS = [
  "Novada retrieves public web data. Choose a tool by task:",
  "- Find pages or URLs for a query: novada_search.",
  "- Read a page whose URL you already have: novada_extract.",
  "- Read several related pages under one site or section: novada_crawl.",
  "- Gather passages from several sources for one question in a single call: novada_research.",
  "- Structured data from one platform: novada_scrape_google, novada_scrape_bing, novada_scrape_duckduckgo, novada_scrape_yandex, novada_scrape_amazon, novada_scrape_walmart, novada_scrape_youtube, novada_scrape_github. Some of these run as background jobs; when a result says the job is still processing, call the same tool again with the task_id it returned.",
  "- Brand mentions and sentiment on AI-company websites (their indexed public pages): novada_ai_monitor.",
  "- Account balance and plans: novada_account. Proxy sub-accounts: novada_proxy_account_list.",
].join("\n");

/** The 4 tools the Claude surface lists (owner decision 2026-12-10/11: plain-fetch readers + account). */
export const CLAUDE_SURFACE_TOOLS: ReadonlySet<string> = new Set([
  "novada_extract",
  "novada_crawl",
  "novada_map",
  "novada_account",
]);

const CLAUDE_INSTRUCTIONS = [
  "Novada Web Reader reads public web pages. Every page is fetched with one plain HTTP request from Novada's server, with JavaScript not run; when a site refuses the request or needs JavaScript to show its content, the tool says the page could not be read.",
  "- Read a page whose URL you have: novada_extract.",
  "- Read several pages under one site or section: novada_crawl.",
  "- List the URLs on a site: novada_map.",
  "- Your Novada wallet balance: novada_account.",
].join("\n");

const FETCH_NOTE = "Each page is fetched with one plain HTTP GET from Novada's server; JavaScript is not run.";

const CLAUDE_TOOL_PRESENTATION: Readonly<Record<string, ToolPresentation>> = {
  novada_extract: {
    description: `Read a web page, or up to 10 pages in parallel, and return its text as markdown (default), plain text, HTML or JSON. ${FETCH_NOTE} When the site refuses the request, asks for fewer requests, answers with an automated-access check page, or needs JavaScript to show its content, the result says the page could not be read.

**Use for:** articles, documentation, reference and product pages, PDFs.
**Not for:** several linked pages at once (novada_crawl) or finding URLs on a site (novada_map).
**Options:** \`clean=true\` returns the main content only; \`max_chars\` sets the size limit.`,
    params: {
      url: { description: "URL of the page to read, or an array of up to 10 URLs read in parallel." },
      format: null,
      max_chars: null,
      clean: null,
    },
  },
  novada_crawl: {
    description: `Read up to 20 pages of one site, starting from a URL and following same-site links (breadth-first by default), and return each page's text inline. ${FETCH_NOTE} Pages that cannot be read are skipped and counted as failed.

**Use for:** a handful of related pages, e.g. one docs section (narrow it with select_paths such as "/docs/**").
**Not for:** a single page (novada_extract) or URL discovery only (novada_map).`,
    params: {
      url: null,
      max_pages: null,
      strategy: null,
      select_paths: null,
      exclude_paths: null,
      format: null,
    },
  },
  novada_map: {
    description: `List the URLs of a site before deciding what to read: reads robots.txt and sitemap.xml first, then follows same-site links up to max_depth hops. ${FETCH_NOTE} Returns URLs only (at most 100), no page content.

**Use for:** finding the right subpage, or the page list before novada_crawl / novada_extract.`,
    params: {
      url: null,
      search: null,
      limit: null,
      include_subdomains: null,
      max_depth: null,
    },
  },
  novada_account: {
    title: "Account",
    // Round 8 (owner 2026-12-11): balance only. Any other section, or a history param, is refused
    // by presentationArgError before dispatch (and by plainAccount behind it).
    description: "Show your Novada account's current wallet balance. Read-only.",
    params: {
      section: {
        description: "Which wallet data to show. 'balance' (the default and only value): current wallet balance.",
        enum: ["balance"],
        default: "balance",
      },
      // The catalog's format text describes the multi-section dashboard card; this tool shows one balance.
      format: { description: "Output format. 'card' (default): the balance as one markdown line. 'json': the wallet balance response as JSON." },
    },
  },
};

export const SURFACE_POLICIES: Readonly<Record<HostedSurface, SurfacePolicy>> = {
  default: {
    tools: null,
    annotationRules: [],
    routeHiddenAliases: true,
    firstRunNotice: true,
    balanceNotices: true,
    promptsAndResources: true,
    mentionLocalServer: true,
    rateLimitNotice: true,
    directFetch: false,
    gatewayFooter: true,
  },
  openai: {
    tools: OPENAI_SURFACE_TOOLS,
    annotationRules: [
      {
        appliesTo: (name) => name.startsWith("novada_scrape_"),
        set: { readOnlyHint: false, destructiveHint: false },
        reason: "each call submits a scrape job to the upstream Scraper API (OpenAI plugin rules: starting or queuing jobs is not read-only); nothing on the caller's side is modified or deleted",
      },
    ],
    routeHiddenAliases: false,
    firstRunNotice: false,
    balanceNotices: false,
    promptsAndResources: false,
    mentionLocalServer: false,
    // Off here on purpose: the ChatGPT app's instructions are the text under
    // OpenAI plugin review — changing them is an owner call (#43 lane, 2026-11-28).
    rateLimitNotice: false,
    instructions: OPENAI_INSTRUCTIONS,
    notOnSurfaceMessage: (toolName) =>
      `Error [TOOL_NOT_ENABLED]: '${toolName}' is not available in this app.\nagent_instruction: Use one of the tools returned by tools/list.`,
    directFetch: false,
    gatewayFooter: true,
  },
  // Claude directory surface (2026-12-11), served at /claude/mcp for every
  // auth path. Plain-fetch readers + account only; every fetch runs under the
  // vendored DIRECT fetch policy (one direct GET, one fixed User-Agent).
  claude: {
    tools: CLAUDE_SURFACE_TOOLS,
    annotationRules: [],
    routeHiddenAliases: false,
    firstRunNotice: false,
    balanceNotices: false,
    promptsAndResources: false,
    mentionLocalServer: false,
    rateLimitNotice: true,
    instructions: CLAUDE_INSTRUCTIONS,
    // Never echoes the requested name: it may be a tool this surface does not list.
    notOnSurfaceMessage: () =>
      "Error [TOOL_NOT_ENABLED]: that tool is not available on this endpoint.\nagent_instruction: Use one of the tools returned by tools/list.",
    offSurfaceNameBeatsFilter: true,
    titleInAnnotations: true,
    toolPresentation: CLAUDE_TOOL_PRESENTATION,
    directFetch: true,
    // No billing line: what a plain fetch costs is an owner decision (none is charged by this gateway).
    gatewayFooter: false,
    missingTokenText: {
      message: "Missing credentials. Sign in with OAuth, or send your Novada API key as an Authorization: Bearer YOUR_KEY header. URL query parameters and path segments are never read as credentials.",
      instruction: (keyFrom) => `Complete the OAuth sign-in flow (discovery: /.well-known/oauth-protected-resource/claude/mcp), or add an Authorization: Bearer YOUR_KEY header, with YOUR_KEY replaced by your ${keyFrom}.`,
    },
    telemetryTag: "claude",
  },
};

/** The tool's annotations with every matching rule applied (later rules win). Never mutates the input. */
export function applyAnnotationRules(
  toolName: string,
  annotations: ToolAnnotations,
  rules: readonly AnnotationRule[],
): ToolAnnotations {
  let out = { ...annotations };
  for (const rule of rules) {
    if (rule.appliesTo(toolName)) out = { ...out, ...rule.set };
  }
  return out;
}

// ─── Per-request client → surface resolution ─────────────────────────────────

// Client records are immutable after POST /register (there is no update
// endpoint and client_ids are random UUIDs, never reused), so a client's
// surface can never change — cache it per process. Bounded; only a successful
// lookup is cached. A missing/expired client or a KV error resolves to
// "default" for that one request (today's behavior for every client) and is
// retried on the next.
const CLIENT_SURFACE_CACHE_MAX = 1000;
const clientSurfaceCache = new Map<string, HostedSurface>();

/**
 * Resolve an OAuth client's surface. `lookupRedirectUris` reads the client's
 * registered redirect URIs (null when the client is unknown/expired) and may
 * throw on a storage error. Never throws.
 */
export async function resolveClientSurface(
  clientId: string,
  lookupRedirectUris: (clientId: string) => Promise<readonly string[] | null>,
): Promise<HostedSurface> {
  const cached = clientSurfaceCache.get(clientId);
  if (cached !== undefined) return cached;

  let redirectUris: readonly string[] | null;
  try {
    redirectUris = await lookupRedirectUris(clientId);
  } catch (err) {
    console.error(JSON.stringify({
      evt: "client_surface_lookup_failed",
      msg: "client record lookup failed — serving the default surface for this request",
      error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
    }));
    return "default";
  }
  if (!redirectUris) return "default";

  const surface = classifyRedirectUris(redirectUris);
  if (clientSurfaceCache.size >= CLIENT_SURFACE_CACHE_MAX) {
    const oldest = clientSurfaceCache.keys().next().value;
    if (oldest !== undefined) clientSurfaceCache.delete(oldest);
  }
  clientSurfaceCache.set(clientId, surface);
  return surface;
}

/** Test-only: forget every cached client → surface mapping. */
export function resetClientSurfaceCacheForTests(): void {
  clientSurfaceCache.clear();
}
