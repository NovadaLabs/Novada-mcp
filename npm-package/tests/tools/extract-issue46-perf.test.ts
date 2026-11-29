/**
 * I46 round 3d — linearity gate for the completeness detectors (issue #46).
 *
 * DEFAULT SUITE (`npm test` / `npm run test:coverage`, i.e. CI) — small fixtures, no clock:
 *   1. VISIT GATE: the pass counts its element visits (both walks + every
 *      classification touch); visits ≤ 3 × elementCount on every hostile shape (≤ 7 × for
 *      elements holding several candidate roles). A counted quadratic is N² against 3N,
 *      so it trips at any N ≥ ~10 — the fixtures are deliberately small (~100 KB).
 *   2. NO-UNCOUNTED-WORK GUARD: while the pass runs, zero cheerio method calls
 *      (.text/.closest/.find/.parent/...) and no RegExp.prototype.exec input longer than
 *      4,096 chars. That catches the classes the visit counter cannot see (a cheerio
 *      ancestor walk, a parent-.text() label, a regex over an uncapped page string) at
 *      any N, without a clock.
 *   3. Defence layers (ternary index scan, binding cap) and the fail-open record.
 *
 * OPT-IN (`NOVADA_PERF=1`; its own non-coverage CI step in .github/workflows/ci.yml):
 *   4. SCALING: t(4N)/t(N) < 8, best of 5 each (linear ≈ 4, quadratic ≈ 16).
 *   5. FIXED LIMITS: < 200 ms on the hostile cases at full size; 1,000 ms backstop on
 *      ~2 MB pages. The visit gate on the full-size fixtures.
 *   Timed bodies yield (`setImmediate`) between iterations so the vitest worker can
 *   answer its RPC (`onTaskUpdate`) on a loaded machine.
 *
 * "Post-processing" here = I46's own detector work (the shape + collapsed analysis),
 * not the pre-existing extraction pipeline.
 */

import { describe, it, expect, vi } from "vitest";
import * as cheerio from "cheerio";
import {
  detectHydrationSuspectShapes,
  detectCollapsedSections,
  analyzeCompletenessForTest,
  getCompletenessDiagnostics,
  hasTernary,
} from "../../src/tools/extract.js";

const PERF = process.env.NOVADA_PERF === "1";
const HOSTILE_MS = 200;
/** Round 3f limit change: ~1 MB hostile fixtures get 500 ms. Measured on the VM: three
 *  1,000 KB cases at 213–298 ms (load ~24) and the "flat 1000 KB output / partial dl / …"
 *  case at 194–262 ms even at load 9 — too close to 200 ms for GitHub's runner. A
 *  quadratic regression at these sizes costs seconds; the visit gate and t(4N)/t(N) remain
 *  the real guards. Smaller hostile fixtures keep 200 ms. */
const HOSTILE_1MB_MS = 500;
const HOSTILE_1MB_BYTES = 900_000;
const BACKSTOP_MS = 1000;
const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
/** Round 3e rule, enforced: no default-suite I46 test parses a page over ~100 KB (the
 *  reviewers' full sizes run only with NOVADA_PERF=1). */
const DEFAULT_PAGE_MAX = 110_000;
function load(html: string): cheerio.CheerioAPI {
  if (!PERF) expect(html.length, "default-suite fixture over ~100 KB — move it under NOVADA_PERF").toBeLessThanOrEqual(DEFAULT_PAGE_MAX);
  return cheerio.load(html);
}

const fill = (unit: (i: number) => string, bytes: number): string => {
  const parts: string[] = [];
  let len = 0;
  for (let i = 0; len < bytes; i++) { const u = unit(i); parts.push(u); len += u.length; }
  return parts.join("");
};
const page = (body: string): string => `<html><head><title>t</title></head><body>${body}</body></html>`;
const chains = (open: string, close: string, k: number, depth: number): string =>
  Array.from({ length: k }, () => open.repeat(depth) + close.repeat(depth)).join("");

/** Sizes: the default suite runs SMALL (~10× under the reviewers' reproductions); the
 *  opt-in perf run uses the reproduction sizes. */
interface Scale { flat: number; controlsFlat: number; chainsK: number; depth: number; spans: number; ternaryReps: number; ids: number; large: number; levelTextReps: number }
const SMALL: Scale = { flat: 100_000, controlsFlat: 61_000, chainsK: 3, depth: 400, spans: 500, ternaryReps: 50_000, ids: 2_000, large: 100_000, levelTextReps: 3 };
const FULL: Scale = { flat: 1_000_000, controlsFlat: 614_000, chainsK: 10, depth: 1200, spans: 5000, ternaryReps: 500_000, ids: 20_000, large: 2_000_000, levelTextReps: 8 };

