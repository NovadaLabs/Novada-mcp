/**
 * monitoring/docs-drift/rules.mjs
 *
 * THE rule table for the docs-drift check — one row per rule (class, not
 * instance). Adding a rule is a new row in RULES; every row has a positive and
 * a mirror test in rules.test.mjs.
 *
 * What "correct" means comes from the server and repo data, not from this file:
 *   - auth: hosted-server/vercel/api/mcp.ts extractToken() reads ONLY
 *     `Authorization: Bearer <key>` (scheme matched case-insensitively) or an
 *     OAuth token in that same header; since 2026-10-13 any credential in the
 *     URL (?apikey= ?api_key= ?token= ?pathKey= or /<key>/mcp) is ignored and
 *     the call gets 401 "URL query parameters and path segments are never read
 *     as credentials".
 *   - endpoints and tool counts: ctx.truth, built by surface-counts.mjs from
 *     config/surfaces.json, the npm registry and _surface.ts on every run.
 *
 * Every finding is {line, col, message, excerpt}; excerpts go through
 * maskSecrets() so a real key pasted into the docs never reaches a report.
 */

// ── shared helpers ────────────────────────────────────────────────────────────

/** Query parameter names that put a credential in the URL (server list + common aliases). */
export const CREDENTIAL_PARAMS = Object.freeze(["apikey", "api_key", "token", "access_token", "pathkey", "key"]);

/** Hosts whose `/mcp` URLs are NOT the Novada endpoint (never flagged by R1/R2). */
export const NON_ENDPOINT_HOSTS = Object.freeze([
  "developer.novada.com", // GitBook's own docs MCP server, linked at the top of every page
  "localhost",
  "127.0.0.1",
]);

/** Values that are obviously documentation placeholders, kept readable in excerpts. */
const PLACEHOLDER_RE = /^(?:<[^>]*>|\{[^}]*\}|\$\{?[A-Za-z_][\w:]*\}?|\.{3}|…|your[_-]?\w*|[A-Z][A-Z0-9_]*)$/;

