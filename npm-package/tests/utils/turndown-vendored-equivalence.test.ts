/**
 * Round 8 (B1 + the turndown rows of the timing table — DoS class): the vendored turndown
 * (src/vendor/turndown.ts: upstream 7.2.5 + linear rewrites of three O(n²) regexes) and the
 * vendored GFM plugin (src/vendor/turndown-plugin-gfm.ts: upstream 1.0.2 with an O(1) first-cell
 * test) must produce exactly what the INSTALLED turndown 7.2.4 + turndown-plugin-gfm 1.0.2
 * produced before — the converter this package shipped.
 *
 *   - whole converter, html.ts's options + the GFM plugin (installed vs vendored), on the fixture
 *     corpus + the existing suite's HTML literals + 3,000 seeded random fragments + 1,000 seeded
 *     table fragments: 0 differences;
 *   - each rewritten piece against its old regex: edgeWhitespace (all six groups) and the
 *     inline-code extraSpace test exhaustively over every string of length <= 5 on a 9-character
 *     whitespace/backtick alphabet, plus 5,000 seeded longer strings; the postProcess trim over
 *     every one of the 65,536 UTF-16 code units.
 */
import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import type TurndownServiceType from "turndown";
import VendoredTurndown, { __r8 } from "../../src/vendor/turndown.js";
import { gfm as vendoredGfm } from "../../src/vendor/turndown-plugin-gfm.js";
import { differentialCorpus, fuzzFragments } from "./support/html-corpus.js";

const require = createRequire(import.meta.url);
const UpstreamTurndown = require("turndown") as typeof TurndownServiceType;
const { gfm } = require("turndown-plugin-gfm") as { gfm: TurndownServiceType.Plugin };
const OPTIONS = { headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" } as const;

function converter(T: unknown, plugin: unknown): TurndownServiceType {
  const t = new (T as typeof TurndownServiceType)(OPTIONS);
  t.use(plugin as TurndownServiceType.Plugin);
  return t;
}

/** Table-shaped fragments: rows of th/td with whitespace, align, nested markup, thead/tbody/tfoot. */
const TABLE_TOKENS = [
  "<table>", "</table>", "<thead>", "</thead>", "<tbody>", "</tbody>", "<tfoot>", "<tr>", "</tr>",
  "<th>", "</th>", "<td>", "</td>", '<th align="left">', '<th align="RIGHT">', '<td align="center">',
  "<caption>c</caption>", " ", "\n", "h", "d", "<b>x</b>", "<!-- c -->", "<p>p</p>", "|", "<br>",
];

const EDGE_OLD = /^(([ \t\r\n]*)(\s*))(?:(?=\S)[\s\S]*\S)?((\s*?)([ \t\r\n]*))$/;
const CODE_OLD = /^`|^ .*?[^ ].* $|`$/;
const ALPHABET = [" ", "\t", "\n", "\r", "\u00a0", "\u2028", "\u3000", "a", "`"];

function* allStrings(maxLen: number): Generator<string> {
  let level = [""];
  yield "";
  for (let len = 1; len <= maxLen; len++) {
    const next: string[] = [];
    for (const p of level) for (const c of ALPHABET) { next.push(p + c); yield p + c; }
    level = next;
  }
}

function edgeOld(s: string) {
  const m = s.match(EDGE_OLD)!;
  return { leading: m[1], leadingAscii: m[2], leadingNonAscii: m[3], trailing: m[4], trailingNonAscii: m[5], trailingAscii: m[6] };
}

describe("round 8: vendored turndown == installed turndown 7.2.4", () => {
  it("the installed upstreams are the turndown 7.2.4 + gfm 1.0.2 this package shipped (the reference of this test)", () => {
    expect((require("turndown/package.json") as { version: string }).version).toBe("7.2.4");
    expect((require("turndown-plugin-gfm/package.json") as { version: string }).version).toBe("1.0.2");
  });

  const cases = [...differentialCorpus(0x7d8), ...fuzzFragments(0x7ab1e, 1000, 60, TABLE_TOKENS)];
  it(`whole converter (html.ts options + GFM) on corpus + 3,000 seeded fragments + 1,000 table fragments (${cases.length} cases): 0 differences`, () => {
    expect(cases.length).toBeGreaterThanOrEqual(4000 + 50);
    const upstream = converter(UpstreamTurndown, gfm);
    const vendored = converter(VendoredTurndown, vendoredGfm);
    const diffs: string[] = [];
    for (const html of cases) {
      let a: string, b: string;
      try { a = upstream.turndown(html); } catch (e) { a = `THROW ${(e as Error).message}`; }
      try { b = vendored.turndown(html); } catch (e) { b = `THROW ${(e as Error).message}`; }
      if (a !== b) diffs.push(JSON.stringify(html).slice(0, 160));
    }
    expect(diffs.slice(0, 5)).toEqual([]);
    expect(diffs.length).toBe(0);
  });

  it("edgeWhitespace: all six groups equal the old regex — exhaustive to length 5 + 5,000 seeded strings", () => {
    let n = 0;
    const check = (s: string) => { n++; expect(__r8.edgeWhitespace(s), JSON.stringify(s)).toEqual(edgeOld(s)); };
    for (const s of allStrings(5)) check(s);
    for (const s of fuzzFragments(0xed9e, 5000, 60, [...ALPHABET, "  ", "   ", "xy", "\ufeff", "\v", "\f"])) check(s);
    expect(n).toBeGreaterThan(70_000);
  });

  it("inline-code extraSpace: same boolean as the old regex — exhaustive to length 5 + 5,000 seeded strings", () => {
    let n = 0;
    const check = (s: string) => { n++; expect(__r8.codeNeedsExtraSpace(s), JSON.stringify(s)).toBe(CODE_OLD.test(s)); };
    for (const s of allStrings(5)) check(s);
    for (const s of fuzzFragments(0xc0de, 5000, 60, [...ALPHABET, "\u2029", "  ", "``", "b"])) check(s);
    expect(n).toBeGreaterThan(70_000);
  });

  it("postProcess trim: trimEnd() == .replace(/[\\t\\r\\n\\s]+$/, '') for every UTF-16 code unit", () => {
    const bad: number[] = [];
    for (let c = 0; c <= 0xffff; c++) {
      const ch = String.fromCharCode(c);
      for (const s of [`a${ch}${ch}`, `${ch}a${ch}`, `a${ch} `, `a ${ch}`, `a${ch}\u00a0`, `a\u00a0${ch}`]) {
        if (s.replace(/[\t\r\n\s]+$/, "") !== s.trimEnd()) bad.push(c);
      }
    }
    expect(bad).toEqual([]);
  });
});
