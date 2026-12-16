/**
 * Round-3f gap tests — two structural defects that MUST be RED before fix, GREEN after.
 *
 * P1: STRONG_CHROME accept-cookies/tracking pattern has no length guard — it strips
 *     substantive GDPR sentences like "websites must allow users to accept cookies on
 *     a purpose-by-purpose basis" (>80 chars).
 *
 * P2: research.ts sentinel check only catches "## Extract Failed" but NOT "## Extraction Error"
 *     (the TOTAL_REQUEST_CEILING timeout sentinel added by C4 in extract.ts:1294). When novadaExtract
 *     returns "## Extraction Error", research.ts treats it as valid content and pushes
 *     the raw timeout error text into the assembled source material.
 *
 * Contract note: research now assembles CITED SOURCE MATERIAL (## Researched source
 * material for: …, material:grounded|snippets|insufficient) rather than a "synthesized"
 * ## Summary. "substantive content survives" ⇒ material:grounded with topic text present;
 * "chrome-only content rejected" ⇒ not grounded.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import axios from "axios";

// Mock novadaExtract at the module level.
// P1 tests use mockImplementation to return real-like content (mimicking successful extraction).
// P2 tests use mockImplementation to return the "## Extraction Error" sentinel (mimicking timeout).
// 0.9.58 (F2): the rest of the module stays real — research reads extract's structured
// content_ok verdict through withContentOk, and a successful double gives it the way extract
// does (recordContentOk), so research reads these bodies as usable pages.
vi.mock("../../src/tools/extract.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  novadaExtract: vi.fn(),
}));

import { novadaExtract, recordContentOk } from "../../src/tools/extract.js";
import { novadaResearch } from "../../src/tools/research.js";
import { toolFailure } from "../../src/_core/errors.js";

vi.mock("axios");
const mockedAxios = vi.mocked(axios);
const mockedNovadaExtract = vi.mocked(novadaExtract);

const API_KEY = "test-key-round-3f";

const searchEnvelope = (org: { title: string; url: string; description: string }[]) => ({
  data: { code: 0, data: { data: { json: [{ rest: { organic: org } }] } } },
  status: 200,
  headers: {},
  config: {} as never,
  statusText: "OK",
});

/** Simulates novadaExtract returning successful markdown content. */
const successfulExtract = (content: string): string =>
  `## Extracted Content\nurl: https://example.com | mode: static | quality: high\n---\n\n${content}`;

/** A successful read as extract gives it: the markdown AND its structured content_ok:true verdict. */
const okExtract = (content: string) => async (): Promise<string> => {
  recordContentOk(true);
  return successfulExtract(content);
};

/**
 * Simulates novadaExtract returning the TOTAL_REQUEST_CEILING sentinel string
 * (exactly as extract.ts:1294 does — a return value, not a thrown exception).
 *
 * Round 6 (review HIGH): wrapped with toolFailure() — the real extract.ts
 * formatter always does this before returning a failure string, so a mock that
 * returns the bare, unmarked text is simulating a world that no longer exists
 * (isToolFailure() would report it as SUCCESS, exactly the bug this round fixes
 * in research.ts/search.ts). This mock must mirror the real contract.
 */
const ceilingExtract = (url: string): string =>
  toolFailure([
    `## Extraction Error`,
    `url: ${url}`,
    `error: Request exceeded the 30s total ceiling and was aborted.`,
    ``,
    `## Agent Action`,
    `agent_instruction: This URL took too long (>30s). Try render="static" to skip escalation, or novada_scrape for platform-specific data.`,
  ].join("\n"));

beforeEach(() => {
  vi.clearAllMocks();
});

