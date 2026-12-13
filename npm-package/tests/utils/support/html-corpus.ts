/**
 * Round 8 (DoS class) — the corpus every differential test (old regex vs linear rewrite) runs on:
 *   1. every HTML fixture file under tests/fixtures,
 *   2. every string literal containing "<" in the existing test sources (the HTML/XML/markdown
 *      snippets the suite already pins behaviour with),
 *   3. a seeded generator of random HTML/XML fragments built from the tokens the rewritten
 *      regexes care about (openers/closers in mixed case, unclosed tags, "<>", whitespace of
 *      every class incl. non-ASCII and line terminators, backticks, entities).
 * Deterministic: the same seed gives the same cases on every machine.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const TESTS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

/** Fixture files plus string literals with "<" harvested from the test sources. */
export function fixtureCorpus(): string[] {
  const out = new Set<string>();
  for (const file of walk(TESTS_DIR)) {
    if (/\.(html?|xml)$/i.test(file)) out.add(readFileSync(file, "utf8"));
    if (!/\.(ts|mjs)$/.test(file) || file.includes(`${join("utils", "support")}`)) continue;
    const src = readFileSync(file, "utf8");
    // "…", '…' and `…` literals (no interpolation decoding — the raw text is corpus enough).
    for (const m of src.matchAll(/"((?:[^"\\\n]|\\.){2,})"|'((?:[^'\\\n]|\\.){2,})'|`((?:[^`\\]|\\.){2,})`/g)) {
      const raw = m[1] ?? m[2] ?? m[3] ?? "";
      if (!raw.includes("<")) continue;
      out.add(raw);
      // Decoded form too, so backslash escapes (newline, tab, unicode) in the sources become real characters.
      try { out.add(JSON.parse(`"${raw.replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`)); } catch { /* raw form only */ }
    }
  }
  return [...out];
}

const TOKENS = [
  "<script>", '<script type="x">', "</script>", "<SCRIPT>", "</SCRIPT>", "</script >", "<scriptx>", "<Script",
  "<style>", "</style>", "<STYLE media=x>", "</Style>", "<style",
  "<title>", "<title lang=en>", "</title>", "<TITLE>", "</TITLE>", "<titlebar>", "<title", "</title",
  "<div>", '<div class="a">', "<div", "</div>", "<DIV>", "<divx>", "<Div id=1>",
  "<p>", "<p class=x>", "</p>", "<P>", "<pre>", "</pre>", "<b>", "</b>", "<i>", "</i>", "<code>", "</code>",
  "<br>", "<li>", "</li>", "<ul>", "</ul>", "<ol>", "</ol>", '<a href="https://x.example.com/a">', "</a>",
  "<table><tr><td>", "</td></tr></table>", "<th>", "<h1>", "</h1>", "<blockquote>", "<img alt=\"a b\">",
  "<loc>", "</loc>", "<LOC>", "<loc> https://x.example.com/p </loc>", "<loc>http://y.example.org/</loc>",
  "<loc>\nhttps://x.example.com/n\n</loc>", "<url>", "</url>", "<sitemap>", "</sitemap>", "<urlset>",
  "<", ">", "<>", "</", "<!--", "-->", "<!doctype html>", "&nbsp;", "&amp;", "&lt;", "`", "``", "```",
  "[", "]", "(", ")", "*", "_", "#", "-", "+", "1. ", "\\", "~~~", "=",
  " ", "  ", "   ", "\t", "\n", "\n\n", "\r", "\r\n", "\u00a0", "\u2028", "\u2029", "\u3000", "\ufeff", "\v", "\f", "\u1680", "\u202f", "\u200a",
  "x", "hello", "a b", "Just a moment", "Attention Required", "captcha", "cf-chl", "<noscript>", "</noscript>",
  "<html>", "<body>", "</body>", "</html>", "<head>", "</head>", 'src="', "href='", '"', "'",
  '<meta name="description" content="d">', "https://x.example.com/q", "http://", "https://other.example.net/",
  // round 8 (cheerio collection rewrites): removable chrome, comments, links, table cells
  "<!-- c -->", "<!---->", "<nav>", "</nav>", "<footer>", "</footer>", "<header>", "</header>", "<header role=banner>",
  "<form>", "</form>", "<aside>", "</aside>", '<div class="sidebar">', '<span class="menu">', '<div id="cookie-banner">',
  "<svg>", "</svg>", "<iframe>", "</iframe>", "<main>", "</main>", "<article>", "</article>", "<section>", "</section>",
  '<a href="/a">link</a>', "<th>Price</th>", "<td>9</td>", "<tbody>", "<tr>", "</tr>", '<td bgcolor="red">',
];

/** mulberry32 — small, fast, seeded. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `count` random fragments of 0..maxTokens tokens each (seeded). */
export function fuzzFragments(seed: number, count: number, maxTokens = 40, tokens: readonly string[] = TOKENS): string[] {
  const r = rng(seed);
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const n = Math.floor(r() * (maxTokens + 1));
    let s = "";
    for (let j = 0; j < n; j++) s += tokens[Math.floor(r() * tokens.length)];
    out.push(s);
  }
  return out;
}

/** Corpus + fuzz, the input set of every differential row. */
export function differentialCorpus(seed: number, fuzzCount = 3000): string[] {
  return [...fixtureCorpus(), ...fuzzFragments(seed, fuzzCount)];
}
