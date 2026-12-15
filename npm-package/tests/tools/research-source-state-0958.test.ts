/**
 * 0.9.58 lane R (ticket F2): novada_research full/snippet honesty.
 *
 * Production 0.9.57 post-deploy P5: three sources read through a Google
 * redirect came back from novada_extract as Google's interstitial ("Anfrage
 * wird verifiziert …"), content_ok:true and not a tool failure. Their sections
 * fell back to the search snippet ("— snippet"), yet the header said
 * "4 full + 1 snippet-only" and the Sources table said "full content extracted"
 * for them: the counts/notes and the section tags were decided by two different
 * rules.
 *
 * Contract pinned here: ONE per-source state decides the header count, the
 * phase-3 progress message, the Sources-table note, the section tag and the
 * agent_instruction `sources:` count. A source is full only when its extract
 * was not a failure, gave content_ok:true through extract's STRUCTURED verdict
 * (recordContentOk, read by research through withContentOk — never the
 * `content_ok:` header text), and its section presents page text.
 *
 * novada_extract is mocked at the module boundary (no network). The double
 * gives its verdict the way extract does, through recordContentOk; before
 * 0.9.58 that export does not exist and the double gives none.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import axios from "axios";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { toolFailure } from "../../src/_core/errors.js";

interface Read { text: string; contentOk?: boolean }

const state = vi.hoisted(() => ({
  calls: [] as string[],
  impl: (_url: string): { text: string; contentOk?: boolean } => {
    throw new Error("extract impl not set");
  },
}));

vi.mock("axios");
vi.mock("../../src/tools/extract.js", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const record = real.recordContentOk as ((ok: boolean) => void) | undefined;
  return {
    ...real,
    novadaExtract: vi.fn(async (p: { url: string }) => {
      state.calls.push(p.url);
      const r = state.impl(p.url);
      if (r.contentOk !== undefined) record?.(r.contentOk);
      return r.text;
    }),
  };
});

const { novadaResearch } = await import("../../src/tools/research.js");
const mockedAxios = vi.mocked(axios);

const realNow = Date.now.bind(Date);
let clockShift = 0;
let nowSpy: MockInstance | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  state.calls = [];
  clockShift += 11 * 60_000; // past the search cache TTL: every test searches afresh
  const shift = clockShift;
  nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + shift);
});
afterEach(() => {
  nowSpy?.mockRestore();
});

const here = path.dirname(fileURLToPath(import.meta.url));
interface FixtureRow { title: string; link: string; description: string }
const fixture = JSON.parse(
  readFileSync(path.join(here, "../fixtures/0957/google-redirect-0957.json"), "utf8"),
) as { samples: Record<string, { rows: FixtureRow[] }> };

const QUESTION = "What is the latest stable Python release and what are its headline features?";
const isWrapper = (u: string) => {
  try {
    const p = new URL(u);
    return /^(?:www\.)?google\.(?:com|[a-z]{2}|(?:com|co)\.[a-z]{2})$/.test(p.hostname) && (p.pathname === "/url" || p.pathname === "/goto");
  } catch {
    return false;
  }
};

const page = (url: string, body: string) =>
  [`## Extracted Content`, `url: ${url}`, `mode: static | source: live`, ``, `---`, ``, body].join("\n");
const ARTICLE = "Python 3.15 is the latest stable release. Its headline features include lazy imports, a frozendict builtin and a faster interpreter, according to the official release notes.";
/** What the P4/P5 redirect reads returned on 0.9.57 (static tier, content_ok:true). */
const INTERSTITIAL = ["Anfrage wird verifiziert", "", "Du kannst in wenigen Sekunden fortfahren.", "", "Weiter"].join("\n");
/** An archive copy: real, on-topic prose, but extract says content_ok:false (not the live page). */
const ARCHIVE_SENTENCE = "Python 3.13 was the latest stable release when this archived copy was captured, and its headline features included a new interactive interpreter.";
const THIN = "Python release.";
const failure = (url: string) =>
  toolFailure([`## Extract Failed`, `url: ${url}`, ``, `Error: Request failed with status code 403`, ``, `## Agent Action`, `agent_instruction: status:failed`].join("\n"));

const ok = (url: string, body = ARTICLE): Read => ({ text: page(url, body), contentOk: true });

