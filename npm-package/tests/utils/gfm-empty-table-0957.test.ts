/**
 * Patch 0.9.57, P1-B (2026-12-14 test program, CL F1): an EMPTY <table> crashed HTML -> markdown.
 *
 * The vendored GFM plugin (src/vendor/turndown-plugin-gfm.ts, upstream 1.0.2) read `node.rows[0]`
 * unguarded in its table rule and in its keep rule. A table without rows - `<table></table>`,
 * whitespace only, an empty <tbody> or <thead> - gave `isHeadingRow(undefined)`, which threw
 * "Cannot read properties of undefined (reading 'parentNode')" and failed the WHOLE page: Amazon
 * product pages (an empty `productDetails_detailBullets_sections1` table) were unreadable on both
 * hosted surfaces (/claude/mcp said `internal`, /mcp said "Content parse failed").
 *
 * Every assertion runs on all three paths that convert HTML: the raw vendored turndown + GFM
 * converter (html.ts's options), extractMainContent and extractFullPageContent. All expected
 * values for NON-empty tables were captured from origin/main 23d1fc7 (0.9.56) before the fix.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type TurndownServiceType from "turndown";
import VendoredTurndown from "../../src/vendor/turndown.js";
import { gfm as vendoredGfm, tables } from "../../src/vendor/turndown-plugin-gfm.js";
import { extractMainContent, extractFullPageContent } from "../../src/utils/html.js";

const require = createRequire(import.meta.url);
const OPTIONS = { headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" } as const;

function converter(T: unknown, plugin: unknown): TurndownServiceType {
  const t = new (T as typeof TurndownServiceType)(OPTIONS);
  t.use(plugin as TurndownServiceType.Plugin);
  return t;
}
const vendored = converter(VendoredTurndown, vendoredGfm);
const upstream = converter(
  require("turndown"),
  (require("turndown-plugin-gfm") as { gfm: TurndownServiceType.Plugin }).gfm,
);

/** The three conversion paths every hosted tool goes through (html.ts is the only gfm user). */
const PATHS: ReadonlyArray<readonly [string, (html: string) => string]> = [
  ["raw turndown+gfm", (html) => vendored.turndown(html)],
  ["extractMainContent", (html) => extractMainContent(html)],
  ["extractFullPageContent", (html) => extractFullPageContent(html)],
];

// A 40-word article split around the table, so text on BOTH sides of it must survive.
const P1 = "The quick brown fox jumps over the lazy dog while the farmer watches from the porch.";
const P2 = "Later that evening the whole family gathers for dinner and talks about the harvest, the weather, the market prices and the long winter ahead.";
const page = (table: string) =>
  `<html><head><title>Harvest notes</title></head><body><article><h1>Harvest notes</h1>` +
  `<p>${P1}</p>${table}<p>${P2}</p></article></body></html>`;

/** Rowless tables: each one THREW on origin/main, on every path. */
const CRASHED_ON_MAIN: ReadonlyArray<readonly [string, string]> = [
  ["<table></table>", "no rows"],
  ["<table>   </table>", "whitespace only"],
  ["<table><tbody></tbody></table>", "an empty <tbody>"],
  ["<table><thead></thead></table>", "an empty <thead>"],
];
/** Tables whose rows hold no cell: no crash on main, but nothing to show either. */
const CELLLESS: ReadonlyArray<readonly [string, string]> = [
  ["<table><tr></tr></table>", "a row without cells"],
  ["<table><tr>  </tr><tr></tr></table>", "rows holding only whitespace"],
  // origin/main emitted this one as literal HTML: "<table><tfoot><tr></tr></tfoot></table>"
  ["<table><tfoot><tr></tr></tfoot></table>", "a cell-less row in <tfoot>"],
];
const EMPTY = [...CRASHED_ON_MAIN, ...CELLLESS];

/** Any table markup left in the markdown (with only the rules guarded, main emitted <table></table>). */
const TABLE_MARKUP = /<\/?(table|thead|tbody|tfoot|tr|td|th|caption)\b/i;

