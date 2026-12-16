/**
 * 0.9.58 lane R (review M1): raw sources keep their full/snippet honesty.
 *
 * Real novada_research + real novada_extract; only the network layer (axios) is
 * mocked. A raw text/plain, text/markdown or JSON page prints no content_ok, so
 * d1de531 gave it no verdict and research cited every such source by its
 * snippet (RFC .txt files, raw .md files, llms.txt). extract now records a
 * verdict for those returns too: usable when the body is non-empty and not a
 * boilerplate stub. Pinned on one five-source research call, in both
 * directions: readable HTML, PDF, .txt, .md and JSON sources all count full
 * (bf5d4cd parity); an empty .txt and a "502 Bad Gateway" .md count
 * snippet-only. Every label and count agrees.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import axios from "axios";
import { clearCache } from "../../src/_core/session-cache.js";
import { novadaResearch } from "../../src/tools/research.js";

vi.mock("axios");
const mockedAxios = vi.mocked(axios);

const realNow = Date.now.bind(Date);
let clockShift = 0;
let nowSpy: MockInstance | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  clearCache();
  clockShift += 11 * 60_000; // past the search cache TTL: every test searches afresh
  const shift = clockShift;
  nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + shift);
});
afterEach(() => {
  nowSpy?.mockRestore();
});

const QUESTION = "What is the latest stable Python release and what are its headline features?";
const PROSE = [
  "Python 3.15 is the latest stable release of the Python programming language.",
  "Its headline features include lazy imports, a frozendict builtin and a faster interpreter.",
  "The release also improves error messages and ships an updated interactive interpreter.",
  "Python 3.15 is supported with bug fixes for two years and with security fixes for five years.",
];

/** A minimal, valid one-page PDF (Helvetica, one text line per entry). */
function makePdf(lines: string[]): Buffer {
  const esc = (t: string) => t.replace(/[\\()]/g, (c) => `\\${c}`);
  const content = `BT /F1 11 Tf 14 TL 50 760 Td ${lines.map((l) => `(${esc(l)}) Tj T*`).join(" ")} ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

type Body = { data: unknown; type: string };
const SOURCES = {
  html: "https://docs.example.org/whatsnew/3.15.html",
  pdf: "https://docs.example.org/python-3.15-release.pdf",
  txt: "https://text.example.org/python-3.15-notes.txt",
  md: "https://raw.example.org/python/README.md",
  json: "https://api.example.org/python/latest.json",
} as const;
type Kind = keyof typeof SOURCES;

const READABLE: Record<Kind, Body> = {
  html: { type: "text/html", data: `<html><head><title>What's new in Python 3.15</title></head><body><article>${PROSE.map((s) => `<p>${s}</p>`).join("")}</article></body></html>` },
  pdf: { type: "application/pdf", data: makePdf(PROSE) },
  txt: { type: "text/plain; charset=utf-8", data: `Python 3.15 release notes\n\n${PROSE.join("\n")}\n` },
  md: { type: "text/markdown", data: `# Python 3.15\n\n${PROSE.join(" ")}\n\n## Install\n\nSee the downloads page.\n` },
  json: { type: "application/json", data: { version: "3.15.0", summary: PROSE.slice(0, 2).join(" "), support: PROSE[3] } },
};

function setup(bodies: Record<Kind, Body>) {
  const kinds = Object.keys(SOURCES) as Kind[];
  mockedAxios.post.mockResolvedValue({
    data: { code: 0, data: { data: { json: [{ rest: { organic: kinds.map((k) => ({ title: `Python 3.15 (${k})`, url: SOURCES[k], description: `Python 3.15 release notes and headline features (${k}).` })) } }] } } },
    status: 200, headers: {}, config: {} as never, statusText: "OK",
  });
  mockedAxios.get.mockImplementation(async (url: string) => {
    const k = kinds.find((x) => SOURCES[x] === url);
    if (!k) throw Object.assign(new Error(`unexpected axios.get(${url})`), { isAxiosError: true, response: { status: 404 } });
    return { data: bodies[k].data, status: 200, headers: { "content-type": bodies[k].type }, config: {} as never, statusText: "OK" };
  });
}

interface Row { url: string; note: string }
async function run(): Promise<{ out: string; header: [number, number]; rows: Row[]; tags: string[] }> {
  const out = await novadaResearch({ question: QUESTION, depth: "quick" } as never, "test-key-0958-raw");
  const h = /\*\*sources_extracted\*\*: (\d+) full \+ (\d+) snippet-only/.exec(out);
  expect(h).not.toBeNull();
  const start = out.indexOf("| # | Title | URL | Notes |");
  const rows: Row[] = [];
  for (const l of out.slice(start).split("\n").slice(2)) {
    if (!l.startsWith("| ")) break;
    const c = l.slice(2, -2).split(" | ");
    rows.push({ url: c[2], note: c[3] });
  }
  const tags = [...out.matchAll(/^### \[\d+\] .* — (extracted|snippet)$/gm)].map((m) => m[1]);
  const full = rows.filter((r) => r.note === "full content extracted").length;
  expect(tags).toHaveLength(rows.length);
  rows.forEach((r, i) => expect(r.note === "full content extracted", `${r.url}: "${r.note}" vs "${tags[i]}"`).toBe(tags[i] === "extracted"));
  expect([Number(h![1]), Number(h![2])]).toEqual([full, rows.length - full]);
  return { out, header: [Number(h![1]), Number(h![2])], rows, tags };
}

const noteOf = (rows: Row[], k: Kind) => rows.find((r) => r.url === SOURCES[k])?.note;

describe("0958 review M1 — raw text/markdown/JSON sources get extract's verdict (real pipeline, network mocked)", () => {
  it("readable HTML, PDF, .txt, .md and JSON sources all count full (5 full + 0 snippet-only, bf5d4cd parity)", async () => {
    setup(READABLE);
    const r = await run();
    expect(r.rows).toHaveLength(5);
    for (const k of Object.keys(SOURCES) as Kind[]) expect(noteOf(r.rows, k), k).toBe("full content extracted");
    expect(r.header).toEqual([5, 0]);
  });

  it("mirror — an empty .txt body and a \"502 Bad Gateway\" .md body count snippet-only (3 full + 2 snippet-only)", async () => {
    setup({ ...READABLE, txt: { type: "text/plain", data: "" }, md: { type: "text/markdown", data: "502 Bad Gateway" } });
    const r = await run();
    expect(r.rows).toHaveLength(5);
    expect(noteOf(r.rows, "txt")).toBe("snippet only");
    expect(noteOf(r.rows, "md")).toBe("snippet only");
    for (const k of ["html", "pdf", "json"] as const) expect(noteOf(r.rows, k), k).toBe("full content extracted");
    expect(r.header).toEqual([3, 2]);
    expect(r.out).not.toContain("Bad Gateway");
  });
});
