/**
 * 0.9.57 lane A follow-up (orchestrator, 2026-12-15): an unresolved Google
 * wrapper row stays honest (url "" / null + url_unavailable) AND usable — it
 * carries `redirect_url`, the Google redirect that reaches the page when
 * followed, in its OWN field. `url` only ever holds a verified destination.
 *
 * Why: production runs on EC2, where Google bot-checks the resolver's own
 * requests (since 2026-11-06), so most hk wrapper rows end up url_unavailable
 * there; the same redirect followed through novada_extract reaches the page.
 *
 * Shape under test (followableGoogleRedirect): for an absolute wrapper the
 * INNERMOST one (hkredirect → the nested /url?esrc=s&…&url=CAES…, not the
 * outer interstitial), its path + query rebuilt on https://www.google.com
 * (review L1: never the upstream host, userinfo or port); for a relative
 * /url? or /goto? link the resolver's own request on that origin; nothing for
 * a wrapper without a token, one naming an invalid plain-text destination, or
 * nesting beyond the bound. Mirror: a resolved row never carries redirect_url.
 * Review M1: q= is read as a destination only when there is no url param.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import axios from "axios";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import * as googleRedirect from "../../src/utils/google_redirect.js";
import { resolveGoogleLinksInPlace } from "../../src/utils/google_redirect.js";

vi.mock("axios");
const mockedAxios = vi.mocked(axios);

// New in the follow-up — read through the namespace so this file still LOADS
// on older code (the bite check reverts only production code).
const followable = (raw: unknown): string | null => {
  const fn = (googleRedirect as unknown as { followableGoogleRedirect?: (raw: unknown) => string | null }).followableGoogleRedirect;
  if (typeof fn !== "function") throw new Error("followableGoogleRedirect is not exported");
  return fn(raw);
};

// Fresh resolver token cache per test (10 min hit / 60 s miss): shift the clock.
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

/** A wrapper rebuilt on the resolver's hardcoded origin (review L1): only its
 *  path and query survive — computed here, independently of the production code. */
function canon(u: string): string {
  const p = new URL(u);
  return `https://www.google.com${p.pathname}${p.search}`;
}
/** The inner wrapper an hkredirect link nests in its q=, in canonical form. */
function innerOf(hkLink: string): string {
  const inner = new URL(hkLink).searchParams.get("q");
  if (!inner) throw new Error("not the hkredirect shape");
  return canon(inner);
}

/** Google's own endpoints answer with no destination (production on EC2). */
function mockGoogleUnresolvable() {
  mockedAxios.get.mockImplementation(async (url: string) => {
    if (url.startsWith("https://www.google.com/")) return { status: 200, headers: {}, data: "<html>Anfrage wird verifiziert</html>" };
    throw new Error(`unexpected axios.get(${url})`);
  });
}
function mockGoogleGotoResolves() {
  mockedAxios.get.mockImplementation(async (url: string) => {
    if (url.startsWith("https://www.google.com/goto?url=")) {
      return { status: 302, headers: { location: `https://dest.example.org/${url.slice("https://www.google.com/goto?url=".length)}` }, data: "" };
    }
    if (url.startsWith("https://www.google.com/url?")) return { status: 200, headers: {}, data: "" };
    throw new Error(`unexpected axios.get(${url})`);
  });
}

// The 0957 host class (google.<public suffix> × www/no-www × /url,/goto).
const CLASS_CASES: Array<[string]> = [];
for (const tld of ["com", "com.hk", "co.uk", "de", "co.jp", "com.br"]) for (const prefix of ["", "www."]) for (const p of ["/url", "/goto"]) {
  CLASS_CASES.push([`https://${prefix}google.${tld}${p}?url=${TOKEN}`]);
}

// ─── followableGoogleRedirect: what may be handed out as redirect_url ─────

