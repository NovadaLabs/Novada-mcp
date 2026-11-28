/**
 * I46 round 3c — linearity gate for the completeness detectors (issue #46).
 *
 * DEFAULT SUITE (runs in `npm test` and `npm run test:coverage`, i.e. CI):
 *   1. DETERMINISTIC gate: the pass counts its element visits (both walks + every
 *      classification touch); visits ≤ 3 × elementCount on every hostile shape and on
 *      1 MB versions of the large pages (the ratio does not depend on size), ≤ 7 × for
 *      elements that hold several candidate roles at once. No wall clock involved.
 *   2. Defence layers (ternary index scan, binding cap) and the fail-open record. A
 *      backtracking regression there hangs and fails on vitest's test timeout.
 *   Every default test body stays well under a second on a developer machine.
 *
 * OPT-IN (`NOVADA_PERF=1`, its own non-coverage CI step in .github/workflows/ci.yml —
 * wall-clock numbers measure the machine, and v8 coverage roughly doubles them):
 *   3. SCALING: t(4N)/t(N) < 8, best of 5 each (linear ≈ 4, quadratic ≈ 16).
 *   4. FIXED LIMITS: < 200 ms on the hostile cases; 1,000 ms backstop on 5 MB pages.
 *   5. The deterministic gate on the full 5 MB pages.
 *
 * "Post-processing" here = I46's own detector work (the shape + collapsed analysis),
 * not the pre-existing extraction pipeline (which alone takes ~100 s on 5 MB).
 */

import { describe, it, expect } from "vitest";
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
const BACKSTOP_MS = 1000;

const fill = (unit: (i: number) => string, bytes: number): string => {
  const parts: string[] = [];
  let len = 0;
  for (let i = 0; len < bytes; i++) { const u = unit(i); parts.push(u); len += u.length; }
  return parts.join("");
};
const page = (body: string): string => `<html><head><title>t</title></head><body>${body}</body></html>`;
const chains = (open: string, close: string, k: number, depth: number): string =>
  Array.from({ length: k }, () => open.repeat(depth) + close.repeat(depth)).join("");

// ─── the cases ─────────────────────────────────────────────────────────────────

const HOSTILE: Record<string, () => string> = {
  "flat 1 MB, every candidate kind": () => page(`<main>${fill((i) => `<section><h3><button aria-expanded="false" aria-controls="q${i}">Q${i}</button></h3><div id="q${i}" hidden><p>Answer ${i}</p></div>
<details><summary>More ${i}</summary><p>Detail ${i}</p></details><dl><dt>Plan</dt><dd>Pro</dd><dt>Seats</dt><dd>5</dd></dl>
<p>Price <output>$9</output> per <span x-text="unit">GB</span></p><div aria-busy="true"><p>Ready ${i}</p></div><nav><a>{{a}}</a></nav></section>`, 1_000_000)}</main>`),
  "10 chains × d1200 aria-busy": () => page(chains('<div aria-busy="true">', "</div>", 10, 1200)),
  "10 chains × d1200 controls (614 KB)": () => page(chains('<div aria-expanded="false" aria-controls="z">', "</div>", 10, 1200)),
  "10 chains × d1200 bound spans": () => page(chains('<span x-text="a">', "</span>", 10, 1200)),
  "10 chains × d1200 closed details": () => page(chains("<details><summary>s</summary>", "</details>", 10, 1200)),
  "10 chains × d1200 aria-busy with text at every level": () => page(chains(`<div aria-busy="true">${"lorem ipsum ".repeat(8)}`, "</div>", 10, 1200)),
  "single chains d1200: output / bound / dl / pre / template": () => page(
    chains("<output>", "</output>", 1, 1200) + chains('<span x-text="a">', "</span>", 1, 1200) +
    chains("<dl><dd>", "</dd></dl>", 1, 1200) + chains("<pre>", "</pre>", 1, 1200) + chains("<template>", "</template>", 1, 1200)),
  "ternary 300 KB `?a…`": () => page(`<main><p>Total <span x-text="${"?a".repeat(150_000)}"></span></p></main>`),
  "ternary 1 MB `?a…`": () => page(`<main><p>Total <span x-text="${"?a".repeat(500_000)}"></span></p></main>`),
  "5,000 empty bound spans, one parent": () => page(`<main><div>${'<span x-text="a"></span>'.repeat(5000)}</div></main>`),
  "1 MB empty bound spans, one parent (x-text)": () => page(`<main><div>${fill(() => '<span x-text="a"></span>', 1_000_000)}</div></main>`),
  "1 MB empty bound spans, one parent (Knockout)": () => page(`<main><div>${fill(() => '<span data-bind="text: a"></span>', 1_000_000)}</div></main>`),
  "flat 614 KB controls → one target": () => page(`<main>${fill(() => `<h3><button aria-expanded="false" aria-controls="m">x</button></h3>`, 614_000)}<div id="m" hidden>${"<p>row</p>".repeat(2000)}</div></main>`),
  "flat 1 MB output / partial dl / {{a}} in nav / details / unique accordions / prose mentions": () => page(`<main>${fill((i) => [
    "<output>1</output>", "<dl><dt>A</dt><dd>1</dd><dt>B</dt><dd></dd></dl>", "<nav><div>{{a}}</div></nav>",
    "<details><summary>s</summary><p>t</p></details>",
    `<h3><button aria-expanded="false" aria-controls="u${i}">x</button></h3><div id="u${i}" hidden><p>a</p></div>`,
    "<p>Use {{ user.name }} to insert the name of the current user into the template.</p>",
  ][i % 6], 1_000_000)}</main>`),
  "one control listing 20,000 ids": () => page(`<main><h3><button aria-expanded="false" aria-controls="${Array.from({ length: 20000 }, (_, i) => `m${i}`).join(" ")}">x</button></h3></main>`),
};