/** Fixture 023 upstream (P5's shape: 3 url-less Google redirects + 2 direct); Google's own endpoints unreachable. */
function setup(): { wrappers: number; direct: string[] } {
  const rows = fixture.samples.q023_research.rows;
  mockedAxios.post.mockResolvedValue({
    data: { code: 0, data: { data: { json: [{ rest: { organic: rows.map((r) => ({ title: r.title, link: r.link, description: r.description || `${r.title} — Python release notes.` })) } }] } } },
    status: 200, headers: {}, config: {} as never, statusText: "OK",
  });
  mockedAxios.get.mockImplementation(async (url: string, config?: { maxRedirects?: number }) => {
    if (url.startsWith("https://www.google.com/") && config?.maxRedirects === 0) return { status: 200, headers: {}, data: "<html>Anfrage wird verifiziert</html>" };
    throw new Error(`unexpected axios.get(${url})`);
  });
  const direct = rows.filter((r) => !isWrapper(r.link) && !r.link.includes("google.com.hk/url")).map((r) => r.link);
  return { wrappers: rows.length - direct.length, direct };
}

interface Row { title: string; url: string; note: string }
function sourceRows(out: string): Row[] {
  const start = out.indexOf("| # | Title | URL | Notes |");
  expect(start).toBeGreaterThanOrEqual(0);
  const res: Row[] = [];
  for (const l of out.slice(start).split("\n").slice(2)) {
    if (!l.startsWith("| ")) break;
    const c = l.slice(2, -2).split(" | ");
    res.push({ title: c[1], url: c[2], note: c[3] });
  }
  return res;
}

interface Report {
  out: string;
  rows: Row[];
  tags: Array<{ n: number; tag: string; body: string }>;
  header: [number, number];
  progress: [number, number];
  instructionSources: number;
}