describe("0957 follow-up: followableGoogleRedirect", () => {
  it.each(rows("q088").map((r) => [r.link] as [string]))("hkredirect %# → the INNER /url?esrc=s…&url=CAES… wrapper, not the outer interstitial", (link) => {
    const got = followable(link);
    expect(got).toBe(innerOf(link));
    expect(String(got).startsWith("https://www.google.com/url?")).toBe(true); // review L1: never the upstream host
    expect(got).not.toContain("pref=hkredirect");
    expect(new URL(got as string).searchParams.get("url")).toMatch(/^CAES/);
  });

  it("the inner wrapper itself is already followable (idempotent)", () => {
    const inner = innerOf(rows("q088")[0].link);
    expect(followable(inner)).toBe(inner);
  });

  it.each(CLASS_CASES)("class: %s → its path + query on https://www.google.com", (u) => {
    expect(followable(u)).toBe(canon(u));
  });

  it.each([
    ["/goto?url=" + TOKEN, "https://www.google.com/goto?url=" + TOKEN],
    ["/url?sa=t&source=web&rct=j&url=" + TOKEN + "&ved=2ahUKEwi&usg=AOvVaw0", "https://www.google.com/url?sa=t&source=web&rct=j&url=" + TOKEN + "&ved=2ahUKEwi&usg=AOvVaw0"],
  ])("relative %s → the resolver's own request on https://www.google.com", (raw, want) => {
    expect(followable(raw)).toBe(want);
  });

  const nest = (dest: string, depth: number): string => {
    let u = dest;
    for (let i = 0; i < depth; i++) u = `https://www.google.com/url?q=${encodeURIComponent(u)}`;
    return u;
  };
  it.each([
    ["a wrapper with no token and no destination", "https://www.google.de/url?sa=t&source=web"],
    ["a wrapper naming a loopback destination in plain text", `https://www.google.com/url?q=${encodeURIComponent("http://127.0.0.1/admin")}`],
    ["a wrapper naming a loopback destination in a plain url=", `https://www.google.com/url?url=${encodeURIComponent("http://127.0.0.1/admin")}&q=x`],
    ["a wrapper naming the metadata address in plain text", `https://www.google.co.uk/url?q=${encodeURIComponent("http://169.254.169.254/latest/meta-data/")}`],
    ["a javascript: q= and no token", "https://www.google.com/url?q=javascript:alert(1)"],
    ["nesting beyond the bound", nest("https://example.org/deep", 5)],
    ["an over-long wrapper", `https://www.google.com/url?url=${TOKEN}&pad=${"a".repeat(20_000)}`],
    ["a relative link with an unsafe token", "/goto?url=<script>alert(1)</script>"],
    ["a non-redirect Google URL", "https://www.google.com/search?q=python"],
    ["a lookalike host", `https://google.com.evil.example/url?url=${TOKEN}`],
    ["a Google subdomain", `https://mail.google.com/url?url=${TOKEN}`],
    ["a plain destination", "https://example.org/page"],
    ["an empty string", ""],
    ["a non-string", 42],
  ])("never followable: %s", (_label, raw) => {
    expect(followable(raw)).toBeNull();
  });
});

// ─── resolveGoogleLinksInPlace: redirect_url on the flagged row only ───────