function extractMaterialSection(output: string): string {
  const match = output.match(/## Researched source material for:[^\n]*\n([\s\S]*?)(?=\n## Key Findings|\n---\n|$)/);
  return match ? match[1].trim() : "";
}

// ─── P1: accept-cookies/tracking STRONG_CHROME false-positive ────────────────

describe("P1: accept-cookies/tracking must not strip substantive GDPR sentences", () => {
  it("GAP-P1-1: 'accept cookies' in a long GDPR Article 7 sentence is NOT stripped", async () => {
    // This is >80 chars and is substantive — must NOT be removed by the accept-cookies pattern.
    const gdprContent = [
      "Under GDPR Article 7, websites must allow users to accept cookies on a purpose-by-purpose basis rather than bundling consent.",
      "The right to accept cookies selectively is a cornerstone of granular consent requirements under the ePrivacy Directive.",
      "Controllers cannot require users to accept all tracking cookies as a condition of service access without violating GDPR.",
      "Data subjects must be able to withdraw consent to accept tracking just as easily as they gave it, per Recital 42.",
    ].join(" ");

    mockedAxios.post.mockResolvedValue(
      searchEnvelope([{
        title: "GDPR Article 7 Cookie Consent",
        url: "https://gdpr.example.com/article7",
        description: "GDPR Article 7 governs how users accept cookies on a per-purpose basis",
      }])
    );
    mockedNovadaExtract.mockImplementationOnce(okExtract(gdprContent));

    const result = await novadaResearch(
      { question: "How does GDPR Article 7 govern how users accept cookies on a per-purpose basis?", depth: "quick" },
      API_KEY
    );

    // Substantive GDPR documentation must be surfaced as grounded material (the
    // accept-cookies pattern must have a length guard so it isn't stripped).
    expect(
      result,
      "GDPR accept-cookies substantive content should be grounded material — the pattern has a length guard"
    ).toMatch(/material:grounded/);

    // The material must retain cookie/consent-related content, not be empty
    const material = extractMaterialSection(result);
    expect(
      material,
      "Material should retain GDPR/cookie content, not be stripped to nothing"
    ).toMatch(/GDPR|Article|cookie|consent|purpose|tracking|ePrivacy|withdraw/i);
  });

  it("GAP-P1-2: 'accept tracking' in a long analytics sentence is NOT stripped", async () => {
    const analyticsContent = [
      "Users who accept tracking cookies enable personalized advertising under the TCF (Transparency and Consent Framework).",
      "The legal basis to accept tracking for analytics differs from consent required to accept tracking for ad targeting.",
      "Publishers must present a clear interface for users to accept tracking or reject it for each purpose category.",
      "Vendors that accept tracking consent must register with the IAB Europe vendor list to rely on it downstream.",
    ].join(" ");

    mockedAxios.post.mockResolvedValue(
      searchEnvelope([{
        title: "IAB TCF Tracking Consent",
        url: "https://iab.example.com/tcf",
        description: "How users accept tracking under IAB TCF and GDPR",
      }])
    );
    mockedNovadaExtract.mockImplementationOnce(okExtract(analyticsContent));

    const result = await novadaResearch(
      { question: "How does IAB TCF handle accept tracking consent?", depth: "quick" },
      API_KEY
    );

    expect(
      result,
      "IAB TCF accept-tracking substantive content should be grounded material"
    ).toMatch(/material:grounded/);

    const material = extractMaterialSection(result);
    expect(material).toMatch(/tracking|consent|IAB|TCF|purpose|vendor|advertising/i);
  });

  it("GAP-P1-PASS: short 'Accept all cookies' button text IS still stripped", async () => {
    // Short nav affordance — MUST still be treated as chrome.
    const navCookieContent = "Accept all cookies\nAccept tracking\nReject all\nCookie settings";

    mockedAxios.post.mockResolvedValue(
      searchEnvelope([{
        title: "Cookie Banner Page",
        url: "https://cookiebanner.example.com",
        description: "page with only cookie banner chrome",
      }])
    );
    // Return only the nav cookie chrome as extracted content — no substantive sentences
    mockedNovadaExtract.mockImplementationOnce(okExtract(navCookieContent));

    const result = await novadaResearch(
      { question: "How does residential proxy rotation work?", depth: "quick" },
      API_KEY
    );

    // A source with ONLY cookie-banner chrome (off-topic to proxy rotation) must NOT
    // be presented as grounded material — short "accept cookies" is still chrome.
    expect(
      result,
      "Cookie-banner-only fragment should not be grounded material — short accept cookies is still chrome"
    ).not.toMatch(/material:grounded/);
    expect(result).toMatch(/material:(insufficient|snippets)/);
    const material = extractMaterialSection(result);
    expect(material).not.toContain("Accept all cookies");
  });
});

// ─── P2: "## Extraction Error" sentinel not detected in research.ts ───────────

describe("P2: Extraction Error sentinel must be caught before content reaches synthesis", () => {
  it("GAP-P2-1: when novadaExtract returns '## Extraction Error' the error text must NOT appear in output", async () => {
    const timedOutUrl = "https://slow-site.example.com/very-slow-page";

    mockedAxios.post.mockResolvedValue(
      searchEnvelope([{
        title: "Slow GDPR Reference Page",
        url: timedOutUrl,
        description: "GDPR Article 7 detailed analysis",
      }])
    );

    // Simulate extract.ts:1294 — novadaExtract returns the ceiling sentinel as a string,
    // not a thrown exception.
    mockedNovadaExtract.mockResolvedValueOnce(ceilingExtract(timedOutUrl));

    const result = await novadaResearch(
      { question: "How does GDPR Article 7 govern cookie consent?", depth: "quick" },
      API_KEY
    );

    // The raw timeout error text must NOT appear in the synthesis output
    expect(
      result,
      "Extraction Error sentinel text must not be embedded into research output as source material"
    ).not.toMatch(/Request exceeded the.*total ceiling.*aborted/i);

    expect(
      result,
      "Extraction Error sentinel header must not appear in research output"
    ).not.toMatch(/## Extraction Error/);
  });

  it("GAP-P2-2: research output should NOT contain agent_instruction from timed-out extraction", async () => {
    const timedOutUrl = "https://another-slow-site.example.com/slow";

    mockedAxios.post.mockResolvedValue(
      searchEnvelope([{
        title: "Slow Legal Page",
        url: timedOutUrl,
        description: "Legal analysis of cookie consent",
      }])
    );

    mockedNovadaExtract.mockResolvedValueOnce(ceilingExtract(timedOutUrl));

    const result = await novadaResearch(
      { question: "What is cookie consent law?", depth: "quick" },
      API_KEY
    );

    // The agent_instruction from the timed-out extraction should NOT leak into the research report
    expect(
      result,
      "agent_instruction from timed-out extraction must not appear in research output"
    ).not.toMatch(/Try render="static" to skip escalation/);
  });

  // Round 6 (review HIGH, class fix): research.ts calls novadaExtract in-process,
  // OUTSIDE the one transport choke point (applyHonestFailureFlag). It must detect
  // a failed extraction via isToolFailure(), never by re-deriving its own copy of
  // extract.ts's failure heading text (the exact duplication this round removes).
  it("GAP-P2-5 (round 6): a real toolFailure()-marked error is detected and excluded even if its wording never matches a known heading", async () => {
    const url = "https://odd-failure.example.com/page";
    mockedAxios.post.mockResolvedValue(
      searchEnvelope([{ title: "Odd Failure Page", url, description: "A page that fails oddly" }])
    );
    // Deliberately NOT one of the two historically-hardcoded headings — proves
    // detection no longer depends on matching a specific text literal at all.
    mockedNovadaExtract.mockResolvedValueOnce(
      toolFailure("## Something Else Entirely Went Wrong\nno recognizable heading here")
    );

    const result = await novadaResearch(
      { question: "What happened on the odd failure page?", depth: "quick" },
      API_KEY
    );

    expect(result).not.toContain("no recognizable heading here");
    expect(result).not.toMatch(/\u{F0001}/u);
  });

  // Mirror (pendulum — prove the discriminator is the marker, not the wording):
  // an UNMARKED string that happens to start with the OLD sentinel text must be
  // treated as real page content, never as a failure.
  it("GAP-P2-6 (round 6): an UNMARKED extraction whose body text merely contains the OLD sentinel wording is still grounded, real content — never excluded as a failure (detection is structural, never textual)", async () => {
    const url = "https://real-article.example.com/incident-retrospective";
    mockedAxios.post.mockResolvedValue(
      searchEnvelope([{ title: "Incident Retrospective", url, description: "A retrospective on a past production incident" }])
    );
    // Deliberately contains the literal old sentinel wording ("Extract Failed")
    // mid-sentence, as ordinary page prose — never via toolFailure(). If
    // detection were still text-based this would be misclassified.
    mockedNovadaExtract.mockImplementationOnce(
      okExtract(
        "This incident retrospective explains why engineers saw an 'Extract Failed' error code during a production outage that lasted three hours and affected customers across the EU region before the on-call team identified a misconfigured DNS record as the root cause."
      )
    );

    const result = await novadaResearch(
      { question: "What caused the production incident where engineers saw an Extract Failed error?", depth: "quick" },
      API_KEY
    );

    expect(result).toContain("misconfigured DNS record as the root cause");
    expect(result).toMatch(/material:grounded/);
  });
});
