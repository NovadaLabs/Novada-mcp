/**
 * Round 8 (DoS class, found by the adversarial timing table: extractMainContent on 1 MB of
 * "<p>x</p>" ran past 5 s): cheerio's contents() and map() grow their results with Array.concat
 * per element, and remove() takes each node out with lastIndexOf + splice — all O(n²) on a page
 * of many siblings. html.ts / fields.ts now use one-pass equivalents. Differential test: cheerio's
 * own API (the old calls, verbatim) vs the replacements, on the shared corpus + 3,000 seeded
 * fragments, compared on the serialized document after each step. Zero differences allowed.
 */
import { describe, it, expect } from "vitest";
import * as cheerio from "cheerio";
import { removeNodes, elementChildComments, findIn } from "../../src/utils/html.js";
import { differentialCorpus } from "./support/html-corpus.js";

const CASES = differentialCorpus(0xd0e);
// Every selector html.ts removes with (REMOVE_TAGS, BOILERPLATE_SELECTORS, the nested-chrome and
// full-page lists) plus broad ones that select nested and adjacent runs.
const SELECTORS = [
  "script", "style", "noscript", "svg", "iframe", "nav", "footer", "aside", "header", "form",
  "[class*='sidebar']", "[class*='menu']", "[id*='cookie']", "[class*='banner']", "[role='navigation']",
  "td[bgcolor]:not([bgcolor=''])", 'nav, footer, aside, [class*="sidebar"], [class*="nav"], [role="navigation"], [class*="menu"]',
  "script, style, noscript, iframe, svg, canvas", "p", "div", "b, i", "a", "*",
];

// Every selector html.ts / fields.ts / search.ts runs through findIn, then broader shapes:
// universal, combinators, pseudos, positional (cheerio-select's filtered path) and cheerio's own
// context selectors (leading +, ~, :scope — findIn hands those back to .find()).
const FIND_SELECTORS = [
  "a", "h1,h2,h3,h4", "p", "nav", '[class*="logo"], [class*="brand"]', "h1, h2, h3, h4, h5, h6", "header",
  'nav, footer, aside, [class*="sidebar"], [class*="nav"], [role="navigation"], [class*="menu"]',
  'nav, [class*="logo"]', "th", "td", "tbody tr", "th, td", "dt", "h2 a", ".b_caption p", "p.b_para",
  "*", "div > p", "p + p", "li ~ li", "div p a", ":not(p)", "a:has(b)", "p:first", "a:eq(1)", "td:last",
  ":scope > p", "+ p", "~ div", "html", ":root", "body > *",
];
// Documents where findIn's fallback guards matter: <template> content (a non-element child with
// children), nested templates, and xml-mode CDATA.
const EXTRA_DOCS = [
  "<div><template><a>t</a><p>tp</p></template><a>x</a><p>y</p></div>",
  "<template class=content><p>a</p><template><a>b</a></template></template><p>c</p>",
  "<table><template><tr><td>1</td></tr></template><tr><th>h</th><td>2</td></tr></table>",
];

/** A deterministic sample of a document's nodes: the root plus up to 40 elements spread over the tree. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sampleNodes($: cheerio.CheerioAPI): any[] {
  const els = $("*").toArray();
  const step = Math.max(1, Math.ceil(els.length / 40));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const out: any[] = [$.root()[0]];
  for (let i = 0; i < els.length; i += step) out.push(els[i]);
  return out;
}

/**
 * findIn vs .find() on every sampled node × every selector; returns [differences, comparisons].
 * Async only to yield to the event loop after every sampled node: one synchronous minute-long
 * loop starves the vitest worker's RPC ("Timeout calling onTaskUpdate") under coverage.
 */
async function compareFind(docs: readonly string[], opts?: { xml: true }): Promise<[string[], number]> {
  const diffs: string[] = [];
  let compared = 0;
  for (const html of docs) {
    const $ = opts ? cheerio.load(html, opts) : cheerio.load(html);
    for (const node of sampleNodes($)) {
      await new Promise((resolve) => setImmediate(resolve));
      const $el = $(node);
      for (const sel of FIND_SELECTORS) {
        let a: unknown[] | string;
        let b: unknown[] | string;
        try { a = $el.find(sel).toArray(); } catch (e) { a = `THROW ${(e as Error).message}`; }
        try { b = findIn($el, sel); } catch (e) { b = `THROW ${(e as Error).message}`; }
        compared++;
        const same = typeof a === "string" || typeof b === "string" ? a === b : a.length === b.length && a.every((n, i) => n === b[i]);
        if (!same) diffs.push(`${sel} :: ${JSON.stringify(html).slice(0, 100)}`);
      }
    }
  }
  return [diffs, compared];
}