describe("0957 follow-up: unresolved rows carry redirect_url, resolved rows never do", () => {
  it.each(CLASS_CASES)("Google unreachable: %s → url \"\" + url_unavailable + redirect_url = the wrapper on https://www.google.com", async (u) => {
    mockGoogleUnresolvable();
    const { kept } = await resolveGoogleLinksInPlace([{ title: "t", link: u }]);
    const rec = kept[0] as Record<string, unknown>;
    expect(rec.link).toBe("");
    expect(rec.url_unavailable).toBe(true);
    expect(rec.redirect_url).toBe(canon(u));
  });

  it("mirror — Google resolvable: every class case gets its destination and NO redirect_url", async () => {
    mockGoogleGotoResolves();
    const { kept } = await resolveGoogleLinksInPlace(CLASS_CASES.map(([u]) => ({ title: "t", link: u })));
    for (const rec of kept as Array<Record<string, unknown>>) {
      expect(String(rec.link).startsWith("https://dest.example.org/")).toBe(true);
      expect(rec.url_unavailable).toBeUndefined();
      expect("redirect_url" in rec).toBe(false);
    }
  });

  it("real q088/S1 hk rows, Google unreachable: each flagged row's redirect_url is its inner wrapper; no other field carries a wrapper; input not mutated", async () => {
    mockGoogleUnresolvable();
    const input = [...rows("q088"), ...rows("c_s1_novada_run1")].map((r) => ({ title: r.title, link: r.link, url: r.link }));
    const before = structuredClone(input);
    const { kept, stats } = await resolveGoogleLinksInPlace(input);
    expect(stats.unresolved).toBe(input.length);
    kept.forEach((rec, i) => {
      const r = rec as Record<string, unknown>;
      expect(r.url).toBe("");
      expect(r.link).toBe("");
      expect(r.url_unavailable).toBe(true);
      expect(r.redirect_url).toBe(innerOf(input[i].link));
      const { redirect_url: _r, ...rest } = r;
      expect(JSON.stringify(rest)).not.toMatch(/google\.com\.hk\/url/);
    });
    expect(input).toEqual(before);
  });

  it("a second pass over already-flagged rows keeps redirect_url and makes no Google call", async () => {
    mockGoogleUnresolvable();
    const { kept } = await resolveGoogleLinksInPlace(rows("q089").map((r) => ({ title: r.title, link: r.link })));
    mockedAxios.get.mockClear();
    const { kept: again } = await resolveGoogleLinksInPlace(kept);
    expect(again).toEqual(kept);
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it("only redirect_link present (relative /url?) → redirect_url is the resolver's own /url request", async () => {
    mockGoogleUnresolvable();
    const redirectLink = `/url?sa=t&source=web&rct=j&url=${TOKEN}&usg=AOvVaw0`;
    const { kept } = await resolveGoogleLinksInPlace([{ title: "t", link: "", redirect_link: redirectLink }]);
    const rec = kept[0] as Record<string, unknown>;
    expect(rec.url_unavailable).toBe(true);
    expect(rec.redirect_url).toBe(`https://www.google.com/url?sa=t&source=web&rct=j&url=${TOKEN}&usg=AOvVaw0`);
    expect("redirect_link" in rec).toBe(false);
  });

  it("deadline already passed (bounded-work cutoff) → flagged with redirect_url, zero Google calls", async () => {
    mockGoogleUnresolvable();
    const link = rows("q010")[0].link;
    const { kept } = await resolveGoogleLinksInPlace([{ title: "t", link }], { deadlineMs: Date.now() - 1 });
    expect((kept[0] as Record<string, unknown>).redirect_url).toBe(innerOf(link));
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it("a flagged row whose wrapper has nothing to follow carries no redirect_url — and an upstream redirect_url is never passed off as ours", async () => {
    mockGoogleUnresolvable();
    const { kept } = await resolveGoogleLinksInPlace([
      { title: "no token", link: "https://www.google.de/url?sa=t&source=web", redirect_url: "https://example.org/not-ours" },
      { title: "token", link: `https://www.google.de/url?url=${TOKEN}`, redirect_url: "https://example.org/not-ours" },
    ] as Array<Record<string, unknown>>);
    const [a, b] = kept as Array<Record<string, unknown>>;
    expect(a.url_unavailable).toBe(true);
    expect("redirect_url" in a).toBe(false);
    expect(b.redirect_url).toBe(`https://www.google.com/url?url=${TOKEN}`);
  });

  it("a direct row with a wrapper in an upstream redirect_url field: that wrapper is still removed (not a flagged row)", async () => {
    mockGoogleUnresolvable();
    const hk = rows("q088")[0].link;
    const { kept } = await resolveGoogleLinksInPlace([{ title: "t", link: "https://example.org/a", redirect_url: hk }] as Array<Record<string, unknown>>);
    const rec = kept[0] as Record<string, unknown>;
    expect(rec.link).toBe("https://example.org/a");
    expect("redirect_url" in rec).toBe(false);
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });
});

// ─── independent review (2026-12-15): M1 and L1 ────────────────────────────

const M1_TOKEN = "CAEScAHEIkXXcrT_F8BVxLnRyZtclx1r6o7RkV1B"; // gitleaks:allow — Google SERP redirect token from a public results fixture, not a credential
// The real nested shape (fixture 0957) with Google's search-query slot q= filled.
const M1 = `https://www.google.com.hk/url?esrc=s&q=https://docs.python.org/3/&rct=j&sa=U&uoh=3&url=${M1_TOKEN}`;
const M1_CANONICAL = `https://www.google.com/url?esrc=s&q=https://docs.python.org/3/&rct=j&sa=U&uoh=3&url=${M1_TOKEN}`;
const hkOuter = (inner: string) =>
  `https://www.google.com.hk/url?sa=p&hl=zh-CN&pref=hkredirect&pval=yes&q=${encodeURIComponent(inner)}&ust=1797256219976333&usg=AOvVaw0`;
const M1_FORMS: Array<[string, string]> = [["bare", M1], ["wrapped in hkredirect", hkOuter(M1)]];

describe("0957 review M1: q= names the destination only when the wrapper has no url param", () => {
  it.each(M1_FORMS)("(a) %s token form with q=<a URL>, Google unreachable → NOT resolved via query_param; flagged with redirect_url", async (_label, link) => {
    mockGoogleUnresolvable();
    const { kept, stats } = await resolveGoogleLinksInPlace([{ title: "t", link }]);
    const rec = kept[0] as Record<string, unknown>;
    expect(stats.resolvedViaQueryParam).toBe(0);
    expect(stats.unresolved).toBe(1);
    expect(rec.link).toBe("");
    expect(rec.url_unavailable).toBe(true);
    expect(rec.redirect_url).toBe(M1_CANONICAL);
  });

  it.each(M1_FORMS)("(a) %s token form, Google resolvable → the token decides (/goto), not the q= text", async (_label, link) => {
    mockGoogleGotoResolves();
    const { kept, stats } = await resolveGoogleLinksInPlace([{ title: "t", link }]);
    expect(stats.resolvedViaQueryParam).toBe(0);
    expect(stats.resolvedViaGoto).toBe(1);
    expect(kept[0].link).toBe(`https://dest.example.org/${M1_TOKEN}`);
  });

  it("(a) as a secondary link (sitelinks) → removed, never replaced by the q= text", async () => {
    mockGoogleUnresolvable();
    const { kept } = await resolveGoogleLinksInPlace([
      { title: "t", link: "https://example.org/direct", sitelinks: [{ title: "s", link: M1 }] } as Record<string, unknown>,
    ]);
    expect((kept[0] as Record<string, unknown>).sitelinks).toEqual([{ title: "s" }]);
    expect(JSON.stringify(kept)).not.toContain("docs.python.org");
  });

  it("(b) hkredirect outer (no url=) still unwraps: a nested classic /url?q=<dest> resolves via query_param, zero Google calls", async () => {
    mockGoogleUnresolvable();
    const { kept, stats } = await resolveGoogleLinksInPlace([
      { title: "t", link: hkOuter("https://www.google.com.hk/url?q=https://example.org/hk-page&sa=U&ved=2ahUK") },
    ]);
    expect(stats.resolvedViaQueryParam).toBe(1);
    expect(kept[0].link).toBe("https://example.org/hk-page");
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it("(b) hkredirect outer (no url=) of the token form still reaches the token path", async () => {
    mockGoogleGotoResolves();
    const inner = `https://www.google.com.hk/url?esrc=s&q=&rct=j&sa=U&uoh=3&url=${TOKEN}`;
    const { kept, stats } = await resolveGoogleLinksInPlace([{ title: "t", link: hkOuter(inner) }]);
    expect(stats.resolvedViaGoto).toBe(1);
    expect(kept[0].link).toBe(`https://dest.example.org/${TOKEN}`);
  });

  it("(c) classic /url?q=<dest> (no url=) still resolves via query_param, zero Google calls", async () => {
    mockGoogleUnresolvable();
    const { kept, stats } = await resolveGoogleLinksInPlace([{ title: "t", link: "https://www.google.de/url?q=https://example.org/de&sa=U&ved=2ahUK" }]);
    expect(stats.resolvedViaQueryParam).toBe(1);
    expect(kept[0].link).toBe("https://example.org/de");
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it("error path: url= present but EMPTY → q= is not read either; nothing to follow → flagged, no redirect_url", async () => {
    mockGoogleUnresolvable();
    const link = "https://www.google.com/url?url=&q=https://example.org/x";
    const { kept, stats } = await resolveGoogleLinksInPlace([{ title: "t", link }]);
    const rec = kept[0] as Record<string, unknown>;
    expect(stats.resolvedViaQueryParam).toBe(0);
    expect(stats.unresolved).toBe(1);
    expect(rec.link).toBe("");
    expect(rec.url_unavailable).toBe(true);
    expect("redirect_url" in rec).toBe(false);
    expect(followable(link)).toBeNull();
  });
});

describe("0957 review L1: redirect_url is rebuilt on https://www.google.com — the upstream host is never echoed", () => {
  const L1_INPUTS: Array<[string, string]> = [
    ["userinfo", `https://evil.example@www.google.com.hk/url?url=${M1_TOKEN}`],
    ["port", `https://www.google.com:8443/url?url=${M1_TOKEN}`],
    ["any 2-letter label", `https://google.co.xx/url?url=${M1_TOKEN}`],
  ];
  const CANONICAL = `https://www.google.com/url?url=${M1_TOKEN}`;

  it.each(L1_INPUTS)("%s → followable is exactly https://www.google.com/url?url=<token>", (_label, raw) => {
    const got = followable(raw) as string;
    expect(got).toBe(CANONICAL);
    const u = new URL(got);
    expect([u.username, u.password, u.port, u.host]).toEqual(["", "", "", "www.google.com"]);
  });

  it.each(L1_INPUTS)("%s → the flagged row's redirect_url is the canonical form; every request goes to https://www.google.com/", async (_label, raw) => {
    mockGoogleUnresolvable(); // throws on any other host
    const { kept } = await resolveGoogleLinksInPlace([{ title: "t", link: raw }]);
    expect((kept[0] as Record<string, unknown>).redirect_url).toBe(CANONICAL);
    for (const c of mockedAxios.get.mock.calls) expect(String(c[0]).startsWith("https://www.google.com/")).toBe(true);
  });

  it("the canonical form is a fixed point (research's identity check and the second-pass keep rely on it)", () => {
    for (const [, raw] of L1_INPUTS) {
      const c = followable(raw);
      expect(followable(c)).toBe(c);
    }
    for (const r of rows("q088")) {
      const c = innerOf(r.link);
      expect(followable(c)).toBe(c);
      expect(followable(new URL(r.link).searchParams.get("q"))).toBe(c); // the raw hk inner → the same canonical form
    }
  });
});
