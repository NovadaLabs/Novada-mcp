/**
 * monitoring/docs-drift/extract.mjs
 *
 * Turn one GitBook page's markdown into numbered lines tagged as code or prose,
 * plus the list of fenced code blocks. Rules never parse markdown themselves.
 *
 * GitBook markup handled here (extend THIS file when GitBook changes shape,
 * never the rules):
 *   - fenced blocks (``` and ~~~, any indent, any length >= 3), including the
 *     ones GitBook nests inside {% stepper %}/{% step %}, {% tabs %}/{% tab %}
 *     and {% code %} wrappers — the wrappers are plain lines around the fence;
 *   - <pre><code>…</code></pre> HTML blocks (treated as code);
 *   - HTML character references (&#x3D; &#61; &amp; …), decoded before any
 *     rule sees the text, so an escaped "=" or "?" cannot hide a finding.
 * A page that cannot be parsed (no "# " title, unclosed fence) yields
 * `errors`, which the runner reports as R5 — never as "no findings".
 */

const NAMED_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

export function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, ref) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, ref) ? NAMED_ENTITIES[ref] : whole;
  });
}

const FENCE_RE = /^(\s*)(`{3,}|~{3,})\s*([^\s`]*)?.*$/;

/**
 * @param {string} markdown
 * @returns {{lines: Array<{n: number, text: string, kind: "code"|"prose", block: number|null}>, blocks: Array<{id: number, lang: string, startLine: number, endLine: number, text: string}>, errors: string[]}}
 */
export function extractPage(markdown) {
  const errors = [];
  const raw = String(markdown ?? "").replace(/\r\n?/g, "\n").split("\n");
  const lines = [];
  const blocks = [];
  let open = null; // { char, len, id, lang, startLine, html: boolean }

  const closeBlock = (endLine) => {
    const body = lines.filter((l) => l.block === open.id).map((l) => l.text).join("\n");
    blocks.push({ id: open.id, lang: open.lang, startLine: open.startLine, endLine, text: body });
    open = null;
  };

  for (let i = 0; i < raw.length; i += 1) {
    const n = i + 1;
    const text = decodeEntities(raw[i]);
    if (open && !open.html) {
      const m = text.match(FENCE_RE);
      if (m && m[2][0] === open.char && m[2].length >= open.len && !(m[3] || "").length) {
        closeBlock(n);
        continue;
      }
      lines.push({ n, text, kind: "code", block: open.id });
      continue;
    }
    if (open && open.html) {
      const end = text.indexOf("</pre>");
      lines.push({ n, text: end === -1 ? text : text.slice(0, end), kind: "code", block: open.id });
      if (end !== -1) closeBlock(n);
      continue;
    }
    const fence = text.match(FENCE_RE);
    if (fence) {
      open = { char: fence[2][0], len: fence[2].length, id: blocks.length + 1, lang: (fence[3] || "").toLowerCase(), startLine: n, html: false };
      continue;
    }
    const pre = text.match(/<pre[^>]*>\s*(?:<code[^>]*>)?(.*)$/i);
    if (pre) {
      open = { char: "<", len: 0, id: blocks.length + 1, lang: "html-pre", startLine: n, html: true };
      const rest = pre[1];
      const end = rest.indexOf("</pre>");
      lines.push({ n, text: end === -1 ? rest : rest.slice(0, end), kind: "code", block: open.id });
      if (end !== -1) closeBlock(n);
      continue;
    }
    lines.push({ n, text, kind: "prose", block: null });
  }
  if (open) {
    errors.push(`unclosed code block opened at line ${open.startLine}`);
    closeBlock(raw.length);
  }
  if (!raw.some((l) => /^#\s+\S/.test(l))) {
    errors.push('no "# " page title — not a GitBook page in markdown form');
  }
  return { lines, blocks, errors };
}