describe("0.9.57 P1-B: the crash class is real (installed upstream turndown-plugin-gfm 1.0.2)", () => {
  it("the article is 40 words", () => {
    expect(`${P1} ${P2}`.split(/\s+/).length).toBe(40);
  });

  it.each(CRASHED_ON_MAIN)("upstream throws on %s (%s), so the tests below are not vacuous", (table) => {
    expect(() => upstream.turndown(page(table))).toThrow(/reading 'parentNode'/);
  });
});

describe.each(PATHS)("0.9.57 P1-B: empty <table> via %s", (_name, convert) => {
  it.each(EMPTY)("%s (%s): no throw, the 40-word article is kept, the table is dropped", (table) => {
    let out = "";
    expect(() => { out = convert(page(table)); }).not.toThrow();
    expect(out).toContain(P1);
    expect(out).toContain(P2);
    expect(out).not.toMatch(TABLE_MARKUP);
    // "dropped" = byte-identical to the same page with no table at all
    expect(out).toBe(convert(page("")));
  });

  it("an empty table renders as a blank block: inline text on both sides is not glued together", () => {
    // turndown strips the whitespace next to a block, so an empty table that rendered as "" would
    // turn "Size: M <table></table> Colour: Red" into "Size: MColour: Red". It renders like an
    // empty <div> in the same spot instead (turndown's blank-block rule).
    const html = (mid: string) => page(`<div>Size: M ${mid} Colour: Red</div>`);
    let out = "";
    expect(() => { out = convert(html("<table></table>")); }).not.toThrow();
    expect(out).toContain("Size: M\n\nColour: Red");
    expect(out).toBe(convert(html("<div></div>")));
  });

  it("an empty table nested in a cell of a real table: no throw, renders like an empty <div> there", () => {
    const nested = (inner: string) => page(`<table><tr><th>Item</th></tr><tr><td>Bolt${inner}</td></tr></table>`);
    let out = "";
    expect(() => { out = convert(nested("<table></table>")); }).not.toThrow();
    expect(out).toContain("| Item |\n| --- |\n| Bolt");
    expect(out).not.toMatch(TABLE_MARKUP);
    expect(out).toBe(convert(nested("<div></div>")));
  });

  it("a rowless table with a caption: no throw, the caption text is kept, no table markup", () => {
    let out = "";
    expect(() => { out = convert(page("<table><caption>Price list</caption></table>")); }).not.toThrow();
    expect(out).toContain("Price list");
    expect(out).toContain(P2);
    expect(out).not.toMatch(TABLE_MARKUP);
  });
});

// Non-empty tables: the output must stay EXACTLY what origin/main 23d1fc7 produced.
const ONE_ROW_TH = "<table><tr><th>Name</th><th>Qty</th></tr></table>";
const ONE_ROW_TD = "<table><tr><td>Name</td><td>Qty</td></tr></table>";
const THREE_BY_THREE =
  "<table><thead><tr><th>Fruit</th><th>Colour</th><th>Price</th></tr></thead><tbody>" +
  "<tr><td>Apple</td><td>Red</td><td>1.20</td></tr><tr><td>Pear</td><td>Green</td><td>0.90</td></tr></tbody></table>";
const BODY = (middle: string) => `# Harvest notes\n\n${P1}\n\n${middle}${P2}`;
const MAIN_OUTPUT: ReadonlyArray<readonly [string, string, string]> = [
  ["a one-row header table", ONE_ROW_TH, "| Name | Qty |\n| --- | --- |\n\n"],
  ["a 3x3 table with a header", THREE_BY_THREE,
    "| Fruit | Colour | Price |\n| --- | --- | --- |\n| Apple | Red | 1.20 |\n| Pear | Green | 0.90 |\n\n"],
  // upstream gfm keeps a table without a heading row as HTML; unchanged on purpose (not this patch)
  ["a one-row table without a header (kept as HTML, as on main)", ONE_ROW_TD,
    "<table><tbody><tr><td>Name</td><td>Qty</td></tr></tbody></table>\n\n"],
];

