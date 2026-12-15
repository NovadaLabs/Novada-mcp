/**
 * 0.9.57 (verify r1 F1, the DoS class): scoreExtraction counted links with the regex
 * `/\[[^\]]+\]\([^)]+\)/g`, which restarts at every "[" and rescans to the next "]" (or to the end):
 * O(n^2) on a run of "[" with no "]", or of "[a](" with no ")" (64 KB of "[" ~ 15 s, same in 0.9.56).
 * The count is now the linear countMarkdownLinks (html.ts). Differential test, the round-8 pattern:
 * the OLD regex (copied verbatim below) vs the new counter on
 *   1. EVERY string over the alphabet [ ] ( ) a of length 0..8 (488,281 strings),
 *   2. 3,000 seeded bracket-heavy random strings,
 *   3. the shared differential corpus (fixtures + test-source literals + 3,000 seeded HTML fragments),
 * and the WHOLE scoreExtraction (old body verbatim, as of cfbfbcb = 0.9.56) vs the new one on 2 + 3.
 * Zero differences allowed.
 */
import { describe, it, expect } from "vitest";
import { __linearScans, scoreExtraction, stripBoilerplate, hasSubstantiveContent } from "../../src/utils/html.js";
import type { ExtractionQuality } from "../../src/utils/html.js";
import { differentialCorpus, fuzzFragments } from "./support/html-corpus.js";

const { countMarkdownLinks } = __linearScans;

/** The old link count, verbatim from scoreExtraction as of cfbfbcb (html.ts:674-675). */
function countOld(cleaned: string): number {
  const linkMatches = cleaned.match(/\[[^\]]+\]\([^)]+\)/g);
  const linkCount = linkMatches ? linkMatches.length : 0;
  return linkCount;
}

/* ── the old scoreExtraction and its private helper, verbatim as of cfbfbcb (only renamed) ── */
/** Count whitespace-delimited words in a string. */
function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