describe("round 8: one-pass DOM helpers == cheerio's contents()/map()/remove()/find()", () => {
  it(`findIn($el, sel) == $el.find(sel).toArray() — same nodes, same order — ${FIND_SELECTORS.length} selectors x sampled elements of ${CASES.length + EXTRA_DOCS.length} documents`, async () => {
    const [diffs, compared] = await compareFind([...EXTRA_DOCS, ...CASES]);
    expect(diffs.slice(0, 5)).toEqual([]);
    expect(diffs.length).toBe(0);
    expect(compared).toBeGreaterThan(100_000);
  }, 300_000);

  it("findIn == .find() in xml mode too (htmlparser2 tree: CDATA, case-kept tags) — extra docs + first 1,000 cases", async () => {
    const [diffs, compared] = await compareFind([...EXTRA_DOCS, ...CASES.slice(0, 1000)], { xml: true });
    expect(diffs.slice(0, 5)).toEqual([]);
    expect(diffs.length).toBe(0);
    expect(compared).toBeGreaterThan(10_000);
  }, 300_000);

  it("findIn on an empty or multi-element selection is .find() itself", () => {
    const $ = cheerio.load("<div><p>a</p></div><div><p>b</p><p>c</p></div>");
    expect(findIn($("section"), "p")).toEqual([]);
    expect(findIn($("div"), "p")).toEqual($("div").find("p").toArray());
    expect(findIn($("div"), "p")).toHaveLength(3);
  });

  it(`removeNodes == .remove(), selector after selector, on ${CASES.length} documents: 0 differences`, () => {
    const diffs: string[] = [];
    for (const html of CASES) {
      const $a = cheerio.load(html);
      const $b = cheerio.load(html);
      for (const sel of SELECTORS) {
        $a(sel).remove();
        removeNodes($b(sel).toArray());
        if ($a.html() !== $b.html()) { diffs.push(`${sel} :: ${JSON.stringify(html).slice(0, 120)}`); break; }
      }
    }
    expect(diffs.slice(0, 5)).toEqual([]);
    expect(diffs.length).toBe(0);
  });

  it("removeNodes leaves the same sibling/parent links as .remove() (walked, not only serialized)", () => {
    const walk = ($: cheerio.CheerioAPI) => {
      const out: string[] = [];
      for (const el of $("*").toArray()) {
        const e = el as unknown as { name: string; prev: { type: string } | null; next: { type: string } | null; parent: { type: string; name?: string } | null; children: unknown[] };
        out.push(`${e.name}|${e.prev?.type ?? "-"}|${e.next?.type ?? "-"}|${e.parent?.name ?? e.parent?.type ?? "-"}|${e.children.length}`);
      }
      return out.join(";");
    };
    let diffs = 0;
    for (const html of CASES) {
      const $a = cheerio.load(html);
      const $b = cheerio.load(html);
      $a("nav, p, script, header").remove();
      removeNodes($b("nav, p, script, header").toArray());
      if (walk($a) !== walk($b)) diffs++;
    }
    expect(diffs).toBe(0);
  });

  it("elementChildComments == $('*').contents().filter(comment), and removing them == .remove()", () => {
    let diffs = 0;
    for (const html of CASES) {
      const $a = cheerio.load(html);
      const $b = cheerio.load(html);
      const oldSel = $a("*").contents().filter(function () { return this.type === "comment"; });
      const newSel = elementChildComments($b);
      const data = (nodes: unknown[]) => JSON.stringify(nodes.map((n) => (n as { data?: string }).data));
      if (data(oldSel.toArray()) !== data(newSel)) { diffs++; continue; }
      oldSel.remove();
      removeNodes(newSel);
      if ($a.html() !== $b.html()) diffs++;
    }
    expect(diffs).toBe(0);
  });

  it(".map(text length).get().reduce(sum) == toArray().reduce(sum)  and  .map(text).get() == toArray().map(text)", () => {
    let diffs = 0;
    for (const html of CASES) {
      const $ = cheerio.load(html);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const oldSum = $("a").map((_: number, a: any) => $(a).text().length).get().reduce((x: number, y: number) => x + y, 0);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const newSum = $("a").toArray().reduce((sum: number, a: any) => sum + $(a).text().length, 0);
      const oldTexts = $("th, td").map((__, c) => $(c).text().trim().toLowerCase()).get();
      const newTexts = $("th, td").toArray().map((c) => $(c).text().trim().toLowerCase());
      if (oldSum !== newSum || JSON.stringify(oldTexts) !== JSON.stringify(newTexts)) diffs++;
    }
    expect(diffs).toBe(0);
  });
});
