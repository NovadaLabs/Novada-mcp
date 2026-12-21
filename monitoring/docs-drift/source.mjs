/**
 * monitoring/docs-drift/source.mjs
 *
 * Load the docs pages either LIVE (through fetch-guard.mjs only) or from a
 * saved SNAPSHOT directory (tests, corrected-sample fixtures, reproducing a
 * past run). Both paths return the same shape, so the rule evaluation never
 * knows where the text came from.
 *
 * Snapshot layout:
 *   <dir>/pages.json          { capturedAt, truth?, indexes, pages: [{ path, role, required, inIndex, status, contentType, file, error? }] }
 *                             `truth` = the live surface counts/endpoints when the snapshot was taken, so a
 *                             frozen snapshot is always judged against the truth of its own day.
 *   <dir>/indexes/<lang>.txt  the llms.txt index text per DISCOVERY_INDEXES row
 *   <dir>/pages/<file>        page markdown
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { DISCOVERY_INDEXES, REQUIRED_PAGES, parseLlmsIndex, mergePages } from "./pages.mjs";

export const MAX_BODY_BYTES = 2_000_000;
export const CONCURRENCY = 4;

function fileNameFor(p) {
  return `${p.replace(/^\/+/, "").replace(/\//g, "__")}.md`;
}

async function readText(res) {
  const text = await res.text();
  if (text.length > MAX_BODY_BYTES) throw new Error(`body larger than ${MAX_BODY_BYTES} bytes`);
  return text;
}

/** Run `fn` over `items` with at most `n` in flight; results keep input order. */
async function mapLimit(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

/**
 * Discover + fetch every page live. Never throws for a single page: a failed
 * index or page is recorded with `error`, which the runner turns into R5.
 * @param {{guardedFetch: Function, indexes?: typeof DISCOVERY_INDEXES, required?: typeof REQUIRED_PAGES}} opts
 */
export async function loadLive({ guardedFetch, indexes = DISCOVERY_INDEXES, required = REQUIRED_PAGES }) {
  const indexResults = [];
  const discovered = [];
  for (const row of indexes) {
    try {
      const res = await guardedFetch(row.index);
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      const text = await readText(res);
      const paths = parseLlmsIndex(text, row.prefix);
      if (paths.length === 0) throw new Error("index lists zero pages under " + row.prefix);
      discovered.push(...paths);
      indexResults.push({ lang: row.lang, index: row.index, pages: paths.length, text });
    } catch (err) {
      indexResults.push({ lang: row.lang, index: row.index, pages: 0, error: String(err?.message || err) });
    }
  }
  const pages = mergePages(discovered, required);
  const loaded = await mapLimit(pages, CONCURRENCY, async (page) => {
    try {
      const res = await guardedFetch(page.mdUrl);
      const contentType = res.headers?.get?.("content-type") ?? "";
      if (res.status !== 200) return { ...page, status: res.status, contentType, error: `HTTP ${res.status}` };
      const body = await readText(res);
      return { ...page, status: res.status, contentType, body };
    } catch (err) {
      return { ...page, status: 0, contentType: "", error: String(err?.message || err) };
    }
  });
  return { source: "live", indexes: indexResults, pages: loaded };
}

/** Load a snapshot directory written by saveSnapshot (or hand-made fixtures). */
export function loadSnapshot(dir) {
  const meta = JSON.parse(readFileSync(path.join(dir, "pages.json"), "utf8"));
  const indexes = (meta.indexes ?? []).map((ix) => {
    const file = path.join(dir, "indexes", `${ix.lang}.txt`);
    return existsSync(file) ? { ...ix, text: readFileSync(file, "utf8") } : ix;
  });
  const pages = (meta.pages ?? []).map((p) => {
    if (p.error || !p.file) return { ...p };
    const file = path.join(dir, "pages", p.file);
    if (!existsSync(file)) return { ...p, status: 0, error: `snapshot file missing: ${p.file}` };
    return { ...p, body: readFileSync(file, "utf8") };
  });
  return { source: `snapshot:${path.basename(dir)}`, indexes, pages, truth: meta.truth ?? null };
}

/** Write a loaded result to `dir` in the snapshot layout. */
export function saveSnapshot(dir, loaded, { capturedAt = new Date().toISOString(), truth = null } = {}) {
  mkdirSync(path.join(dir, "pages"), { recursive: true });
  mkdirSync(path.join(dir, "indexes"), { recursive: true });
  const indexes = loaded.indexes.map(({ text, ...rest }) => {
    if (text != null) writeFileSync(path.join(dir, "indexes", `${rest.lang}.txt`), text);
    return rest;
  });
  const pages = loaded.pages.map(({ body, ...rest }) => {
    if (body == null) return rest;
    const file = fileNameFor(rest.path);
    writeFileSync(path.join(dir, "pages", file), body);
    return { ...rest, file };
  });
  const recordedTruth = truth ? { counts: truth.counts, endpointOrigin: truth.endpointOrigin, endpointPaths: truth.endpointPaths } : undefined;
  writeFileSync(path.join(dir, "pages.json"), JSON.stringify({ capturedAt, truth: recordedTruth, indexes, pages }, null, 2) + "\n");
}