function scoreExtractionOld(
  html: string,
  markdown: string,
  usedMode: string,
  hasStructuredData: boolean
): ExtractionQuality {
  // Run signals on cleaned markdown so docs-site chrome doesn't skew length/links.
  const cleaned = stripBoilerplate(markdown);
  const content_present = hasSubstantiveContent(cleaned);

  let score = 0;
  const signals: string[] = [];
  const quality_reasons: string[] = [];

  // Structured data bonus (reduced to +10 — pages without JSON-LD shouldn't be penalized heavily)
  if (hasStructuredData) {
    score += 10;
    signals.push("structured_data:+10");
  }

  // Content length (measured on cleaned markdown)
  const contentLen = cleaned.length;
  if (contentLen < 200) {
    score -= 20;
    signals.push("content_tiny:-20");
  } else if (contentLen >= 5000) {
    score += 20;
    signals.push("content_long:+20");
  } else if (contentLen >= 1000) {
    score += 10;
    signals.push("content_medium:+10");
  }

  // List items: reward pages with many structured list entries (listings, feeds, search results)
  const listItemCount = (cleaned.match(/^- /gm) ?? []).length;
  if (listItemCount >= 10) {
    score += 10;
    signals.push("has_list_items:+10");
  }

  // Content lines: reward well-structured content with many lines
  const lineCount = cleaned.split("\n").filter(l => l.trim().length > 0).length;
  if (lineCount >= 20) {
    score += 5;
    signals.push("content_lines:+5");
  }

  // Link density: count [text](url) patterns in markdown
  const linkMatches = cleaned.match(/\[[^\]]+\]\([^)]+\)/g);
  const linkCount = linkMatches ? linkMatches.length : 0;
  // Rough word count for density: split on whitespace
  const wordCount = countWords(cleaned);
  if (wordCount > 0) {
    const density = linkCount / wordCount;
    // Upper bound raised from 0.4 to 0.6 — listing pages (Reddit, HN) have link-heavy content
    if (density >= 0.05 && density <= 0.6) {
      score += 10;
      signals.push("link_density_ok:+10");
    }
  }

  // Has H2 or H3 headings
  const hasHeadings = /^## |^### /m.test(cleaned);
  if (hasHeadings) {
    score += 10;
    signals.push("has_headings:+10");
  }

  // Has at least one code block
  const hasCodeBlock = /```/.test(cleaned);
  if (hasCodeBlock) {
    score += 5;
    signals.push("has_code_block:+5");
  }

  // Substantive prose: real content with structure (NOV-565). Rescues docs/article pages
  // whose markup is link-heavy or otherwise scores low on the additive signals.
  if (content_present && hasHeadings) {
    score += 15;
    signals.push("substantive_prose:+15");
  }

  // Mode bonus/penalty
  if (usedMode === "static") {
    score += 10;
    signals.push("mode_static:+10");
  } else if (usedMode === "render") {
    score += 5;
    signals.push("mode_render:+5");
  } else if (usedMode === "render-failed") {
    score -= 15;
    signals.push("mode_render_failed:-15");
  }
  // browser: 0 points, no signal

  // Truncation penalty (measured on cleaned markdown)
  if (contentLen >= 25000) {
    score -= 5;
    signals.push("truncated:-5");
  }

  // Quality floor: substantial content (>20k chars) should never score below 50
  if (contentLen > 20000 && score < 50) {
    score = 50;
    signals.push("content_floor:=50");
  }

  // Clamp to [0, 100]
  score = Math.max(0, Math.min(100, score));

  // Capture the raw additive markup score BEFORE the presence floor so callers can
  // distinguish "actual markup cleanliness" from the floored display score.
  const cleanliness_score = score;

  // Presence floor (NOV-565): a page with real content must not read as "poor".
  // Lift cleanliness to 40 (the "moderate" boundary) so content_ok consumers and
  // the qualityLabel never label a full-text docs page below "moderate".
  if (content_present && score < 40) {
    score = 40;
    signals.push("presence_floor:=40");
  }

  // Agent-facing reasons (concise, parseable).
  quality_reasons.push(
    content_present
      ? `content_present:true (cleaned ${contentLen} chars, ${wordCount} words)`
      : `content_present:false (cleaned ${contentLen} chars, ${wordCount} words — below 200char/50word threshold)`
  );
  if (hasStructuredData) quality_reasons.push("has_structured_data");
  if (hasHeadings) quality_reasons.push("has_headings");
  if (hasCodeBlock) quality_reasons.push("has_code_block");
  if (linkCount > 0 && wordCount > 0 && linkCount / wordCount > 0.6) {
    quality_reasons.push("link_heavy (density>0.6)");
  }

  return {
    score,
    content_present,
    cleanliness_score,
    quality_reasons,
    signals,
  };
}

const ALPHABET = ["[", "]", "(", ")", "a"] as const;
const MAX_LEN = 8;
/** Every string over ALPHABET of length 0..MAX_LEN, shortest first (odometer order). */
function* allStrings(): Generator<string> {
  for (let len = 0; len <= MAX_LEN; len++) {
    const idx = new Array<number>(len).fill(0);
    for (;;) {
      let s = "";
      for (let i = 0; i < len; i++) s += ALPHABET[idx[i]];
      yield s;
      let p = len - 1;
      while (p >= 0 && idx[p] === ALPHABET.length - 1) idx[p--] = 0;
      if (p < 0) break;
      idx[p]++;
    }
  }
}
const EXHAUSTIVE_COUNT = (ALPHABET.length ** (MAX_LEN + 1) - 1) / (ALPHABET.length - 1); // 488,281

// Bracket-heavy tokens: lone brackets (weighted), the near-misses of each half of the regex, words
// (so link density crosses the 0.05 / 0.6 thresholds), line terminators, astral chars, and the
// zero-width anchor links and chrome phrases stripBoilerplate removes BEFORE the count.
const BRACKET_TOKENS = [
  "[", "]", "(", ")", "[", "]", "(", ")", "a", "word ", "two words ", " ", "\n", "\t", "\r\n",
  "[a]", "(x)", "[a](x)", "[a](https://x.example.com/p)", "[]", "()", "[](", "](", "[a](", "[[", "]]", "((", "))",
  "\\[", "\\]", "!", "![img](i.png)", "[\u200b](#a)", "[ ](x)", "[a]\n(x)", "[a](\n)", "😀", "\u2028", "\u00a0",
  "Copy page", "## ", "- ", "```",
];
const RANDOM = fuzzFragments(0x11c0de, 3000, 80, BRACKET_TOKENS);
const CORPUS = differentialCorpus(0x11c0df);
const MODES = ["static", "render", "render-failed", "browser"] as const;