/** Mask anything that could be a real key: long letter+digit runs, and non-placeholder credential values. */
export function maskSecrets(text) {
  let out = String(text);
  out = out.replace(new RegExp(`([?&](?:${CREDENTIAL_PARAMS.join("|")})=)([^&\\s"'\`<>)\\]]+)`, "gi"), (whole, prefix, value) =>
    PLACEHOLDER_RE.test(value) ? whole : `${prefix}<masked>`
  );
  out = out.replace(/(\bBearer\s+)([^\s"'`<>]+)/gi, (whole, prefix, value) => (PLACEHOLDER_RE.test(value) ? whole : `${prefix}<masked>`));
  out = out.replace(/[A-Za-z0-9_-]{20,}/g, (run) => (/\d/.test(run) && /[A-Za-z]/.test(run) ? "<masked>" : run));
  return out;
}

export function excerptOf(text, col = 0, width = 160) {
  const t = String(text).trim();
  const offset = String(text).length - String(text).trimStart().length;
  const c = Math.max(0, col - offset);
  const start = t.length <= width ? 0 : Math.max(0, Math.min(c - 40, t.length - width));
  const slice = t.slice(start, start + width);
  return maskSecrets(`${start > 0 ? "…" : ""}${slice}${start + width < t.length ? "…" : ""}`);
}

const URL_RE = /(?:\b(https?):\/\/)?((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,})(\/[A-Za-z0-9\-._~/%{}$@!*+=:;,&?#<>]*)?/gi;
const TRAILING_PUNCT_RE = /[.,;:!?]+$/;

/** Every URL-ish token on a line: {start, end, scheme, host, path, query: string[]}. */
export function findUrls(text) {
  const out = [];
  for (const m of String(text).matchAll(URL_RE)) {
    const scheme = m[1] ? m[1].toLowerCase() : "";
    const host = m[2].toLowerCase();
    let rest = (m[3] || "").replace(TRAILING_PUNCT_RE, "");
    const end = m.index + m[0].length - ((m[3] || "").length - rest.length);
    const qIdx = rest.search(/[?#]/);
    const urlPath = qIdx === -1 ? rest : rest.slice(0, qIdx);
    const queryStr = qIdx === -1 ? "" : rest.slice(qIdx + 1).split("#")[0];
    const query = queryStr ? queryStr.split("&").map((kv) => kv.split("=")[0]).filter(Boolean) : [];
    out.push({ start: m.index, end, scheme, host, path: urlPath, query, raw: String(text).slice(m.index, end) });
  }
  return out;
}

function isEndpointHost(host, truth) {
  return host === new URL(truth.endpointOrigin).hostname;
}

/** A URL that is used as (or looks like) a Novada MCP server URL. */
function isNovadaMcpUrl(u, truth) {
  if (NON_ENDPOINT_HOSTS.includes(u.host)) return false;
  if (isEndpointHost(u.host, truth)) return true;
  return u.host.includes("novada") && /\/(?:mcp|sse)\/?$/.test(u.path);
}

/** `/<segment>/mcp` on the endpoint host that is not a served surface path = credential in path. */
function pathCredentialSegment(u, truth) {
  if (!isEndpointHost(u.host, truth)) return null;
  const m = u.path.match(/^\/([^/]+)\/mcp\/?$/);
  if (!m) return null;
  return truth.endpointPaths.includes(u.path.replace(/\/$/, "")) ? null : m[1];
}

// ── R4 support: tool-count claims ─────────────────────────────────────────────

/** Claim patterns — one row per phrasing. `surface` fixes the surface when the phrase names it. */
export const CLAIM_PATTERNS = Object.freeze([
  { id: "en-n-tools", re: /(?:\b(?<qual>roughly|around|about|approximately|nearly|over|more than)\s+)?(?:\ball\s+)?\**(?<n>\d{1,3})\**(?<plus>\+)?\s+(?:(?:hosted|local|MCP|Novada)\s+)?tools?\b/gi },
  { id: "en-n-on-surface", re: /\b(?<n>\d{1,3})\s+(?:tools\s+)?(?:by default\s+)?on the (?<surf>local|hosted)\b/gi },
  { id: "en-approx-of-them", re: /\b(?<qual>roughly|around|about|approximately)\s+(?<n>\d{1,3})\s+of them\b/gi },
  { id: "tilde-n", re: /(?<qual>\\?~)\s*(?<n>\d{1,3})\b/g, needsToolWord: true },
  { id: "zh-surface-n", re: /(?<surfzh>本地版|托管版)(?:默认)?(?:提供)?\s*\**\s*(?<n>\d{1,3})\s*\**\s*个/g },
  { id: "zh-n-tools", re: /(?<qual>约有|大约|约|近|超过)?\s*\**(?<n>\d{1,3})\**\s*个\s*(?:MCP\s*)?工具/g },
]);

/** Phrases that make a number something other than a Novada tool count (e.g. a client's cap). */
const NOT_A_CLAIM_RE = /\b(?:cap|caps|capped|limit|limits|maximum|max)\b|上限|最多/i;

/** Surface keywords, most specific first. Tested on the text near the number, then the clause, then the line. */
export const SURFACE_KEYWORDS = Object.freeze([
  { surface: "hostedHidden", re: /not available on the hosted|need(?:s)? the local server|local[- ]only|不可用|需要使用本地服务器|其余/i, clauseFirst: true },
  { surface: "claude", re: /\/claude\/mcp|claude (?:directory|connector)|web reader/i },
  { surface: "openai", re: /chatgpt|developer mode/i },
  { surface: "local", re: /\blocal\b|本地|\bnpx\b|\bstdio\b/i },
  { surface: "hosted", re: /\bhosted\b|托管|mcp\.novada\.com|\bremote\b|远程/i },
]);

/** Page-level default surface when the text names none ("any" = must equal one of the live counts). */
export const PAGE_SURFACE_DEFAULTS = Object.freeze([
  { re: /local-quickstart|local-advanced|ben-di-kuai-su-ru-men|ben-di-gao-ji/, surface: "local" },
  { re: /\/integrations\/|ke-hu-duan-ji-cheng\/|hosted-|tuo-guan-/, surface: "hosted" },
]);

const QUAL_APPROX = new Set(["roughly", "around", "about", "approximately", "nearly", "~", "\\~", "约", "约有", "大约", "近"]);
const QUAL_AT_LEAST = new Set(["over", "more than", "超过"]);

// Parentheses do NOT split a clause: "以下 8 个工具在托管服务器（`mcp.novada.com`）上不可用"
// is one clause whose meaning ("not available") sits after the parenthesis.
const CLAUSE_SPLIT_RE = /[,;，；：。！？|]|[.:]\s|\s—\s|\s-\s/g;

function clauseBounds(text, idx) {
  let start = 0;
  let end = text.length;
  for (const m of text.matchAll(CLAUSE_SPLIT_RE)) {
    if (m.index < idx) start = m.index + m[0].length;
    else {
      end = m.index;
      break;
    }
  }
  return [start, end];
}

function surfaceFromKeywords(text, { skipClauseFirst = false } = {}) {
  for (const k of SURFACE_KEYWORDS) {
    if (skipClauseFirst && k.clauseFirst) continue;
    if (k.re.test(text)) return k.surface;
  }
  return null;
}

/** All tool-count claims on one line: [{n, col, approx, atLeast, surface|null, clause}]. */
export function findCountClaims(text) {
  const claims = new Map();
  for (const p of CLAIM_PATTERNS) {
    if (p.needsToolWord && !/tool|工具/i.test(text)) continue;
    for (const m of text.matchAll(p.re)) {
      const g = m.groups;
      const nIdx = m.index + m[0].indexOf(g.n, g.qual ? m[0].indexOf(g.qual) + g.qual.length : 0);
      if (claims.has(nIdx)) continue;
      const [cs, ce] = clauseBounds(text, nIdx);
      const clause = text.slice(cs, ce);
      if (NOT_A_CLAIM_RE.test(clause)) continue;
      const qual = (g.qual || "").toLowerCase();
      let surface = g.surf ? g.surf.toLowerCase() : g.surfzh ? (g.surfzh === "本地版" ? "local" : "hosted") : null;
      if (!surface) {
        const hidden = SURFACE_KEYWORDS.find((k) => k.clauseFirst && k.re.test(clause));
        if (hidden) surface = hidden.surface;
      }
      if (!surface) {
        // nearest words first: from the number to the next number in the clause, then back to the clause start
        const after = text.slice(nIdx, ce);
        const nextNum = after.slice(String(g.n).length).search(/\d/);
        const forward = nextNum === -1 ? after : after.slice(0, String(g.n).length + nextNum);
        surface = surfaceFromKeywords(forward, { skipClauseFirst: true }) ?? surfaceFromKeywords(text.slice(cs, nIdx), { skipClauseFirst: true });
      }
      if (!surface) surface = surfaceFromKeywords(text, { skipClauseFirst: true });
      claims.set(nIdx, {
        n: Number(g.n),
        col: nIdx,
        approx: QUAL_APPROX.has(qual),
        atLeast: QUAL_AT_LEAST.has(qual) || Boolean(g.plus),
        surface,
        pattern: p.id,
      });
    }
  }
  return [...claims.values()].sort((a, b) => a.col - b.col);
}

export function approxTolerance(expected) {
  return Math.max(1, Math.ceil(expected * 0.1));
}

/** Does claim `c` hold against the live `count`? */
export function claimHolds(c, count) {
  if (c.atLeast) return count >= c.n;
  if (c.approx) return Math.abs(count - c.n) <= approxTolerance(count);
  return count === c.n;
}

function pageDefaultSurface(pagePath) {
  return PAGE_SURFACE_DEFAULTS.find((d) => d.re.test(pagePath))?.surface ?? "any";
}

// ── auth-header helpers (R3) ──────────────────────────────────────────────────

const AUTH_JSON_RE = /["'](authorization)["']\s*:\s*[fFrRbB]?["']([^"'\n]*)["']/gi;
const AUTH_STRING_RE = /(["'`])\s*authorization\s*:\s*([^"'`\n]*)\1/gi;
const AUTH_ARG_RE = /(?:--header|-H)\s+authorization\s*:\s*(\S+(?:\s+\S+)?)/gi;
const OTHER_CRED_HEADER_RE = /(?<![\w-])["']?(x-api-key|api-key|apikey|x-novada-key|x-novada-api-key)["']?\s*:/gi;
/**
 * Client config shapes where a field named `authorization` holds the RAW token and
 * the client itself sends it as "Authorization: Bearer <token>". One row per client.
 * Only the lowercase JSON field is exempt — a capitalised "Authorization" header
 * entry in the same block is still checked.
 */
export const RAW_TOKEN_FIELDS = Object.freeze([
  { client: "OpenAI Responses API remote MCP tool (server_url + authorization)", scopeRe: /["']server_url["']\s*:/ },
]);

const VAR_REF_RE = /^\$\{?(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}?$|^%([A-Za-z_][A-Za-z0-9_]*)%$/;

function resolveVar(value, scopeText) {
  const m = value.trim().match(VAR_REF_RE);
  if (!m) return value;
  const name = m[1] || m[2];
  const def = scopeText.match(new RegExp(`["']?${name}["']?\\s*[:=]\\s*["']([^"'\\n]*)["']`));
  return def ? def[1] : null;
}

// ── THE RULE TABLE ────────────────────────────────────────────────────────────

/**
 * ctx = { page: {path, url, role}, lines: extractPage().lines, blocks, truth }
 * Each `check` returns [{line, col, message, excerpt}].
 */
export const RULES = Object.freeze([
  {
    id: "R1",
    title: "credential in the URL (query parameter or path segment) — the server never reads it",
    check(ctx) {
      const out = [];
      for (const l of ctx.lines) {
        const urls = findUrls(l.text);
        for (const u of urls) {
          if (!isNovadaMcpUrl(u, ctx.truth)) continue;
          for (const q of u.query) {
            if (CREDENTIAL_PARAMS.includes(q.toLowerCase())) {
              out.push({ line: l.n, col: u.start, message: `credential in URL query (?${q}=) — the hosted server ignores it and answers 401; use an Authorization: Bearer header or OAuth`, excerpt: excerptOf(l.text, u.start) });
            }
          }
          const seg = pathCredentialSegment(u, ctx.truth);
          if (seg) out.push({ line: l.n, col: u.start, message: `credential-looking path segment before /mcp (/${seg}/mcp) — the server never reads it; use ${ctx.truth.endpointOrigin}/mcp with an Authorization: Bearer header`, excerpt: excerptOf(l.text, u.start) });
        }
        const paramRe = new RegExp(`[?&](${CREDENTIAL_PARAMS.join("|")})=`, "gi");
        for (const m of l.text.matchAll(paramRe)) {
          const inside = urls.find((u) => m.index >= u.start && m.index < u.end);
          if (inside) continue; // counted above when it is an MCP URL; another product's URL otherwise
          out.push({ line: l.n, col: m.index, message: `tells users to pass the key as ?${m[1]}= — the hosted server ignores URL credentials and answers 401`, excerpt: excerptOf(l.text, m.index) });
        }
      }
      return out;
    },
  },
  {
    id: "R2",
    title: "MCP endpoint is not one the hosted server serves",
    check(ctx) {
      const out = [];
      const { endpointOrigin, endpointPaths } = ctx.truth;
      const allowed = endpointPaths.map((p) => `${endpointOrigin}${p}`).join(" or ");
      for (const l of ctx.lines) {
        for (const u of findUrls(l.text)) {
          if (!isNovadaMcpUrl(u, ctx.truth)) continue;
          if (!isEndpointHost(u.host, ctx.truth)) {
            out.push({ line: l.n, col: u.start, message: `Novada MCP URL on host ${u.host} — the endpoint is ${allowed}`, excerpt: excerptOf(l.text, u.start) });
            continue;
          }
          if (!u.scheme && !u.path) continue; // bare host name in prose ("connect to mcp.novada.com")
          if (u.scheme === "http") {
            out.push({ line: l.n, col: u.start, message: `uses http:// — the endpoint is ${allowed}`, excerpt: excerptOf(l.text, u.start) });
            continue;
          }
          if (endpointPaths.includes(u.path)) continue;
          if (u.path.startsWith("/.well-known/")) continue; // OAuth discovery documents are legitimate links
          if (pathCredentialSegment(u, ctx.truth)) continue; // R1 reports /<key>/mcp
          out.push({ line: l.n, col: u.start, message: `endpoint path "${u.path || "/"}" is not served — use ${allowed}`, excerpt: excerptOf(l.text, u.start) });
        }
      }
      return out;
    },
  },
  {
    id: "R3",
    title: "auth header is not 'Authorization: Bearer <key>'",
    check(ctx) {
      const out = [];
      const blockText = new Map(ctx.blocks.map((b) => [b.id, b.text]));
      for (const l of ctx.lines) {
        const scope = l.block != null ? blockText.get(l.block) ?? l.text : l.text;
        const seen = new Set();
        for (const re of [AUTH_JSON_RE, AUTH_STRING_RE, AUTH_ARG_RE]) {
          for (const m of l.text.matchAll(re)) {
            if (seen.has(m.index)) continue;
            seen.add(m.index);
            if (re === AUTH_JSON_RE && m[1] === "authorization" && RAW_TOKEN_FIELDS.some((f) => f.scopeRe.test(scope))) continue;
            const rawValue = (re === AUTH_ARG_RE ? m[1] : m[2]).trim();
            const value = resolveVar(rawValue, scope);
            if (value === null) {
              out.push({ line: l.n, col: m.index, message: `Authorization header is set from ${rawValue}, whose value is never shown as "Bearer <key>"`, excerpt: excerptOf(l.text, m.index) });
            } else if (!/^bearer\b/i.test(value.trim())) {
              out.push({ line: l.n, col: m.index, message: `Authorization header value "${maskSecrets(value).slice(0, 40)}" lacks the Bearer scheme — the server only accepts "Authorization: Bearer <key>"`, excerpt: excerptOf(l.text, m.index) });
            }
          }
        }
        for (const m of l.text.matchAll(OTHER_CRED_HEADER_RE)) {
          out.push({ line: l.n, col: m.index, message: `credential sent in a "${m[1]}" header — the server only reads "Authorization: Bearer <key>"`, excerpt: excerptOf(l.text, m.index) });
        }
      }
      return out;
    },
  },
  {
    id: "R4",
    title: "tool-count claim differs from the live surface (computed from repo data)",
    check(ctx) {
      const out = [];
      const counts = ctx.truth.counts;
      const fallback = pageDefaultSurface(ctx.page.path);
      for (const l of ctx.lines) {
        for (const c of findCountClaims(l.text)) {
          const surface = c.surface ?? fallback;
          const kind = c.atLeast ? "at least" : c.approx ? "about" : "exactly";
          if (surface === "any") {
            const ok = Object.values(counts).some((v) => claimHolds(c, v));
            if (!ok) out.push({ line: l.n, col: c.col, message: `claims ${kind} ${c.n} tools, which matches no live surface (${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", ")})`, excerpt: excerptOf(l.text, c.col) });
            continue;
          }
          const expected = counts[surface];
          if (!claimHolds(c, expected)) {
            out.push({ line: l.n, col: c.col, message: `claims ${kind} ${c.n} tools for the ${surface} surface; live count is ${expected}`, excerpt: excerptOf(l.text, c.col) });
          }
        }
      }
      return out;
    },
  },
  {
    id: "R5",
    title: "page could not be fetched or parsed — not checked (could not run)",
    // Load-phase rule: the runner raises it from fetch/extract errors; it has no text check.
    check() {
      return [];
    },
  },
]);