const LARGE = (bytes: number): Record<string, () => string> => ({
  [`ordinary ${bytes / 1e6} MB`]: () => `<html><head><title>Big</title></head><body><header><nav><a href="/">Home</a></nav></header><main>${fill((i) => `<article><h2>Section ${i}</h2><p>Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua ${i}.</p>
<table><thead><tr><th>Tier</th><th>Price</th></tr></thead><tbody><tr><td>Pro</td><td>$29</td></tr><tr><td>Team</td><td>$99</td></tr></tbody></table>
<dl><dt>Plan</dt><dd>Pro</dd><dt>Seats</dt><dd>5</dd></dl><p>Total <output>$9</output> and <span x-text="price">$3</span></p>
<h3><button aria-expanded="false" aria-controls="a${i}">FAQ ${i}</button></h3><div id="a${i}" hidden><p>Answer ${i}</p></div>
<details><summary>Notes</summary><p>Note ${i}</p></details><ul><li><a href="/x${i}">Link ${i}</a></li><li><a href="/y${i}">Link</a></li></ul></article>`, bytes)}</main><footer>f</footer></body></html>`,
  [`flat ${bytes / 1e6} MB controls`]: () => page(`<main>${fill(() => `<h3><button aria-expanded="false" aria-controls="m">x</button></h3>`, bytes)}</main>`),
  [`flat ${bytes / 1e6} MB closed details`]: () => page(`<main>${fill(() => "<details><summary>s</summary><p>t</p></details>", bytes)}</main>`),
});
const ONE_MB = LARGE(1_000_000);
const FIVE_MB = LARGE(5_000_000);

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

/** Wall time (ms) of the public detectors on a fresh parse, median of 3. */
function detectorMs(html: string): number {
  const times: number[] = [];
  for (let k = 0; k < 3; k++) {
    const $ = cheerio.load(html);
    const t0 = performance.now();
    detectHydrationSuspectShapes($);
    detectCollapsedSections($);
    times.push(performance.now() - t0);
  }
  return times.sort((a, b) => a - b)[1];
}

/** Best of 5 uncached passes on ONE parse (ms). */
function bestPassMs(html: string): number {
  const $ = cheerio.load(html);
  let best = Infinity;
  for (let k = 0; k < 5; k++) {
    const t0 = performance.now();
    analyzeCompletenessForTest($);
    best = Math.min(best, performance.now() - t0);
  }
  return best;
}

// ─── 1. deterministic gate ─────────────────────────────────────────────────────

function expectVisitBound(html: string): void {
  const $ = cheerio.load(html);
  const elementCount = $("*").length;
  const { visits, elements } = analyzeCompletenessForTest($);
  // the pass walks every element once — except <template> content, an inert
  // document fragment that is never rendered (cheerio's `*` still lists it)
  expect(elements).toBe(elementCount - inertTemplateElements($));
  expect(visits).toBeLessThanOrEqual(3 * elementCount);
}

describe.runIf(PERF)("I46 3c [NOVADA_PERF] — deterministic gate on the full 5 MB pages", () => {
  for (const [name, build] of Object.entries(FIVE_MB)) {
    it(name, () => expectVisitBound(build()), 60_000);
  }
});

