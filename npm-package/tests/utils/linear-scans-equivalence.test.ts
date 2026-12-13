/**
 * Round 8 (B2, B3 — DoS class): differential tests. Every opener→closer regex that was rewritten
 * as a linear scan is run, in its OLD regex form (copied verbatim below), against the new scan on
 * the same inputs: the fixture corpus + string literals of the existing suite + 3,000 seeded
 * random HTML/XML fragments (tests/utils/support/html-corpus.ts). Zero differences allowed.
 */
import { describe, it, expect } from "vitest";
import { __linearScans, structuralChallengeSignals } from "../../src/utils/http.js";
import { locValues, extractSitemapUrls } from "../../src/utils/sitemap.js";
import { differentialCorpus } from "./support/html-corpus.js";

const CASES = differentialCorpus(0x5eed8);
const { removeBlocks, tagsToSpace, firstTitleText, countOpeningTags, SCRIPT_OPEN, SCRIPT_CLOSE, STYLE_OPEN, STYLE_CLOSE, DIV_OPEN } = __linearScans;

/** structuralChallengeSignals as of e648030 (the old regexes), verbatim. */
function structuralChallengeSignalsOld(html: string): number {
  let signals = 0;
  const bodyTextLen = html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim().length;
  if (bodyTextLen < 1500) signals++;
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const titleText = titleMatch ? titleMatch[1].trim() : "";
  if (!titleText) signals++;
  const divCount = (html.match(/<div[\s\S]*?>/gi) ?? []).length;
  const pCount = (html.match(/<p[\b\s>]/gi) ?? []).length;
  if (divCount < 3 && pCount === 0) signals++;
  return signals;
}

/** extractSitemapUrls as of e648030, verbatim except for the same-site check (passed in). */
function extractSitemapUrlsOld(xml: string, out: string[], max: number, sameSite: (u: string) => boolean, keep?: (url: string) => boolean): void {
  const matches = [...xml.matchAll(/<loc>\s*(.*?)\s*<\/loc>/gs)];
  for (const m of matches) {
    if (out.length >= max) break;
    const u = m[1].trim();
    if (u.startsWith("http") && sameSite(u) && (!keep || keep(u))) out.push(u);
  }
}

type Row = [name: string, oldFn: (s: string) => unknown, newFn: (s: string) => unknown];
const ROWS: Row[] = [
  ["script blocks removed", (s) => s.replace(/<script[\s\S]*?<\/script>/gi, ""), (s) => removeBlocks(s, SCRIPT_OPEN, SCRIPT_CLOSE)],
  ["style blocks removed", (s) => s.replace(/<style[\s\S]*?<\/style>/gi, ""), (s) => removeBlocks(s, STYLE_OPEN, STYLE_CLOSE)],
  ["tags to a space", (s) => s.replace(/<[^>]+>/g, " "), (s) => tagsToSpace(s)],
  ["first <title> text", (s) => s.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1], (s) => firstTitleText(s)],
  ["<div openers counted", (s) => (s.match(/<div[\s\S]*?>/gi) ?? []).length, (s) => countOpeningTags(s, DIV_OPEN)],
  ["structuralChallengeSignals (whole function)", structuralChallengeSignalsOld, structuralChallengeSignals],
  ["sitemap <loc> values", (s) => [...s.matchAll(/<loc>\s*(.*?)\s*<\/loc>/gs)].map((m) => m[1].trim()), (s) => [...locValues(s)]],
];

describe("round 8: linear scans == the old regexes (corpus + 3,000 seeded fragments)", () => {
  it("the corpus is the size the brief requires (>= 2,000 cases, fixtures included)", () => {
    expect(CASES.length).toBeGreaterThanOrEqual(3000 + 50);
  });

  for (const [name, oldFn, newFn] of ROWS) {
    it(`${name}: 0 differences over ${CASES.length} cases`, () => {
      const diffs: string[] = [];
      for (const s of CASES) {
        const a = oldFn(s);
        const b = newFn(s);
        if (JSON.stringify(a) !== JSON.stringify(b)) diffs.push(JSON.stringify(s).slice(0, 160));
      }
      expect(diffs.slice(0, 5)).toEqual([]);
      expect(diffs.length).toBe(0);
    });
  }

  it("extractSitemapUrls: same urls, same order, same keep() calls, for every cap", () => {
    // Same-site check of the real function, observed through a host that matches everything it accepts.
    const host = "x.example.com";
    const sameSite = (u: string) => { const out: string[] = []; extractSitemapUrls(`<loc>${u}</loc>`, out, 1, host); return out.length === 1; };
    let diffs = 0;
    for (const s of CASES) {
      for (const max of [0, 1, 3, 1000]) {
        const callsOld: string[] = [];
        const callsNew: string[] = [];
        const outOld: string[] = [];
        const outNew: string[] = [];
        extractSitemapUrlsOld(s, outOld, max, sameSite, (u) => { callsOld.push(u); return !u.endsWith("/a"); });
        extractSitemapUrls(s, outNew, max, host, (u) => { callsNew.push(u); return !u.endsWith("/a"); });
        if (JSON.stringify([outOld, callsOld]) !== JSON.stringify([outNew, callsNew])) diffs++;
      }
    }
    expect(diffs).toBe(0);
  });
});
