import { describe, it, expect, vi, beforeEach } from "vitest";
import axios, { AxiosError } from "axios";
import { NovadaError, NovadaErrorCode } from "../../src/_core/errors.js";

vi.mock("axios");
const mockedAxios = vi.mocked(axios);

// 2026-10-26 fix (discovered writing the classifyScraperHttpError tests below):
// vitest's automock of "axios" disconnects the mocked AxiosError class's
// prototype chain from the real, global Error — `new AxiosError(...) instanceof
// Error` is FALSE under this automock (verified empirically: the real axios
// library DOES `class AxiosError extends Error`, so in PRODUCTION this is
// always true; only the test double breaks it). Every PRE-EXISTING test in this
// file that relies on `error instanceof AxiosError` (scrape.ts's own routing)
// still works unaffected — this repair only restores the inherited-from-Error
// relationship so a raw (mocked) AxiosError can ALSO satisfy classifyError()'s
// `error instanceof Error` check, exactly like it does in production. Without
// this, every classifyScraperHttpError test below would silently fall through
// to classifyError()'s generic UNKNOWN fallback regardless of status code —
// not a real product bug, but a test-double fidelity gap that would have
// hidden one.
Object.setPrototypeOf(AxiosError.prototype, Error.prototype);

// Must come after mock setup
const { novadaScrape } = await import("../../src/tools/scrape.js");

const MOCK_RECORDS = [
  { title: "iPhone 16 Pro", price: "$999", rating: "4.8", asin: "B09G9FPHY6" },
  { title: "iPhone 16", price: "$799", rating: "4.6", asin: "B09G9FPHY7" },
];

// Submit response: { code:0, data: { code:200, data: { task_id:"..." } } }
const SUBMIT_OK = {
  data: { code: 0, data: { code: 200, data: { task_id: "test-task-123" }, msg: "success" }, msg: "success" },
  status: 200,
  headers: {},
  config: {} as never,
  statusText: "OK",
};

function makeDownloadOk(records: unknown[]) {
  return {
    data: [{ spider_code: 200, rest: { results: records } }],
    status: 200,
    headers: {},
    config: {} as never,
    statusText: "OK",
  };
}

function mockSuccess(records: unknown[]) {
  mockedAxios.post.mockResolvedValue(SUBMIT_OK);
  mockedAxios.get.mockResolvedValue(makeDownloadOk(records));
}

function mockApiError(code: number, msg: string) {
  mockedAxios.post.mockResolvedValue({
    data: { code, data: null, msg },
    status: 200,
    headers: {},
    config: {} as never,
    statusText: "OK",
  });
}

function mockTaskError(errMsg: string, errCode?: number) {
  mockedAxios.post.mockResolvedValue(SUBMIT_OK);
  mockedAxios.get.mockResolvedValue({
    data: [{ error: errMsg, ...(errCode !== undefined ? { error_code: errCode } : {}) }],
    status: 200,
    headers: {},
    config: {} as never,
    statusText: "OK",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("novadaScrape — output formats", () => {
  it("returns markdown table by default", async () => {
    mockSuccess(MOCK_RECORDS);
    const result = await novadaScrape(
      { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
      "test-key"
    );
    expect(result).toContain("## Scrape Results");
    expect(result).toContain("amazon.com");
    expect(result).toContain("amazon_product_by-keywords");
    expect(result).toContain("iPhone 16 Pro");
    expect(result).toContain("|"); // markdown table
  });

  it("returns JSON fenced block for format=json", async () => {
    mockSuccess(MOCK_RECORDS);
    const result = await novadaScrape(
      { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "json", limit: 20 },
      "test-key"
    );
    expect(result).toContain("```json");
    const jsonMatch = result.match(/```json\n([\s\S]+?)\n```/);
    expect(jsonMatch).not.toBeNull();
    const parsed = JSON.parse(jsonMatch![1]);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].title).toBe("iPhone 16 Pro");
  });

  it("returns CSV fenced block for format=csv", async () => {
    mockSuccess(MOCK_RECORDS);
    const result = await novadaScrape(
      { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "csv", limit: 20 },
      "test-key"
    );
    expect(result).toContain("```csv");
    expect(result).toContain("title,price,rating,asin");
    expect(result).toContain("iPhone 16 Pro");
  });

  it("returns HTML string for format=html", async () => {
    mockSuccess(MOCK_RECORDS);
    const result = await novadaScrape(
      { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "html", limit: 20 },
      "test-key"
    );
    expect(result).toContain("<table>");
    expect(result).toContain("<th>title</th>");
    expect(result).toContain("iPhone 16 Pro");
  });

  it("returns base64 xlsx block for format=xlsx", async () => {
    mockSuccess(MOCK_RECORDS);
    const result = await novadaScrape(
      { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "xlsx", limit: 20 },
      "test-key"
    );
    expect(result).toContain("base64");
    const b64Match = result.match(/```\n([A-Za-z0-9+/=\n]+)\n```/);
    expect(b64Match).not.toBeNull();
    // Verify it's valid base64 by decoding
    const buf = Buffer.from(b64Match![1].trim(), "base64");
    // xlsx is zip — PK header
    expect(buf[0]).toBe(0x50);
    expect(buf[1]).toBe(0x4b);
  });

  it("returns base64 xlsx block for format=excel (MCP schema alias)", async () => {
    mockSuccess(MOCK_RECORDS);
    const result = await novadaScrape(
      { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "excel", limit: 20 },
      "test-key"
    );
    expect(result).toContain("base64");
    expect(result).toContain("format: excel");
    const b64Match = result.match(/```\n([A-Za-z0-9+/=\n]+)\n```/);
    expect(b64Match).not.toBeNull();
    // Verify base64 decodes to a real xlsx (zip PK header)
    const buf = Buffer.from(b64Match![1].trim(), "base64");
    expect(buf[0]).toBe(0x50); // 'P'
    expect(buf[1]).toBe(0x4b); // 'K'
  });

  it("CSV has header row and data rows", async () => {
    mockSuccess(MOCK_RECORDS);
    const result = await novadaScrape(
      { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "csv", limit: 20 },
      "test-key"
    );
    const csvMatch = result.match(/```csv\n([\s\S]+?)\n```/);
    expect(csvMatch).not.toBeNull();
    const lines = csvMatch![1].trim().split("\n");
    // Header row present
    expect(lines[0]).toContain("title");
    // At least 2 data rows
    expect(lines.length).toBeGreaterThanOrEqual(3); // header + 2 records
    // Data row contains the first record's title
    expect(lines.slice(1).some(l => l.includes("iPhone 16 Pro"))).toBe(true);
  });

  it("CSV drops base64 blob columns and RFC-4180 quotes comma cells", async () => {
    // A favicon/image base64 data URI (useless in a spreadsheet) + a long unbroken
    // base64 blob + a title containing a comma (must be quoted to round-trip).
    const bigBlob = "A".repeat(300); // 300-char unbroken base64-looking token
    const recs = [
      {
        title: "Widget, Deluxe Edition",
        price: "$19",
        favicon: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAA==",
        thumbnail: bigBlob,
        url: "https://example.com/widget",
      },
      {
        title: "Gadget",
        price: "$29",
        favicon: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAA==",
        thumbnail: bigBlob,
        url: "https://example.com/gadget",
      },
    ];
    mockSuccess(recs);
    const result = await novadaScrape(
      { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "widget" }, format: "csv", limit: 20 },
      "test-key"
    );
    const csvMatch = result.match(/```csv\n([\s\S]+?)\n```/);
    expect(csvMatch).not.toBeNull();
    const csv = csvMatch![1];

    // 1. Base64 blobs must NOT appear anywhere in the CSV.
    expect(csv).not.toContain("data:image");
    expect(csv).not.toContain(bigBlob);
    // The blob column headers should be dropped too.
    const header = csv.split("\n")[0];
    expect(header).not.toContain("favicon");
    expect(header).not.toContain("thumbnail");
    // Useful columns survive, key columns lead (title first).
    expect(header.startsWith("title")).toBe(true);
    expect(header).toContain("price");
    expect(header).toContain("url");

    // 2. The comma-containing title cell must be RFC-4180 quoted so it round-trips.
    expect(csv).toContain('"Widget, Deluxe Edition"');
    // Parse the first data row respecting quotes → the title field is intact.
    const firstDataRow = csv.split("\n")[1];
    const cells = parseCsvLine(firstDataRow);
    expect(cells[0]).toBe("Widget, Deluxe Edition"); // comma preserved inside one cell
    expect(cells[1]).toBe("$19");
  });
});

/** Minimal RFC-4180 line parser for test assertions (handles quoted commas). */
function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQuotes) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } // escaped quote
        else inQuotes = false;
      } else cur += c;
    } else {
      if (c === '"') inQuotes = true;
      else if (c === ",") { out.push(cur); cur = ""; }
      else cur += c;
    }
  }
  out.push(cur);
  return out;
}

describe("novadaScrape — request format", () => {
  it("sends correct scraper_name, scraper_id, and operation params", async () => {
    mockSuccess(MOCK_RECORDS);
    await novadaScrape(
      { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone", num: 5 }, format: "markdown", limit: 20 },
      "test-key"
    );
    expect(mockedAxios.post).toHaveBeenCalled();
    const [url, body, config] = mockedAxios.post.mock.calls[0];
    expect(url).toContain("scraper.novada.com");
    const form = body as URLSearchParams;
    expect(form.get("scraper_name")).toBe("amazon.com");
    // scrape.ts resolves the legacy alias "amazon_product_by-keywords" to the
    // canonical "amazon_product_keywords" (OPERATION_ALIASES) BEFORE calling
    // submitScrapeTask, so the wire-level scraper_id is the canonical slug.
    expect(form.get("scraper_id")).toBe("amazon_product_keywords");
    // amazon_product_keywords is catalog format:"params" (Format B) — op params
    // are sent as a JSON array under scraper_params, not as flat form fields
    // (see src/data/scraper_catalog.ts + submitScrapeTask's per-op format lookup).
    const scraperParamsRaw = form.get("scraper_params");
    expect(scraperParamsRaw).not.toBeNull();
    const scraperParams = JSON.parse(scraperParamsRaw!);
    expect(scraperParams[0].keyword).toBe("iphone");
    expect((config as Record<string, unknown>).headers).toMatchObject({
      "Authorization": "Bearer test-key",
      "Content-Type": "application/x-www-form-urlencoded",
    });
  });

  it("polls the download endpoint with task_id and apikey", async () => {
    mockSuccess(MOCK_RECORDS);
    await novadaScrape(
      { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
      "test-key"
    );
    expect(mockedAxios.get).toHaveBeenCalled();
    const [url] = mockedAxios.get.mock.calls[0];
    expect(url).toContain("api.novada.com");
    expect(url).toContain("scraper_download");
    expect(url).toContain("task_id=test-task-123");
    expect(url).toContain("apikey=test-key");
  });

  it("respects limit — truncates records to limit", async () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ id: i, name: `Product ${i}` }));
    mockSuccess(many);
    const result = await novadaScrape(
      { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "json", limit: 10 },
      "test-key"
    );
    const jsonMatch = result.match(/```json\n([\s\S]+?)\n```/);
    const parsed = JSON.parse(jsonMatch![1]);
    expect(parsed).toHaveLength(10);
  });

  it("retries polling when task is pending (code 27202)", async () => {
    mockedAxios.post.mockResolvedValue(SUBMIT_OK);
    mockedAxios.get
      .mockResolvedValueOnce({
        data: { code: 27202, data: null, msg: "" },
        status: 200, headers: {}, config: {} as never, statusText: "OK",
      })
      .mockResolvedValueOnce(makeDownloadOk(MOCK_RECORDS));

    const result = await novadaScrape(
      { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
      "test-key"
    );
    expect(mockedAxios.get).toHaveBeenCalledTimes(2);
    expect(result).toContain("iPhone 16 Pro");
  });
});