describe.each(PATHS)("0.9.57 P1-B: non-empty tables unchanged via %s", (name, convert) => {
  it.each(MAIN_OUTPUT)("%s converts exactly as on origin/main", (_label, table, middle) => {
    // the raw converter also emits the <title> text; the extract* paths convert <body> only
    const prefix = name === "raw turndown+gfm" ? "Harvest notes\n\n" : "";
    expect(convert(page(table))).toBe(prefix + BODY(middle));
  });

  it("empty tables around a 3x3 table: the real table still converts, the empty ones are dropped", () => {
    let out = "";
    expect(() => { out = convert(page(`<table></table>${THREE_BY_THREE}<table><thead></thead></table>`)); }).not.toThrow();
    expect(out).toBe(convert(page(THREE_BY_THREE)));
  });
});

describe("0.9.57 P1-B: both rules guard rows[0] (table rule AND keep rule, called directly)", () => {
  // Through turndown, the table rule claims an empty table before the keep filter is ever asked,
  // so the keep guard is invisible end to end. Upstream had BOTH reads unguarded (guarding only
  // the table rule's read still threw in keep), so each filter is called here on its own.
  type Filter = (node: unknown) => boolean;
  const keepFilters: Filter[] = [];
  const rules: Record<string, { filter: Filter | string | string[] }> = {};
  tables({
    keep: (f: Filter) => { keepFilters.push(f); },
    addRule: (key: string, rule: { filter: Filter }) => { rules[key] = rule; },
  });
  const tableFilter = rules.table.filter as Filter;
  const domino = createRequire(require.resolve("turndown"))("@mixmark-io/domino") as {
    createDocument(html: string): { querySelector(s: string): unknown };
  };
  const tableNode = (html: string) => domino.createDocument(`<body>${html}</body>`).querySelector("table");

  it("the plugin registers exactly one keep filter and a table rule", () => {
    expect(keepFilters).toHaveLength(1);
    expect(typeof tableFilter).toBe("function");
  });

  it.each(EMPTY)("%s (%s): the table rule claims it, the keep filter declines, neither throws", (table) => {
    const node = tableNode(table);
    expect(node).not.toBeNull();
    expect(() => tableFilter(node)).not.toThrow();
    expect(() => keepFilters[0](node)).not.toThrow();
    expect(tableFilter(node)).toBe(true);
    expect(keepFilters[0](node)).toBe(false);
  });

  it.each([
    [ONE_ROW_TH, true],
    [THREE_BY_THREE, true],
    [ONE_ROW_TD, false],
  ] as const)("non-empty %s: the two filters stay exact complements (table rule: %s)", (table, heading) => {
    const node = tableNode(table);
    expect(tableFilter(node)).toBe(heading);
    expect(keepFilters[0](node)).toBe(!heading);
  });
});

describe("0.9.57 P1-B: Amazon-shaped product page (empty productDetails table)", () => {
  const html = readFileSync(new URL("../fixtures/0957/amazon-product-empty-productdetails.html", import.meta.url), "utf8");

  it("the fixture holds the empty productDetails table and upstream 1.0.2 throws on it", () => {
    expect(html).toMatch(/<table id="productDetails_detailBullets_sections1" class="a-keyvalue prodDetTable">\s+<\/table>/);
    expect(() => upstream.turndown(html)).toThrow(/reading 'parentNode'/);
  });

  it.each(PATHS)("converts via %s: title, bullets and the non-empty spec table survive", (_name, convert) => {
    let out = "";
    expect(() => { out = convert(html); }).not.toThrow();
    expect(out).toContain("Example Wireless Earbuds, Bluetooth 5.3, 30h Battery");
    expect(out).toContain("up to thirty hours of playback");
    expect(out).toContain("ExampleAudio");
    expect(out).toContain("Bluetooth 5.3");
    expect(out).not.toContain("productDetails_detailBullets_sections1");
  });
});
