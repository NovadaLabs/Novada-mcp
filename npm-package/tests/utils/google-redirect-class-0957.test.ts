/**
 * 0.9.57 lane A (2026-12-14 test program, P1 #1 / Q NEW-1): Google redirect
 * wrappers on ANY Google country domain must be recognised, by one class rule
 * over the host (google.com, google.<cc>, google.com.<cc>, google.co.<cc>, with
 * or without `www.`) and the path (`/url`, `/goto`) — never a growing host list.
 *
 * Root cause on 0.9.56: `GOOGLE_REDIRECT_HOSTS = new Set(["google.com",
 * "www.google.com"])` (utils/google_redirect.ts:140), so the
 * `www.google.com.hk/url?sa=p&…&pref=hkredirect&q=<nested google.com.hk/url
 * wrapper>` links Google now serves went through the resolver's fast path as if
 * they were real result URLs, with no url_unavailable flag.
 *
 * Contract under test: a wrapper is either resolved to a real destination or
 * kept with `url_unavailable: true` — never returned as if it were the
 * destination. Non-wrapper URLs (including non-redirect Google URLs) pass
 * through byte-identical with zero network calls.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import axios from "axios";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import * as googleRedirect from "../../src/utils/google_redirect.js";
import { resolveGoogleLinksInPlace, resolveSerpLinkDetailed } from "../../src/utils/google_redirect.js";

vi.mock("axios");
const mockedAxios = vi.mocked(axios);

// New in 0.9.57 — read through the namespace so this file still LOADS on the
// 0.9.56 code (the bite check reverts only production code): the predicate
// cases then fail on "not a function" instead of breaking the whole file.
const isGoogleRedirectHost = (h: string): boolean =>
  (googleRedirect as unknown as { isGoogleRedirectHost: (h: string) => boolean }).isGoogleRedirectHost(h);
const isGoogleRedirectWrapperUrl = (u: string): boolean =>
  (googleRedirect as unknown as { isGoogleRedirectWrapperUrl: (u: string) => boolean }).isGoogleRedirectWrapperUrl(u);

// The resolver keeps a per-process token cache (10 min hit / 60 s miss). The
// same real fixture token is resolved under different mocked Google behaviour
// in different tests, so every test runs on a clock 11 minutes after the
// previous one: earlier cache entries are stale, real time still flows.
const realNow = Date.now.bind(Date);
let clockShift = 0;
let nowSpy: MockInstance | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  clockShift += 11 * 60_000;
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
const rows = (name: string): FixtureRow[] => structuredClone(fixture.samples[name].rows);

const TOKEN = "CAESmwEBxCJF1-1oBoRWp4PXRm_zppict2tzgeWT7FRTjvow5SQ40E5Doa0W6xzJRXRyKmTvN5mHLf2X8teQ"; // gitleaks:allow — Google SERP redirect token from a public results fixture, not a credential

/** Google's own /goto and /url endpoints answer with no destination — the
 *  production condition behind `url_unavailable`. Anything else is a test bug. */
function mockGoogleUnresolvable() {
  mockedAxios.get.mockImplementation(async (url: string) => {
    if (url.startsWith("https://www.google.com/")) return { status: 200, headers: {}, data: "<html>no destination</html>" };
    throw new Error(`unexpected axios.get(${url})`);
  });
}

/** /goto answers a 302 to a per-token destination. */
function mockGoogleGotoResolves(dest: (token: string) => string) {
  mockedAxios.get.mockImplementation(async (url: string) => {
    if (url.startsWith("https://www.google.com/goto?url=")) {
      return { status: 302, headers: { location: dest(url.slice("https://www.google.com/goto?url=".length)) }, data: "" };
    }
    if (url.startsWith("https://www.google.com/url?")) return { status: 200, headers: {}, data: "" };
    throw new Error(`unexpected axios.get(${url})`);
  });
}

/** The class predicate used by the fixture assertions below, written
 *  independently of the production code: google.<public suffix> host (com,
 *  <cc>, com.<cc>, co.<cc>, optional www.) on /url or /goto. */
function looksLikeGoogleWrapper(u: unknown): boolean {
  if (typeof u !== "string" || u === "") return false;
  try {
    const p = new URL(u);
    return /^(?:www\.)?google\.(?:com|[a-z]{2}|(?:com|co)\.[a-z]{2})$/.test(p.hostname) && (p.pathname === "/url" || p.pathname === "/goto");
  } catch {
    return false;
  }
}

