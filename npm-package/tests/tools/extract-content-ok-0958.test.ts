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

  it("a raw text/plain passthrough gives NO verdict (null) — extract computes no content_ok there", async () => {
    mockedAxios.get.mockResolvedValue(resp("Python 3.15 release notes. Lazy imports and a frozendict builtin.", { "content-type": "text/plain" }));
    const { value, contentOk } = await withContentOk(() => novadaExtract({ url: "https://raw.example.org/notes.txt", format: "markdown" }, API_KEY));
    expect(isToolFailure(value)).toBe(false);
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