describe("novadaScrape — flattenRecord edge cases", () => {
  it("flattens array-of-objects fields into indexed keys", async () => {
    const nested = [{ title: "Product", images: [{ url: "http://a.com/1.jpg" }, { url: "http://b.com/2.jpg" }] }];
    mockSuccess(nested);
    const result = await novadaScrape(
      { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
      "test-key"
    );
    expect(result).toContain("images.0.url");
    expect(result).toContain("images.1.url");
  });

  it("flattens deeply nested objects with dot-path keys", async () => {
    const nested = [{ title: "X", price: { value: "999", currency: "USD" } }];
    mockSuccess(nested);
    const result = await novadaScrape(
      { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
      "test-key"
    );
    expect(result).toContain("price.value");
    expect(result).toContain("price.currency");
  });
});

// NOTE: novadaScrape's error contract changed from catch-and-return-a-JSON-string
// to THROW a typed NovadaError (or, for a few raw upstream messages, a plain
// Error) — see the try/catch wrapping the whole function body in scrape.ts.
// index.ts is what turns a thrown error into isError:true for the MCP response;
// the tool function itself no longer swallows errors into a JSON envelope.
describe("novadaScrape — error handling", () => {
  it("throws PRODUCT_UNAVAILABLE (not_activated) for code 11006 (account permissions)", async () => {
    mockApiError(11006, "Scraper error");
    let thrown: unknown;
    try {
      await novadaScrape(
        { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
        "test-key"
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(NovadaError);
    const err = thrown as NovadaError;
    // amazon_product_keywords (canonical, resolved from the alias) IS in the active
    // catalog, so 11006 here means "not activated on this account" (not unknown op).
    expect(err.code).toBe(NovadaErrorCode.PRODUCT_UNAVAILABLE);
    expect(err.detail).toBe("not_activated");
    expect(err.message).toContain("not_activated");
    expect(err.message).toContain("not activated on this account");
    expect(err.message).toContain("dashboard.novada.com/overview/products");
  });

  it("throws INVALID_PARAMS for code 11008 (bad platform name)", async () => {
    mockApiError(11008, "Scraper name error");
    let thrown: unknown;
    try {
      await novadaScrape(
        { platform: "bad-platform", operation: "something", params: {}, format: "markdown", limit: 20 },
        "test-key"
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(NovadaError);
    const err = thrown as NovadaError;
    expect(err.code).toBe(NovadaErrorCode.INVALID_PARAMS);
    expect(err.detail).toBe("code 11008");
    expect(err.message).toContain("Unknown platform");
  });

  it("throws a plain Error for code 11000 (invalid API key)", async () => {
    mockApiError(11000, "Invalid ApiKey");
    let thrown: unknown;
    try {
      await novadaScrape(
        { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
        "test-key"
      );
    } catch (e) {
      thrown = e;
    }
    // Code 11000 falls through submitScrapeTask's generic errorMessages map and
    // throws a plain Error (not a typed NovadaError) — the index.ts dispatch
    // layer classifies it via classifyError, not the tool itself.
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe("Scraper error (code 11000): Invalid API key.");
  });

  it("returns no-data message when API returns empty array", async () => {
    mockSuccess([]);
    const result = await novadaScrape(
      { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
      "test-key"
    );
    expect(result).toContain("No records returned");
  });

  it("throws API_DOWN when task fails with error in download result", async () => {
    mockTaskError("500 Internal Server Error", 500);
    let thrown: unknown;
    try {
      await novadaScrape(
        // q is required by preflightScrape for google_search (SEARCH_QUERY_KEYS);
        // the original empty params:{} tripped the missing-param preflight check
        // instead of ever reaching the download-error path this test targets.
        { platform: "google.com", operation: "google_search", params: { q: "test" }, format: "markdown", limit: 20 },
        "test-key"
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(NovadaError);
    const err = thrown as NovadaError;
    expect(err.code).toBe(NovadaErrorCode.API_DOWN);
    expect(err.message).toContain("all failed");
    expect(err.message).toContain("error_code: 500");
  });

  it("throws with an embedded 11006 hint when the raw upstream exception message mentions it", async () => {
    // Arrange: axios.post itself REJECTS with a plain Error whose text happens to
    // mention "code 11006" — this is NOT the same path as submitScrapeTask's own
    // typed `body.code === 11006` branch (that one throws a NovadaError). A raw
    // exception from the HTTP call is not specially reclassified; it propagates
    // as the same plain Error all the way out of novadaScrape.
    mockedAxios.post.mockRejectedValue(new Error("Scraper error (code 11006): Scraper API not yet activated on this account."));
    let thrown: unknown;
    try {
      await novadaScrape(
        { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
        "test-key"
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(NovadaError);
    expect((thrown as Error).message).toContain("code 11006");
    expect((thrown as Error).message).toContain("not yet activated");
  });

  it("throws the underlying error when the API call rejects with a network error", async () => {
    // Arrange: mock to throw a generic network error
    mockedAxios.post.mockRejectedValue(new Error("ECONNREFUSED network error"));
    // Assert: novadaScrape does NOT catch-and-stringify; the network error
    // propagates unchanged (index.ts's classifyError is what turns it into a
    // structured isError:true response at the MCP dispatch boundary).
    await expect(
      novadaScrape(
        { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
        "test-key"
      )
    ).rejects.toThrow("ECONNREFUSED network error");
  });

  // 2026-10-26 fix (nightly canary INVARIANT_3[scrape] regression — GitHub
  // issue; CHANGELOG entry this date): a prior worker's TOW2-307 Task 2
  // investigation on 2026-10-13 PROVED that scrape.ts's poll catch rewrapped
  // this exact 429 into a plain Error (by design) and that classifyError(),
  // called downstream, still recognized the "429" substring and classified it
  // as RATE_LIMITED — true for the npm-package STDIO dispatch (index.ts's
  // CallToolRequestSchema catch calls classifyError() on EVERY thrown error).
  // What that investigation did NOT cover: the HOSTED gateway
  // (hosted-server/vercel/api/mcp.ts) runs its OWN, separate catch-all, which
  // only special-cases `instanceof NovadaError` and otherwise degrades to a
  // raw, truncated "Tool error: <message>" string with NO code/
  // agent_instruction/retry guidance — exactly what the 2026-10-26 nightly
  // canary observed in production ("Tool error: Failed to retrieve scraper
  // results: Request failed with status code 429", is_error=True, no obvious
  // upstream signal). scrape.ts now classifies this error AT THE THROW SITE
  // (classifyScraperHttpError, which delegates to classifyError() — the SAME
  // function, just invoked earlier) so the result is deployment-surface-
  // independent: `thrown` IS a NovadaError regardless of which dispatch layer
  // eventually formats it for the agent.
  it("classifies a raw 429 from the result-poll endpoint as RATE_LIMITED, with resume-by-task_id guidance", async () => {
    mockedAxios.post.mockResolvedValue(SUBMIT_OK);
    // NOTE: under vi.mock("axios") automock, AxiosError's constructor body is
    // replaced (message/name are NOT set by `new AxiosError(msg, code)` — verified
    // empirically), so `.message` must be assigned directly to reproduce axios's
    // real default 429 error shape. `.response` works fine via plain assignment too.
    const err429 = new AxiosError("orig", "ERR_BAD_REQUEST");
    err429.message = "Request failed with status code 429";
    Object.defineProperty(err429, "response", { value: { status: 429, data: "Too Many Requests" } });
    mockedAxios.get.mockRejectedValue(err429);

    let thrown: unknown;
    try {
      await novadaScrape(
        { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
        "test-key"
      );
    } catch (e) {
      thrown = e;
    }

    // scrape.ts now classifies AT THE THROW SITE — `thrown` is already a
    // structured NovadaError, not a plain Error waiting on a downstream catch.
    expect(thrown).toBeInstanceOf(NovadaError);
    const err = thrown as NovadaError;
    expect(err.code).toBe(NovadaErrorCode.RATE_LIMITED);
    expect(err.retryable).toBe(true);
    // A task_id DOES already exist at poll-time — the message must name it and
    // say it's safe to resume (not re-submit, which would incur a new charge).
    expect(err.message).toContain("test-task-123");
    expect(err.message.toLowerCase()).toContain("resume");

    const agentText = err.toAgentString();
    expect(agentText).toContain("Error [RATE_LIMITED]");
    expect(agentText).toContain("failure_class: quota");
    expect(agentText).toContain("retry_after_ms");
    expect(agentText.toLowerCase()).toContain("serialize");
    // The exact unstructured string the nightly canary observed must never
    // reach an agent again.
    expect(agentText).not.toContain("Tool error:");
  });

  // Round 3 (S1-connector, item 3, live-verified 2026-10-13): upstream business code
  // 10000 ("serp capture failed") must classify as an API_DOWN NovadaError carrying a
  // per-platform hint (serpCaptureFailedHint, _core/errors.ts) — the yandex.com case
  // specifically naming a working regional TLD, every other platform getting SOME
  // actionable (if generic) hint. Class rule, not a yandex-only branch — verified
  // against both a search-engine domain (yandex.com) and a non-search-engine one
  // (amazon.com) through the SAME code path.
  describe("Round 3 item 3 — code 10000 ('serp capture failed') per-platform classification", () => {
    it("yandex.com (via novada_scrape's generic dispatch) gets the capture-failure hint (no TLD switch when a regional yandex_domain is set)", async () => {
      // Round 4 (F7): yandex_domain="yandex.com" is now preflight-rejected as a
      // KNOWN-broken value (data/known_broken_param_values.ts), a separate, earlier
      // check than this test's target (code-10000 classification for a live upstream
      // response). Use "yandex.kz" — a valid, non-working-alternative TLD not in that
      // table — so this test keeps exercising the GENERIC code-10000 classification
      // path, independent of F7's specific rejection (covered by its own tests).
      mockApiError(10000, "serp capture failed");
      let thrown: unknown;
      try {
        await novadaScrape(
          { platform: "yandex.com", operation: "yandex", params: { q: "test", yandex_domain: "yandex.kz" }, format: "markdown", limit: 20 },
          "test-key",
        );
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(NovadaError);
      const err = thrown as NovadaError;
      expect(err.code).toBe(NovadaErrorCode.API_DOWN);
      expect(err.message).toContain("serp capture failed");
      // 0.9.59 I13 (RV-review R2-3): the hint follows the yandex_domain sent (params reach the
      // hint through the generic dispatch). Only a yandex.com request is told to switch TLD.
      expect(err.message).toContain("upstream capture failure, not a bad query");
      expect(err.message).not.toContain('instead of "yandex.com"');
      expect(err.retryable).toBe(true);
    });

    it("a non-search-engine platform (amazon.com) gets a generic (non-yandex) hint for the same code", async () => {
      mockApiError(10000, "result data not exist");
      let thrown: unknown;
      try {
        await novadaScrape(
          { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
          "test-key",
        );
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(NovadaError);
      const err = thrown as NovadaError;
      expect(err.code).toBe(NovadaErrorCode.API_DOWN);
      expect(err.message).toContain("result data not exist");
      expect(err.message).not.toContain("yandex_domain");
    });
  });

  // Round 3 (S1-connector, item 1, live-verified 2026-10-13): reproduces the exact
  // "undefined" bug — an AxiosError with NO `.response` at all (status/body both
  // undefined) at submit-time used to interpolate directly into
  // `Scraper API error (HTTP ${status}): ${JSON.stringify(body)}`, producing the
  // literal substring "undefined" twice with no error code attached. These tests
  // assert the fix: the message NEVER contains "undefined", and a NovadaErrorCode
  // is always carried, for both submit-time and poll-time, timeout vs. plain
  // network failure.
  describe("Round 3 item 1 — no-response AxiosError classification (never 'undefined', always a code)", () => {
    it("submit-time timeout (ECONNABORTED, no .response): TIMEOUT code, names 60s, no task_id to resume", async () => {
      const errTimeout = new AxiosError("timeout of 60000ms exceeded", "ECONNABORTED");
      errTimeout.message = "timeout of 60000ms exceeded";
      // NOTE: deliberately do NOT set `.response` at all — this is the exact shape
      // that reproduced the bug (both `error.response?.status` and `.data` undefined).
      mockedAxios.post.mockRejectedValue(errTimeout);

      let thrown: unknown;
      try {
        await novadaScrape(
          { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
          "test-key"
        );
      } catch (e) {
        thrown = e;
      }

      expect(thrown).toBeInstanceOf(NovadaError);
      const err = thrown as NovadaError;
      expect(err.code).toBe(NovadaErrorCode.TIMEOUT);
      expect(err.message.toLowerCase()).not.toContain("undefined");
      expect(err.message).toContain("60s");
      expect(err.message.toLowerCase()).not.toContain("task_id"); // no task was created yet — never claim a resumable task_id
      expect(err.retryable).toBe(true);
    });

    it("submit-time plain network failure (no .response, not a timeout): API_DOWN code, no 'undefined'", async () => {
      const errNetwork = new AxiosError("getaddrinfo ENOTFOUND scraper.novada.com", "ENOTFOUND");
      errNetwork.message = "getaddrinfo ENOTFOUND scraper.novada.com";
      mockedAxios.post.mockRejectedValue(errNetwork);

      let thrown: unknown;
      try {
        await novadaScrape(
          { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
          "test-key"
        );
      } catch (e) {
        thrown = e;
      }

      expect(thrown).toBeInstanceOf(NovadaError);
      const err = thrown as NovadaError;
      expect(err.code).toBe(NovadaErrorCode.API_DOWN);
      expect(err.message.toLowerCase()).not.toContain("undefined");
      expect(err.message).toContain("ENOTFOUND");
    });

    it("poll-time timeout (ECONNABORTED, no .response): TIMEOUT code, names 30s, and tells the agent to resume with the KNOWN task_id", async () => {
      mockedAxios.post.mockResolvedValue(SUBMIT_OK); // submit succeeds -> task_id = "test-task-123"
      const errTimeout = new AxiosError("timeout of 30000ms exceeded", "ECONNABORTED");
      errTimeout.message = "timeout of 30000ms exceeded";
      mockedAxios.get.mockRejectedValue(errTimeout);

      let thrown: unknown;
      try {
        await novadaScrape(
          { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
          "test-key"
        );
      } catch (e) {
        thrown = e;
      }

      expect(thrown).toBeInstanceOf(NovadaError);
      const err = thrown as NovadaError;
      expect(err.code).toBe(NovadaErrorCode.TIMEOUT);
      expect(err.message.toLowerCase()).not.toContain("undefined");
      expect(err.message).toContain("30s");
      // Unlike the submit-time case, a task_id DOES already exist — the message
      // must name it and say it's safe to resume (not re-submit).
      expect(err.message).toContain("test-task-123");
      expect(err.message.toLowerCase()).toContain("resume");
      expect(err.retryable).toBe(true);
    });

    it("poll-time plain network failure (no .response, not a timeout): API_DOWN code, still names the resumable task_id, no 'undefined'", async () => {
      mockedAxios.post.mockResolvedValue(SUBMIT_OK);
      const errNetwork = new AxiosError("socket hang up", "ECONNRESET");
      errNetwork.message = "socket hang up";
      mockedAxios.get.mockRejectedValue(errNetwork);

      let thrown: unknown;
      try {
        await novadaScrape(
          { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
          "test-key"
        );
      } catch (e) {
        thrown = e;
      }

      expect(thrown).toBeInstanceOf(NovadaError);
      const err = thrown as NovadaError;
      expect(err.code).toBe(NovadaErrorCode.API_DOWN);
      expect(err.message.toLowerCase()).not.toContain("undefined");
      expect(err.message).toContain("socket hang up");
      expect(err.message).toContain("test-task-123");
      expect(err.message.toLowerCase()).toContain("resume");
    });

    // 2026-10-26 fix: this used to assert the OPPOSITE — that a has-.response
    // AxiosError stayed a plain, unclassified Error, relying on a LATER
    // dispatch layer to call classifyError(). That assumption is false on the
    // hosted gateway (see the poll-path 429 test above for the full
    // rationale) — this submit-path sibling classifies at the throw site via
    // classifyScraperHttpError for the identical reason.
    it("submit-time 500 WITH a real .response (status well-defined): classifies as API_DOWN at the throw site, no task_id to resume yet", async () => {
      const err500 = new AxiosError("Request failed with status code 500", "ERR_BAD_RESPONSE");
      err500.message = "Request failed with status code 500";
      Object.defineProperty(err500, "response", { value: { status: 500, data: { msg: "internal error" } } });
      mockedAxios.post.mockRejectedValue(err500);

      let thrown: unknown;
      try {
        await novadaScrape(
          { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
          "test-key"
        );
      } catch (e) {
        thrown = e;
      }

      expect(thrown).toBeInstanceOf(NovadaError);
      const err = thrown as NovadaError;
      expect(err.code).toBe(NovadaErrorCode.API_DOWN);
      expect(err.retryable).toBe(true);
      expect(err.message.toLowerCase()).not.toContain("undefined");
      // No task_id exists at submit-time — never claim a resumable task_id.
      expect(err.message.toLowerCase()).not.toContain("resume");
      expect(err.toAgentString()).not.toContain("Tool error:");
    });
  });

  // 2026-10-26 fix (nightly canary INVARIANT_3[scrape] regression): class-table
  // over the full set of classifyError()-recognized statuses, the 401/403 rows
  // classifyScraperHttpError decides itself, PLUS two mirror rows that must NOT
  // be mislabeled rate-limited/upstream (404/400) — run against BOTH call sites
  // (submit and poll), so a status special-cased at one site and not the other
  // fails here (that is how the poll-time 403 → UNKNOWN gap was found).
  describe("2026-10-26 fix — classifyScraperHttpError status-class table (submit + poll)", () => {
    const CLASSIFIED_STATUSES: Array<{
      status: number;
      expectedCode: NovadaErrorCode;
      expectRetryable: boolean;
    }> = [
      { status: 429, expectedCode: NovadaErrorCode.RATE_LIMITED, expectRetryable: true },
      { status: 500, expectedCode: NovadaErrorCode.API_DOWN, expectRetryable: true },
      { status: 502, expectedCode: NovadaErrorCode.API_DOWN, expectRetryable: true },
      { status: 503, expectedCode: NovadaErrorCode.API_DOWN, expectRetryable: true },
      // 403 at the scraper edge is usually a transient geo/WAF/rate block, 401 a
      // real auth failure — classifyError() cannot tell them apart from axios's
      // bare message, so the helper decides both for every call site.
      { status: 403, expectedCode: NovadaErrorCode.API_DOWN, expectRetryable: true },
      { status: 401, expectedCode: NovadaErrorCode.INVALID_API_KEY, expectRetryable: false },
      // Mirror rows (SOP step 5): neither 404 nor 400 carries any of
      // classifyError()'s recognized prose signals — both must fall through to
      // the generic UNKNOWN (permanent, non-retryable) classification, never
      // get mislabeled RATE_LIMITED or API_DOWN.
      { status: 404, expectedCode: NovadaErrorCode.UNKNOWN, expectRetryable: false },
      { status: 400, expectedCode: NovadaErrorCode.UNKNOWN, expectRetryable: false },
    ];
    const PHASES = ["submit", "poll"] as const;

    for (const phase of PHASES) {
      for (const { status, expectedCode, expectRetryable } of CLASSIFIED_STATUSES) {
        it(`${phase}-time HTTP ${status} -> ${expectedCode} (retryable=${expectRetryable})`, async () => {
          const err = new AxiosError(`Request failed with status code ${status}`, "ERR_BAD_RESPONSE");
          err.message = `Request failed with status code ${status}`;
          Object.defineProperty(err, "response", { value: { status, data: { msg: "upstream error" } } });
          if (phase === "submit") {
            mockedAxios.post.mockRejectedValue(err);
          } else {
            mockedAxios.post.mockResolvedValue(SUBMIT_OK); // submit succeeds -> task_id = "test-task-123"
            mockedAxios.get.mockRejectedValue(err);
          }

          let thrown: unknown;
          try {
            await novadaScrape(
              { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
              "test-key"
            );
          } catch (e) {
            thrown = e;
          }

          expect(thrown).toBeInstanceOf(NovadaError);
          const classified = thrown as NovadaError;
          expect(classified.code).toBe(expectedCode);
          expect(classified.retryable).toBe(expectRetryable);
          expect(classified.toAgentString()).not.toContain("Tool error:");
          // Resume guidance only where a task_id exists AND retrying can help;
          // never at submit-time (nothing to resume) and never on a permanent error.
          const resumable = phase === "poll" && expectRetryable;
          expect(classified.message.includes('task_id="test-task-123"')).toBe(resumable);
          if (resumable) expect(classified.message).not.toContain("Retry once");
        });
      }
    }
  });
});

// #6: pre-flight validation — reject a bad op id / missing required param BEFORE
// any backend round-trip, so a typo can't hang ~60s and 504 on the hosted endpoint.
describe("novadaScrape — pre-flight (#6)", () => {
  it("rejects an unknown operation for a known platform without calling the API", async () => {
    const { preflightScrape } = await import("../../src/tools/scrape.js");
    const err = preflightScrape("amazon.com", "amazon_product_totally-made-up", { keyword: "x" });
    expect(err).not.toBeNull();
    expect(err!.code).toBe("INVALID_PARAMS");
    expect(err!.detail).toBe("preflight:unknown_operation");
    // agent_instruction lists valid operations so the agent can self-correct
    expect(err!.agent_instruction).toContain("amazon_product_asin");
    // FIX 3: the primary message ALSO lists the platform's valid operations, so
    // the op list survives even if only .message is surfaced to the agent.
    expect(err!.message).toContain("Valid operations for amazon.com:");
    expect(err!.message).toContain("amazon_product_asin");
    expect(mockedAxios.post).not.toHaveBeenCalled();
  });

  it("rejects a valid operation that is missing its required param", async () => {
    const { preflightScrape } = await import("../../src/tools/scrape.js");
    const err = preflightScrape("amazon.com", "amazon_product_asin", {});
    expect(err).not.toBeNull();
    expect(err!.code).toBe("INVALID_PARAMS");
    expect(err!.detail).toBe("preflight:missing_param");
    expect(err!.agent_instruction).toContain("asin");
    expect(mockedAxios.post).not.toHaveBeenCalled();
  });

  it("treats a whitespace-only required param as missing", async () => {
    const { preflightScrape } = await import("../../src/tools/scrape.js");
    const err = preflightScrape("tiktok.com", "tiktok_posts_url", { url: "   " });
    expect(err).not.toBeNull();
    expect(err!.detail).toBe("preflight:missing_param");
  });

  it("passes a valid operation with its required param", async () => {
    const { preflightScrape } = await import("../../src/tools/scrape.js");
    expect(preflightScrape("amazon.com", "amazon_product_asin", { asin: "B09XYZ" })).toBeNull();
  });

  it("defers an unknown/inactive platform to the backend (returns null)", async () => {
    const { preflightScrape } = await import("../../src/tools/scrape.js");
    // reddit.com is not in the active-platform map → must not hard-reject here
    expect(preflightScrape("reddit.com", "reddit_posts_subreddit", {})).toBeNull();
  });

  it("accepts any of q/keyword/query for search-engine operations", async () => {
    const { preflightScrape } = await import("../../src/tools/scrape.js");
    expect(preflightScrape("google.com", "google_search", { q: "hi" })).toBeNull();
    expect(preflightScrape("google.com", "google_search", { keyword: "hi" })).toBeNull();
    expect(preflightScrape("google.com", "google_search", {})).not.toBeNull();
  });

  // FIX 1: the preflight OR/AND gap. Catalog-derived "params"-format ops with more
  // than one required field are INDEPENDENTLY required (AND), not alternates (OR).
  // Previously `.some(...)` let any ONE of these keys satisfy preflight, so a call
  // missing a second required field sailed through preflight and only failed at the
  // backend (or hung until the network round-trip completed).
  it("requires ALL independently-required catalog keys for a multi-required 'params'-format op (AND, not OR)", async () => {
    const { preflightScrape } = await import("../../src/tools/scrape.js");
    // amazon_product-list_keywords-domain needs BOTH keyword AND domain.
    expect(preflightScrape("amazon.com", "amazon_product-list_keywords-domain", { keyword: "coffee" })).not.toBeNull();
    expect(preflightScrape("amazon.com", "amazon_product-list_keywords-domain", { domain: "https://www.amazon.com" })).not.toBeNull();
    expect(
      preflightScrape("amazon.com", "amazon_product-list_keywords-domain", { keyword: "coffee", domain: "https://www.amazon.com" }),
    ).toBeNull();
  });

  it("names the specific missing key(s) in the AND-required error message", async () => {
    const { preflightScrape } = await import("../../src/tools/scrape.js");
    const err = preflightScrape("amazon.com", "amazon_global-product_category-url", { url: "https://www.amazon.com/s?k=coffer" });
    expect(err).not.toBeNull();
    expect(err!.detail).toBe("preflight:missing_param");
    expect(err!.message).toContain("maximum");
    expect(err!.agent_instruction).toContain("maximum");

    // Missing all 3 independently-required keys names all 3.
    const err2 = preflightScrape("amazon.com", "amazon_global-product_keywords-brand", {});
    expect(err2).not.toBeNull();
    expect(err2!.message).toContain("keyword");
    expect(err2!.message).toContain("brands");
    expect(err2!.message).toContain("max_pages");
  });

  it("passes AND-required preflight once every independently-required key is present", async () => {
    const { preflightScrape } = await import("../../src/tools/scrape.js");
    expect(
      preflightScrape("amazon.com", "amazon_global-product_category-url", { url: "https://www.amazon.com/s?k=coffer", maximum: 3 }),
    ).toBeNull();
    expect(
      preflightScrape("amazon.com", "amazon_global-product_keywords-brand", { keyword: "iphone", brands: "Apple", max_pages: 1 }),
    ).toBeNull();
  });

  // Regression guard: google_search_url is a "flat" op with 2 catalog-required keys
  // (url, json) that is NOT a SEARCH_ENGINE_OP_KEYS alias. `json` is auto-populated
  // downstream in submitScrapeTask for flat ops and is never actually supplied by
  // the caller — CUSTOM_AND_REQUIRED_KEYS overrides the AND-required set to just
  // `url` so a normal call (which never passes `json` explicitly) still passes.
  it("does not regress flat non-alias ops like google_search_url to AND-require json (auto-injected downstream)", async () => {
    const { preflightScrape } = await import("../../src/tools/scrape.js");
    expect(preflightScrape("google.com", "google_search_url", { url: "https://www.google.com/search?q=test" })).toBeNull();
  });

  // B1 (2026-07-20, synthesis.md blocker): live probe confirmed these 6 ops return
  // code:400/data:null when their non-query AND-required param is omitted, but
  // preflight previously let them through on the query alias alone. Prove BOTH
  // directions: missing the extra key throws locally; present, it passes.
  describe("AND-required backend params beyond the search query (B1)", () => {
    it("google_search_url: requires url", async () => {
      const { preflightScrape } = await import("../../src/tools/scrape.js");
      const err = preflightScrape("google.com", "google_search_url", {});
      expect(err).not.toBeNull();
      expect(err!.detail).toBe("preflight:missing_param");
      expect(err!.message).toContain("url");
      // A call with only the auto-injected-elsewhere `json` key (no url) must still fail.
      expect(preflightScrape("google.com", "google_search_url", { json: 1 })).not.toBeNull();
      expect(
        preflightScrape("google.com", "google_search_url", { url: "https://www.google.com/search?q=test" }),
      ).toBeNull();
    });

    it("google_serp_web: requires domain in addition to the query", async () => {
      const { preflightScrape } = await import("../../src/tools/scrape.js");
      const err = preflightScrape("google.com", "google_serp_web", { q: "laptop" });
      expect(err).not.toBeNull();
      expect(err!.detail).toBe("preflight:missing_param");
      expect(err!.message).toContain("domain");
      // Missing the query entirely still fails on the query-alias check (unchanged).
      expect(preflightScrape("google.com", "google_serp_web", { domain: "google.com" })).not.toBeNull();
      expect(preflightScrape("google.com", "google_serp_web", { q: "laptop", domain: "google.com" })).toBeNull();
      expect(preflightScrape("google.com", "google_serp_web", { keyword: "laptop", domain: "google.com" })).toBeNull();
    });

    // Re-audit (2026-07-20): the initial B1 pass wrongly added these two to
    // SEARCH_ENGINE_EXTRA_REQUIRED_KEYS. Live-verified against scraper.novada.com:
    // both return 200 + real data with ONLY a query key and NO domain — unlike
    // google_serp_web, which genuinely needs domain (see the test above). Preflight
    // must PASS these on the query alone; do not re-tighten without fresh live
    // evidence of a 400/empty response.
    it("google_serp_jobs / google_serp_videos: pass preflight on the query alone (no domain required)", async () => {
      const { preflightScrape } = await import("../../src/tools/scrape.js");
      expect(preflightScrape("google.com", "google_serp_jobs", { q: "engineer" })).toBeNull();
      expect(preflightScrape("google.com", "google_serp_jobs", { q: "engineer", domain: "google.com" })).toBeNull();
      expect(preflightScrape("google.com", "google_serp_videos", { q: "cats" })).toBeNull();
      expect(preflightScrape("google.com", "google_serp_videos", { q: "cats", domain: "google.com" })).toBeNull();
      // Missing the query entirely still fails on the query-alias check (unchanged).
      expect(preflightScrape("google.com", "google_serp_jobs", {})).not.toBeNull();
      expect(preflightScrape("google.com", "google_serp_videos", {})).not.toBeNull();
    });

    it("google_serp_hotels: requires domain + check_in_date + check_out_date in addition to the query", async () => {
      const { preflightScrape } = await import("../../src/tools/scrape.js");
      const err = preflightScrape("google.com", "google_serp_hotels", { q: "paris hotels" });
      expect(err).not.toBeNull();
      expect(err!.detail).toBe("preflight:missing_param");
      expect(err!.message).toContain("domain");
      expect(err!.message).toContain("check_in_date");
      expect(err!.message).toContain("check_out_date");
      // Partially supplied extra keys still fail (every one is independently required).
      expect(
        preflightScrape("google.com", "google_serp_hotels", { q: "paris hotels", domain: "google.com" }),
      ).not.toBeNull();
      expect(
        preflightScrape("google.com", "google_serp_hotels", {
          q: "paris hotels",
          domain: "google.com",
          check_in_date: "2026-08-01",
          check_out_date: "2026-08-05",
        }),
      ).toBeNull();
    });

    it("yandex: requires yandex_domain in addition to the query", async () => {
      const { preflightScrape } = await import("../../src/tools/scrape.js");
      const err = preflightScrape("yandex.com", "yandex", { q: "moscow weather" });
      expect(err).not.toBeNull();
      expect(err!.detail).toBe("preflight:missing_param");
      expect(err!.message).toContain("yandex_domain");
      // Round 4 (F7): yandex_domain="yandex.com" is now a preflight-rejected
      // known-broken value (data/known_broken_param_values.ts) — use "yandex.ru"
      // so this assertion keeps proving the AND-required-param-pair-passes
      // behavior, not F7's separate (and separately tested) rejection.
      expect(
        preflightScrape("yandex.com", "yandex", { q: "moscow weather", yandex_domain: "yandex.ru" }),
      ).toBeNull();
    });

    // Regression: plain search ops that legitimately need ONLY the query must not
    // be over-required by the extraAll mechanism above.
    it("regression: plain google_search / bing_search / duckduckgo still pass with query-only", async () => {
      const { preflightScrape } = await import("../../src/tools/scrape.js");
      expect(preflightScrape("google.com", "google_search", { q: "apple" })).toBeNull();
      expect(preflightScrape("bing.com", "bing_search", { q: "apple" })).toBeNull();
      expect(preflightScrape("duckduckgo.com", "duckduckgo", { q: "apple" })).toBeNull();
    });
  });

  it("does not match Object.prototype keys as operations (pollution-safe)", async () => {
    const { preflightScrape } = await import("../../src/tools/scrape.js");
    const err = preflightScrape("amazon.com", "__proto__", {});
    expect(err).not.toBeNull();
    expect(err!.detail).toBe("preflight:unknown_operation");
  });

  it("resolves twitter.com → x.com so x.com operations validate", async () => {
    const { preflightScrape } = await import("../../src/tools/scrape.js");
    // preflightScrape itself takes the resolved platform; verify x.com map is correct.
    // FIX-3: catalog-authoritative param for twitter_profile_username is `user_name` (api_id 126).
    expect(preflightScrape("x.com", "twitter_profile_username", { user_name: "jack" })).toBeNull();
  });
});

// FIX-1: broken-op warning must fire on the ERROR path, not only the success path.
// When a backend_broken op fails (timeout / API_DOWN / all-errors), the caller must
// see the known-broken acknowledgement so they understand why it failed.
describe("novadaScrape — backend_broken op warning on error path (FIX-1)", () => {
  it("prepends broken-op notice to thrown error when a backend_broken op times out", async () => {
    // shein_products_keyword is marked backend_broken in the catalog (60s timeout).
    // Simulate a network timeout — the most common failure mode for broken ops.
    mockedAxios.post.mockRejectedValue(new Error("timeout of 60000ms exceeded"));

    let thrown: unknown;
    try {
      await novadaScrape(
        { platform: "shein.com", operation: "shein_products_keyword", params: { keyword: "dress" }, format: "markdown", limit: 20 },
        "test-key"
      );
    } catch (e) {
      thrown = e;
    }

    expect(thrown).toBeDefined();
    const msg = thrown instanceof Error ? thrown.message : String(thrown);
    // The broken-op notice must appear in the thrown error message
    expect(msg).toContain("currently failing on the backend");
    expect(msg).toContain("shein_products_keyword");
  });

  it("prepends broken-op notice when all download items have errors (API_DOWN path)", async () => {
    // chatgpt_answer_searchterm is backend_broken — simulate the all-errors throw.
    mockedAxios.post.mockResolvedValue(SUBMIT_OK);
    mockedAxios.get.mockResolvedValue({
      data: [{ error: "scraper connection timeout", error_code: 10000 }],
      status: 200,
      headers: {},
      config: {} as never,
      statusText: "OK",
    });

    let thrown: unknown;
    try {
      await novadaScrape(
        { platform: "chatgpt.com", operation: "chatgpt_answer_searchterm", params: { search_terms: "hello" }, format: "markdown", limit: 20 },
        "test-key"
      );
    } catch (e) {
      thrown = e;
    }

    expect(thrown).toBeDefined();
    const msg = thrown instanceof Error ? thrown.message : String(thrown);
    // The broken-op notice must appear on this error path too
    expect(msg).toContain("currently failing on the backend");
    expect(msg).toContain("chatgpt_answer_searchterm");
  });
});

// NOV-689: task_id resume path — skip submit when task_id is provided
describe("novadaScrape — task_id resume path (NOV-689)", () => {
  it("skips submit when task_id is provided and fetches result directly", async () => {
    // Arrange: provide task_id — the BILLABLE submit endpoint (scraper.novada.com/request)
    // must NOT be called. TOW2-257 Phase 1: resume now DOES issue one POST — the fast,
    // non-blocking task_status probe (api-m.novada.com) — before falling through to the
    // download endpoint, so this test mocks that probe to "Ready" and asserts specifically
    // that the SUBMIT endpoint (not just "any POST") was never hit.
    mockedAxios.post.mockImplementation(async (url: unknown) => {
      if (typeof url === "string" && url.includes("task_status")) {
        return {
          data: { code: 0, msg: "success", data: { task_id: "resume-task-abc123", status: "Ready" } },
          status: 200, headers: {}, config: {} as never, statusText: "OK",
        };
      }
      return SUBMIT_OK;
    });
    mockedAxios.get.mockResolvedValue(makeDownloadOk(MOCK_RECORDS));

    const result = await novadaScrape(
      {
        platform: "amazon.com",
        operation: "amazon_product_keywords",
        params: { keyword: "iphone" },
        format: "markdown",
        limit: 20,
        task_id: "resume-task-abc123",
      } as Parameters<typeof novadaScrape>[0],
      "test-key"
    );

    // The billable submit endpoint must NOT be called — no new billable task.
    const submitCall = mockedAxios.post.mock.calls.find(
      (c) => typeof c[0] === "string" && (c[0] as string).includes("scraper.novada.com/request"),
    );
    expect(submitCall).toBeUndefined();
    // download must be called with the provided task_id
    expect(mockedAxios.get).toHaveBeenCalled();
    const [url] = mockedAxios.get.mock.calls[0];
    expect(url).toContain("resume-task-abc123");
    // result should contain records
    expect(result).toContain("iPhone 16 Pro");
  });

  it("returns honest processing message with task_id for free-resume when still pending", async () => {
    // Arrange: submit returns a task_id; download stays pending (27202) on every poll.
    // Use fake timers so the 45s ceiling is reached instantly without actually waiting.
    vi.useFakeTimers();
    try {
      mockedAxios.post.mockResolvedValue(SUBMIT_OK);
      mockedAxios.get.mockResolvedValue({
        data: { code: 27202, data: null, msg: "" },
        status: 200, headers: {}, config: {} as never, statusText: "OK",
      });

      // Start the scrape (will poll until deadline)
      const resultPromise = novadaScrape(
        { platform: "amazon.com", operation: "amazon_product_keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
        "test-key"
      );

      // Advance past the POLL_TIMEOUT_MS ceiling (45000ms) + a little extra
      await vi.advanceTimersByTimeAsync(46000);
      const result = await resultPromise;

      // Honest message: tells agent to use task_id to resume without re-charging
      expect(result).toContain("status: processing");
      expect(result).toContain("task_id=");
      expect(result).toContain("WITHOUT re-charging");
      expect(result).toContain("NEW billable task");
      // The old FALSE claim must be gone
      expect(result).not.toContain("cached server-side by task");
      expect(result).not.toContain("retrying does not duplicate billable work");
    } finally {
      vi.useRealTimers();
    }
  });

});

// C1 (synthesis.md, 2026-07-20): FIX-3 wired `displayName` into the SUCCESS-path
// header only ("## Scrape Results\nplatform: ... | operation: <friendly-name>").
// The 4 "no-data" early returns (empty serp, still-processing/pending, no first
// item, zero records after extraction) all echoed the raw catalog `operation` slug
// instead — so a caller going through a per-platform wrapper tool (which sets
// `displayName` to the friendly op name it was actually invoked with) would see the
// friendly name on a successful call but the internal slug on every no-data path.
// These tests exercise all 4 return paths directly via novadaScrape + an explicit
// `displayName`, proving each one now threads the friendly name through.
// TOW2-257 Phase 1: resume must be INSTANT for a still-running task instead of
// re-entering the ~45s blocking download-poll loop. A fast, non-blocking probe
// against the same endpoint scraper_status.ts uses (POST /v1/scraper/task_status)
// is checked BEFORE any polling. Pending/Running → return the processing envelope
// immediately (no wait, no download-endpoint GET at all). Ready → proceed to the
// normal fetch/format path. Failed → a typed, retryable error, never a masqueraded
// success.
describe("novadaScrape — resume fast-status pre-check (TOW2-257 Phase 1)", () => {
  /** Mock axios.post to route by URL: task_status probe vs. the (should-not-be-called
   *  on resume) submit endpoint, so the same mockedAxios.post spy can serve both. */
  function mockTaskStatus(status: string, msg?: string) {
    mockedAxios.post.mockImplementation(async (url: unknown) => {
      if (typeof url === "string" && url.includes("task_status")) {
        return {
          // LIVE API shape (verified 2026-08-03): the /v1/scraper/task_status payload
          // is { list: [{ task_id, status }] } — NOT a flat { status }. The earlier
          // flat mock is exactly why the unit suite missed the list-parsing bug that
          // made every real resume fall through to the slow poll. Keep this shape real.
          data: { code: 0, msg: "success", data: { list: [{ task_id: "resume-task-abc123", status, msg }] } },
          status: 200, headers: {}, config: {} as never, statusText: "OK",
        };
      }
      // Resume must never hit the submit endpoint — if it does, this generic
      // SUBMIT_OK response would mask that bug rather than crash the test, so
      // the explicit assertions below (mockedAxios.post URL/call-count) are what
      // actually catches an accidental re-submit.
      return SUBMIT_OK;
    });
  }

  it("status=Pending returns the processing envelope FAST — no download-poll GET at all", async () => {
    mockTaskStatus("Pending");

    const result = await novadaScrape(
      {
        platform: "amazon.com",
        operation: "amazon_product_keywords",
        params: { keyword: "iphone" },
        format: "markdown",
        limit: 20,
        task_id: "resume-task-abc123",
      } as Parameters<typeof novadaScrape>[0],
      "test-key"
    );

    // Fast, non-blocking status probe was called (POST task_status)...
    expect(mockedAxios.post).toHaveBeenCalled();
    const statusCall = mockedAxios.post.mock.calls.find(
      (c) => typeof c[0] === "string" && (c[0] as string).includes("task_status"),
    );
    expect(statusCall).toBeDefined();
    // ...but the SLOW download-poll endpoint (GET scraper_download) must NEVER be
    // reached — proving we short-circuited BEFORE the ~45s blocking loop.
    expect(mockedAxios.get).not.toHaveBeenCalled();

    expect(result).toContain("status: processing");
    expect(result).toContain("resume-task-abc123");
  });

  // B5 (2026-11-18): the all_fields_empty discriminator (requestParamValues vs.
  // records) lives well AFTER the processing-envelope early-returns (both call
  // sites return before `records` is ever computed) — a still-running task must
  // never be misclassified as an empty-result signal of any kind.
  it("B5 mirror: a still-pending resumed task's processing envelope carries NO empty_signal of any kind (all_fields_empty included)", async () => {
    mockTaskStatus("Pending");

    const result = await novadaScrape(
      {
        platform: "amazon.com",
        operation: "amazon_product_keywords",
        params: { keyword: "iphone" },
        format: "markdown",
        limit: 20,
        task_id: "resume-task-abc123",
      } as Parameters<typeof novadaScrape>[0],
      "test-key"
    );

    expect(result).toContain("status: processing");
    expect(result).not.toContain("empty_signal:");
    expect(result).not.toContain("status: empty_result");
  });

  it("status=Running returns the processing envelope FAST — no download-poll GET at all", async () => {
    mockTaskStatus("Running");

    const result = await novadaScrape(
      {
        platform: "amazon.com",
        operation: "amazon_product_keywords",
        params: { keyword: "iphone" },
        format: "markdown",
        limit: 20,
        task_id: "resume-task-abc123",
      } as Parameters<typeof novadaScrape>[0],
      "test-key"
    );

    expect(mockedAxios.get).not.toHaveBeenCalled();
    expect(result).toContain("status: processing");
    expect(result).toContain("resume-task-abc123");
  });

  it("also accepts the legacy FLAT {status} shape (backward-compat)", async () => {
    // fastTaskStatus reads `resp.status ?? resp.list[0].status`, so a flat payload
    // must still resolve — proves the live-shape fix didn't drop the old form.
    mockedAxios.post.mockImplementation(async (url: unknown) => {
      if (typeof url === "string" && url.includes("task_status")) {
        return {
          data: { code: 0, msg: "success", data: { task_id: "resume-task-abc123", status: "Running" } },
          status: 200, headers: {}, config: {} as never, statusText: "OK",
        };
      }
      return SUBMIT_OK;
    });

    const result = await novadaScrape(
      {
        platform: "amazon.com",
        operation: "amazon_product_keywords",
        params: { keyword: "iphone" },
        format: "markdown",
        limit: 20,
        task_id: "resume-task-abc123",
      } as Parameters<typeof novadaScrape>[0],
      "test-key"
    );

    expect(mockedAxios.get).not.toHaveBeenCalled();
    expect(result).toContain("status: processing");
  });

  it("status=Ready proceeds to fetch and format the real result", async () => {
    mockTaskStatus("Ready");
    mockedAxios.get.mockResolvedValue(makeDownloadOk(MOCK_RECORDS));

    const result = await novadaScrape(
      {
        platform: "amazon.com",
        operation: "amazon_product_keywords",
        params: { keyword: "iphone" },
        format: "markdown",
        limit: 20,
        task_id: "resume-task-abc123",
      } as Parameters<typeof novadaScrape>[0],
      "test-key"
    );

    // Ready → the normal result-fetch path runs: download endpoint IS called,
    // and the real records are formatted into the output.
    expect(mockedAxios.get).toHaveBeenCalled();
    const [url] = mockedAxios.get.mock.calls[0];
    expect(url).toContain("resume-task-abc123");
    expect(result).toContain("iPhone 16 Pro");
  });

  it("status=Failed returns a clean error — must NOT masquerade as success", async () => {
    mockTaskStatus("Failed", "upstream extraction failed");

    let thrown: unknown;
    let result: string | undefined;
    try {
      result = await novadaScrape(
        {
          platform: "amazon.com",
          operation: "amazon_product_keywords",
          params: { keyword: "iphone" },
          format: "markdown",
          limit: 20,
          task_id: "resume-task-abc123",
        } as Parameters<typeof novadaScrape>[0],
        "test-key"
      );
    } catch (e) {
      thrown = e;
    }

    // Must throw (isError:true at the MCP boundary) — never resolve to a
    // success-shaped string.
    expect(result).toBeUndefined();
    expect(thrown).toBeInstanceOf(NovadaError);
    const err = thrown as NovadaError;
    expect(err.message).not.toContain("## Scrape Results");
    expect(err.message.toLowerCase()).toContain("fail");
    // The download endpoint must never be reached for a task already known Failed.
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  // V2-N2 (audit 2026-09-02): superseded contract. A successful probe with an empty
  // status (this exact mock — `mockTaskStatus("")`) used to be bucketed as "unknown"
  // and fall through to the ~45s download-poll loop, which then returned
  // "status: processing" forever for a task_id the backend never actually
  // recognized — an agent with a typo'd/hallucinated task_id would loop indefinitely
  // on the word of our own envelope. Fixed: a clean probe response with no status
  // data is now classified "not_found" and rejected immediately (see
  // scrape-resume-audit-2026-09-02.test.ts for the full class of tests this fix
  // added, including the genuinely-ambiguous case — a network/auth error on the
  // probe call itself — which still falls through unchanged).
  it("status='' (empty status on a present list item) is NOT_FOUND, not 'unknown' — V2-N2 fix", async () => {
    mockTaskStatus("");

    let thrown: unknown;
    let result: string | undefined;
    try {
      result = await novadaScrape(
        {
          platform: "amazon.com",
          operation: "amazon_product_keywords",
          params: { keyword: "iphone" },
          format: "markdown",
          limit: 20,
          task_id: "resume-task-abc123",
        } as Parameters<typeof novadaScrape>[0],
        "test-key"
      );
    } catch (e) {
      thrown = e;
    }

    // Must throw a typed NOT_FOUND error — never resolve to a success-shaped string,
    // and never reach the slow download-poll endpoint.
    expect(result).toBeUndefined();
    expect(thrown).toBeInstanceOf(NovadaError);
    expect((thrown as NovadaError).code).toBe(NovadaErrorCode.TASK_NOT_FOUND);
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });
});

describe("novadaScrape — C1 fix: friendly operation name on no-data return paths", () => {
  const FRIENDLY = "product_by_asin";

  it("empty-serp path shows the friendly operation name, not the raw catalog slug", async () => {
    mockedAxios.post.mockResolvedValue({
      data: { code: 0, data: { code: 400, data: null, msg: "serp returns empty" }, msg: "success" },
      status: 200, headers: {}, config: {} as never, statusText: "OK",
    });
    const result = await novadaScrape(
      { platform: "amazon.com", operation: "amazon_product_asin", params: { asin: "B09XYZ" }, format: "markdown", limit: 20, displayName: FRIENDLY } as Parameters<typeof novadaScrape>[0],
      "test-key"
    );
    expect(result).toContain("No results found");
    expect(result).toContain(`operation: ${FRIENDLY}`);
    expect(result).not.toContain("operation: amazon_product_asin");
  });

  it("still-processing/pending path shows the friendly operation name, not the raw catalog slug", async () => {
    vi.useFakeTimers();
    try {
      mockedAxios.post.mockResolvedValue(SUBMIT_OK);
      mockedAxios.get.mockResolvedValue({
        data: { code: 27202, data: null, msg: "" },
        status: 200, headers: {}, config: {} as never, statusText: "OK",
      });
      const resultPromise = novadaScrape(
        { platform: "amazon.com", operation: "amazon_product_asin", params: { asin: "B09XYZ" }, format: "markdown", limit: 20, displayName: FRIENDLY } as Parameters<typeof novadaScrape>[0],
        "test-key"
      );
      await vi.advanceTimersByTimeAsync(46000);
      const result = await resultPromise;
      expect(result).toContain("status: processing");
      expect(result).toContain(`operation: ${FRIENDLY}`);
      expect(result).not.toContain("operation: amazon_product_asin");
    } finally {
      vi.useRealTimers();
    }
  });

  it("no-first-item path (download returns a literally empty array) shows the friendly operation name", async () => {
    mockedAxios.post.mockResolvedValue(SUBMIT_OK);
    mockedAxios.get.mockResolvedValue({
      data: [],
      status: 200, headers: {}, config: {} as never, statusText: "OK",
    });
    const result = await novadaScrape(
      { platform: "amazon.com", operation: "amazon_product_asin", params: { asin: "B09XYZ" }, format: "markdown", limit: 20, displayName: FRIENDLY } as Parameters<typeof novadaScrape>[0],
      "test-key"
    );
    expect(result).toContain("No records returned");
    expect(result).toContain(`operation: ${FRIENDLY}`);
    expect(result).not.toContain("operation: amazon_product_asin");
  });

  it("zero-records-after-extraction path shows the friendly operation name", async () => {
    mockSuccess([]);
    const result = await novadaScrape(
      { platform: "amazon.com", operation: "amazon_product_asin", params: { asin: "B09XYZ" }, format: "markdown", limit: 20, displayName: FRIENDLY } as Parameters<typeof novadaScrape>[0],
      "test-key"
    );
    expect(result).toContain("No records returned");
    expect(result).toContain(`operation: ${FRIENDLY}`);
    expect(result).not.toContain("operation: amazon_product_asin");
  });
});

// ─── 2026-11-26: upstream business code 11007 ("Scene error") ────────────────
// Live evidence (2026-11-25, direct POST https://scraper.novada.com/request):
// youtube_product-videoid, perplexity_answer_searchterm and yandex
// (yandex_domain=yandex.ru) return HTTP 400 with body
// {"code":11007,"data":null,"msg":"Scene error"} in ~0.5s. The dedicated tools
// surfaced the generic `Error [UNKNOWN]: Request failed with status code 400`
// because the 400 body's envelope code was never read. The meaning of 11007 is
// NOT yet confirmed by the backend team — it is either "scene not enabled for
// this account" or "scraper_id changed/retired" — so the MESSAGE names both
// causes and the AGENT_INSTRUCTION says what to do (no retry; another
// operation/tool; support). 11007 is SCRAPE-LOCAL (like 11008): it is not in the
// global BUSINESS_CODE_MAP — see business-code-classification.test.ts for the
// search/browser_flow "unchanged" guards.
// Rows = every scrape entry point; wire shapes = the observed HTTP-400 body plus
// the same code inside an HTTP-200 envelope (both must classify identically).
describe("novadaScrape — upstream business code 11007 ('Scene error')", () => {
  const SCENE_ERROR_ROWS: Array<{ tool: string; run: () => Promise<unknown> }> = [
    {
      tool: "novada_scrape_youtube (video_by_id → youtube_product-videoid)",
      run: async () => {
        const m = await import("../../src/tools/scrape_youtube.js");
        return m.novadaScrapeYoutube(
          m.validateScrapeYoutubeParams({ operation: "video_by_id", params: { video_id: "HAwTwmzgNc4" } }),
          "test-key",
        );
      },
    },
    {
      tool: "novada_scrape_perplexity (answer_by_search_term → perplexity_answer_searchterm)",
      run: async () => {
        const m = await import("../../src/tools/scrape_perplexity.js");
        return m.novadaScrapePerplexity(
          m.validateScrapePerplexityParams({ operation: "answer_by_search_term", params: { search_terms: "Today's weather" } }),
          "test-key",
        );
      },
    },
    {
      tool: "novada_scrape_yandex (web_search → yandex, yandex_domain=yandex.ru)",
      run: async () => {
        const m = await import("../../src/tools/scrape_yandex.js");
        return m.novadaScrapeYandex(
          m.validateScrapeYandexParams({ operation: "web_search", params: { q: "apple", yandex_domain: "yandex.ru" } }),
          "test-key",
        );
      },
    },
    {
      // The MCP tool name novada_scraper_submit is a hidden alias that core.ts
      // dispatches to novadaScrape — exercised through the real dispatch() here.
      tool: "novada_scraper_submit MCP alias (core.ts dispatch → novadaScrape)",
      run: async () => {
        const { dispatch } = await import("../../src/core.js");
        return dispatch(
          "novada_scraper_submit",
          { platform: "youtube.com", operation: "youtube_product-videoid", params: { video_id: "HAwTwmzgNc4" } },
          "test-key",
        );
      },
    },
    {
      // The exported LIBRARY function (src/tools/index.ts) — not reached by any
      // MCP tool name; it re-threw the raw AxiosError before this fix.
      tool: "novadaScraperSubmit() library export (youtube.com / youtube_product-videoid)",
      run: async () => {
        const m = await import("../../src/tools/scraper_submit.js");
        return m.novadaScraperSubmit(
          m.validateScraperSubmitParams({ platform: "youtube.com", operation: "youtube_product-videoid", params: { video_id: "HAwTwmzgNc4" } }),
          "test-key",
        );
      },
    },
  ];

  /** The exact live shape: axios rejects on HTTP 4xx; the envelope (if any) lives on error.response.data. */
  function makeHttpError(data: unknown, status = 400): AxiosError {
    // Under vi.mock("axios") automock the AxiosError constructor body is
    // replaced — set .message/.response directly (same pattern as the 429 test above).
    const err = new AxiosError("orig", "ERR_BAD_REQUEST");
    err.message = `Request failed with status code ${status}`;
    Object.defineProperty(err, "response", { value: { status, data } });
    return err;
  }
  function mockHttpError(data: unknown, status = 400): AxiosError {
    const err = makeHttpError(data, status);
    mockedAxios.post.mockRejectedValue(err);
    return err;
  }

  const WIRE_SHAPES: Array<{ name: string; mock: () => void }> = [
    { name: "HTTP 400 + envelope body (live-observed)", mock: () => { mockHttpError({ code: 11007, data: null, msg: "Scene error" }); } },
    { name: "HTTP 200 + envelope code", mock: () => mockApiError(11007, "Scene error") },
  ];

  async function captureThrown(run: () => Promise<unknown>): Promise<unknown> {
    try {
      await run();
    } catch (e) {
      return e;
    }
    return undefined;
  }

  for (const row of SCENE_ERROR_ROWS) {
    for (const shape of WIRE_SHAPES) {
      it(`${row.tool} — ${shape.name}: PRODUCT_UNAVAILABLE, non-retryable; message = cause, instruction = action`, async () => {
        shape.mock();
        const thrown = await captureThrown(row.run);

        expect(thrown).toBeInstanceOf(NovadaError);
        const err = thrown as NovadaError;
        expect(err.code).toBe(NovadaErrorCode.PRODUCT_UNAVAILABLE);
        expect(err.retryable).toBe(false);
        expect(err.businessCode).toBe(11007);
        // Non-retryable in fact, not just in prose: exactly one submit.
        expect(mockedAxios.post).toHaveBeenCalledTimes(1);

        // MESSAGE — what happened: the code, upstream msg, and BOTH unconfirmed
        // causes (never collapsed into one guess). Asserted on err.message itself.
        const msg = err.message;
        expect(msg).toContain("code 11007");
        expect(msg).toContain("Scene error");
        expect(msg).toMatch(/not enabled for this account/i);
        expect(msg).toMatch(/changed or retired/i);
        expect(msg).not.toContain("Request failed with status code 400");
        // …and it does not repeat the instruction's action text.
        expect(msg).not.toMatch(/do not retry/i);
        expect(msg).not.toContain("support@novada.com");

        // AGENT_INSTRUCTION — what to do. Asserted on err.agent_instruction itself.
        const instr = err.agent_instruction;
        expect(instr).toMatch(/do not retry the same call/i);
        expect(instr).toContain("novada_extract");
        expect(instr).toContain("novada_search");
        expect(instr).toContain("support@novada.com");
        expect(instr).toContain("11007");
        // Never the shared PRODUCT_UNAVAILABLE template ("enable … then retry").
        expect(instr).not.toContain("Enable the required product");
        // No retry encouragement once the explicit prohibition is removed.
        expect(instr.replace(/do not retry the same call/gi, "")).not.toMatch(/retr(y|ies|ying)|try again/i);
        // …and it does not repeat the message's cause text.
        expect(instr).not.toMatch(/changed or retired/i);

        const s = err.toAgentString();
        expect(s).toContain("Error [PRODUCT_UNAVAILABLE]");
        expect(s).toContain("failure_class: permanent");
        expect(s).toContain("retry_recommended: false");
        expect(s).not.toContain("Error [UNKNOWN]");
        // novadaScrape's 11006 "not_activated … then retry" rewrite must not clobber it.
        expect(s).not.toContain("not_activated");
      });
    }
  }

  // ── Regression guards: everything except the scrape-local 11007 keeps base behavior ──

  it("guard: HTTP 400 with a non-envelope body still classifies as UNKNOWN (unchanged)", async () => {
    mockHttpError("Bad Request");
    const err = (await captureThrown(SCENE_ERROR_ROWS[0].run)) as NovadaError;
    expect(err).toBeInstanceOf(NovadaError);
    expect(err.code).toBe(NovadaErrorCode.UNKNOWN);
    expect(err.message).toContain("Request failed with status code 400");
  });

  it("HTTP 400 with an UNMAPPED envelope code keeps the status class (UNKNOWN) but surfaces code + msg", async () => {
    mockHttpError({ code: 77777, data: null, msg: "mystery condition" });
    const err = (await captureThrown(SCENE_ERROR_ROWS[0].run)) as NovadaError;
    expect(err).toBeInstanceOf(NovadaError);
    expect(err.code).toBe(NovadaErrorCode.UNKNOWN);
    // 0.9.53 lane S (supersedes B's narrower guard): the upstream code and msg
    // reach the agent instead of axios's bare "Request failed with status code 400".
    expect(err.message).toContain("code 77777");
    expect(err.message).toContain("mystery condition");
    expect(err.message).not.toContain("Request failed with status code 400");
    expect(err.businessCode).toBe(77777);
  });

  // 0.9.53 lane S (supersedes B's "keeps base behavior" guard for these codes):
  // a submit envelope on an HTTP status that alone says nothing specific (400 →
  // UNKNOWN) is classified by the SAME table as the identical envelope on
  // HTTP 200 — one table, status-independent.
  // Round 2 (review F1): extended to 5xx — a KNOWN code takes the table's class
  // and retryable flag whatever the status (502 + 11000 is a permanent invalid
  // key, never "retry"); codes the table maps to API_DOWN stay retryable.
  for (const status of [400, 502]) {
    for (const code of [11006, 11009, 11004, 11000, 11007, 11008, 50001, 500, 10000]) {
      it(`HTTP ${status} with body {code:${code}} classifies exactly like the HTTP-200 envelope {code:${code}}`, async () => {
        mockApiError(code, `upstream ${code}`);
        const viaOk = (await captureThrown(SCENE_ERROR_ROWS[0].run)) as NovadaError;
        vi.clearAllMocks();
        mockHttpError({ code, data: null, msg: `upstream ${code}` }, status);
        const viaHttp = (await captureThrown(SCENE_ERROR_ROWS[0].run)) as NovadaError;
        expect(viaHttp).toBeInstanceOf(NovadaError);
        expect(viaOk).toBeInstanceOf(NovadaError);
        expect(viaHttp.code).toBe(viaOk.code);
        expect(viaHttp.retryable).toBe(viaOk.retryable);
        expect(viaHttp.detail).toBe(viaOk.detail);
        expect(viaHttp.message).toBe(viaOk.message);
        expect(viaHttp.businessCode).toBe(code);
        expect(viaHttp.message).not.toContain(`Request failed with status code ${status}`);
        expect(viaHttp.message).not.toContain("temporarily unavailable");
      });
    }
  }

  it("guard: HTTP 429 carrying {code:11007} stays RATE_LIMITED — the status-based classification wins", async () => {
    mockHttpError({ code: 11007, data: null, msg: "Scene error" }, 429);
    const err = (await captureThrown(SCENE_ERROR_ROWS[0].run)) as NovadaError;
    expect(err).toBeInstanceOf(NovadaError);
    expect(err.code).toBe(NovadaErrorCode.RATE_LIMITED);
  });

  it("guard: HTTP-200 code 11009 for a catalog op is still rewritten to detail 'not_activated'", async () => {
    mockApiError(11009, "Failed to obtain user information");
    const err = (await captureThrown(() =>
      novadaScrape(
        { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
        "test-key",
      ),
    )) as NovadaError;
    expect(err).toBeInstanceOf(NovadaError);
    expect(err.code).toBe(NovadaErrorCode.PRODUCT_UNAVAILABLE);
    expect(err.detail).toBe("not_activated");
  });

  // novadaScraperSubmit() library export: every non-11007 HTTP error is
  // re-thrown as the SAME raw AxiosError object, exactly as before this change.
  for (const [label, data, status] of [
    ["401", { code: 11007, msg: "Scene error" }, 401],
    ["403", { code: 11007, msg: "Scene error" }, 403],
    ["429", { code: 11007, msg: "Scene error" }, 429],
    ["non-envelope 400", "Bad Request", 400],
  ] as const) {
    it(`guard: novadaScraperSubmit() re-throws the raw AxiosError unchanged for HTTP ${label}`, async () => {
      const axiosErr = mockHttpError(data, status);
      const thrown = await captureThrown(SCENE_ERROR_ROWS[4].run);
      expect(thrown).toBe(axiosErr);
    });
  }
});

// ─── 0.9.53 lane S: upstream {code,msg} on a non-2xx SUBMIT response ─────────
// Live 2026-11-28 13:09:11Z (direct POST scraper.novada.com/request, bing_search):
// HTTP 502 + {"code":10000,"data":{"code":400,...,"msg":"serp capture failed"},
// "msg":"serp capture failed"}. axios threw before submitScrapeTask read the
// body, so novada_scrape_bing surfaced "Novada API is temporarily unavailable."
// Rule: a non-2xx submit body carrying an envelope code is always surfaced (code
// + msg + businessCode). The CLASS comes from the HTTP status when the status
// alone is specific (5xx → API_DOWN retryable), else from the shared envelope
// table (same rows as HTTP 200). 401/403/429 and non-envelope bodies: unchanged.
describe("novadaScrape — upstream envelope code on a non-2xx submit (lane S)", () => {
  function makeHttpError(data: unknown, status: number): AxiosError {
    const err = new AxiosError("orig", "ERR_BAD_RESPONSE");
    err.message = `Request failed with status code ${status}`;
    Object.defineProperty(err, "response", { value: { status, data } });
    return err;
  }
  async function captureThrown(run: () => Promise<unknown>): Promise<unknown> {
    try {
      await run();
    } catch (e) {
      return e;
    }
    return undefined;
  }
  const runBing = async () => {
    const m = await import("../../src/tools/scrape_bing.js");
    return m.novadaScrapeBing(m.validateScrapeBingParams({ operation: "web_search", params: { q: "apple" } }), "test-key");
  };
  const runLibrary = async () => {
    const m = await import("../../src/tools/scraper_submit.js");
    return m.novadaScraperSubmit(
      m.validateScraperSubmitParams({ platform: "bing.com", operation: "bing_search", params: { q: "apple" } }),
      "test-key",
    );
  };
  const BING_502 = { code: 10000, data: { code: 400, cost_time: 10480, data: null, msg: "serp capture failed" }, msg: "serp capture failed", timestamp: 1795871355 };

  it("novada_scrape_bing: HTTP 502 {code:10000,'serp capture failed'} surfaces code 10000 + msg, stays API_DOWN/retryable", async () => {
    mockedAxios.post.mockRejectedValue(makeHttpError(BING_502, 502));
    const err = (await captureThrown(runBing)) as NovadaError;
    expect(err).toBeInstanceOf(NovadaError);
    expect(err.code).toBe(NovadaErrorCode.API_DOWN);
    expect(err.retryable).toBe(true);
    expect(err.businessCode).toBe(10000);
    expect(err.detail).toBe("code 10000");
    expect(err.message).toContain("code 10000");
    expect(err.message).toContain("serp capture failed");
    expect(err.message).not.toContain("temporarily unavailable");
    const s = err.toAgentString();
    expect(s).toContain("code 10000");
    expect(s).toContain("failure_class: transient");
    // Classified OUTSIDE the transient-retry wrapper: still exactly one submit.
    expect(mockedAxios.post).toHaveBeenCalledTimes(1);
  });

  it("mirror: novada_scrape_bing HTTP 502 with a NON-JSON body is unchanged (generic API_DOWN, no businessCode)", async () => {
    mockedAxios.post.mockRejectedValue(makeHttpError("<html>502 Bad Gateway</html>", 502));
    const err = (await captureThrown(runBing)) as NovadaError;
    expect(err).toBeInstanceOf(NovadaError);
    expect(err.code).toBe(NovadaErrorCode.API_DOWN);
    expect(err.retryable).toBe(true);
    expect(err.message).toBe("Novada API is temporarily unavailable.");
    expect(err.businessCode).toBeUndefined();
    expect(mockedAxios.post).toHaveBeenCalledTimes(1);
  });

  it("mirror: HTTP 502 with a JSON body that has NO code is unchanged", async () => {
    mockedAxios.post.mockRejectedValue(makeHttpError({ msg: "upstream error" }, 502));
    const err = (await captureThrown(runBing)) as NovadaError;
    expect(err.message).toBe("Novada API is temporarily unavailable.");
    expect(err.businessCode).toBeUndefined();
  });

  it("mirror: HTTP 502 with {code:0} (not an error envelope) is unchanged", async () => {
    mockedAxios.post.mockRejectedValue(makeHttpError({ code: 0, msg: "ok?" }, 502));
    const err = (await captureThrown(runBing)) as NovadaError;
    expect(err.message).toBe("Novada API is temporarily unavailable.");
    expect(err.businessCode).toBeUndefined();
  });

  // Round 2 (review F1): a permanent cause on a 5xx is never sold as "retry".
  for (const [code, expected] of [
    [11000, NovadaErrorCode.INVALID_API_KEY],
    [11004, NovadaErrorCode.INSUFFICIENT_BALANCE],
    [11007, NovadaErrorCode.PRODUCT_UNAVAILABLE],
    [11008, NovadaErrorCode.INVALID_PARAMS],
  ] as const) {
    it(`HTTP 502 + permanent code ${code} takes the table class ${expected}, non-retryable, one submit`, async () => {
      mockedAxios.post.mockRejectedValue(makeHttpError({ code, data: null, msg: `upstream ${code}` }, 502));
      const err = (await captureThrown(runBing)) as NovadaError;
      expect(err.code).toBe(expected);
      expect(err.retryable).toBe(false);
      expect(err.businessCode).toBe(code);
      expect(err.toAgentString()).toContain("retry_recommended: false");
      expect(err.toAgentString()).toContain(`${code}`);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });
  }

  it("round 2 (F2): HTTP 400 {code:11006} through the not_activated rewrite still carries the literal code", async () => {
    mockedAxios.post.mockRejectedValue(makeHttpError({ code: 11006, data: null, msg: "Scraper error" }, 400));
    const err = (await captureThrown(runBing)) as NovadaError;
    expect(err.code).toBe(NovadaErrorCode.PRODUCT_UNAVAILABLE);
    expect(err.detail).toBe("not_activated");
    expect(err.message).toContain("upstream code 11006");
    expect(err.businessCode).toBe(11006);
  });

  it("round 2 (F2): HTTP-200 {code:11006} through the rewrite also carries the literal code", async () => {
    mockApiError(11006, "Scraper error");
    const err = (await captureThrown(runBing)) as NovadaError;
    expect(err.detail).toBe("not_activated");
    expect(err.message).toContain("upstream code 11006");
    expect(err.businessCode).toBe(11006);
  });

  it("round 2 (F2): HTTP 402 {code:11004} is INSUFFICIENT_BALANCE (table), never 'activate a product'", async () => {
    mockedAxios.post.mockRejectedValue(makeHttpError({ code: 11004, data: null, msg: "Insufficient balance" }, 402));
    const err = (await captureThrown(runBing)) as NovadaError;
    expect(err.code).toBe(NovadaErrorCode.INSUFFICIENT_BALANCE);
    expect(err.retryable).toBe(false);
    expect(err.businessCode).toBe(11004);
    expect(err.message).toContain("code 11004");
    expect(err.message).not.toMatch(/not_activated|Activate at/);
  });

  it("round 2 (F2): HTTP 402 with an unknown code keeps the status class but the rewrite keeps the code", async () => {
    mockedAxios.post.mockRejectedValue(makeHttpError({ code: 77777, data: null, msg: "mystery" }, 402));
    const err = (await captureThrown(runBing)) as NovadaError;
    expect(err.code).toBe(NovadaErrorCode.PRODUCT_UNAVAILABLE);
    expect(err.message).toContain("upstream code 77777");
    expect(err.businessCode).toBe(77777);
  });

  it("mirror (F2): HTTP 402 with a non-envelope body is unchanged (rewrite, no code note)", async () => {
    mockedAxios.post.mockRejectedValue(makeHttpError("Payment Required", 402));
    const err = (await captureThrown(runBing)) as NovadaError;
    expect(err.code).toBe(NovadaErrorCode.PRODUCT_UNAVAILABLE);
    expect(err.detail).toBe("not_activated");
    expect(err.message).not.toContain("upstream code");
    expect(err.businessCode).toBeUndefined();
  });

  it("round 2 (F3): an HTTP-200 envelope with an over-long msg is capped at 300 chars too", async () => {
    mockApiError(10000, "y".repeat(5000));
    const err = (await captureThrown(runBing)) as NovadaError;
    expect(err.businessCode).toBe(10000);
    expect(err.message).toContain("y".repeat(300));
    expect(err.message).not.toContain("y".repeat(301));
  });

  it("round 2 (F4): poll-step HTTP 400 {code:11007} maps to B's scene error (PRODUCT_UNAVAILABLE, no resume)", async () => {
    mockedAxios.post.mockResolvedValue(SUBMIT_OK);
    mockedAxios.get.mockRejectedValue(makeHttpError({ code: 11007, data: null, msg: "Scene error" }, 400));
    const err = (await captureThrown(() =>
      novadaScrape(
        { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
        "test-key",
      ),
    )) as NovadaError;
    expect(err).toBeInstanceOf(NovadaError);
    expect(err.code).toBe(NovadaErrorCode.PRODUCT_UNAVAILABLE);
    expect(err.retryable).toBe(false);
    expect(err.businessCode).toBe(11007);
    expect(err.message).toContain("Scene error");
    expect(err.message).not.toContain('task_id="test-task-123"');
  });

  it("round 2 (F2): a backend_broken op's notice rewrap keeps businessCode", async () => {
    mockApiError(11004, "Insufficient balance");
    const err = (await captureThrown(() =>
      novadaScrape(
        { platform: "shein.com", operation: "shein_products_keyword", params: { keyword: "dress" }, format: "markdown", limit: 20 },
        "test-key",
      ),
    )) as NovadaError;
    expect(err).toBeInstanceOf(NovadaError);
    expect(err.message).toContain("currently failing on the backend");
    expect(err.businessCode).toBe(11004);
  });

  it("round 2 (F2): every submit-table row carries its code (businessCode + detail)", async () => {
    const { submitScrapeTask } = await import("../../src/tools/scrape.js");
    for (const code of [50001, 50002, 50003, 500, 11006, 11007, 11008, 10000, 11004, 11000]) {
      vi.clearAllMocks();
      mockApiError(code, `upstream ${code}`);
      const err = (await captureThrown(() => submitScrapeTask("test-key", "bing.com", "bing_search", { q: "a" }))) as NovadaError;
      expect(err, `code ${code}`).toBeInstanceOf(NovadaError);
      expect(err.businessCode, `code ${code}`).toBe(code);
      expect(err.detail, `code ${code}`).toBe(`code ${code}`);
    }
  });

  it("HTTP 502 with an unmapped code keeps API_DOWN and surfaces code + msg", async () => {
    mockedAxios.post.mockRejectedValue(makeHttpError({ code: "88888", msg: "odd failure" }, 502));
    const err = (await captureThrown(runBing)) as NovadaError;
    expect(err.code).toBe(NovadaErrorCode.API_DOWN);
    expect(err.retryable).toBe(true);
    expect(err.businessCode).toBe(88888);
    expect(err.message).toContain("code 88888");
    expect(err.message).toContain("odd failure");
  });

  it("an over-long upstream msg is capped at 300 chars in the surfaced message", async () => {
    mockedAxios.post.mockRejectedValue(makeHttpError({ code: 88888, msg: "x".repeat(5000) }, 502));
    const err = (await captureThrown(runBing)) as NovadaError;
    expect(err.message).toContain("code 88888");
    expect(err.message.length).toBeLessThan(600);
    expect(err.message).not.toContain("x".repeat(301));
  });

  it("HTTP 400 {code:11006,'Scraper error'} (live bing_news shape) no longer surfaces 'Request failed with status code 400'", async () => {
    mockedAxios.post.mockRejectedValue(makeHttpError({ code: 11006, data: null, msg: "Scraper error" }, 400));
    const err = (await captureThrown(runBing)) as NovadaError;
    expect(err).toBeInstanceOf(NovadaError);
    expect(err.code).not.toBe(NovadaErrorCode.UNKNOWN);
    expect(err.message).not.toContain("Request failed with status code 400");
  });

  it("poll-path (download endpoint) HTTP 502 with {code:10000} is unchanged — download codes mean something else there", async () => {
    mockedAxios.post.mockResolvedValue(SUBMIT_OK);
    mockedAxios.get.mockRejectedValue(makeHttpError({ code: 10000, msg: "result data not exist" }, 502));
    const err = (await captureThrown(() =>
      novadaScrape(
        { platform: "amazon.com", operation: "amazon_product_by-keywords", params: { keyword: "iphone" }, format: "markdown", limit: 20 },
        "test-key",
      ),
    )) as NovadaError;
    expect(err).toBeInstanceOf(NovadaError);
    expect(err.code).toBe(NovadaErrorCode.API_DOWN);
    expect(err.businessCode).toBeUndefined();
    expect(err.message).not.toContain("serp capture");
    expect(err.message).toContain('task_id="test-task-123"');
  });

  it("novadaScraperSubmit() library export: HTTP 502 {code:10000} → structured NovadaError with code 10000", async () => {
    mockedAxios.post.mockRejectedValue(makeHttpError(BING_502, 502));
    const err = (await captureThrown(runLibrary)) as NovadaError;
    expect(err).toBeInstanceOf(NovadaError);
    expect(err.code).toBe(NovadaErrorCode.API_DOWN);
    expect(err.businessCode).toBe(10000);
    expect(err.message).toContain("serp capture failed");
  });

  it("mirror: novadaScraperSubmit() library export re-throws the raw AxiosError for a non-JSON 502", async () => {
    const axiosErr = makeHttpError("Bad Gateway", 502);
    mockedAxios.post.mockRejectedValue(axiosErr);
    expect(await captureThrown(runLibrary)).toBe(axiosErr);
  });
});

// ─── 0.9.53 lane S: duckduckgo records carry the URL only at source.link ─────
// Live 2026-11-28 13:09:24Z (duckduckgo, q=anthropic): 10/10 organic_results had
// {position,title,snippet,source:{title,link,favicon},sitelinks}, NO top-level
// link — novada_search already maps source.link; novada_scrape did not.
describe("novadaScrape — SERP record link from source.link (lane S)", () => {
  const DDG_RESULTS = [
    {
      position: 1,
      title: "Claude by Anthropic | The AI for problem solvers",
      snippet: "<b>Claude</b> is an AI assistant built by <b>Anthropic</b>.",
      source: { title: "claude.com", link: "https://claude.com/", favicon: "https://external-content.duckduckgo.com/ip3/www.claude.com.ico" },
      sitelinks: [{ title: "Sign in", link: "https://platform.claude.com/login", snippet: "…" }],
    },
    {
      position: 2,
      title: "Anthropic",
      snippet: "AI research company.",
      source: { title: "anthropic.com", link: "https://www.anthropic.com/", favicon: "https://external-content.duckduckgo.com/ip3/www.anthropic.com.ico" },
    },
  ];
  function mockInline(results: unknown[]) {
    mockedAxios.post.mockResolvedValue({
      data: {
        code: 0,
        msg: "success",
        data: { code: 200, msg: "success", data: { json: [{ spider_code: 200, rest: { organic_results: results } }], task_id: "t-ddg" } },
      },
      status: 200,
      headers: {},
      config: {} as never,
      statusText: "OK",
    });
  }
  async function runDdgJson(): Promise<Record<string, unknown>[]> {
    const m = await import("../../src/tools/scrape_duckduckgo.js");
    const out = await m.novadaScrapeDuckduckgo(
      m.validateScrapeDuckduckgoParams({ operation: "web_search", params: { q: "anthropic" }, format: "json" }),
      "test-key",
    );
    const match = out.match(/```json\n([\s\S]+?)\n```/);
    expect(match).not.toBeNull();
    return JSON.parse(match![1]);
  }

  it("novada_scrape_duckduckgo: a record with only source.link exposes a top-level link", async () => {
    mockInline(DDG_RESULTS);
    const records = await runDdgJson();
    expect(records).toHaveLength(2);
    expect(records[0].link).toBe("https://claude.com/");
    expect(records[1].link).toBe("https://www.anthropic.com/");
    // the original nested field is kept (projection, not a rename)
    expect((records[0].source as Record<string, unknown>).link).toBe("https://claude.com/");
  });

  it("mirror: a record that already has a top-level link is unchanged", async () => {
    mockInline([{ ...DDG_RESULTS[0], link: "https://example.com/real" }]);
    const records = await runDdgJson();
    expect(records[0].link).toBe("https://example.com/real");
  });

  it("mirror: a record with a top-level url but no link gets no invented link", async () => {
    mockInline([{ ...DDG_RESULTS[0], url: "https://example.com/u" }]);
    const records = await runDdgJson();
    expect(records[0].url).toBe("https://example.com/u");
    expect("link" in records[0]).toBe(false);
  });

  it("one mapping: novada_search's parseScraperSearchResults maps the same DDG shape to the same link", async () => {
    const { parseScraperSearchResults } = await import("../../src/tools/search.js");
    const parsed = parseScraperSearchResults({ organic_results: DDG_RESULTS });
    expect(parsed.map(r => r.link)).toEqual(["https://claude.com/", "https://www.anthropic.com/"]);
    expect(parsed.map(r => r.url)).toEqual(["https://claude.com/", "https://www.anthropic.com/"]);
  });

  it("mirror: a record whose source is a plain string (e.g. news source name) gets no link", async () => {
    mockInline([{ position: 1, title: "News item", source: "Reuters" }]);
    const records = await runDdgJson();
    expect("link" in records[0]).toBe(false);
  });
});
