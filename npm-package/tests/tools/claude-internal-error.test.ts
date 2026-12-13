/**
 * Claude surface — round 9 (R5-1): an error that did not come from the network is reported as an
 * internal fault (reason "internal", no "try again later"), never as "the connection to the site
 * failed", and its real cause is written to the server log.
 *
 * The resolution failures are real: node:module's createRequire is wrapped so that requiring the named
 * dependency asks Node's own resolver for a package that does not exist — a genuine MODULE_NOT_FOUND,
 * thrown on the same lazy first-use path as a dependency missing from an install. Each row re-imports
 * the source modules (vi.resetModules) so a dependency loaded by an earlier row is not cached.
 * Mirror rows: real transport failures (an AxiosError, a bare socket error) stay "network".
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import axios, { AxiosError, type AxiosAdapter } from "axios";
import { createRequire } from "node:module";

const KEY = "fixture-api-key-0123456789"; // gitleaks:allow — synthetic test fixture, not a real key
const MISSING_SUFFIX = "-forced-missing-r9";

const forced = vi.hoisted(() => ({ moduleId: null as string | null, pdfParser: false }));

vi.mock("node:module", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:module")>();
  const createRequire = (from: string | URL) => {
    const req = real.createRequire(from);
    const target = (id: string) => (id === forced.moduleId ? `${id}${MISSING_SUFFIX}` : id);
    const resolve = Object.assign((id: string, opts?: { paths?: string[] }) => req.resolve(target(id), opts), { paths: req.resolve.paths });
    return Object.assign((id: string) => req(target(id)), { resolve, cache: req.cache, main: req.main, extensions: req.extensions });
  };
  return { ...real, default: { ...real, createRequire }, createRequire };
});

// The PDF parser is loaded with a dynamic import(); its row forces the same real resolver error on that path.
vi.mock("../../src/utils/pdf.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/utils/pdf.js")>();
  return {
    ...real,
    extractPdf: async (...args: Parameters<typeof real.extractPdf>) => {
      if (forced.pdfParser) createRequire(import.meta.url)(`pdf-parse${MISSING_SUFFIX}`);
      return real.extractPdf(...args);
    },
  };
});

const ARTICLE = `<!doctype html><html><head><title>Release notes 1.2</title></head><body><main><h1>Release notes 1.2</h1>${"<p>This release fixes the import dialog, speeds up search on large folders, and adds a dark theme that follows the system setting. Thanks to everyone who reported issues.</p>".repeat(4)}<a href="/notes/1.1">Older notes</a></main></body></html>`;
const PDF_HEAD = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n", "latin1");
// R4-F3 (nest-probe.mjs, round 9): on Node 22 the stack runs out at 5,000 nested <div> in cheerio's
// text walk (extractMainContent), and at 2,000 nested inline tags inside turndown (isBlank → domino's
// textContent). 1,000 of either does not overflow. Both run in well under a second.
const NESTED_DIV = "https://nested.example.com/div";
const NESTED_INLINE = "https://nested.example.com/inline";
const nested = (tag: string, depth: number) => `<!doctype html><html><head><title>nested ${tag}</title></head><body>${`<${tag}>`.repeat(depth)}deep text</body></html>`;

type Behaviour = { ct: string; body: string | Buffer } | { error: () => unknown };
const SITES: Record<string, Behaviour> = {
  "https://notes.example.com/": { ct: "text/html", body: ARTICLE },
  "https://notes.example.com/notes/1.1": { ct: "text/html", body: ARTICLE },
  "https://files.example.com/report.pdf": { ct: "application/pdf", body: PDF_HEAD },
  [NESTED_DIV]: { ct: "text/html", body: nested("div", 5000) },
  [NESTED_INLINE]: { ct: "text/html", body: nested("b", 2000) },
  "https://typeerror.example.com/": { error: () => new TypeError("Cannot read properties of undefined (reading 'headers')") },
  "https://refused.example.com/": { error: () => new AxiosError("connect ECONNREFUSED 203.0.113.9:443", "ECONNREFUSED") },
  "https://reset.example.com/": { error: () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) },
};
const adapter: AxiosAdapter = async (config) => {
  const site = SITES[String(config.url)];
  if (!site) throw new AxiosError("Request failed with status code 404", "ERR_BAD_RESPONSE", config, {}, { status: 404, data: "", headers: {}, config, statusText: "404" } as never);
  if ("error" in site) throw site.error();
  return { data: site.body, status: 200, statusText: "200", headers: { "content-type": site.ct }, config, request: { res: { responseUrl: String(config.url) } } } as never;
};

const original = axios.defaults.adapter;
let logged: string[];
beforeEach(() => {
  axios.defaults.adapter = adapter;
  forced.moduleId = null;
  forced.pdfParser = false;
  logged = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
  vi.resetModules();
});
afterEach(() => { axios.defaults.adapter = original; vi.restoreAllMocks(); });

/** The claude surface: dispatch under the direct fetch policy, from freshly imported modules. */
async function claude(tool: string, args: Record<string, unknown>): Promise<string> {
  const { dispatch } = await import("../../src/core.js");
  const { withFetchPolicy, DIRECT_FETCH_POLICY } = await import("../../src/utils/fetch-policy.js");
  return withFetchPolicy(DIRECT_FETCH_POLICY, () => dispatch(tool, args, KEY));
}
const parse = (out: string) => JSON.parse(out.replace(/^[^{]*/, ""));

function expectInternal(js: Record<string, unknown>, cause: RegExp): void {
  expect(js.status, JSON.stringify(js)).toBe("failed");
  expect(js.reason_code).toBe("internal");
  expect(js.reason).toMatch(/internal error .*not a problem with the site/);
  expect(js.agent_instruction).toMatch(/internal error in the Novada service/);
  expect(js.agent_instruction).toMatch(/do not retry the same URL/);
  expect(String(js.reason) + String(js.agent_instruction)).not.toMatch(/later|connection/i);
  const line = logged.find((l) => l.includes("[novada-mcp] plain reader: internal error"));
  expect(line, `server log: ${JSON.stringify(logged)}`).toBeDefined();
  expect(line).toMatch(cause);
}

describe("R5-1 — a forced module-resolution failure is an honest internal error on claude", () => {
  const rows: Array<[string, string]> = [
    ["@mixmark-io/domino (turndown's DOM, first parse)", "@mixmark-io/domino"],
    ["cheerio-select (findIn's selector engine, first use)", "cheerio-select"],
  ];
  for (const [label, id] of rows) {
    it(`extract: ${label} → internal, cause logged`, async () => {
      forced.moduleId = id;
      const js = parse(await claude("novada_extract", { url: "https://notes.example.com/", format: "json" }));
      expectInternal(js, new RegExp(`MODULE_NOT_FOUND.*${id.replace(/[/.-]/g, "\\$&")}${MISSING_SUFFIX}`, "s"));
    }, 60_000);
  }

  it("extract (markdown text output) names the internal error, with no retry-later", async () => {
    forced.moduleId = "@mixmark-io/domino";
    const out = await claude("novada_extract", { url: "https://notes.example.com/" });
    expect(out).toMatch(/reason: the service hit an internal error while processing the page \(not a problem with the site\)/);
    expect(out).not.toMatch(/connection to the site failed|trying again later/);
  }, 60_000);

  it("extract: the PDF parser failing to load → internal (not 'unreadable file')", async () => {
    forced.pdfParser = true;
    const js = parse(await claude("novada_extract", { url: "https://files.example.com/report.pdf", format: "json" }));
    expectInternal(js, /MODULE_NOT_FOUND.*pdf-parse-forced-missing-r9/s);
  }, 60_000);

  it("extract: a TypeError inside the reader → internal, cause logged", async () => {
    const js = parse(await claude("novada_extract", { url: "https://typeerror.example.com/", format: "json" }));
    expectInternal(js, /TypeError: Cannot read properties of undefined/);
  }, 60_000);

  it("crawl: a TypeError on the root read → internal, cause logged", async () => {
    const js = parse(await claude("novada_crawl", { url: "https://typeerror.example.com/", format: "json" }));
    expectInternal(js, /TypeError: Cannot read properties of undefined/);
  }, 60_000);

  it("map: a TypeError on the root read → internal, cause logged", async () => {
    const out = await claude("novada_map", { url: "https://typeerror.example.com/" });
    expect(out).toMatch(/the service hit an internal error while processing the page/);
    expect(out).not.toMatch(/connection to the site failed|trying again later/);
    expect(logged.some((l) => /plain reader: internal error.*TypeError/s.test(l)), JSON.stringify(logged)).toBe(true);
  }, 60_000);
});

describe("R4-F3 — a page nested too deeply for the converters is an internal error, not 'the connection to the site failed'", () => {
  // The fixture served such a page once and in full (verifier round 4): the stack ran out in our own
  // processing, so the honest reason is internal. Depths overflow on Node 22 with margin (see NESTED_*),
  // instead of the verifier's 128 KB page, which costs ~14 s of CPU before it overflows.
  const rows: Array<[string, string, RegExp]> = [
    ["5,000 nested <div> (cheerio's text walk)", NESTED_DIV, /RangeError: Maximum call stack size exceeded/],
    ["2,000 nested <b> (turndown: isBlank → domino textContent)", NESTED_INLINE, /RangeError: Maximum call stack size exceeded[\s\S]*domino/],
  ];
  for (const [label, url, cause] of rows) {
    it(`extract: ${label} → internal, the RangeError logged`, async () => {
      const js = parse(await claude("novada_extract", { url, format: "json" }));
      expectInternal(js, cause);
    }, 120_000);
  }
});

describe("R5-1 class — crawl converts pages outside its per-page catch: a missing module is thrown, never 'retry later'", () => {
  it("crawl with domino missing → the neutral final error (no retry, no 'connection'), original kept as cause", async () => {
    forced.moduleId = "@mixmark-io/domino";
    const err = await claude("novada_crawl", { url: "https://notes.example.com/", format: "json" }).then(() => null, (e: unknown) => e);
    const e = err as { message?: string; agent_instruction?: string; retryable?: boolean; cause?: { code?: string } } | null;
    expect(e, "crawl should throw").not.toBeNull();
    expect(`${e?.message} ${e?.agent_instruction}`).not.toMatch(/later|connection/i);
    expect(e?.retryable).toBe(false);
    expect(e?.cause?.code).toBe("MODULE_NOT_FOUND");
  }, 60_000);
});

describe("R5-1 mirror — real transport failures are still 'network' (retry later), and nothing is logged as internal", () => {
  const rows: Array<[string, string]> = [
    ["an AxiosError (ECONNREFUSED, no response)", "https://refused.example.com/"],
    ["a bare socket error (ECONNRESET)", "https://reset.example.com/"],
  ];
  for (const [label, url] of rows) {
    it(`extract: ${label} → network`, async () => {
      const js = parse(await claude("novada_extract", { url, format: "json" }));
      expect(js.reason_code, JSON.stringify(js)).toBe("network");
      expect(js.reason).toMatch(/the connection to the site failed/);
      expect(js.agent_instruction).toMatch(/trying again later may work/);
      expect(logged.some((l) => l.includes("plain reader: internal error"))).toBe(false);
    }, 60_000);
  }

  it("the page still reads normally when nothing is forced", async () => {
    const js = parse(await claude("novada_extract", { url: "https://notes.example.com/", format: "json" }));
    expect(js.status, JSON.stringify(js)).toBe("ok");
    expect(js.content).toMatch(/Release notes 1\.2/);
  }, 60_000);
});
