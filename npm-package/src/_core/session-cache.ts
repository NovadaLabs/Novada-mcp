/**
 * Session-scoped in-process cache for extract results.
 * Prevents duplicate API calls when agents hit the same URL multiple times
 * within a research loop. Discards on process restart — correct scope for agents.
 *
 * TTL: 5 minutes. Key: url::renderMode::format[::fields:f1,f2][::opts:…][::caller:<hash>].
 * Format is included in the key so extract(url, format="html") and
 * extract(url, format="markdown") are cached separately — different params, different results.
 * Fields are included so extract(url) and extract(url, fields=["price"]) are also separate.
 *
 * 0.9.57 (P1-C, 2026-12-14 test program, summary-factcheck finding 2): the key used to stop at
 * url + mode + format + fields, so on the multi-tenant hosted server one caller's result (a
 * Cloudflare block page fetched on wallet A) was re-served to every other caller for 5 minutes.
 * Two more parts now:
 *  - `options`: every other input that shapes the result (country, max_chars, clean, wait_*, …) —
 *    the caller passes them all; each distinct value set gets its own entry.
 *  - `caller`: caller-identity material (API key, request-scoped credentials). It is hashed
 *    (SHA-256, first 16 hex chars) into the key and never stored raw.
 * What is worth storing (only content_ok:true live results) is the caller's decision — see
 * tools/extract.ts.
 */
import { createHash } from "node:crypto";

const TTL_MS = 5 * 60 * 1000;

interface CacheEntry {
  result: string;
  ts: number;
}

/** Everything that identifies one cacheable extract result. */
export interface CacheKeyInput {
  url: string;
  renderMode: string;
  format: string;
  fields?: string[];
  /** Every other result-shaping input. undefined/null values are omitted, so an absent option and an unset one key the same. */
  options?: Readonly<Record<string, unknown>>;
  /** Caller-identity material (API key, scoped credentials). Hashed into the key; never stored raw. */
  caller?: ReadonlyArray<string | null | undefined>;
}

const cache = new Map<string, CacheEntry>();

function cacheKey(k: CacheKeyInput): string {
  const base = `${k.url}::${k.renderMode}::${k.format}`;
  const fields = k.fields?.length ? `::fields:${[...k.fields].sort().join(",")}` : "";
  const opts = k.options
    ? Object.keys(k.options)
        .filter((name) => k.options![name] !== undefined && k.options![name] !== null)
        .sort()
        .map((name) => `${name}=${JSON.stringify(k.options![name])}`)
        .join("&")
    : "";
  const caller = k.caller
    ? createHash("sha256").update(JSON.stringify(k.caller.map((v) => v ?? null))).digest("hex").slice(0, 16)
    : "";
  return `${base}${fields}${opts ? `::opts:${opts}` : ""}${caller ? `::caller:${caller}` : ""}`;
}

export function getCached(k: CacheKeyInput): string | null {
  const key = cacheKey(k);
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > TTL_MS) {
    cache.delete(key);
    return null;
  }
  return entry.result;
}

export function setCached(k: CacheKeyInput, result: string): void {
  const key = cacheKey(k);
  cache.set(key, { result, ts: Date.now() });

  // Lazy eviction: prune expired entries when cache grows beyond 100
  if (cache.size > 100) {
    const now = Date.now();
    for (const [key, v] of cache) {
      if (now - v.ts > TTL_MS) cache.delete(key);
    }
  }
}

/**
 * Clear the entire session cache. Primarily for tests: vitest runs many cases
 * in one process, and a success cached under url+mode+format would short-circuit
 * a later test that reuses the same URL (the axios mock is never consulted).
 * Call in a beforeEach so each test starts from a cold cache.
 */
export function clearCache(): void {
  cache.clear();
}

/** Test seam (0.9.57): the stored keys, to prove no raw caller secret is ever part of one. */
export function __cacheKeysForTest(): string[] {
  return [...cache.keys()];
}