function hostile(sc: Scale): Record<string, () => string> {
  const ch = (open: string, close: string): string => page(chains(open, close, sc.chainsK, sc.depth));
  return {
    [`flat ${sc.flat / 1e3} KB, every candidate kind`]: () => page(`<main>${fill((i) => `<section><h3><button aria-expanded="false" aria-controls="q${i}">Q${i}</button></h3><div id="q${i}" hidden><p>Answer ${i}</p></div>
<details><summary>More ${i}</summary><p>Detail ${i}</p></details><dl><dt>Plan</dt><dd>Pro</dd><dt>Seats</dt><dd>5</dd></dl>
<p>Price <output>$9</output> per <span x-text="unit">GB</span></p><div aria-busy="true"><p>Ready ${i}</p></div><nav><a>{{a}}</a></nav></section>`, sc.flat)}</main>`),
    [`${sc.chainsK} chains × d${sc.depth} aria-busy`]: () => ch('<div aria-busy="true">', "</div>"),
    [`${sc.chainsK} chains × d${sc.depth} controls`]: () => ch('<div aria-expanded="false" aria-controls="z">', "</div>"),
    [`${sc.chainsK} chains × d${sc.depth} bound spans`]: () => ch('<span x-text="a">', "</span>"),
    [`${sc.chainsK} chains × d${sc.depth} closed details`]: () => ch("<details><summary>s</summary>", "</details>"),
    [`${sc.chainsK} chains × d${sc.depth} aria-busy with text at every level`]: () => ch(`<div aria-busy="true">${"lorem ipsum ".repeat(sc.levelTextReps)}`, "</div>"),
    [`single chains d${sc.depth}: output / bound / dl / pre / template`]: () => page(
      chains("<output>", "</output>", 1, sc.depth) + chains('<span x-text="a">', "</span>", 1, sc.depth) +
      chains("<dl><dd>", "</dd></dl>", 1, sc.depth) + chains("<pre>", "</pre>", 1, sc.depth) + chains("<template>", "</template>", 1, sc.depth)),
    [`ternary ${(sc.ternaryReps * 2) / 1e3} KB \`?a…\``]: () => page(`<main><p>Total <span x-text="${"?a".repeat(sc.ternaryReps)}"></span></p></main>`),
    [`${sc.spans} empty bound spans, one parent`]: () => page(`<main><div>${'<span x-text="a"></span>'.repeat(sc.spans)}</div></main>`),
    [`${sc.flat / 1e3} KB empty bound spans, one parent (x-text)`]: () => page(`<main><div>${fill(() => '<span x-text="a"></span>', sc.flat)}</div></main>`),
    [`${sc.flat / 1e3} KB empty bound spans, one parent (Knockout)`]: () => page(`<main><div>${fill(() => '<span data-bind="text: a"></span>', sc.flat)}</div></main>`),
    [`flat ${sc.controlsFlat / 1e3} KB controls → one target`]: () => page(`<main>${fill(() => `<h3><button aria-expanded="false" aria-controls="m">x</button></h3>`, sc.controlsFlat)}<div id="m" hidden>${"<p>row</p>".repeat(200)}</div></main>`),
    [`flat ${sc.flat / 1e3} KB output / partial dl / {{a}} in nav / details / unique accordions / prose mentions`]: () => page(`<main>${fill((i) => [
      "<output>1</output>", "<dl><dt>A</dt><dd>1</dd><dt>B</dt><dd></dd></dl>", "<nav><div>{{a}}</div></nav>",
      "<details><summary>s</summary><p>t</p></details>",
      `<h3><button aria-expanded="false" aria-controls="u${i}">x</button></h3><div id="u${i}" hidden><p>a</p></div>`,
      "<p>Use {{ user.name }} to insert the name of the current user into the template.</p>",
    ][i % 6], sc.flat)}</main>`),
    [`one control listing ${sc.ids} ids`]: () => page(`<main><h3><button aria-expanded="false" aria-controls="${Array.from({ length: sc.ids }, (_, i) => `m${i}`).join(" ")}">x</button></h3></main>`),
  };
}

