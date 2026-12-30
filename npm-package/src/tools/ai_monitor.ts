import { submitSearchScrapeTask, resolveSearchResults } from "./search.js";
import type { NovadaSearchResult } from "./types.js";
import { NovadaError, NovadaErrorCode } from "../_core/errors.js";
import { wrapUntrusted } from "../utils/untrusted.js";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface AiMonitorParams {
  brand: string;
  models?: string[];
  topics?: string[];
}

interface BrandMention {
  model: string;
  query_used: string;
  sentiment: "positive" | "neutral" | "negative" | "not_found";
  key_claims: string[];
  competitor_mentions: string[];
  source_url: string | null;
  /** 0.9.57: the top result exists but has no usable url (its Google redirect
   *  could not be resolved, or upstream sent no link) — flagged, never shown
   *  as a wrapper and never silently dropped. Value = the reason rendered. */
  source_url_unavailable?: string;
  /** 0.9.57 follow-up: with source_url_unavailable, the Google redirect that
   *  reaches the source page when followed (search's redirect_url) — never
   *  the source address. */
  source_redirect_url?: string;
  snippet: string;
  /** M6: set when the underlying search failed for an auth reason (invalid key) —
   *  distinct from a transient timeout/service issue. */
  error_class?: "auth" | "transient";
  /** Set when the search was refused for an insufficient balance: the error itself, so its text can be reported as it is. */
  balance_error?: NovadaError;
}

/** The headline of both "every search failed" results below, which are not marked as errors. */
const ALL_FAILED_RE = /^\*\*All (?:\d+ )?searches failed/m;

/** Whether `result` is a novada_ai_monitor result in which every search failed. */
export function aiMonitorAllSearchesFailed(result: string): boolean {
  return ALL_FAILED_RE.test(result);
}

// ─── Model domains for site-scoped search ────────────────────────────────────

const MODEL_DOMAINS: Record<string, string[]> = {
  chatgpt:    ["chatgpt.com", "openai.com"],
  perplexity: ["perplexity.ai"],
  grok:       ["grok.com", "x.com/i/grok"],
  claude:     ["claude.ai", "anthropic.com"],
  gemini:     ["gemini.google.com"],
};

const DEFAULT_MODELS = ["chatgpt", "perplexity", "grok"];

// ─── Sentiment heuristic ─────────────────────────────────────────────────────

function classifySentiment(text: string, brand: string): "positive" | "neutral" | "negative" {
  const lower = text.toLowerCase();
  const brandLower = brand.toLowerCase();

  const posPatterns = /recommend|excellent|best|leading|powerful|reliable|fast|innovative|top.?rated/i;
  const negPatterns = /avoid|unreliable|expensive|slow|limited|poor|worst|outdated|lacks/i;

  // Count positive/negative signals near brand mentions
  const sentences = text.split(/[.!?\n]/).filter(s => s.toLowerCase().includes(brandLower));
  let posCount = 0;
  let negCount = 0;
  for (const s of sentences) {
    if (posPatterns.test(s)) posCount++;
    if (negPatterns.test(s)) negCount++;
  }

  if (posCount > negCount) return "positive";
  if (negCount > posCount) return "negative";
  return "neutral";
}

function extractClaims(text: string, brand: string): string[] {
  const brandLower = brand.toLowerCase();
  const claims: string[] = [];
  const sentences = text.split(/[.!?\n]/)
    .map(s => s.trim())
    .filter(s => s.toLowerCase().includes(brandLower) && s.length > 20 && s.length < 300);
  return sentences.slice(0, 5);
}

function extractCompetitorMentions(text: string, brand: string): string[] {
  const brandLower = brand.toLowerCase();
  const competitors = new Set<string>();
  // Common web scraping / data competitors
  const knownCompetitors = [
    "firecrawl", "brightdata", "bright data", "tavily", "oxylabs", "scrapy",
    "apify", "scrapingbee", "zenrows", "scrapfly", "browserless",
    "puppeteer", "playwright", "selenium", "crawlee",
  ];
  const lower = text.toLowerCase();
  for (const c of knownCompetitors) {
    if (lower.includes(c) && c !== brandLower) {
      competitors.add(c);
    }
  }
  return Array.from(competitors);
}

// ─── Main function ───────────────────────────────────────────────────────────