describe("0.9.57: countMarkdownLinks == the old link regex (exhaustive + random + corpus)", () => {
  it(`exhaustive: every string over [ ] ( ) a of length 0..${MAX_LEN} (${EXHAUSTIVE_COUNT} strings), 0 differences`, () => {
    let n = 0;
    const diffs: string[] = [];
    for (const s of allStrings()) {
      n++;
      if (countOld(s) !== countMarkdownLinks(s)) diffs.push(s);
    }
    expect(n).toBe(EXHAUSTIVE_COUNT);
    expect(diffs.slice(0, 5)).toEqual([]);
    expect(diffs.length).toBe(0);
  });

  it(`random: ${RANDOM.length} seeded bracket-heavy strings, 0 differences (and the set is not vacuous)`, () => {
    expect(RANDOM.length).toBe(3000);
    const diffs: string[] = [];
    let withLinks = 0;
    for (const s of RANDOM) {
      const a = countOld(s);
      if (a > 0) withLinks++;
      if (a !== countMarkdownLinks(s)) diffs.push(JSON.stringify(s).slice(0, 160));
    }
    expect(diffs.slice(0, 5)).toEqual([]);
    expect(diffs.length).toBe(0);
    expect(withLinks).toBeGreaterThan(1000);
  });

  it("corpus: the shared differential corpus (>= 3,050 cases), 0 differences", () => {
    expect(CORPUS.length).toBeGreaterThanOrEqual(3000 + 50);
    const diffs: string[] = [];
    for (const s of CORPUS) if (countOld(s) !== countMarkdownLinks(s)) diffs.push(JSON.stringify(s).slice(0, 160));
    expect(diffs.slice(0, 5)).toEqual([]);
    expect(diffs.length).toBe(0);
  });

  it("whole scoreExtraction, old vs new, on random + corpus (every mode, with and without structured data): 0 differences", () => {
    const diffs: string[] = [];
    let densityOk = 0;
    let linkedNotOk = 0;
    const cases = [...RANDOM, ...CORPUS];
    cases.forEach((s, i) => {
      const combos: Array<[string, boolean]> = [["static", false], [MODES[i % MODES.length], i % 2 === 1]];
      for (const [mode, structured] of combos) {
        const a: ExtractionQuality = scoreExtractionOld(s, s, mode, structured);
        const b = scoreExtraction(s, s, mode, structured);
        if (JSON.stringify(a) !== JSON.stringify(b)) diffs.push(`${mode}/${structured}: ${JSON.stringify(s).slice(0, 140)}`);
        if (mode === "static" && !structured) {
          if (a.signals.includes("link_density_ok:+10")) densityOk++;
          else if (countOld(stripBoilerplate(s)) > 0) linkedNotOk++;
        }
      }
    });
    expect(diffs.slice(0, 5)).toEqual([]);
    expect(diffs.length).toBe(0);
    // Not vacuous: the link count decides the density signal both ways on this corpus.
    expect(densityOk).toBeGreaterThan(100);
    expect(linkedNotOk).toBeGreaterThan(100);
  });
});

describe("0.9.57: countMarkdownLinks edge cases and error paths", () => {
  const CASES: Array<[string, number]> = [
    ["", 0],
    ["[", 0],
    ["]", 0],
    ["[]()", 0],          // empty text
    ["[a]()", 0],         // empty url
    ["[](x)", 0],
    ["[a](x)", 1],
    ["[a] (x)", 0],       // "]" not followed by "(": no link, scan moves past the "]"
    ["[a]b(c)", 0],
    ["[a](b", 0],         // "(" with no ")": no link, and nothing after can complete one
    ["[a](b [c](d", 0],
    ["[a](b [c](d)", 1],  // the url half runs to the first ")": one link, not two
    ["[a[](x)", 1],       // "[" inside the text is allowed by [^\]]+ (the 0.9.56 plain_reader trick would say 0)
    ["[[a](x)", 1],
    ["[a]](x)", 0],
    ["[a](x))", 1],
    ["[a](x)[b](y)", 2],
    ["[a](x)](y)", 1],
    ["[a]\n(x)", 0],
    ["[a](\n)", 1],       // newlines are allowed inside both halves
    ["[\n](x)", 1],
    ["[😀](😀)", 1],
    ["[a]([b](c)", 1],
    ["[]]()[a](b)", 1],
  ];
  for (const [s, want] of CASES) {
    it(`${JSON.stringify(s)} -> ${want} (same as the old regex)`, () => {
      expect(countOld(s)).toBe(want);
      expect(countMarkdownLinks(s)).toBe(want);
    });
  }

  // The hostile shapes, 1 MB each. The old regex needs hours here (~15 s at 64 KB of "["); the scan
  // is a few ms. The bound is generous so a loaded machine cannot flake it.
  const HOSTILE: Array<[string, string]> = [
    ["[ run", "[".repeat(1 << 20)],
    ["[a]( run (no \")\")", "[a](".repeat(1 << 18)],
    ["[a] run (no \"(\")", "[a]".repeat(349_525)],
  ];
  for (const [name, s] of HOSTILE) {
    it(`1 MB ${name}: 0 links, linear time`, () => {
      const t = performance.now();
      expect(countMarkdownLinks(s)).toBe(0);
      expect(performance.now() - t).toBeLessThan(2000);
    });
  }
});