function large(bytes: number): Record<string, () => string> {
  const mb = `${bytes / 1e6} MB`;
  return {
    [`ordinary ${mb}`]: () => `<html><head><title>Big</title></head><body><header><nav><a href="/">Home</a></nav></header><main>${fill((i) => `<article><h2>Section ${i}</h2><p>Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua ${i}.</p>
<table><thead><tr><th>Tier</th><th>Price</th></tr></thead><tbody><tr><td>Pro</td><td>$29</td></tr><tr><td>Team</td><td>$99</td></tr></tbody></table>
<dl><dt>Plan</dt><dd>Pro</dd><dt>Seats</dt><dd>5</dd></dl><p>Total <output>$9</output> and <span x-text="price">$3</span></p>
<h3><button aria-expanded="false" aria-controls="a${i}">FAQ ${i}</button></h3><div id="a${i}" hidden><p>Answer ${i}</p></div>
<details><summary>Notes</summary><p>Note ${i}</p></details><ul><li><a href="/x${i}">Link ${i}</a></li><li><a href="/y${i}">Link</a></li></ul></article>`, bytes)}</main><footer>f</footer></body></html>`,
    [`flat ${mb} controls`]: () => page(`<main>${fill(() => `<h3><button aria-expanded="false" aria-controls="m">x</button></h3>`, bytes)}</main>`),
    [`flat ${mb} closed details`]: () => page(`<main>${fill(() => "<details><summary>s</summary><p>t</p></details>", bytes)}</main>`),
  };
}

const multiRole = (rows: number): string => page(`<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody>${
  `<tr><td aria-busy="true" x-text="a" aria-expanded="false" aria-controls="z" role="tabpanel" hidden>v</td><td data-bind="text: b" aria-busy="true">w</td></tr>`.repeat(rows)
}</tbody></table><div id="z"><p>x</p></div>`);

/** Elements inside <template> content fragments (nested `root` nodes) — inert, never
 *  rendered, not walked by the pass; cheerio's `*` counts them, `template *` does not. */
function inertTemplateElements($: cheerio.CheerioAPI): number {
  type N = { type: string; children?: N[] };
  let count = 0;
  const stack: Array<[N, boolean]> = [[$.root().get(0) as unknown as N, false]];
  while (stack.length > 0) {
    const [node, inert] = stack.pop()!;
    if (inert && node.type === "tag") count++;
    for (const child of node.children ?? []) stack.push([child, inert || child.type === "root"]);
  }
  return count;
}

function expectVisitBound(html: string, factor = 3): void {
  const $ = load(html);
  const elementCount = $("*").length;
  const { visits, elements } = analyzeCompletenessForTest($);
  // the pass walks every element once — except <template> content (inert fragment)
  expect(elements).toBe(elementCount - inertTemplateElements($));
  expect(visits).toBeLessThanOrEqual(factor * elementCount);
}

/** Median wall time (ms) of the public detectors on a fresh parse, yielding between runs. */
async function detectorMs(html: string): Promise<number> {
  const times: number[] = [];
  for (let k = 0; k < 3; k++) {
    const $ = load(html);
    await yieldToEventLoop();
    const t0 = performance.now();
    detectHydrationSuspectShapes($);
    detectCollapsedSections($);
    times.push(performance.now() - t0);
  }
  return times.sort((a, b) => a - b)[1];
}

/** Best of 5 uncached passes on ONE parse (ms), yielding between runs. */
async function bestPassMs(html: string): Promise<number> {
  const $ = load(html);
  let best = Infinity;
  for (let k = 0; k < 5; k++) {
    await yieldToEventLoop();
    const t0 = performance.now();
    analyzeCompletenessForTest($);
    best = Math.min(best, performance.now() - t0);
  }
  return best;
}

// ─── DEFAULT: 1. visit gate (small fixtures) ──────────────────────────────────

describe("I46 3d — visit gate: visits ≤ 3 × elementCount (small fixtures)", () => {
  for (const [name, build] of Object.entries({ ...hostile(SMALL), ...large(SMALL.large) })) {
    it(name, () => expectVisitBound(build()));
  }

  it("documented constant > 3: elements holding several candidate roles at once stay ≤ 7 × elementCount (500 rows)", () => {
    expectVisitBound(multiRole(500), 7);
  });
});

// ─── DEFAULT: 2. no uncounted work inside the pass ─────────────────────────────

/** Every Cheerio method the pass must NOT use (it walks raw nodes). */
const CHEERIO_METHODS = ["text", "closest", "find", "parent", "parents", "parentsUntil", "children", "contents", "is", "filter", "html", "attr", "siblings", "next", "prev"] as const;
/** Static helpers on the loaded `$` the pass must NOT use either. */
const STATIC_METHODS = ["text", "html", "xml", "contains", "parseHTML", "merge"] as const;
const REGEX_INPUT_MAX = 4096;