// ─── host class, table-driven ──────────────────────────────────────────────

const TLDS = ["com", "com.hk", "co.uk", "de", "co.jp", "com.br"];
const PREFIXES = ["", "www."];
const PATHS = ["/url", "/goto"];
const CLASS_CASES: Array<[string]> = [];
for (const tld of TLDS) for (const prefix of PREFIXES) for (const p of PATHS) {
  CLASS_CASES.push([`https://${prefix}google.${tld}${p}?url=${TOKEN}`]);
}

describe("0957 host class: google.<public suffix> × www/no-www × /url,/goto is a wrapper", () => {
  it.each(CLASS_CASES)("%s → wrapper", (u) => {
    expect(isGoogleRedirectWrapperUrl(u)).toBe(true);
    expect(isGoogleRedirectHost(new URL(u).hostname)).toBe(true);
  });

  it.each(CLASS_CASES)("%s → never returned unflagged (Google unresolvable)", async (u) => {
    mockGoogleUnresolvable();
    const { kept, stats } = await resolveGoogleLinksInPlace([{ title: "t", link: u }]);
    expect(stats.wrapped).toBe(1);
    expect(kept[0].link).toBe("");
    expect((kept[0] as Record<string, unknown>).url_unavailable).toBe(true);
  });

  it.each(CLASS_CASES)("%s → resolved via the existing /goto path, request only to https://www.google.com/", async (u) => {
    mockGoogleGotoResolves(() => "https://dest.example.org/page");
    const { kept } = await resolveGoogleLinksInPlace([{ title: "t", link: u }]);
    expect(kept[0].link).toBe("https://dest.example.org/page");
    expect((kept[0] as Record<string, unknown>).url_unavailable).toBeUndefined();
    for (const c of mockedAxios.get.mock.calls) expect(String(c[0]).startsWith("https://www.google.com/")).toBe(true);
  });

  it("uppercase and a trailing dot are the same host", () => {
    expect(isGoogleRedirectHost("WWW.GOOGLE.COM.HK.")).toBe(true);
    expect(isGoogleRedirectWrapperUrl(`https://WWW.Google.Co.UK./goto?url=${TOKEN}`)).toBe(true);
  });
});

// ─── negatives: must NOT be treated as a wrapper ───────────────────────────

const NEGATIVES: Array<[string]> = [
  ["https://www.google.com/search?q=x"],
  ["https://www.google.com.hk/maps/place/x"],
  ["https://developers.google.com/url"],
  ["https://mail.google.com/url?q=x"],
  ["https://google.com.evil.example/url?q=x"],
  ["https://notgoogle.com/url?q=x"],
  ["https://www.google.com.hk/"],
  [`https://www.google.com.attacker.net/url?url=${TOKEN}`],
  [`https://google.co.uk.evil.example/goto?url=${TOKEN}`],
  ["https://www.google.de/url-guide?q=x"],
  ["https://www.google.co.jp/gotox?url=x"],
];