export async function novadaAiMonitor(params: AiMonitorParams, apiKey: string): Promise<string> {
  const brand = params.brand;
  const models = params.models ?? DEFAULT_MODELS;
  const topics = params.topics ?? [];
  // PARAM-HONESTY (TOW2-353 fan-out is the eventual real fix; this is disclosure-only):
  // only topics[0] is ever queried — topics[1..] are silently accepted and ignored.
  // Compute once so both the body warning and agent_instruction stay in sync, and so
  // the disclosure fires ONLY when a caller actually supplied more than one topic.
  const ignoredTopics = topics.length > 1 ? topics.slice(1) : [];

  // INC-192: Parallelize all model queries instead of sequential.
  // Also add per-query timeout to prevent hosted (Vercel Edge) timeouts.
  const PER_QUERY_TIMEOUT_MS = 25_000; // 25s per query — leaves headroom for Edge 30s limit

  interface QueryTask {
    model: string;
    query: string;
  }

  // Build all queries upfront
  const queryTasks: QueryTask[] = [];
  for (const model of models) {
    // H5 (defense-in-depth for SDK callers who bypass the Zod enum): use Object.hasOwn
    // so a prototype-pollution key ("__proto__", "constructor") can't resolve to
    // Object.prototype (truthy, no .map → uncaught TypeError). Unknown models get an
    // empty (unscoped) filter rather than crashing.
    const key = model.toLowerCase();
    const domains = Object.hasOwn(MODEL_DOMAINS, key) ? MODEL_DOMAINS[key] : undefined;
    const siteFilter = domains ? domains.map(d => `site:${d}`).join(" OR ") : "";
    // One primary query per model (skip extract for speed on hosted)
    const query = topics.length > 0
      ? `"${brand}" ${topics[0]} ${siteFilter}`.trim()
      : `"${brand}" ${siteFilter}`.trim();
    queryTasks.push({ model, query });
  }

  // Run all queries in parallel with per-query timeout
  async function runSingleQuery(task: QueryTask): Promise<BrandMention> {
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("timeout")), PER_QUERY_TIMEOUT_MS)
    );

    try {
      const result = await Promise.race([
        (async () => {
          const submitted = await submitSearchScrapeTask(apiKey, "google.com", "google_search", task.query, 5, "q");
          const results = await resolveSearchResults(apiKey, submitted);

          if (results.length === 0) {
            return {
              model: task.model,
              query_used: task.query,
              sentiment: "not_found" as const,
              key_claims: [],
              competitor_mentions: [],
              source_url: null,
              snippet: "No results found for this query.",
            };
          }

          const topUrl = results[0].url || results[0].link;
          // Skip deep extract on hosted to stay within timeout budget
          const fullText = results[0].description || results[0].snippet || "";
          const sentiment = classifySentiment(fullText, brand);
          const claims = extractClaims(fullText, brand);
          const competitors = extractCompetitorMentions(fullText, brand);
          // 0.9.57: resolveSearchResults keeps a result whose Google redirect
          // could not be resolved (or that upstream sent without a link) with
          // url "" and url_unavailable:true — say so instead of omitting the
          // source line (same contract and wording as novada_search).
          const flagged = results[0] as NovadaSearchResult & { url_unavailable?: boolean; url_unavailable_reason?: string };
          const sourceRedirect = !topUrl && typeof flagged.redirect_url === "string" && flagged.redirect_url !== ""
            ? flagged.redirect_url
            : undefined;
          const sourceUnavailable = !topUrl
            ? (flagged.url_unavailable_reason === "no_link"
              ? "upstream returned no link for this result"
              : "Google's redirect link could not be resolved")
            : undefined;

          return {
            model: task.model,
            query_used: task.query,
            sentiment,
            key_claims: claims,
            competitor_mentions: competitors,
            source_url: topUrl || null,
            ...(sourceUnavailable ? { source_url_unavailable: sourceUnavailable } : {}),
            ...(sourceRedirect ? { source_redirect_url: sourceRedirect } : {}),
            snippet: (results[0].description || results[0].snippet || "").slice(0, 200),
          };
        })(),
        timeoutPromise,
      ]);
      return result;
    } catch (err) {
      // M6: surface an auth failure distinctly from a transient timeout so the
      // aggregate output can point the user at "fix your key" rather than the
      // generic "service issue → check novada_account" branch.
      const isAuth = err instanceof NovadaError && err.code === NovadaErrorCode.INVALID_API_KEY;
      return {
        model: task.model,
        query_used: task.query,
        sentiment: "not_found" as const,
        key_claims: [],
        competitor_mentions: [],
        source_url: null,
        snippet: isAuth
          ? "Search failed: invalid or missing API key."
          : "Search timed out or failed for this query.",
        error_class: isAuth ? "auth" : "transient",
        ...(err instanceof NovadaError && err.code === NovadaErrorCode.INSUFFICIENT_BALANCE ? { balance_error: err } : {}),
      };
    }
  }

  const mentions = await Promise.all(queryTasks.map(t => runSingleQuery(t)));

  // No credits: not a service issue. Same error as novada_search gives.
  const balanceError = mentions.find(m => m.balance_error)?.balance_error;
  if (balanceError && mentions.every(m => m.error_class !== undefined)) throw balanceError;

  // Aggregate
  const allCompetitors = [...new Set(mentions.flatMap(m => m.competitor_mentions))];
  const sentimentCounts = { positive: 0, neutral: 0, negative: 0, not_found: 0 };
  for (const m of mentions) sentimentCounts[m.sentiment]++;

  const foundMentions = mentions.filter(m => m.sentiment !== "not_found");

  // Format output
  const lines: string[] = [
    `## Brand Presence on AI-Company Domains — ${brand}`,
    `domains_searched: ${models.join(", ")} | mentions_found: ${foundMentions.length} | sentiment: +${sentimentCounts.positive} neutral:${sentimentCounts.neutral} -${sentimentCounts.negative}`,
    `NOTE: results reflect indexed PUBLIC PAGES on these domains — not how the live AI models respond to queries about this brand.`,
    ``,
  ];

  if (ignoredTopics.length > 0) {
    lines.push(
      `## Warnings`,
      JSON.stringify([
        `topics[1..] accepted but not applied — only topics[0] ("${topics[0]}") was queried; do not rely on the rest being honored (ignored: ${ignoredTopics.map(t => JSON.stringify(t)).join(", ")})`,
      ]),
      ``,
    );
  }

  lines.push(`---`, ``);

  if (foundMentions.length === 0) {
    // INC-192: Distinguish "all searches failed/timed out" from "genuinely no mentions"
    const failedCount = mentions.filter(m => m.snippet.includes("timed out") || m.snippet.includes("failed")).length;
    // M6: an API-key failure is not a transient "service issue" — surface it distinctly.
    const authFailed = mentions.some(m => m.error_class === "auth");
    if (authFailed) {
      lines.push(`**All searches failed: invalid or missing API key.** This is an authentication problem, not a "0 mentions" result.`);
      lines.push(``);
      lines.push(`## Agent Hints`);
      lines.push(`- Fix your API key first — set NOVADA_API_KEY to a valid key. Do NOT interpret this as "no brand mentions".`);
      lines.push(`- Get or verify a key at https://dashboard.novada.com/api-key/`);
    } else if (failedCount === mentions.length) {
      lines.push(`**All ${failedCount} searches failed or timed out.** This is a service issue, not a genuine "0 mentions" result.`);
      lines.push(``);
      lines.push(`## Agent Hints`);
      lines.push(`- Search API may be unavailable or rate-limited. Call novada_account(section="summary") to check product status.`);
      lines.push(`- On hosted (Vercel Edge), ai_monitor may exceed execution time. Try fewer models or use local MCP server.`);
    } else {
      lines.push(`No public-page mentions found for "${brand}" on these AI-company domains.`);
      lines.push(`0 mentions = the brand isn't on these domains' indexed public pages; this does not reflect how the models actually respond.`);
      lines.push(``);
      lines.push(`## Agent Hints`);
      lines.push(`- Try broader search terms or check different domain groups`);
      lines.push(`- Check if the brand has a website indexed by search engines first: novada_search("${brand}")`);
      lines.push(`- To find out how AI models actually answer about the brand, query the models directly`);
    }
  } else {
    for (const m of mentions) {
      lines.push(`### ${m.model} — ${m.sentiment}`);
      lines.push(`query: ${m.query_used}`);
      if (m.source_url) lines.push(`source: ${m.source_url}`);
      else if (m.source_url_unavailable) lines.push(`source: unavailable (url_unavailable — ${m.source_url_unavailable})`);
      // 0.9.57 follow-up: labelled as a redirect, never as the source.
      if (!m.source_url && m.source_redirect_url) {
        lines.push(`redirect_url: ${m.source_redirect_url} (Google redirect — reaches the page when followed, e.g. novada_extract; not the source address)`);
      }
      // G-2: `snippet`/`key_claims` are fetched SERP text only when sentiment !==
      // "not_found" — that value also doubles as OUR OWN synthetic message ("No
      // results found for this query.", "Search failed: invalid or missing API
      // key.", "Search timed out or failed for this query.") on the no-result/
      // error paths, which must stay unwrapped.
      const isFetchedText = m.sentiment !== "not_found";
      if (m.snippet) lines.push(`snippet: ${isFetchedText ? wrapUntrusted(m.snippet, m.source_url || m.model) : m.snippet}`);
      if (m.key_claims.length > 0) {
        lines.push(`claims:`);
        const claimsBlock = m.key_claims.map(c => `  - ${c}`).join("\n");
        lines.push(isFetchedText ? wrapUntrusted(claimsBlock, m.source_url || m.model) : claimsBlock);
      }
      if (m.competitor_mentions.length > 0) {
        lines.push(`competitors_mentioned: ${m.competitor_mentions.join(", ")}`);
      }
      lines.push(``);
    }

    lines.push(`---`);
    lines.push(`## Summary`);
    lines.push(`overall_sentiment: ${sentimentCounts.positive > sentimentCounts.negative ? "positive" : sentimentCounts.negative > sentimentCounts.positive ? "negative" : "neutral"}`);
    // M7: be honest about the analysis basis — sentiment/claims/competitors are
    // derived from the TOP search-result snippet per domain group, not full pages.
    lines.push(`analysis_basis: top-result snippet only (per domain group) — not full page content`);
    lines.push(`competitor_mentions: ${allCompetitors.length > 0 ? allCompetitors.join(", ") : "none"}`);
    lines.push(``);
    lines.push(`## Agent Hints`);
    lines.push(`- To track changes over time, run novada_ai_monitor periodically and compare results`);
    lines.push(`- For deeper analysis on any source URL, use novada_extract`);
    if (mentions.some((m) => !m.source_url && m.source_redirect_url)) {
      lines.push(`- Mentions without a source url have redirect_url: a Google redirect that reaches the page when followed (e.g. novada_extract redirect_url); it is not the destination address.`);
    }
    lines.push(`- To monitor competitor brands, run novada_ai_monitor with their brand name`);
  }

  lines.push(``);
  lines.push(`## Agent Memory`);
  lines.push(`remember: Brand domain-presence check for '${brand}' — ${foundMentions.length} indexed-page mentions across ${models.length} AI-company domains, overall ${sentimentCounts.positive > sentimentCounts.negative ? "positive" : "neutral"}`);

  lines.push(``);
  lines.push(`## Chainable Output`);
  lines.push(`brand: ${brand}`);
  lines.push(`domains_searched: ${models.join(", ")}`);
  if (allCompetitors.length > 0) lines.push(`competitors_found: ${allCompetitors.join(", ")}`);
  // PARAM_HONESTY dual-surface requirement (2026-07-30 marker-drift fix): the shared
  // case-insensitive marker set ["not applied", "do not rely"] must appear on BOTH the
  // body warning above AND this agent_instruction line (contract-test.py's
  // PARAM_HONESTY_CASES row for novada_ai_monitor asserts both surfaces separately).
  // Keep the named ignored topics and the per-call guidance — just also say it the
  // same way proxy.ts/browser.ts/extract.ts do.
  const ignoredTopicsInstruction = ignoredTopics.length > 0
    ? ` topics ${ignoredTopics.map(t => JSON.stringify(t)).join(", ")} were accepted but not applied — do not rely on them being queried; only topics[0] ("${topics[0]}") is used per call. Issue one novada_ai_monitor call per topic to cover the rest.`
    : "";
  lines.push(`agent_instruction: Domain presence check complete. Results show indexed PUBLIC PAGES on AI-company domains — not live model responses. To deep-dive into any source URL, call novada_extract. To check a competitor, call novada_ai_monitor with their brand name.${ignoredTopicsInstruction}`);

  return lines.join("\n");
}