/** A small page that exercises every branch of the pass, with long page-controlled
 *  strings (a 20,000-char text node, a long aria-controls list, a long attribute) so a
 *  regex over an uncapped string would be observed. */
const KITCHEN_SINK = page(`
  <header><nav><a href="/">Home</a><span x-text="cart.count"></span></nav></header>
  <main>
    <p>${"long text node ".repeat(1400)}</p>
    <p>${" ".repeat(9000)}late text after long whitespace</p>
    <table><thead><tr><th>Tier</th><th>Price</th></tr></thead><tbody><tr><td>Pro</td><td></td></tr></tbody></table>
    <table><thead><tr><th>${"Plan name ".repeat(10)}</th><th>Monthly price</th></tr></thead><caption>${"x".repeat(5000)} Loading…</caption></table>
    <dl><dt>A</dt><dd></dd><dt>B</dt><dd>—</dd></dl>
    <p>Total <output></output> and <span x-text="total"></span> and <span data-bind="text: total, css: {a: b}, visible: x ? y : z"></span></p>
    <p>Price {{ tier.price }} per month</p>
    <div aria-busy="true"></div>
    <h3><button aria-expanded="false" aria-controls="${Array.from({ length: 3000 }, (_, i) => `id${i}`).join(" ")} p1">Q</button></h3>
    <div id="p1" hidden><p>Answer</p></div>
    <div role="tabpanel" hidden style="${"color:red;".repeat(60)}display:none"><p>Annual</p></div>
    <details><summary>More</summary><p>Detail</p></details>
    <span x-text="${"a".repeat(3000)}"></span>
    <script>var x = "${"{{a|b:".repeat(500)}";</script>
  </main>`);

describe("I46 3d — no uncounted work inside the pass (catches cheerio walks / uncapped regex at any N)", () => {
  it("the pass makes zero cheerio method calls and runs no regex on an input longer than 4,096 chars", () => {
    const $ = load(KITCHEN_SINK);
    const proto = Object.getPrototypeOf($("body")) as Record<string, (...args: unknown[]) => unknown>;
    const spiedNames = CHEERIO_METHODS.filter((m) => typeof proto[m] === "function");
    const spies = spiedNames.map((m) => vi.spyOn(proto, m as never));
    // round 3e: the static $doc helpers too (e.g. `$doc.text([node])` is a subtree read)
    const statics = $ as unknown as Record<string, (...args: unknown[]) => unknown>;
    const staticNames = STATIC_METHODS.filter((m) => typeof statics[m] === "function");
    const staticSpies = staticNames.map((m) => vi.spyOn(statics, m as never));
    const longestRegexInput = { len: 0, src: "" };
    const realExec = RegExp.prototype.exec;
    // Overriding exec forces V8's spec path: test/replace/split/search/match all call it.
    const execSpy = vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (this: RegExp, input: string) {
      if (typeof input === "string" && input.length > longestRegexInput.len) {
        longestRegexInput.len = input.length;
        longestRegexInput.src = this.source;
      }
      return realExec.call(this, input);
    });
    let result: ReturnType<typeof analyzeCompletenessForTest>;
    let cheerioCalls: Array<readonly [string, number]> = [];
    try {
      result = analyzeCompletenessForTest($);
      // read the counts BEFORE restoring — mockRestore() clears mock.calls
      cheerioCalls = [
        ...spies.map((s, i) => [spiedNames[i], s.mock.calls.length] as const),
        ...staticSpies.map((s, i) => [`$.${staticNames[i]}`, s.mock.calls.length] as const),
      ].filter(([, n]) => n > 0);
    } finally {
      execSpy.mockRestore();
      for (const spy of [...spies, ...staticSpies]) spy.mockRestore();
    }
    expect(cheerioCalls).toEqual([]);
    expect(longestRegexInput.len, `regex /${longestRegexInput.src}/`).toBeLessThanOrEqual(REGEX_INPUT_MAX);
    // and the fixture really exercised the pass
    expect(result.result.shapes).toEqual(expect.arrayContaining(["table", "definition_list", "output", "client_binding", "unrendered_template", "aria_busy"]));
    expect(result.result.collapsed.included).toBeGreaterThanOrEqual(3);
  });
});

// ─── DEFAULT: 3. defence layers and the fail-open record ───────────────────────