describe("0957 negatives: non-wrapper URLs (incl. non-redirect Google URLs) are not wrappers", () => {
  it.each(NEGATIVES)("%s → not a wrapper", (u) => {
    expect(isGoogleRedirectWrapperUrl(u)).toBe(false);
  });

  it.each(NEGATIVES)("%s → passes through byte-identical, zero network calls (mirror)", async (u) => {
    const item = { title: "t", link: u, url: u };
    const snapshot = JSON.stringify(item);
    const { kept, stats } = await resolveGoogleLinksInPlace([item]);
    expect(kept[0]).toBe(item);
    expect(JSON.stringify(kept[0])).toBe(snapshot);
    expect(stats.wrapped).toBe(0);
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it.each(NEGATIVES)("%s → resolveSerpLinkDetailed returns it unchanged (fast path)", async (u) => {
    expect(await resolveSerpLinkDetailed({ link: u })).toEqual({ url: u, via: "fast_path" });
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it("non-Google lookalike hosts never supply a token or a replay query (SSRF posture unchanged)", () => {
    for (const [u] of NEGATIVES) {
      expect(googleRedirect.extractGoogleRedirectToken(u)).toBeNull();
      expect(googleRedirect.extractGoogleRedirectQuery(u)).toBeNull();
    }
  });
});

// ─── unwrapping: the hkredirect form and the plain-text q= form ────────────

const HK_INNER = `https://www.google.com.hk/url?esrc=s&q=&rct=j&sa=U&uoh=3&url=${TOKEN}`;
const HK_OUTER = `https://www.google.com.hk/url?sa=p&hl=zh-CN&pref=hkredirect&pval=yes&q=${encodeURIComponent(HK_INNER)}&ust=1797256219976333&usg=AOvVaw3EUUaCtQVvYsw6LE6BTOKe`;

describe("0957 unwrapping: the destination is read from the query and handed to the existing resolver", () => {
  it("hkredirect wrapper → its nested /url token goes to the EXISTING resolver (replay + /goto on https://www.google.com/)", async () => {
    mockGoogleGotoResolves((tok) => (tok === TOKEN ? "https://artificialintelligenceact.eu/article/99/" : "https://wrong.example/"));
    const res = await resolveSerpLinkDetailed({ link: HK_OUTER });
    expect(res).toEqual({ url: "https://artificialintelligenceact.eu/article/99/", via: "goto" });
    const calls = mockedAxios.get.mock.calls.map((c) => String(c[0]));
    expect(calls).toContain(`https://www.google.com/url?esrc=s&q=&rct=j&sa=U&uoh=3&url=${TOKEN}`);
    expect(calls).toContain(`https://www.google.com/goto?url=${TOKEN}`);
    for (const c of calls) expect(c.startsWith("https://www.google.com/")).toBe(true);
  });

  it("hkredirect wrapper whose token stays opaque → kept, url_unavailable, counted as unresolved", async () => {
    mockGoogleUnresolvable();
    const input = { title: "EU AI Act", link: HK_OUTER, snippet: "kept" };
    const snapshot = JSON.stringify(input);
    const { kept, dropped, stats } = await resolveGoogleLinksInPlace([input]);
    expect(dropped).toBe(1);
    expect(stats.unresolved).toBe(1);
    expect(kept[0]).toMatchObject({ title: "EU AI Act", link: "", snippet: "kept", url_unavailable: true });
    expect(JSON.stringify(input)).toBe(snapshot); // the caller's record is never mutated
  });

  it.each([
    ["classic google.co.uk/url?q=<dest>", "https://www.google.co.uk/url?q=https://example.org/page%3Fa%3D1&sa=U&ved=2ahUK&usg=AOvVaw1", "https://example.org/page?a=1"],
    ["google.de/url?url=<plain dest>", "https://google.de/url?sa=t&url=https%3A%2F%2Fexample.org%2Fde", "https://example.org/de"],
    ["hkredirect whose q is the plain destination", `https://www.google.com.hk/url?sa=p&pref=hkredirect&q=${encodeURIComponent("https://example.org/hk")}`, "https://example.org/hk"],
    ["two nested plain-text hops", `https://www.google.com.br/url?q=${encodeURIComponent(`https://google.com/url?q=${encodeURIComponent("https://example.org/br")}`)}`, "https://example.org/br"],
  ])("%s → destination read locally, zero network calls", async (_label, wrapper, dest) => {
    const { kept, stats } = await resolveGoogleLinksInPlace([{ title: "t", link: wrapper }]);
    expect(kept[0].link).toBe(dest);
    expect((kept[0] as Record<string, unknown>).url_unavailable).toBeUndefined();
    expect(stats.wrapped).toBe(1);
    expect(stats.unresolved).toBe(0);
    expect((stats as unknown as Record<string, number>).resolvedViaQueryParam).toBe(1);
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it("an over-long wrapper is still recognised and flagged, never waved through as a destination", async () => {
    const huge = `https://www.google.com.hk/url?sa=p&q=${encodeURIComponent(`https://example.org/${"a".repeat(20_000)}`)}`;
    const { kept } = await resolveGoogleLinksInPlace([{ title: "t", link: huge }]);
    expect(kept[0].link).toBe("");
    expect((kept[0] as Record<string, unknown>).url_unavailable).toBe(true);
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it.each([
    ["loopback destination", "https://www.google.com.hk/url?q=http://127.0.0.1/admin"],
    ["cloud metadata destination", "https://www.google.de/url?q=http://169.254.169.254/latest/meta-data/"],
    ["non-http destination", "https://www.google.co.jp/url?q=javascript:alert(1)"],
    ["no destination at all", "https://www.google.com.hk/url?sa=p&pref=hkredirect"],
    ["nesting deeper than the bound", `https://google.com/url?q=${encodeURIComponent(`https://google.de/url?q=${encodeURIComponent(`https://google.fr/url?q=${encodeURIComponent(`https://google.it/url?q=${encodeURIComponent("https://example.org/deep")}`)}`)}`)}`],
  ])("%s → never returned; kept with url_unavailable", async (_label, wrapper) => {
    mockGoogleUnresolvable();
    const { kept } = await resolveGoogleLinksInPlace([{ title: "t", link: wrapper }]);
    expect(kept[0].link).toBe("");
    expect((kept[0] as Record<string, unknown>).url_unavailable).toBe(true);
  });

  it("a class-host wrapper nested inside a record (sitelinks) is removed, never surfaced", async () => {
    const rec = { title: "t", link: "https://example.org/", sitelinks: [{ title: "s", link: HK_OUTER }, { title: "ok", link: "https://example.org/s" }] };
    const { kept } = await resolveGoogleLinksInPlace([rec]);
    expect(JSON.stringify(kept[0])).not.toContain("google.com.hk/url");
    expect((kept[0] as unknown as { sitelinks: Array<Record<string, unknown>> }).sitelinks).toEqual([{ title: "s" }, { title: "ok", link: "https://example.org/s" }]);
  });

  it("a nested class-host wrapper that names its destination in plain text is replaced by it (zero network)", async () => {
    const rec = {
      title: "Place",
      link: "https://example.org/",
      website: "https://www.google.de/url?q=https://restaurant.example.de/&sa=U&ved=x",
      links: ["https://google.co.jp/url?q=https%3A%2F%2Fexample.jp%2Fmenu&sa=U", "https://example.org/direct"],
    };
    const { kept } = await resolveGoogleLinksInPlace([rec]);
    expect(kept[0]).toEqual({ title: "Place", link: "https://example.org/", website: "https://restaurant.example.de/", links: ["https://example.jp/menu", "https://example.org/direct"] });
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });
});

// ─── fixtures from the real 2026-12-14 outputs ─────────────────────────────

describe("0957 fixtures: real 12-14 wrappers are never returned unflagged", () => {
  const WRAPPER_SAMPLES = ["c_s1_novada_run1", "q088", "q089", "q090", "q010", "q027_ai_monitor"];

  it("precondition: every row of these samples is a google.<cc> /url wrapper (the 0.9.56 output)", () => {
    for (const s of WRAPPER_SAMPLES) for (const r of rows(s)) expect(looksLikeGoogleWrapper(r.link)).toBe(true);
    expect(rows("c_s1_novada_run1")).toHaveLength(10);
    expect(rows("q088")).toHaveLength(5);
  });

  it.each(WRAPPER_SAMPLES)("%s, Google unresolvable → 0 unflagged wrappers, every row retained and flagged", async (s) => {
    mockGoogleUnresolvable();
    const input = rows(s);
    const { kept, dropped } = await resolveGoogleLinksInPlace(input);
    expect(kept).toHaveLength(input.length);
    const unflaggedWrappers = kept.filter((r) => (looksLikeGoogleWrapper(r.link) || looksLikeGoogleWrapper((r as Record<string, unknown>).url)) && (r as Record<string, unknown>).url_unavailable !== true);
    expect(unflaggedWrappers).toHaveLength(0);
    expect(kept.every((r) => r.link === "" && (r as Record<string, unknown>).url_unavailable === true)).toBe(true);
    expect(dropped).toBe(input.length);
    expect(kept.map((r) => r.title)).toEqual(input.map((r) => r.title));
  });

  it.each(WRAPPER_SAMPLES)("%s, Google /goto resolves → every row carries a real destination", async (s) => {
    mockGoogleGotoResolves((tok) => `https://dest.example.org/${tok.slice(0, 12)}`);
    const { kept, dropped } = await resolveGoogleLinksInPlace(rows(s));
    expect(dropped).toBe(0);
    for (const r of kept) {
      expect(r.link.startsWith("https://dest.example.org/")).toBe(true);
      expect(looksLikeGoogleWrapper(r.link)).toBe(false);
    }
  });

  it.each(["q008_direct", "q069_direct"])("mirror %s: direct result URLs pass through byte-identical, zero network calls", async (s) => {
    const input = rows(s);
    const snapshot = JSON.stringify(input);
    const { kept, stats } = await resolveGoogleLinksInPlace(input);
    expect(JSON.stringify(kept)).toBe(snapshot);
    kept.forEach((r, i) => expect(r).toBe(input[i]));
    expect(stats.wrapped).toBe(0);
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });
});