describe("I46 3c — deterministic gate: visits ≤ 3 × elementCount", () => {
  for (const [name, build] of Object.entries({ ...HOSTILE, ...ONE_MB })) {
    it(name, () => {
      expectVisitBound(build());
    });
  }

  it("documented constant > 3: one element holding several candidate roles at once stays ≤ 7 × elementCount (2 walks + 5 role lists)", () => {
    const unit = `<tr><td aria-busy="true" x-text="a" aria-expanded="false" aria-controls="z" role="tabpanel" hidden>v</td><td data-bind="text: b" aria-busy="true">w</td></tr>`;
    const $ = cheerio.load(page(`<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody>${unit.repeat(20000)}</tbody></table><div id="z"><p>x</p></div>`));
    const { visits } = analyzeCompletenessForTest($);
    expect(visits).toBeLessThanOrEqual(7 * $("*").length);
  });
});

// ─── 2. scaling check ──────────────────────────────────────────────────────────

describe.runIf(PERF)("I46 3c [NOVADA_PERF] — scaling: t(4N)/t(N) < 8 (best of 5 each)", () => {
  const ratio = (small: string, large: string): number => bestPassMs(large) / Math.max(bestPassMs(small), 1);
  // N is chosen so t(N) is ≥ ~10 ms: at a few ms, scheduler/GC jitter alone moves the
  // ratio between 3 and 7 on a loaded machine (measured), which is not a signal.
  for (const [label, open, close] of [
    ["aria-busy", '<div aria-busy="true">', "</div>"],
    ["controls", '<div aria-expanded="false" aria-controls="z">', "</div>"],
    ["bound spans", '<span x-text="a">', "</span>"],
  ]) {
    it(`deep chains (${label}): 160 chains at depth 300 vs depth 1200`, () => {
      expect(ratio(page(chains(open, close, 160, 300)), page(chains(open, close, 160, 1200)))).toBeLessThan(8);
    }, 60_000);
  }

  it("empty bound spans under one parent: 40,000 vs 160,000", () => {
    expect(ratio(page(`<main><div>${'<span x-text="a"></span>'.repeat(40_000)}</div></main>`),
      page(`<main><div>${'<span x-text="a"></span>'.repeat(160_000)}</div></main>`))).toBeLessThan(8);
  }, 60_000);

  it("ternary expression: 75 KB vs 300 KB", () => {
    expect(ratio(page(`<main><p>T <span x-text="${"?a".repeat(37_500)}"></span></p></main>`),
      page(`<main><p>T <span x-text="${"?a".repeat(150_000)}"></span></p></main>`))).toBeLessThan(8);
  }, 60_000);
});

// ─── 3. fixed limits ───────────────────────────────────────────────────────────

describe.runIf(PERF)("I46 3c [NOVADA_PERF] — fixed limits", () => {
  for (const [name, build] of Object.entries(HOSTILE)) {
    it(`< ${HOSTILE_MS} ms: ${name}`, () => {
      expect(detectorMs(build())).toBeLessThan(HOSTILE_MS);
    }, 60_000);
  }
  for (const [name, build] of Object.entries(FIVE_MB)) {
    it(`< ${BACKSTOP_MS} ms backstop: ${name}`, () => {
      expect(detectorMs(build())).toBeLessThan(BACKSTOP_MS);
    }, 60_000);
  }
});

// ─── defence layers and the fail-open record ───────────────────────────────────

describe("I46 3c — each defence layer holds on its own; fail-open is recorded", () => {
  it("the ternary test is linear by itself (no length cap in front): 1 MB `?a…` with no colon (a quadratic regression hangs → test timeout)", () => {
    expect(hasTernary("?a".repeat(500_000))).toBe(false);
    expect(hasTernary("open ? 'Hide' : 'Show'")).toBe(true);
    expect(hasTernary("plan?.price ?? 0")).toBe(false);
  });

  it("a binding expression longer than 2,000 chars is never treated as a value slot (the cap)", () => {
    const long = `price${"_x".repeat(1010)}`; // 2,025 chars, an ordinary identifier otherwise
    expect(detectHydrationSuspectShapes(cheerio.load(page(`<main><p>Total <span x-text="${long}"></span></p></main>`)))).not.toContain("client_binding");
    expect(detectHydrationSuspectShapes(cheerio.load(page(`<main><p>Total <span x-text="price_x"></span></p></main>`)))).toContain("client_binding");
  });

  it("a failing pass is counted with its error (fail-open is not silent)", () => {
    const before = getCompletenessDiagnostics().failures;
    const broken = Object.assign(() => { throw new Error("boom"); }, { root: () => { throw new Error("detector exploded\nsecond line"); } });
    expect(detectHydrationSuspectShapes(broken as never)).toEqual([]);
    const after = getCompletenessDiagnostics();
    expect(after.failures).toBe(before + 1);
    expect(after.lastError).toBe("detector exploded second line");
  });
});