async function run(impl: (url: string) => Read): Promise<Report> {
  state.impl = impl;
  const progress: string[] = [];
  const out = await novadaResearch({ question: QUESTION, depth: "quick" } as never, "test-key-0958-lane-r", async (p) => {
    if (p.message) progress.push(p.message);
  });
  const h = /\*\*sources_extracted\*\*: (\d+) full \+ (\d+) snippet-only/.exec(out);
  expect(h, "header line keeps its shape").not.toBeNull();
  const pm = progress.map((m) => /^Extracted (\d+) full source\(s\), (\d+) snippet-only$/.exec(m)).find((m) => m !== null);
  expect(pm, "phase-3 progress message keeps its shape").toBeTruthy();
  const ai = /agent_instruction: status:\w+ \|.* \| sources:(\d+) \|/.exec(out);
  expect(ai).not.toBeNull();
  const material = out.slice(out.indexOf("## Researched source material for:"), out.indexOf("\n## Key Findings"));
  const parts = material.split(/^(?=### \[\d+\] )/m).slice(1);
  const tags = parts.map((p) => {
    const m = /^### \[(\d+)\] .* — (extracted|snippet)$/m.exec(p);
    expect(m, `section header shape: ${p.split("\n")[0]}`).not.toBeNull();
    return { n: Number(m![1]), tag: m![2], body: p };
  });
  return {
    out,
    rows: sourceRows(out),
    tags,
    header: [Number(h![1]), Number(h![2])],
    progress: [Number(pm![1]), Number(pm![2])],
    instructionSources: Number(ai![1]),
  };
}

/** The four outputs (plus agent_instruction sources:) agree for every source. */
function expectAgreement(r: Report): number {
  expect(r.tags.map((t) => t.n)).toEqual(r.rows.map((_, i) => i + 1));
  r.rows.forEach((row, i) => {
    expect(row.note === "full content extracted", `[${i + 1}] note "${row.note}" vs section tag "${r.tags[i].tag}"`).toBe(r.tags[i].tag === "extracted");
  });
  const full = r.rows.filter((row) => row.note === "full content extracted").length;
  expect(r.header, "header count").toEqual([full, r.rows.length - full]);
  expect(r.progress, "progress message").toEqual([full, r.rows.length - full]);
  expect(r.instructionSources, "agent_instruction sources:").toBe(full);
  return full;
}

const viaRedirect = (r: Report) => r.rows.map((row, i) => ({ row, tag: r.tags[i] })).filter((x) => x.row.url.startsWith("via Google redirect: "));

describe("0958 F2 — novada_research: one per-source state decides every full/snippet label and count", () => {
  it("P5 shape: 3 redirect reads return Google's interstitial with content_ok:true and fall back to the snippet → snippet-only everywhere (1 full + 4 snippet-only)", async () => {
    const { direct } = setup();
    const r = await run((url) => (isWrapper(url) ? ok(url, INTERSTITIAL) : url === direct[0] ? ok(url) : { text: failure(url) }));
    expect(r.rows).toHaveLength(5);
    expect(expectAgreement(r)).toBe(1);
    expect(r.header).toEqual([1, 4]);
    const redirected = viaRedirect(r);
    expect(redirected).toHaveLength(3);
    for (const { row, tag } of redirected) {
      expect(row.note).not.toBe("full content extracted");
      expect(row.note.startsWith("snippet only")).toBe(true);
      expect(tag.tag).toBe("snippet");
    }
    expect(r.out).not.toContain("wenigen Sekunden");
  });

  it("mirror — grounded content_ok:true reads stay 'full content extracted' / '— extracted' and count as full (5 full + 0 snippet-only)", async () => {
    setup();
    const r = await run((url) => ok(url));
    expect(expectAgreement(r)).toBe(5);
    for (const row of r.rows) expect(row.note).toBe("full content extracted");
    for (const t of r.tags) {
      expect(t.tag).toBe("extracted");
      expect(t.body).toContain("lazy imports");
    }
    expect(r.out).toContain("material:grounded");
  });

  it("mirror — a failed extract stays 'snippet only' (2 full + 3 snippet-only)", async () => {
    setup();
    const r = await run((url) => (isWrapper(url) ? { text: failure(url) } : ok(url)));
    expect(expectAgreement(r)).toBe(2);
    for (const { row, tag } of viaRedirect(r)) {
      expect(row.note).toBe("snippet only");
      expect(tag.tag).toBe("snippet");
    }
  });

  it("an archive copy (content_ok:false non-failure, on-topic prose) counts snippet-only and its body is not presented as the source", async () => {
    const { direct } = setup();
    const r = await run((url) => (url === direct[0] ? { text: page(url, ARCHIVE_SENTENCE), contentOk: false } : ok(url)));
    expect(expectAgreement(r)).toBe(4);
    const i = r.rows.findIndex((row) => row.url === direct[0]);
    expect(i).toBeGreaterThanOrEqual(0);
    expect(r.rows[i].note).toBe("snippet only");
    expect(r.tags[i].tag).toBe("snippet");
    expect(r.out).not.toContain("archived copy was captured");
  });

  it("a thin page (content_ok:false non-failure) counts snippet-only", async () => {
    const { direct } = setup();
    const r = await run((url) => (url === direct[1] ? { text: page(url, THIN), contentOk: false } : ok(url)));
    expect(expectAgreement(r)).toBe(4);
    const i = r.rows.findIndex((row) => row.url === direct[1]);
    expect(r.rows[i].note).toBe("snippet only");
    expect(r.tags[i].tag).toBe("snippet");
  });

  it("fail closed — an extract that gives no content_ok verdict is never counted full (0 full + 5 snippet-only)", async () => {
    setup();
    const r = await run((url) => ({ text: page(url, ARTICLE) }));
    expect(expectAgreement(r)).toBe(0);
    expect(r.header).toEqual([0, 5]);
    for (const t of r.tags) expect(t.tag).toBe("snippet");
  });

  it("mix of all five states in one call: grounded, interstitial, archive copy, thin page, failure → 1 full + 4 snippet-only, every output agrees", async () => {
    const { direct } = setup();
    let w = 0;
    const byWrapper = new Map<string, number>();
    const r = await run((url) => {
      if (isWrapper(url)) {
        if (!byWrapper.has(url)) byWrapper.set(url, w++);
        const k = byWrapper.get(url)!;
        if (k === 0) return ok(url, INTERSTITIAL);
        if (k === 1) return { text: page(url, ARCHIVE_SENTENCE), contentOk: false };
        return { text: page(url, THIN), contentOk: false };
      }
      return url === direct[0] ? ok(url) : { text: failure(url) };
    });
    expect(byWrapper.size).toBe(3);
    expect(expectAgreement(r)).toBe(1);
    expect(r.header).toEqual([1, 4]);
    const fullRow = r.rows.findIndex((row) => row.note === "full content extracted");
    expect(r.rows[fullRow].url).toBe(direct[0]);
    expect(r.out).not.toContain("archived copy was captured");
    expect(r.out).not.toContain("wenigen Sekunden");
  });

  it("still one extract call per source — reading the verdict adds no paid call", async () => {
    setup();
    await run((url) => ok(url));
    expect(state.calls).toHaveLength(5);
    expect(new Set(state.calls).size).toBe(5);
  });
});
