/**
 * 0.9.58 lane R (ticket F2): the structured content_ok verdict an in-process
 * caller (novada_research) reads from novada_extract — withContentOk /
 * recordContentOk in extract.ts. Real extract pipeline, axios mocked (no
 * network). The verdict is the value extract computes (its one content_ok
 * assignment), never the `content_ok:` header text.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import axios from "axios";
import { novadaExtract, withContentOk, recordContentOk } from "../../src/tools/extract.js";
import { clearCache } from "../../src/_core/session-cache.js";
import { isToolFailure } from "../../src/_core/errors.js";

vi.mock("axios");
const mockedAxios = vi.mocked(axios);
const API_KEY = "test-key-0958-content-ok";

const ARTICLE_HTML = `<html><head><title>Python 3.15.0 final is here</title></head><body><article>${"<p>Python 3.15 is the latest stable release. Its headline features include lazy imports, a frozendict builtin and a faster interpreter, according to the official release notes.</p>".repeat(12)}</article></body></html>`;
const resp = (data: string, headers: Record<string, string> = { "content-type": "text/html" }) =>
  ({ data, status: 200, headers, config: {} as never, statusText: "OK" });

beforeEach(() => {
  vi.clearAllMocks();
  clearCache();
});

describe("0958 F2 — extract's structured content_ok verdict for in-process callers", () => {
  it("a live article → content_ok:true, and the text is exactly what novadaExtract returns", async () => {
    mockedAxios.get.mockResolvedValue(resp(ARTICLE_HTML));
    const { value, contentOk } = await withContentOk(() => novadaExtract({ url: "https://article.example.org/a", format: "markdown" }, API_KEY));
    expect(isToolFailure(value)).toBe(false);
    expect(value).toContain("lazy imports");
    expect(contentOk).toBe(true);
  });

  it("a cache hit (only content_ok:true live results are ever cached) → content_ok:true, no second fetch", async () => {
    mockedAxios.get.mockResolvedValue(resp(ARTICLE_HTML));
    const url = "https://article.example.org/cached";
    const first = await withContentOk(() => novadaExtract({ url, format: "markdown" }, API_KEY));
    expect(first.contentOk).toBe(true);
    const fetches = mockedAxios.get.mock.calls.length;
    const second = await withContentOk(() => novadaExtract({ url, format: "markdown" }, API_KEY));
    expect(mockedAxios.get.mock.calls.length).toBe(fetches);
    expect(second.contentOk).toBe(true);
  });

  it("Google's 200 bot-check page on the static route → content_ok:false (a non-failure research must not count full)", async () => {
    mockedAxios.get.mockResolvedValue(resp("<html><head><title></title></head><body><div>Our systems have detected unusual traffic from your computer network.</div></body></html>"));
    const { value, contentOk } = await withContentOk(() => novadaExtract({ url: "https://botcheck.example.org/p", format: "markdown" }, API_KEY));
    if (isToolFailure(value)) {
      expect(contentOk).not.toBe(true); // a failure never carries an ok verdict
    } else {
      expect(contentOk).toBe(false);
    }
  });

  // Review M1: a raw text/markdown/JSON passthrough prints no content_ok, but it records a
  // verdict (non-empty and not a boilerplate stub), so research does not drop RFC .txt files,
  // raw .md files or llms.txt. The visible passthrough output is unchanged (no content_ok line).
  it.each([
    ["an on-topic .txt (text/plain)", true, "notes.txt", "text/plain; charset=utf-8", "Python 3.15 release notes.\nLazy imports and a frozendict builtin are the headline features.\n"],
    ["a raw .md (text/markdown)", true, "README.md", "text/markdown", "# Python 3.15\n\nPython 3.15 is the latest stable release, with lazy imports.\n"],
    ["a JSON body (application/json)", true, "latest.json", "application/json", JSON.stringify({ version: "3.15.0", summary: "Python 3.15 is the latest stable release." })],
    ["an empty text/plain body", false, "empty.txt", "text/plain", ""],
    ["a \"502 Bad Gateway\" text body", false, "bad.txt", "text/plain", "502 Bad Gateway"],
    ["a cookie-wall text body", false, "cookies.md", "text/markdown", "We use cookies to improve your experience. Accept all or manage preferences."],
  ])("raw passthrough: %s → content_ok:%s, output format unchanged", async (_label, expected, file, type, body) => {
    mockedAxios.get.mockResolvedValue(resp(body, { "content-type": type }));
    const { value, contentOk } = await withContentOk(() => novadaExtract({ url: `https://raw.example.org/${file}`, format: "markdown" }, API_KEY));
    expect(isToolFailure(value)).toBe(false);
    expect(value).not.toContain("content_ok");
    expect(contentOk).toBe(expected);
  });

  it("a failure before any verdict line gives no verdict (null)", async () => {
    mockedAxios.get.mockRejectedValue(Object.assign(new Error("getaddrinfo ENOTFOUND nowhere.example.org"), { code: "ENOTFOUND" }));
    const { value, contentOk } = await withContentOk(() => novadaExtract({ url: "https://nowhere.example.org/x", format: "markdown", render: "static" }, API_KEY));
    expect(isToolFailure(value)).toBe(true);
    expect(contentOk).toBeNull();
  });

  it("each call has its own verdict — concurrent calls never see each other's", async () => {
    const results = await Promise.all([true, false, true, false].map((v, i) =>
      withContentOk(async () => {
        await new Promise((r) => setTimeout(r, (4 - i) * 5));
        recordContentOk(v);
        return i;
      }),
    ));
    expect(results.map((r) => r.contentOk)).toEqual([true, false, true, false]);
    expect(results.map((r) => r.value)).toEqual([0, 1, 2, 3]);
  });

  it("outside withContentOk, recording is a no-op (plain novada_extract calls are unchanged)", async () => {
    expect(() => recordContentOk(true)).not.toThrow();
    mockedAxios.get.mockResolvedValue(resp(ARTICLE_HTML));
    const out = await novadaExtract({ url: "https://article.example.org/plain", format: "markdown" }, API_KEY);
    expect(out).toContain("content_ok:true");
  });
});