describe("I46 3d — each defence layer holds on its own; fail-open is recorded", () => {
  it("the ternary test is linear by itself (no length cap in front): 1 MB `?a…` with no colon", () => {
    expect(hasTernary("?a".repeat(500_000))).toBe(false);
    expect(hasTernary("open ? 'Hide' : 'Show'")).toBe(true);
    expect(hasTernary("plan?.price ?? 0")).toBe(false);
  });

  it("a binding expression longer than 2,000 chars is never treated as a value slot (the cap)", () => {
    const long = `price${"_x".repeat(1010)}`; // 2,025 chars, an ordinary identifier otherwise
    expect(detectHydrationSuspectShapes(load(page(`<main><p>Total <span x-text="${long}"></span></p></main>`)))).not.toContain("client_binding");
    expect(detectHydrationSuspectShapes(load(page(`<main><p>Total <span x-text="price_x"></span></p></main>`)))).toContain("client_binding");
  });

  it("a failing pass is counted with its error (fail-open is not silent)", () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const before = getCompletenessDiagnostics().failures;
      const broken = Object.assign(() => { throw new Error("boom"); }, { root: () => { throw new Error("detector exploded\nsecond line"); } });
      expect(detectHydrationSuspectShapes(broken as never)).toEqual([]);
      const after = getCompletenessDiagnostics();
      expect(after.failures).toBe(before + 1);
      expect(after.lastError).toBe("detector exploded second line");
    } finally {
      stderr.mockRestore();
    }
  });
});

// ─── OPT-IN (NOVADA_PERF=1): full-size visit gate, scaling, fixed limits ───────

describe.runIf(PERF)("I46 3d [NOVADA_PERF] — visit gate on full-size fixtures", () => {
  for (const [name, build] of Object.entries({ ...hostile(FULL), ...large(FULL.large) })) {
    it(name, async () => { await yieldToEventLoop(); expectVisitBound(build()); }, 60_000);
  }
  it("multi-role elements, 20,000 rows: ≤ 7 × elementCount", async () => {
    await yieldToEventLoop();
    expectVisitBound(multiRole(20_000), 7);
  }, 60_000);
});

describe.runIf(PERF)("I46 3d [NOVADA_PERF] — scaling: t(4N)/t(N) < 8 (best of 5 each)", () => {
  const ratio = async (small: string, big: string): Promise<number> => {
    const tSmall = await bestPassMs(small);
    await yieldToEventLoop();
    const tBig = await bestPassMs(big);
    return tBig / Math.max(tSmall, 1);
  };
  // N is chosen so t(N) is ≥ ~10 ms: at a few ms, scheduler/GC jitter alone moves the
  // ratio between 3 and 7 on a loaded machine (measured), which is not a signal.
  for (const [label, open, close] of [
    ["aria-busy", '<div aria-busy="true">', "</div>"],
    ["controls", '<div aria-expanded="false" aria-controls="z">', "</div>"],
    ["bound spans", '<span x-text="a">', "</span>"],
  ]) {
    it(`deep chains (${label}): 160 chains at depth 300 vs depth 1200`, async () => {
      expect(await ratio(page(chains(open, close, 160, 300)), page(chains(open, close, 160, 1200)))).toBeLessThan(8);
    }, 60_000);
  }
  it("empty bound spans under one parent: 40,000 vs 160,000", async () => {
    expect(await ratio(page(`<main><div>${'<span x-text="a"></span>'.repeat(40_000)}</div></main>`),
      page(`<main><div>${'<span x-text="a"></span>'.repeat(160_000)}</div></main>`))).toBeLessThan(8);
  }, 60_000);
  it("ternary expression: 75 KB vs 300 KB", async () => {
    expect(await ratio(page(`<main><p>T <span x-text="${"?a".repeat(37_500)}"></span></p></main>`),
      page(`<main><p>T <span x-text="${"?a".repeat(150_000)}"></span></p></main>`))).toBeLessThan(8);
  }, 60_000);
});

describe.runIf(PERF)("I46 3d [NOVADA_PERF] — fixed limits", () => {
  for (const [name, build] of Object.entries(hostile(FULL))) {
    const html = build();
    const limit = html.length >= HOSTILE_1MB_BYTES ? HOSTILE_1MB_MS : HOSTILE_MS;
    it(`< ${limit} ms: ${name}`, async () => {
      expect(await detectorMs(html)).toBeLessThan(limit);
    }, 60_000);
  }
  for (const [name, build] of Object.entries(large(FULL.large))) {
    it(`< ${BACKSTOP_MS} ms backstop: ${name}`, async () => {
      expect(await detectorMs(build())).toBeLessThan(BACKSTOP_MS);
    }, 60_000);
  }
});
