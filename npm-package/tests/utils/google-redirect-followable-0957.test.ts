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
 * INNERMOST one (hkredirect → the nested google.<cc>/url?esrc=s&…&url=CAES…,
 * not the outer interstitial); for a relative /url? or /goto? link the
 * resolver's own request on https://www.google.com; nothing for a wrapper
 * without a token, one naming an invalid plain-text destination, or nesting
 * beyond the bound. Mirror: a resolved row never carries redirect_url.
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

const TOKEN = "CAESmwEBxCJF1-1oBoRWp4PXRm_zppict2tzgeWT7FRTjvow5SQ40E5Doa0W6xzJRXRyKmTvN5mHLf2X8teQ";

/** The inner wrapper an hkredirect link nests in its q= — computed here,
 *  independently of the production code. */
function innerOf(hkLink: string): string {
  const inner = new URL(hkLink).searchParams.get("q");
  if (!inner) throw new Error("not the hkredirect shape");
  return new URL(inner).href;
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
    expect(got).not.toContain("pref=hkredirect");
    expect(new URL(got as string).searchParams.get("url")).toMatch(/^CAES/);
  });

  it("the inner wrapper itself is already followable (idempotent)", () => {
    const inner = innerOf(rows("q088")[0].link);
    expect(followable(inner)).toBe(inner);
  });

  it.each(CLASS_CASES)("class: %s → itself", (u) => {
    expect(followable(u)).toBe(new URL(u).href);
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
    ["a wrapper naming a loopback destination in plain text", `https://www.google.com/url?q=${encodeURIComponent("http://127.0.0.1/admin")}&url=${TOKEN}`],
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
  it.each(CLASS_CASES)("Google unreachable: %s → url \"\" + url_unavailable + redirect_url = the wrapper", async (u) => {
    mockGoogleUnresolvable();
    const { kept } = await resolveGoogleLinksInPlace([{ title: "t", link: u }]);
    const rec = kept[0] as Record<string, unknown>;
    expect(rec.link).toBe("");
    expect(rec.url_unavailable).toBe(true);
    expect(rec.redirect_url).toBe(new URL(u).href);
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
    expect(b.redirect_url).toBe(`https://www.google.de/url?url=${TOKEN}`);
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
