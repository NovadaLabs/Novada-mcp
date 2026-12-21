// ─── Scraper Platform Catalog ────────────────────────────────────────────────
// SINGLE SOURCE OF TRUTH for the 16 active scraper platforms / 87 operations
// (79 status:"ok" + 8 backend_broken — see the "google_search_url" dedup note
// below: the source JSON had 88 raw rows, one of which was a same-op duplicate
// api_id, deduped down to 87 distinct catalog entries).
// Generated from: scraper-catalog-authoritative-2026-07-13.json +
//                 fulltest-merged-2026-07-13.json (live verification 2026-07-13)
//
// The Novada dashboard shows 107 platforms; only these 16 have backend
// implementations. The other 91 have scene_total=0 and return 11006 for
// any operation — they are roadmap shells ("More API, contact us").
//
// FORMAT:
//   "flat"   — search-engine style: flat form fields + json=1 appended.
//   "params" — scraper_params=[{...}] JSON array body.
//             (6 google ops that 11009 when sent flat are marked "params")
//
// STATUS:
//   "ok"             — pipeline verified alive (2026-07-13).
//   "backend_broken" — persistent backend failure; do NOT block the call;
//                      prepend a warning to output instead.

export interface CatalogParam {
  key: string;
  label: string;
  required: boolean;
  dflt?: string;
  opts?: string[];
}

export interface CatalogOp {
  slug: string;
  api_id: number;
  api_name: string;
  format: "flat" | "params";
  params: CatalogParam[];
  status: "ok" | "backend_broken";
  broken_reason?: string;
  verified: "2026-07-13";
  /**
   * B1 (2026-11-18 reliability program): `status`/`verified` above are a
   * ONE-TIME snapshot from the 2026-07-13 catalog capture — they never get
   * re-checked, so a tool's description can keep asserting "status ok" long
   * after the live success rate has degraded (x.com's 3 ops: 2 independent
   * live calls on 2026-11-18, two different ops, both throttled within
   * seconds of each other — a real backend reliability signal the static
   * snapshot has no way to express). Optional, per-op, and ORTHOGONAL to
   * `status`: `status:"ok"` + `last_live_check_result:"fail"` means "this op
   * is not known to be permanently broken, but its most recent live probe
   * did not succeed" — a narrower, more recent, more actionable signal than
   * `backend_broken`, surfaced the same way (scrape.ts's brokenWarning-style
   * check, extended with one more branch — see that function's doc comment).
   * Intended to be written by a NIGHTLY CANARY (not built here): a scheduled
   * job that runs each catalog op's cheapest live probe once a day and
   * PATCHes this field (pass → clears it back to `undefined`; a failure sets
   * it to "fail"/"intermittent" per its own retry policy) — this field is the
   * write target that job would update; no such job exists yet.
   */
  last_live_check_result?: "pass" | "intermittent" | "fail";
}

export interface CatalogPlatform {
  domain: string;
  name: string;
  platform_id: number;
  ops: CatalogOp[];
}

export const SCRAPER_CATALOG: CatalogPlatform[] = [
  {
    domain: "google.com",
    name: "Google",
    platform_id: 25,
    ops: [
      {
        slug: "google_ai_mode",
        api_id: 80,
        api_name: "Google Search Engine Scraping Google AI mode",
        format: "flat",
        params: [
          { key: "q", label: "Search query", required: true, dflt: "apple" },
          { key: "json", label: "Output format", required: false, opts: ["1", "4", "3"] },
          { key: "no_cache", label: "Disable cache", required: false },
          { key: "gl", label: "Country", required: false },
          { key: "location", label: "Location", required: false, opts: ["India", "United+States", "Brazil", "Indonesia", "Mexico", "Japan", "Uttar+Pradesh%2CIndia", "Germany", "France", "Maharashtra%2CIndia"] },
          { key: "uule", label: "Encoded location", required: false },
          { key: "file_name", label: "Crawl file name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "google_search_url",
        api_id: 140,
        api_name: "Google Search Engine Scraping Google search by url",
        format: "flat",
        params: [
          { key: "url", label: "URL", required: true, dflt: "https://www.google.com/search?q=laptop+bags+for+women&ie=utf-8&oe=utf-8&hl=en&gl=gb&uule=w+CAIQIFISCamRx0IRO1oCEXoliDJDoPjE&glp=1&gws_rd=cr&fg=1&start=70" },
          { key: "device", label: "Device", required: false, opts: ["desktop", "tablet", "mobile", "ios"] },
          { key: "json", label: "Output format", required: true, opts: ["1", "2", "3"] },
          { key: "render_js", label: "JavaScript rendering", required: false },
          { key: "no_cache", label: "Disable cache", required: false },
          { key: "file_name", label: "Output file name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      // NOTE: slug "google_search_url" (api_id 185) is a catalog duplicate of api_id 140 — deduped
      {
        slug: "google_serp_web",
        api_id: 103,
        api_name: "Google Search Engine Scraping Google web",
        format: "flat",
        params: [
          { key: "q", label: "Search query", required: true, dflt: "apple" },
          { key: "device", label: "Device", required: false, opts: ["desktop", "tablet", "mobile"] },
          { key: "json", label: "Output format", required: true, opts: ["1", "3", "2"] },
          { key: "render_js", label: "JS rendering", required: false },
          { key: "no_cache", label: "Disable cache", required: false },
          { key: "domain", label: "Domain", required: true },
          { key: "country", label: "Country", required: false },
          { key: "hl", label: "Zimbabwe - zw", required: false },
          { key: "cr", label: "Zulu - zu", required: false },
          { key: "lr", label: "Zimbabwe", required: false },
          { key: "location", label: "Geolocation", required: false, dflt: "value1", opts: ["India", "United+States", "Brazil", "Indonesia", "Mexico", "Japan", "Uttar+Pradesh%2CIndia", "Germany", "France", "Maharashtra%2CIndia"] },
          { key: "uule", label: "Maharashtra, India", required: false },
          { key: "start", label: "Pagination", required: false, dflt: "" },
          { key: "num", label: "It is recommended to start from 0 and increase by 10 each time to get the next page. The maximum recommended value is 100, consistent with Google web behavior. Beyond that, results may be duplicated or unrelated.", required: false, dflt: "" },
          { key: "ludocid", label: "Advanced parameters", required: false, dflt: "" },
          { key: "kgmid", label: "This parameter is used to specify the unique identifier (CID) of the Google business listing to crawl, also known as the Google Place ID.", required: false, dflt: "" },
          { key: "ibp", label: "This parameter is used to directly call data for a specific entry in the Google Knowledge Graph. It will override regular search parameters and return structured results (for example, kgmid=/m/0d6lp can precisely fetch information related to San Francisco).", required: false, dflt: "" },
          { key: "lsig", label: "This parameter is used to control layout rendering and expansion behavior for specific elements like the Knowledge Graph.", required: false, dflt: "" },
          { key: "si", label: "This parameter is used to force display of the Knowledge Graph map view, and can also be obtained via redirect links in Google My Business.", required: false, dflt: "" },
          { key: "uds", label: "This parameter is used to obtain encrypted cache data of Google search. It will override other parameters except start and num, and is suitable for crawling Knowledge Graph tab content.", required: false, dflt: "" },
          { key: "tbs", label: "Advanced filtering", required: false, dflt: "" },
          { key: "safe", label: "Time/type filters (support complex conditions), for example tbs=qdr:d means content within 24 hours; or tbs=sur:f means results show images only.", required: false },
          { key: "nfpr", label: "This parameter defines whether search results are filtered for adult content. You can set it to active or off.", required: false, opts: ["1", "0"] },
          { key: "filter", label: "0 (Enable correction)", required: false, opts: ["1", "0"] },
          { key: "file_name", label: "0 (disable filters)", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "google_serp_hotels",
        api_id: 123,
        api_name: "Google Search Engine Scraping Google hotels",
        format: "flat",
        params: [
          { key: "q", label: "Search Query", required: true, dflt: "apple" },
          { key: "json", label: "Output Format", required: true, opts: ["1", "3", "2"] },
          { key: "no_cache", label: "Disable Cache", required: false },
          { key: "domain", label: "Domain", required: true },
          { key: "country", label: "Country", required: false },
          { key: "hl", label: "Language", required: false },
          { key: "check_in_date", label: "Check-in Date", required: true, dflt: "2026-01-10" },
          { key: "check_out_date", label: "Check-out Date", required: true, dflt: "2026-01-15" },
          { key: "adults", label: "Number of Adults", required: false },
          { key: "file_name", label: "Output File Name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "google_serp_jobs",
        api_id: 124,
        api_name: "Google Search Engine Scraping Google Jobs",
        format: "flat",
        params: [
          { key: "q", label: "Search Query", required: true, dflt: "apple" },
          { key: "json", label: "Output Format", required: true, opts: ["1", "3", "2"] },
          { key: "no_cache", label: "Disable Cache", required: false },
          { key: "domain", label: "Domain", required: true },
          { key: "country", label: "Country", required: false },
          { key: "hl", label: "Languages", required: false },
          { key: "location", label: "Location", required: false, dflt: "value1", opts: ["India", "United+States", "Brazil", "Indonesia", "Mexico", "Japan", "Uttar+Pradesh%2CIndia", "Germany", "France", "Maharashtra%2CIndia"] },
          { key: "uule", label: "Encoded Location", required: false },
          { key: "start", label: "Result Offset", required: false, dflt: "" },
          { key: "num", label: "Number of Results", required: false, dflt: "" },
          { key: "ludocid", label: "Google Place ID", required: false, dflt: "" },
          { key: "kgmid", label: "Google Knowledge Graph ID", required: false, dflt: "" },
          { key: "ibp", label: "Google Element Rendering", required: false, dflt: "" },
          { key: "lsig", label: "Other Google Place IDs", required: false, dflt: "" },
          { key: "si", label: "Cached Search Identifier", required: false, dflt: "" },
          { key: "uds", label: "Search Filters", required: false, dflt: "" },
          { key: "tbs", label: "Advanced Search Conditions", required: false, dflt: "" },
          { key: "safe", label: "Adult Content Filtering", required: false },
          { key: "nfpr", label: "Exclude Auto-Corrected Results", required: false, opts: ["1", "0"] },
          { key: "filter", label: "Result Filtering", required: false, opts: ["1", "0"] },
          { key: "file_name", label: "Crawl Output File Name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "google_serp_videos",
        api_id: 105,
        api_name: "Google Search Engine Scraping Google Videos",
        format: "flat",
        params: [
          { key: "q", label: "Search Query", required: true, dflt: "apple" },
          { key: "json", label: "Output Format", required: true, opts: ["1", "3"] },
          { key: "no_cache", label: "Disable Cache", required: false },
          { key: "domain", label: "Domain", required: true },
          { key: "country", label: "Country", required: false },
          { key: "hl", label: "Language", required: false },
          { key: "lr", label: "Set Multiple Languages", required: false },
          { key: "location", label: "Location", required: false, dflt: "value1", opts: ["India", "United+States", "Brazil", "Indonesia", "Mexico", "Japan", "Uttar+Pradesh%2CIndia", "Germany", "France", "Maharashtra%2CIndia"] },
          { key: "uule", label: "Encoded Location", required: false },
          { key: "start", label: "Result Offset", required: false, dflt: "" },
          { key: "num", label: "Number of Results", required: false, dflt: "" },
          { key: "tbs", label: "Advanced Search Conditions", required: false, dflt: "" },
          { key: "safe", label: "Adult Content Filtering", required: false },
          { key: "nfpr", label: "Exclude Auto-corrected Results", required: false, opts: ["1", "0"] },
          { key: "filter", label: "Result Filtering", required: false, opts: ["1", "0"] },
          { key: "file_name", label: "Output File Name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "google_map-details_location",
        api_id: 39,
        api_name: "Google Maps Information By location",
        format: "params",
        params: [
          { key: "country", label: "Country", required: true },
          { key: "keyword", label: "Google keywords", required: true, dflt: "iphone" },
          { key: "merchant_limit", label: "Max Merchants", required: true, dflt: "5" },
          { key: "lat", label: "Latitude", required: false, dflt: "" },
          { key: "long", label: "Longitude", required: false, dflt: "" },
          { key: "zl", label: "Zoom level", required: false, dflt: "" },
          { key: "file_name", label: "Name of the scraped file", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "google_search",
        api_id: 71,
        api_name: "Google Search Engine Scraping Google search",
        format: "flat",
        params: [
          { key: "q", label: "Search query", required: true, dflt: "apple" },
          { key: "device", label: "Device", required: false, dflt: "desktop", opts: ["desktop", "tablet", "mobile", "ios"] },
          { key: "json", label: "Output format", required: true, opts: ["1", "3", "2"] },
          { key: "render_js", label: "JS rendering", required: false },
          { key: "no_cache", label: "Disable cache", required: false },
          { key: "ai_overview", label: "AI Overview", required: false },
          { key: "domain", label: "Domain", required: false },
          { key: "country", label: "Country", required: false },
          { key: "hl", label: "Languages", required: false },
          { key: "cr", label: "Set multiple countries/regions", required: false },
          { key: "lr", label: "Set multiple languages", required: false },
          { key: "location", label: "Location", required: false, dflt: "value1", opts: ["India", "United+States", "Brazil", "Indonesia", "Mexico", "Japan", "Uttar+Pradesh%2CIndia", "Germany", "France", "Maharashtra%2CIndia"] },
          { key: "uule", label: "Encoded location", required: false },
          { key: "start", label: "Result offset", required: false, dflt: "" },
          { key: "num", label: "Number of results", required: false, dflt: "" },
          { key: "ludocid", label: "Google Place ID", required: false, dflt: "" },
          { key: "kgmid", label: "Google Knowledge Graph ID", required: false, dflt: "" },
          { key: "ibp", label: "Google element rendering", required: false, dflt: "" },
          { key: "lsig", label: "Other Google Place IDs", required: false, dflt: "" },
          { key: "si", label: "Cached search identifier", required: false, dflt: "" },
          { key: "uds", label: "Search filters", required: false, dflt: "" },
          { key: "tbs", label: "Advanced search conditions", required: false, dflt: "" },
          { key: "safe", label: "Adult content filter", required: false },
          { key: "nfpr", label: "Exclude autocorrect results", required: false, opts: ["1", "0"] },
          { key: "filter", label: "Result filtering", required: false, opts: ["1", "0"] },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "google_comment_url",
        api_id: 67,
        api_name: "Google Maps Reviews Via URL",
        format: "params",
        params: [
          { key: "url", label: "Map URL", required: true, dflt: "https://www.google.com/maps/place/Apple+Higuera+Street/@35.280377,-120.661721,898m/data=!3m1!1e3!4m16!1m9!3m8!1s0x80ecf103bcc3e3b3:0xb614fedd28b71ea2!2sApple+Higuera+Street!8m2!3d35.280377!4d-120.661721!9m1!1b1!16s%2Fg%2F1tc_fl2d!3m5!1s0x80ecf103bcc3e3b3:0xb614fedd28b71ea2!8m2!3d35.280377!4d-120.661721!16s%2Fg%2F1tc_fl2d?authuser=0&hl=en&entry=ttu&g_ep=EgoyMDI2MDMyMi4wIKXMDSoASAFQAw%3D%3D" },
          { key: "limit", label: "Days limit", required: true, dflt: "30" },
          { key: "file_name", label: "Name of the fetched file", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "google_shopping_keywords",
        api_id: 59,
        api_name: "Google Shopping Information By Keyword",
        format: "params",
        params: [
          { key: "keyword", label: "Keyword", required: true, dflt: "pizza" },
          { key: "country", label: "Country", required: false },
          { key: "file_name", label: "File name", required: false, dflt: "{{TasksID}}" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "google_map-details_placeid",
        api_id: 51,
        api_name: "Google Maps Information By merchant ID",
        format: "params",
        params: [
          { key: "place_id", label: "Merchant ID", required: true, dflt: "ChIJN1t_tDeuEmsRUsoyG83frY4" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "google_map-details_cid",
        api_id: 36,
        api_name: "Google Maps Information By CID",
        format: "params",
        params: [
          { key: "cid", label: "CID", required: true, dflt: "5751726597071950148" },
          { key: "file_name", label: "File name", required: false, dflt: "{{TasksID}}" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "google_map-details_url",
        api_id: 34,
        api_name: "Google Maps Information By URL",
        format: "params",
        params: [
          { key: "url", label: "Map URL", required: true, dflt: "https://www.google.com/maps/place/Apple+Valley+Airport/@34.5728574,-117.1933326,17z/data=!3m1!4b1!4m6!3m5!1s0x80c36229c7225aad:0x35497575ff4ef638!8m2!3d34.572853!4d-117.1907577!16s%2Fm%2F025ywmw?authuser=0&hl=en&entry=ttu&g_ep=EgoyMDI2MDMxNS4wIKXMDSoASAFQAw%3D%3D" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
    ],
  },
  {
    domain: "linkedin.com",
    name: "LinkedIn",
    platform_id: 23,
    ops: [
      {
        slug: "linkedin_job_listings_information_keyword",
        api_id: 68,
        api_name: "LinkedIn Job Listings Scraper By Keywords",
        format: "params",
        params: [
          { key: "location", label: "Job location", required: true, dflt: "Germany" },
          { key: "keyword", label: "Keywords", required: false, dflt: "product manager" },
          { key: "range", label: "Time range", required: false, opts: ["Any_time", "Past_day", "Past_week", "Past_month"] },
          { key: "level", label: "Experience level", required: false, opts: ["Internship", "Entry_level", "Associate", "Mid_senior_level", "Director"] },
          { key: "position_type", label: "Job type", required: false, opts: ["Full_time", "Part_time", "Contract", "Temporary", "Volunteer"] },
          { key: "remote", label: "Remote work options", required: false, opts: ["On_site", "Remote", "Hybrid"] },
          { key: "company", label: "Company", required: false },
          { key: "selective_search", label: "Keywords only", required: false },
          { key: "position_to_not_include", label: "Exclude jobs", required: false },
          { key: "location_radius", label: "Location radius", required: false, opts: ["Exact_location", "5 miles", "10 miles", "25 miles", "50 miles"] },
          { key: "page_limit", label: "Page limit", required: false },
          { key: "file_name", label: "Name", required: false, dflt: "{file_name}" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "linkedin_job_listings_information_job-listing-url",
        api_id: 64,
        api_name: "LinkedIn Job Listings Scraper By Job Listing URL",
        format: "params",
        params: [
          { key: "listing_url", label: "Job Listing URL", required: true, dflt: "https://www.linkedin.com/jobs/search?keywords=Google%20Ads&location=Worldwide&geoId=92000000&trk=public_jobs_jobs-search-bar_search-submit&position=1&pageNum=0" },
          { key: "page_limit", label: "Page Limit", required: false, dflt: "0" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "linkedin_job_listings_information_job-url",
        api_id: 65,
        api_name: "LinkedIn Job Listings Scraper By Job URL",
        format: "params",
        params: [
          { key: "position_url", label: "Job URL", required: true, dflt: "https://www.linkedin.com/jobs/view/4378890064/?alternateChannel=search&eBP=NON_CHARGEABLE_CHANNEL&trk=d_flagship3_search_srp_jobs&refId=wQ3OJoLFRtDTS7VOTG8uVA%3D%3D&trackingId=WIH7fcyGLiR68ooAC41DQA%3D%3D" },
          { key: "file_name", label: "Name", required: false, dflt: "{file_name}" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "linkedin_company_information_url",
        api_id: 63,
        api_name: "LinkedIn Company Information Scraper By Company URL",
        format: "params",
        params: [
          { key: "url", label: "Company URL", required: true, dflt: "https://www.linkedin.com/company/novadaproxies/" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
    ],
  },
  {
    domain: "amazon.com",
    name: "Amazon",
    platform_id: 7,
    ops: [
      {
        slug: "amazon_product-list_keywords-domain",
        api_id: 31,
        api_name: "Amazon Product Listings By Keywords",
        format: "params",
        params: [
          { key: "keyword", label: "Keywords", required: true, dflt: "Coffee" },
          { key: "domain", label: "Domain", required: true, dflt: "https://www.amazon.com" },
          { key: "max_pages", label: "Pages to scrape", required: false, dflt: "1" },
          { key: "file_name", label: "File name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "amazon_seller_url",
        api_id: 89,
        api_name: "Amazon Seller Information By URL",
        format: "params",
        params: [
          { key: "url", label: "URLs", required: true, dflt: "https://www.amazon.com/sp?seller=A19CIDGEL341NO" },
          { key: "file_name", label: "File name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "amazon_comment_url",
        api_id: 88,
        api_name: "Amazon Product Reviews By URL",
        format: "params",
        params: [
          { key: "url", label: "URLs", required: true, dflt: "https://www.amazon.com/dp/B0987XD787" },
          { key: "file_name", label: "File name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "amazon_global-product_category-url",
        api_id: 84,
        api_name: "Amazon Global Product Details By Product Category URL",
        format: "params",
        params: [
          { key: "url", label: "Category URLs", required: true, dflt: "https://www.amazon.com/s?k=coffer" },
          { key: "maximum", label: "Maximum number", required: true, dflt: "3" },
          { key: "sort_by", label: "Sort order", required: false, opts: ["Best Sellers", "Newest Arrivals", "Avg. Customer Review", "Price: High to Low", "Price: Low to High", "Featured"] },
          { key: "get_sponsored", label: "Fetch sponsored products", required: false, dflt: "ture", opts: ["ture", "false"] },
          { key: "file_name", label: "File name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "amazon_global-product_keywords-brand",
        api_id: 87,
        api_name: "Amazon Global Product Details By Keyword or Brand",
        format: "params",
        params: [
          { key: "keyword", label: "Keyword", required: true, dflt: "iphone 17 Pro Max" },
          { key: "brands", label: "Brand", required: true, dflt: "Apple" },
          { key: "max_pages", label: "Pages to scrape", required: true, dflt: "1" },
          { key: "file_name", label: "File name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "amazon_global-product_keywords",
        api_id: 86,
        api_name: "Amazon Global Product Details By Keywords",
        format: "params",
        params: [
          { key: "keyword", label: "Keyword", required: true, dflt: "Chocolate" },
          { key: "domain", label: "Domain name", required: true, dflt: "https://www.amazon.com" },
          { key: "min_price", label: "Minimum price", required: false, dflt: "10" },
          { key: "max_price", label: "Maximum price", required: false, dflt: "30" },
          { key: "max_pages", label: "Pages to scrape", required: false, dflt: "1" },
          { key: "file_name", label: "File name", required: false },
        ],
        status: "backend_broken",
        broken_reason: "code=10000 result data not exist \u2014 extractor broken",
        verified: "2026-07-13",
      },
      {
        slug: "amazon_global-product_seller-url",
        api_id: 85,
        api_name: "Amazon Global Product Details By Seller URL",
        format: "params",
        params: [
          { key: "url", label: "URLs", required: true, dflt: "https://www.amazon.com/stores/page/45E1434A-FD58-40A7-BC14-A698CD36DF7C?ingress=2&lp_context_asin=B0DZ75TN5F&visitId=d75d18f3-4036-4781-80a8-b9f3b2045b07&ref_=ast_bln" },
          { key: "maximum", label: "Maximum quantity", required: true, dflt: "10" },
          { key: "file_name", label: "File name", required: false },
        ],
        status: "backend_broken",
        broken_reason: "code=10000 result data not exist \u2014 extractor broken",
        verified: "2026-07-13",
      },
      {
        slug: "amazon_global-product_url",
        api_id: 83,
        api_name: "Amazon Global Product Details By URL",
        format: "params",
        params: [
          { key: "url", label: "URLs", required: true, dflt: "https://www.amazon.com/dp/B0BWBK8F37/" },
          { key: "file_name", label: "File name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "amazon_product_category-url",
        api_id: 24,
        api_name: "Amazon Product Details By Product Category URL",
        format: "params",
        params: [
          { key: "URLs", label: "URLs", required: true, dflt: "https://www.amazon.com/s?k=coffer" },
          { key: "max_pages", label: "Pages to scrape", required: false, dflt: "1" },
          { key: "sort_by", label: "Sorting method", required: false, dflt: "value1", opts: ["Best Sellers", "Newest Arrivals", "Avg. Customer Review", "Price: Low to High", "Price: High to Low", "Featured"] },
          { key: "file_name", label: "File name", required: false },
        ],
        status: "backend_broken",
        broken_reason: "code=10000 result data not exist \u2014 extractor broken",
        verified: "2026-07-13",
      },
      {
        slug: "amazon_product_best-sellers",
        api_id: 25,
        api_name: "Amazon Product Details By Bestselling Product URL",
        format: "params",
        params: [
          { key: "url", label: "URLs", required: true, dflt: "https://www.amazon.com/best-sellers-movies-TV-DVD-Blu-ray/zgbs/movies-tv" },
          { key: "max_pages", label: "Pages to scrape", required: false, dflt: "1" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "amazon_product_keywords",
        api_id: 22,
        api_name: "Amazon Product Details By Keywords",
        format: "params",
        params: [
          { key: "keyword", label: "Keywords", required: true, dflt: "Coffer" },
          { key: "max_pages", label: "Pages to scrape", required: false, dflt: "1" },
          { key: "min_price", label: "Minimum price", required: false, dflt: "5" },
          { key: "max_price", label: "Maximum price", required: false, dflt: "50" },
          { key: "file_name", label: "File name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "amazon_product_url",
        api_id: 21,
        api_name: "Amazon Product Details By Product URL",
        format: "params",
        params: [
          { key: "url", label: "URLs", required: true, dflt: "https://www.amazon.com/dp/B0BWBK8F37/" },
          { key: "zip_code", label: "Postal code", required: false },
          { key: "file_name", label: "File name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "amazon_product_asin",
        api_id: 20,
        api_name: "Amazon Product Details By ASIN",
        format: "params",
        params: [
          { key: "asin", label: "ASIN", required: true, dflt: "B0BWBK8F37" },
          { key: "file_name", label: "File name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
    ],
  },
  {
    domain: "youtube.com",
    name: "YouTube",
    platform_id: 13,
    ops: [
      {
        slug: "youtube_transcript_id",
        api_id: 27,
        api_name: "YouTube Subtitle File By URL",
        format: "params",
        params: [
          { key: "video_id", label: "Unique video ID", required: true, dflt: "LCAY3PGHZyw" },
          { key: "subtitles_language", label: "Subtitle language", required: false, dflt: "value1" },
          { key: "subtitles_type", label: "Subtitle type", required: false, dflt: "value1", opts: ["auto_generated", "uploader_provided"] },
          { key: "selected_only", label: "Only selected formats", required: false, dflt: "value1", opts: ["false", "true"] },
          { key: "file_name", label: "Fetch file name", required: false, dflt: "" },
        ],
        status: "backend_broken",
        broken_reason: "live-verified 2026-10-13: 2 different video_ids (LCAY3PGHZyw, dQw4w9WgXcQ) both -> API_DOWN 404 — \"subtitles_error: Unable to download API page\". Other youtube ops unaffected.",
        verified: "2026-07-13",
      },
      {
        slug: "youtube_video-url",
        api_id: 54,
        api_name: "YouTube Video File By URL",
        format: "params",
        params: [
          { key: "url", label: "URLs", required: true, dflt: "https://www.youtube.com/watch?v=_SdpvpvVrLY" },
          { key: "resolution", label: "Resolution", required: false, dflt: "value1", opts: ["\u2264", "\u2265"] },
          { key: "video_codec", label: "Video codec", required: false, dflt: "value1", opts: ["avc1", "vp9", "av01"] },
          { key: "audio_format", label: "Audio format", required: false, dflt: "value1", opts: ["opus", "m4a"] },
          { key: "bitrate", label: "Bitrate", required: false, dflt: "value1", opts: ["\u2264", "\u2265"] },
          { key: "subtitles_language", label: "Subtitle language", required: false },
          { key: "selected_only", label: "Only download selected formats", required: false, dflt: "value1", opts: ["false", "true"] },
          { key: "file_name", label: "Fetch file name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "youtube_profiles_url",
        api_id: 72,
        api_name: "YouTube Profile By URL",
        format: "params",
        params: [
          { key: "url", label: "Channel URL", required: true, dflt: "https://www.youtube.com/@disneykids" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "youtube_profiles_keyword",
        api_id: 70,
        api_name: "YouTube Profile By Keywords",
        format: "params",
        params: [
          { key: "keyword", label: "Keywords", required: true, dflt: "proxy" },
          { key: "page_numbers", label: "Number of pages to scrape", required: false, dflt: "2" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "youtube_comment_id",
        api_id: 69,
        api_name: "YouTube Comment Information By Video ID",
        format: "params",
        params: [
          { key: "video_id", label: "Video unique ID", required: true, dflt: "w6hQCEQZoac" },
          { key: "replay_times", label: "Load response time", required: false, dflt: "10" },
          { key: "sorting_methods", label: "Sorting method", required: false, dflt: "value1", opts: ["value1", "value2"] },
          { key: "num_of_comments", label: "Number of comments", required: false, dflt: "10" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "youtube_audio_url",
        api_id: 66,
        api_name: "YouTube Audio File By Audio URL",
        format: "params",
        params: [
          { key: "url", label: "URLs", required: true, dflt: "https://www.youtube.com/watch?v=5qap5aO4i9A" },
          { key: "bitrate", label: "Bitrate", required: false, dflt: "value1", opts: ["\u2264", "\u2265"] },
          { key: "audio_format", label: "Audio format", required: false, dflt: "opus", opts: ["opus", "m4a"] },
          { key: "kHz", label: "Kilohertz (kHz)", required: false, dflt: "value1", opts: ["<", ">"] },
          { key: "is_subtitles", label: "Require subtitles", required: false, opts: ["false", "true"] },
          { key: "selected_format", label: "Specify download format", required: false, dflt: "value1", opts: ["false", "true"] },
          { key: "file_name", label: "Fetched file name", required: false, dflt: "{{VideoID}}" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "youtube_product-videoid",
        api_id: 57,
        api_name: "YouTube Video Basic Information By Video ID",
        format: "params",
        params: [
          { key: "video_id", label: "Unique video id", required: true, dflt: "HAwTwmzgNc4" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "youtube_video-post_explore",
        api_id: 49,
        api_name: "YouTube Video Post By Exploration",
        format: "params",
        params: [
          { key: "url", label: "URL", required: true, dflt: "https://www.youtube.com/watch?v=HAwTwmzgNc4" },
          { key: "all_labels", label: "All tabs", required: false, dflt: "value1", opts: ["value1", "value2"] },
          { key: "file_name", label: "File name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "youtube_video-post-keyword",
        api_id: 47,
        api_name: "YouTube Video Post By Keywords",
        format: "params",
        params: [
          { key: "keyword", label: "Keywords", required: true, dflt: "Top music" },
          { key: "num_of_posts", label: "Number of posts", required: false, dflt: "10" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "youtube_video-post_search_filters",
        api_id: 41,
        api_name: "YouTube Video Post By Video Search Filters",
        format: "params",
        params: [
          { key: "keyword_search", label: "Search keywords", required: true, dflt: "music" },
          { key: "attributes", label: "Video attributes", required: false, opts: ["4K", "Live", "HD", "Subtitles/CC", "Creative Comm", "360\u00b0", "VR180", "3D", "HDR"] },
          { key: "type", label: "Video type", required: false, dflt: "value1", opts: ["Videos", "Movies"] },
          { key: "duration", label: "Duration", required: false, opts: ["Under 3 minutes", "3\u201420 minutes", "Over 3 minutes", "None"] },
          { key: "upload_date", label: "Upload time", required: false, opts: ["Last hour", "Today", "This week", "This month", "This year", "None"] },
          { key: "num_of_posts", label: "Post count", required: false, dflt: "" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "youtube_video-post-podcast-url",
        api_id: 46,
        api_name: "YouTube Video Post By Podcast URL",
        format: "params",
        params: [
          { key: "url", label: "URL", required: true, dflt: "https://www.youtube.com/playlist?list=RDCLAK5uy_lS3E3PgpboCkZ_PfLPCkLLNPI1uH6kfc0" },
          { key: "num_of_posts", label: "Number of posts", required: false },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "youtube_video-post_url",
        api_id: 40,
        api_name: "YouTube Video Post By Video URL",
        format: "params",
        params: [
          { key: "url", label: "Channel Video URL", required: true, dflt: "https://www.youtube.com/@dukehuanyoushijie/videos" },
          { key: "sorting_method", label: "Sorting method", required: false, dflt: "value1", opts: ["Latest", "Popular", "Oldest"] },
          { key: "start_index", label: "Starting item number", required: false, dflt: "1" },
          { key: "num_of_posts", label: "Number of posts", required: false, dflt: "10" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "youtube_video_search_label",
        api_id: 45,
        api_name: "YouTube Video Post By Label",
        format: "params",
        params: [
          { key: "search_label", label: "Topic tag", required: true, dflt: "pupular" },
          { key: "num_of_posts", label: "Number of posts", required: false, dflt: "10" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
    ],
  },
  {
    domain: "walmart.com",
    name: "Walmart",
    platform_id: 21,
    ops: [
      {
        slug: "walmart_product_keywords",
        api_id: 50,
        api_name: "Walmart Product Information By Keywords",
        format: "params",
        params: [
          { key: "domain", label: "Main domain", required: true, dflt: "https://www.walmart.com/" },
          { key: "keyword", label: "Keywords", required: true, dflt: "shoes" },
          { key: "all", label: "All variants", required: false, opts: ["true", "false"] },
          { key: "page_turning", label: "Page limit", required: false, dflt: "0" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "walmart_product_category-url",
        api_id: 44,
        api_name: "Walmart Product Information By Category URL",
        format: "params",
        params: [
          { key: "category_url", label: "Category URL", required: true, dflt: "https://www.walmart.com/shop/savings" },
          { key: "all", label: "All variants", required: true, opts: ["true", "false"] },
          { key: "page_limit", label: "Page limit", required: true, dflt: "1" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "walmart_product_zipcodes",
        api_id: 52,
        api_name: "Walmart Product Information By Postal Code",
        format: "params",
        params: [
          { key: "url", label: "URL", required: true, dflt: "https://www.walmart.com/ip/Nike-Men-s-Air-More-Uptempo-Low-White-Hyper-Royal-from-StockX/17722213945?classType=VARIANT&from=/search" },
          { key: "zipcode", label: "Postal code", required: true, dflt: "95829" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "walmart_product_sku",
        api_id: 48,
        api_name: "Walmart Product Information By SKU",
        format: "params",
        params: [
          { key: "sku", label: "SKU", required: true, dflt: "433078517" },
          { key: "all", label: "All variants", required: false, opts: ["true", "false"] },
          { key: "file_name", label: "File name", required: false, dflt: "{file_name}" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "walmart_product_url",
        api_id: 37,
        api_name: "Walmart Product Information By URL",
        format: "params",
        params: [
          { key: "url", label: "URL", required: true, dflt: "https://www.walmart.com/ip/Fresh-Gala-Apples-3-lb-Bag/44390958?classType=REGULAR&athbdg=L1600&from=/search" },
          { key: "all", label: "All variants", required: false, dflt: "true", opts: ["true", "false"] },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
    ],
  },
  {
    domain: "duckduckgo.com",
    name: "DuckDuckGo",
    platform_id: 28,
    ops: [
      {
        slug: "duckduckgo",
        api_id: 79,
        api_name: "DuckDuckGo Search Engine Scraping DuckDuckGo Search",
        format: "flat",
        params: [
          { key: "q", label: "Search Query", required: true, dflt: "apple" },
          { key: "json", label: "Output Format", required: true, opts: ["1", "3", "2"] },
          { key: "no_cache", label: "Disable Cache", required: false },
          { key: "kl", label: "Region", required: false },
          { key: "start", label: "Results Offset", required: false },
          { key: "df", label: "Time Range", required: false, opts: ["d", "w", "m", "y"] },
          { key: "kp", label: "Adult Content Filtering", required: false, opts: ["1", "-1", "-2"] },
          { key: "file_name", label: "Output Filename", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
    ],
  },
  {
    domain: "tiktok.com",
    name: "TikTok",
    platform_id: 22,
    ops: [
      {
        slug: "tiktok_profiles_listurl",
        api_id: 76,
        api_name: "TikTok profile information By List URL",
        format: "params",
        params: [
          { key: "search_url", label: "Target URL", required: true },
          { key: "country", label: "Country", required: false },
          { key: "page_turning", label: "Page limit", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "tiktok_profiles_url",
        api_id: 75,
        api_name: "TikTok profile information By URL",
        format: "params",
        params: [
          { key: "url", label: "Profile URL", required: true, dflt: "https://www.tiktok.com/@maggieend" },
          { key: "country", label: "Country", required: false },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "tiktok_posts_listurl",
        api_id: 73,
        api_name: "TikTok post information By LIst URL",
        format: "params",
        params: [
          { key: "url", label: "URL", required: true, dflt: "https://www.tiktok.com/discover/cake" },
          { key: "num_of_posts", label: "Number of posts", required: false, dflt: "3" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "tiktok_posts_profileurl",
        api_id: 43,
        api_name: "TikTok post information By Profile URL",
        format: "params",
        params: [
          { key: "url", label: "Profile URL", required: true, dflt: "https://www.tiktok.com/@gingercat168" },
          { key: "start_date", label: "Start date", required: false },
          { key: "end_date", label: "End date", required: false },
          { key: "num_of_posts", label: "Number of posts", required: false },
          { key: "what_to_collect", label: "Content to collect", required: false, dflt: "value1", opts: ["value1", "value2", "value3", "value4"] },
          { key: "post_type", label: "Post type", required: false, dflt: "value1", opts: ["value1", "value2"] },
          { key: "country", label: "Country", required: false },
          { key: "posts_to_not_include", label: "Excluded TikTok posts", required: false, dflt: "postsid" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "tiktok_posts_url",
        api_id: 42,
        api_name: "TikTok post information By URL",
        format: "params",
        params: [
          { key: "url", label: "TikTok post URL", required: true, dflt: "https://www.tiktok.com/@gingercat168/video/7586318922010332446" },
          { key: "country", label: "Country", required: false },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
    ],
  },
  {
    domain: "bing.com",
    name: "Bing",
    platform_id: 26,
    ops: [
      {
        slug: "bing_videos",
        api_id: 77,
        api_name: "Bing Search Engine Scraping Bing videos",
        format: "flat",
        params: [
          { key: "q", label: "Search query", required: true, dflt: "apple" },
          { key: "device", label: "Device", required: false, opts: ["desktop", "tablet", "mobile"] },
          { key: "json", label: "Output format", required: true, opts: ["1", "3"] },
          { key: "no_cache", label: "Disable cache", required: false },
          { key: "country", label: "Country", required: false },
          { key: "lg", label: "Language", required: false },
          { key: "start", label: "Result offset", required: false },
          { key: "num", label: "Number of results", required: false },
          { key: "length", label: "Duration", required: false, opts: ["short", "medium", "long"] },
          { key: "date", label: "Date", required: false, opts: ["lt1440", "lt10080", "lt43200", "lt525600"] },
          { key: "resolution", label: "Resolution", required: false, opts: ["lowerthan_360p", "360p", "480p", "720p", "1080p"] },
          { key: "source_site", label: "Source", required: false, opts: ["dailymotion.com", "vimeo.com", "metacafe.com", "hulu.com", "vevo.com", "myspace.com", "mtv.com", "cbsnews.com", "foxnews.com", "cnn.com", "msn.com"] },
          { key: "price", label: "Price", required: false, opts: ["free", "paid"] },
          { key: "file_name", label: "Crawl file name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "bing_news",
        api_id: 117,
        api_name: "Bing Search Engine Scraping Bing News",
        format: "flat",
        params: [
          { key: "json", label: "Output Format", required: true, opts: ["1", "3"] },
          { key: "no_cache", label: "Disable Cache", required: false },
          { key: "country", label: "Country", required: false },
          { key: "language", label: "Language", required: false },
          { key: "lg", label: "Language", required: false },
          { key: "start", label: "Result Offset", required: false },
          { key: "num", label: "Number of Results", required: false, dflt: "" },
          { key: "qft", label: "Sort by Date", required: false, opts: ["interval", "interval", "interval", "sortbydate"] },
          { key: "file_name", label: "Crawl Output Filename", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "bing_shopping",
        api_id: 119,
        api_name: "Bing Search Engine Scraping Bing Shopping",
        format: "flat",
        params: [
          { key: "q", label: "Search Query", required: true, dflt: "apple" },
          { key: "json", label: "Output Format", required: true, opts: ["1", "3"] },
          { key: "no_cache", label: "Disable Cache", required: false },
          { key: "country", label: "Country", required: false },
          { key: "lg", label: "Language", required: false },
          { key: "start", label: "Result Offset", required: false },
          { key: "filters", label: "Additional Filters", required: false },
          { key: "file_name", label: "Crawl File Name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "bing_search",
        api_id: 121,
        api_name: "Bing Search Engine Scraping Bing search",
        format: "flat",
        params: [
          { key: "q", label: "Search query", required: true, dflt: "apple" },
          { key: "device", label: "Device", required: false, opts: ["desktop", "tablet", "mobile"] },
          { key: "json", label: "Output format", required: true, opts: ["1", "3", "2"] },
          { key: "no_cache", label: "Disable cache", required: false },
          { key: "country", label: "Country", required: false },
          { key: "lg", label: "Language", required: false },
          { key: "location", label: "Location", required: false, opts: ["India", "United+States", "Brazil", "Indonesia", "Mexico", "Japan", "Uttar+Pradesh%2CIndia", "Germany", "France", "Maharashtra%2CIndia"] },
          { key: "lat", label: "Latitude", required: false },
          { key: "long", label: "Longitude", required: false },
          { key: "start", label: "Result offset", required: false },
          { key: "num", label: "Number of results", required: false },
          { key: "safe", label: "Adult content filtering", required: false },
          { key: "filters", label: "Additional filters", required: false },
          { key: "file_name", label: "Crawl output file name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
    ],
  },
  {
    domain: "instagram.com",
    name: "Instagram",
    platform_id: 24,
    ops: [
      {
        slug: "ins_comment_posturl",
        api_id: 62,
        api_name: "Instagram post comments By Post URL",
        format: "params",
        params: [
          { key: "posturl", label: "Post URL", required: true, dflt: "https://www.instagram.com/cats_of_instagram/reel/CyFH4k6qEF0/" },
          { key: "file_name", label: "File name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "ins_allreel_url",
        api_id: 61,
        api_name: "Instagram Reel information By Reels List URL",
        format: "params",
        params: [
          { key: "url", label: "URL", required: true, dflt: "https://www.instagram.com/laikastudios/" },
          { key: "num_posts", label: "Maximum number", required: false, dflt: "5" },
          { key: "uncrawled_posts", label: "Exclude videos", required: false, dflt: "3860725888782584854" },
          { key: "start_date", label: "Start time", required: false, dflt: "" },
          { key: "end_date", label: "End time", required: false, dflt: "" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "ins_reel_url",
        api_id: 60,
        api_name: "Instagram Reel information By Reels URL",
        format: "params",
        params: [
          { key: "url", label: "URL", required: true, dflt: "https://www.instagram.com/reel/DWWNIklky2O/" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "ins_posts_profileurl",
        api_id: 53,
        api_name: "Instagram post information By Profile URL",
        format: "params",
        params: [
          { key: "profileurl", label: "Profile URL", required: true, dflt: "https://www.instagram.com/novadaproxies/" },
          { key: "resultsLimit", label: "Maximum number", required: true, dflt: "10" },
          { key: "start_date", label: "Start date", required: false, dflt: "" },
          { key: "end_date", label: "End date", required: false, dflt: "" },
          { key: "post_type", label: "Post type", required: false, opts: ["Post", "Reel"] },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "ins_posts_posturl",
        api_id: 55,
        api_name: "Instagram post information By Post URL",
        format: "params",
        params: [
          { key: "posturl", label: "Post URL", required: true, dflt: "https://www.instagram.com/p/DWT8s6zDYUh" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "ins_profiles_profileurl",
        api_id: 58,
        api_name: "Instagram Profile By Profile URL",
        format: "params",
        params: [
          { key: "profileurl", label: "Profile URL", required: true, dflt: "https://www.instagram.com/novadaproxies/" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "ins_profiles_username",
        api_id: 56,
        api_name: "Instagram Profile By Username",
        format: "params",
        params: [
          { key: "username", label: "Username", required: true, dflt: "novadaproxies" },
          { key: "file_name", label: "File name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
    ],
  },
  {
    domain: "x.com",
    name: "X (Twitter)",
    platform_id: 31,
    ops: [
      {
        slug: "twitter_post_posturl",
        api_id: 127,
        api_name: "Twitter (X) Post Information Scraper By post URL",
        format: "params",
        params: [
          { key: "post_url", label: " Twitter post link", required: true, dflt: "https://x.com/NASA/status/2048903895716364742" },
          { key: "file_name", label: "Scrape file name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
        // B1 (2026-11-18): live repro — submit hit RATE_LIMITED from the
        // Scraper API backend. Not reclassified backend_broken (the resume/
        // classification path handled it correctly, typed error, no false
        // success) — this is a recent reliability signal, narrower than a
        // permanent-failure verdict.
        last_live_check_result: "fail",
      },
      {
        slug: "twitter_profile_username",
        api_id: 126,
        api_name: "Twitter (X) Profile Scraper By username",
        format: "params",
        params: [
          { key: "user_name", label: "Twitter username", required: true, dflt: "BillGates" },
          { key: "file_name", label: "Output file name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
        // B1 (2026-11-18): live repro — a second, unrelated call ~10s after
        // the first ALSO came back RATE_LIMITED at submit time.
        last_live_check_result: "fail",
      },
      {
        slug: "twitter_profile_profileurl",
        api_id: 125,
        api_name: "Twitter (X) Profile Scraper By profile",
        format: "params",
        params: [
          { key: "profile_url", label: "Twitter profile link", required: true, dflt: "https://x.com/BillGates" },
          { key: "file_name", label: "Output file name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
        // B1 (2026-11-18): not independently probed this round (only
        // post_by_url and profile_by_username were), but shares the same
        // backend capacity/rate-limit as its 2 siblings above — "intermittent"
        // (not "fail") reflects that it's not itself confirmed failing, while
        // still disclosing the sibling signal rather than a bare "ok".
        last_live_check_result: "intermittent",
      },
    ],
  },
  {
    domain: "facebook.com",
    name: "Facebook",
    platform_id: 29,
    ops: [
      {
        slug: "facebook_profile_profiles-url",
        api_id: 95,
        api_name: "By profile page By personal homepage URL",
        format: "params",
        params: [
          { key: "url", label: "Personal homepage URL", required: true, dflt: "https://www.facebook.com/buzzfeedtastyjapan" },
          { key: "file_name", label: "Name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "facebook_event_search-url",
        api_id: 97,
        api_name: "By  Event  By activity search URL",
        format: "params",
        params: [
          { key: "url", label: "Activity search URL", required: true, dflt: "https://www.facebook.com/events/search/?q=Linkin%20Park" },
          { key: "file_name", label: "Name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "facebook_event_events-url",
        api_id: 98,
        api_name: "By  Event  By activity URL",
        format: "params",
        params: [
          { key: "url", label: "Activity URL", required: true, dflt: "https://www.facebook.com/events/4332074220347336" },
          { key: "file_name", label: "Name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "facebook_event_eventlist-url",
        api_id: 96,
        api_name: "By  Event  By event list URL",
        format: "params",
        params: [
          { key: "url", label: "Event list URL", required: true, dflt: "https://www.facebook.com/yestheory/events" },
          { key: "upcoming_events", label: "Fetch future events", required: false, dflt: "value1", opts: ["true", "false"] },
          { key: "file_name", label: "Name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "facebook_post_posts-url",
        api_id: 93,
        api_name: "Facebook Post  By URL",
        format: "params",
        params: [
          { key: "url", label: "Post URL", required: true, dflt: "https://www.facebook.com/zuck/posts/10102577175875681" },
          { key: "file_name", label: "Scraped file name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "facebook_comment_comments-url",
        api_id: 94,
        api_name: "Facebook Post Comments  By Post URL",
        format: "params",
        params: [
          { key: "url", label: "Post URL", required: true, dflt: "https://www.facebook.com/share/p/1K6xfHFkrK/" },
          { key: "get_all_replies", label: "All replies", required: false, dflt: "value1", opts: ["True", "False"] },
          { key: "limit_records", label: "Reply limit", required: false, dflt: "10" },
          { key: "file_name", label: "Scrape file name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
    ],
  },
  {
    domain: "chatgpt.com",
    name: "ChatGPT",
    platform_id: 48,
    ops: [
      {
        slug: "chatgpt_answer_searchterm",
        api_id: 136,
        api_name: "ChatGPT Answer Scraping By search term",
        format: "params",
        params: [
          { key: "search_terms", label: "Search term", required: true, dflt: "Today's weather" },
          { key: "file_name", label: "Name of the file to fetch", required: false },
        ],
        status: "backend_broken",
        broken_reason: "submit hangs >120s \u2014 scraper likely disabled/broken",
        verified: "2026-07-13",
      },
      {
        slug: "chatgpt_answer_url",
        api_id: 137,
        api_name: "ChatGPT Answer Scraping Via URL",
        format: "params",
        params: [
          { key: "url", label: "URL", required: true, dflt: "https://chatgpt.com/?q=apple" },
          { key: "file_name", label: "Fetched file name", required: false },
        ],
        status: "backend_broken",
        broken_reason: "submit hangs >120s \u2014 scraper likely disabled/broken",
        verified: "2026-07-13",
      },
    ],
  },
  {
    domain: "perplexity.ai",
    name: "Perplexity AI",
    platform_id: 71,
    ops: [
      {
        slug: "perplexity_answer_url",
        api_id: 139,
        api_name: "Perplexity AI Answer Scraper Via URL",
        format: "params",
        params: [
          { key: "url", label: "URL", required: true, dflt: "https://www.perplexity.ai/?q=apple" },
          { key: "file_name", label: "Crawled file name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "perplexity_answer_searchterm",
        api_id: 138,
        api_name: "Perplexity AI Answer Scraper By search term",
        format: "params",
        params: [
          { key: "search_terms", label: "Search term", required: true, dflt: "Today's weather" },
          { key: "file_name", label: "Name of the fetched file", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
    ],
  },
  {
    domain: "shein.com",
    name: "SHEIN",
    platform_id: 55,
    ops: [
      {
        slug: "shein_product_id",
        api_id: 180,
        api_name: "SHEIN Product Details Scraper By product ID",
        format: "params",
        params: [
          { key: "ID", label: "ID", required: true, dflt: "Tween-Girls-Casual-Solid-Color-Criss-Cross-Racerback-Sports-Dress-Kids-p-423721658" },
          { key: "flow_retry_num", label: "Process retry count", required: false, dflt: "3" },
          { key: "country", label: "Country", required: false, opts: ["us", "uk", "de", "fr", "it", "es", "ca", "au", "mx", "jp"] },
        ],
        status: "backend_broken",
        broken_reason: "live-verified 2026-10-13: ~60s then a scraper API error (description's own example ID) — same failure class as the other 3 SHEIN ops below. SHEIN now has 0 working ops.",
        verified: "2026-07-13",
      },
      {
        slug: "shein_product_url",
        api_id: 181,
        api_name: "SHEIN Product Details Scraper By product URL",
        format: "params",
        params: [
          { key: "url", label: "URL", required: true, dflt: "https://us.shein.com/iPhone-Headphone-Jack-Adapter-p-918166-cat-2277.html" },
          { key: "flow_retry_num", label: "Process retry attempts", required: false, dflt: "3" },
          { key: "country", label: "Country", required: false, opts: ["us", "uk", "de", "fr", "it", "es", "ca", "au", "mx", "jp"] },
        ],
        status: "backend_broken",
        broken_reason: "live-verified 2026-10-13: ~60s then a scraper API error (description's own example URL) — same failure class as the other 3 SHEIN ops below. SHEIN now has 0 working ops.",
        verified: "2026-07-13",
      },
      {
        slug: "shein_products_keyword",
        api_id: 182,
        api_name: "SHEIN Product List Scraping By keyword",
        format: "params",
        params: [
          { key: "keyword", label: "Keyword", required: true, dflt: "apple" },
          { key: "flow_retry_num", label: "Process retry count", required: false, dflt: "3" },
          { key: "country", label: "Country", required: false, opts: ["us", "uk", "de", "fr", "it", "es", "ca", "au", "mx", "jp"] },
          { key: "sort", label: "Sorting method", required: false, opts: ["recommend", "most_popular", "new_arrivals", "top_rated", "price_low", "price_high"] },
          { key: "page", label: "Page number", required: false, dflt: "1" },
          { key: "limit", label: "Items per page", required: false, dflt: "20" },
        ],
        status: "backend_broken",
        broken_reason: "submit endpoint hangs 60s+ \u2014 connection timeout",
        verified: "2026-07-13",
      },
      {
        slug: "shein_products_category_id",
        api_id: 184,
        api_name: "SHEIN Product List Scraping By category ID",
        format: "params",
        params: [
          { key: "category_id", label: "Category ID", required: true, dflt: "2273" },
          { key: "flow_retry_num", label: "Process retry count", required: false, dflt: "3" },
          { key: "country", label: "Country", required: false, opts: ["us", "uk", "de", "fr", "it", "es", "ca", "au", "mx", "jp"] },
          { key: "sort", label: "Sort method", required: false, opts: ["recommend", "most_popular", "new_arrivals", "top_rated", "price_low", "price_high"] },
          { key: "page", label: "Page number", required: false, dflt: "1" },
          { key: "limit", label: "Items per page", required: false, dflt: "20" },
        ],
        status: "backend_broken",
        broken_reason: "submit endpoint hangs 60s+ \u2014 connection timeout",
        verified: "2026-07-13",
      },
      {
        slug: "shein_products_category_url",
        api_id: 183,
        api_name: "SHEIN Product List Scraping By category URL",
        format: "params",
        params: [
          { key: "category_url", label: "Category URL", required: true, dflt: "https://us.shein.com/Electronics-c-2273.html" },
          { key: "flow_retry_num", label: "Process retry count", required: false, dflt: "3" },
          { key: "country", label: "Country", required: false, opts: ["us", "uk", "de", "fr", "it", "es", "ca", "au", "mx", "jp"] },
          { key: "sort", label: "Sorting method", required: false, opts: ["recommend", "most_popular", "new_arrivals", "top_rated", "price_low", "price_high"] },
          { key: "page", label: "Page number", required: false, dflt: "1" },
          { key: "limit", label: "Items per page", required: false, dflt: "20" },
        ],
        status: "backend_broken",
        broken_reason: "submit endpoint hangs 60s+ \u2014 connection timeout",
        verified: "2026-07-13",
      },
    ],
  },
  {
    domain: "yandex.com",
    name: "Yandex",
    platform_id: 27,
    ops: [
      {
        slug: "yandex",
        api_id: 78,
        api_name: "Yandex Search Engine Scraping Yandex search",
        format: "flat",
        params: [
          { key: "q", label: "Search query", required: true, dflt: "apple" },
          { key: "json", label: "Output format", required: true, opts: ["1", "3", "2"] },
          { key: "no_cache", label: "Disable cache", required: false },
          { key: "yandex_domain", label: "Domain", required: true, opts: ["yandex.com", "yandex.ru", "ya.ru", "yandex.by", "yandex.kz", "yandex.uz", "yandex.com.tr", "yandex.az", "yandex.com.ge", "yandex.com.am", "yandex.co.il", "yandex.md", "yandex.tm", "yandex.tj", "yandex.eu"] },
          { key: "lang", label: "Language", required: false, opts: ["null", "ru", "en", "be", "fr", "de", "id", "kz", "tt", "tr", "ua", "uz", "az", "am", "lv", "lt", "ee", "ro", "tm"] },
          { key: "location", label: "Location", required: false },
          { key: "rstr", label: "Strict location check", required: false },
          { key: "page", label: "Page number", required: false },
          { key: "within", label: "Time range", required: false, opts: ["0", "77", "1", "2"] },
          { key: "file_name", label: "Crawl file name", required: false, dflt: "" },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
    ],
  },
  {
    domain: "github.com",
    name: "GitHub",
    platform_id: 126,
    ops: [
      {
        slug: "github_repository_repo-url",
        api_id: 90,
        api_name: "GitHub Repository Information Scraping By repository URL",
        format: "params",
        params: [
          { key: "url", label: "URL", required: true, dflt: "https://github.com/gin-gonic/gin" },
          { key: "file_name", label: "File name to fetch", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "github_repository_search-url",
        api_id: 91,
        api_name: "GitHub Repository Information Scraping Via the search URL",
        format: "params",
        params: [
          { key: "search_url", label: "Search URL", required: true, dflt: "https://github.com/search?q=ai&type=repositories" },
          { key: "page_limit", label: "Number of pages", required: false, dflt: "1" },
          { key: "max", label: "Maximum number of repositories", required: false, dflt: "1" },
          { key: "file_name", label: "Crawl file name", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
      {
        slug: "github_repository_url",
        api_id: 92,
        api_name: "GitHub Repository Information Scraping Via URL",
        format: "params",
        params: [
          { key: "url", label: "URL", required: true, dflt: "https://github.com/QwenLM/Qwen" },
          { key: "file_name", label: "Name of the file to fetch", required: false },
        ],
        status: "ok",
        verified: "2026-07-13",
      },
    ],
  },
];

// ─── Derived lookup maps (always in sync with SCRAPER_CATALOG) ──────────────

/** Map: domain → op slug → CatalogOp. Used for per-op format routing. */
export const CATALOG_BY_DOMAIN: Map<string, Map<string, CatalogOp>> = new Map(
  SCRAPER_CATALOG.map(p => [
    p.domain,
    new Map(p.ops.map(op => [op.slug, op])),
  ])
);

/** All 16 active platform domains. */
export const CATALOG_DOMAINS: string[] = SCRAPER_CATALOG.map(p => p.domain);

/** Total operation count across all platforms (includes broken). */
export const CATALOG_OP_COUNT: number = SCRAPER_CATALOG.reduce((sum, p) => sum + p.ops.length, 0);

// ─── Round 3b (S1-connector, 2026-10-13): working-op derivation ─────────────
// Class fix: every tool-facing description/doc that states a platform COUNT or
// NAMES a platform LIST (e.g. novada_scrape's "Supports 16 platforms: Amazon,
// ..., SHEIN, ..., ChatGPT, ...") must derive it from here, never hand-type it
// again — SHEIN (0/5 ops) and ChatGPT (0/2 ops) going fully backend_broken is
// exactly the drift this closes: a platform can silently stop being genuinely
// "supported" (zero working ops) while a hand-written list still names it.
//
// "Working" = has at least one status:"ok" operation. A platform can still be
// present in CATALOG_DOMAINS/SCRAPER_CATALOG (and reachable via generic
// novada_scrape, which still forwards+warns per-op) while having ZERO working
// ops — that platform must NOT appear in a "supported platforms" list/count.

/** Domains with >=1 status:"ok" operation — i.e. genuinely usable through
 *  novada_scrape today. Strict subset of CATALOG_DOMAINS (which includes every
 *  catalog platform regardless of working-op status). */
export const WORKING_PLATFORM_DOMAINS: string[] = SCRAPER_CATALOG
  .filter((p) => p.ops.some((op) => op.status === "ok"))
  .map((p) => p.domain);

/** Human-readable platform names (catalog `.name`, e.g. "Amazon", "X (Twitter)")
 *  for domains with >=1 working op, in catalog order — the single source of
 *  truth for any tool/resource description that names "supported platforms". */
export const WORKING_PLATFORM_NAMES: string[] = SCRAPER_CATALOG
  .filter((p) => p.ops.some((op) => op.status === "ok"))
  .map((p) => p.name);

/** Total count of status:"ok" operations across the whole catalog — how many
 *  distinct novada_scrape operations are genuinely callable today. Distinct
 *  from CATALOG_OP_COUNT (includes backend_broken ops, which are still
 *  reachable but documented/warned as broken, not genuinely "supported"). */
export const WORKING_OP_COUNT: number = SCRAPER_CATALOG
  .reduce((sum, p) => sum + p.ops.filter((op) => op.status === "ok").length, 0);

// ─── Tool-level availability flags (D4, 2026-12-21) ─────────────────────────
// The LISTED-BUT-FLAGGED state. `status` above is per operation and, once
// every op of a platform is "backend_broken", the platform tool is removed
// from the listing (platform_scraper.ts's hasAnyWorkingOp). This table is the
// softer, tool-level state between "ok" and "removed": the tool stays
// registered and listed (the hosted tool name set does not change), but its
// description carries a dated "temporarily unavailable" notice and its
// failures name a working alternative. One row per flagged tool; rendering
// lives in _core/description_surface.ts (availabilityFlagState /
// renderAvailabilityNotice / availabilityFallbackInstruction) and is applied
// at the two existing choke points in core.ts (buildToolsForSurface for the
// description, dispatch for the failure agent_instruction).
//
// A row is set ONLY from a recorded live check: the standard input failed at
// least 4 of 5 calls on the hosted endpoint. Evidence for every row: the
// 2026-12-21 hosted live check, 5 calls per tool with its fixed standard input
// (yandex, youtube, perplexity 5/5 failed; instagram, facebook, tiktok 4/5;
// per-tool counts pinned in tests/tools/tool-availability-flag.test.ts).
// Remove the row when a re-check passes. `since` is compared with the current UTC date at runtime:
// a future date is treated as a data error (row ignored), and a row older
// than AVAILABILITY_FLAG_STALE_AFTER_DAYS is still shown, but worded as
// "not re-checked since" (see availabilityFlagState).

export interface ToolAvailabilityFlag {
  /** Registered MCP tool name, e.g. "novada_scrape_yandex". */
  tool: string;
  /** UTC date (YYYY-MM-DD) of the live check that set the flag. */
  since: string;
  /** Failed calls out of the 5 standard-input calls of that live check (>= AVAILABILITY_FLAG_MIN_FAILURES_OF_5). */
  failures_of_5: number;
  /** One evidence-based clause: which operation, how many failures, which error. */
  reason: string;
  /** A tool listed on the same surfaces that returns comparable data. Never itself flagged. */
  fallback_tool: string;
  /** Optional short how-to for the fallback, e.g. 'with engine="yandex"'. */
  fallback_hint?: string;
}

/** A tool is flagged only when its standard input failed at least this many of 5 live calls. */
export const AVAILABILITY_FLAG_MIN_FAILURES_OF_5 = 4;

/** Days after `since` at which a flag is worded as possibly outdated. */
export const AVAILABILITY_FLAG_STALE_AFTER_DAYS = 30;

export const TOOL_AVAILABILITY_FLAGS: readonly ToolAvailabilityFlag[] = [
  // Live check 2026-12-21, hosted 0.9.58, fixed standard inputs (12-14 Q-line), 5 calls each.
  {
    tool: "novada_scrape_yandex",
    since: "2026-12-21",
    failures_of_5: 5,
    reason: "web_search (yandex_domain 'yandex.ru') failed 5 of 5 live calls with upstream code 10000, serp capture failed",
    fallback_tool: "novada_search",
    fallback_hint: "with engine 'google' or 'duckduckgo'",
  },
  {
    tool: "novada_scrape_youtube",
    since: "2026-12-21",
    failures_of_5: 5,
    reason: "channel_by_url failed 5 of 5 live calls; the scraper result endpoint returned HTTP 5xx (API_DOWN)",
    fallback_tool: "novada_search",
    fallback_hint: "with a 'site:youtube.com' query (links and snippets only)",
  },
  {
    tool: "novada_scrape_instagram",
    since: "2026-12-21",
    failures_of_5: 4,
    reason: "profile_by_username failed 4 of 5 live calls; the scraper result endpoint returned HTTP 5xx (API_DOWN)",
    fallback_tool: "novada_search",
    fallback_hint: "with a 'site:instagram.com' query (links and snippets only)",
  },
  {
    tool: "novada_scrape_facebook",
    since: "2026-12-21",
    failures_of_5: 4,
    reason: "profile_by_url failed 4 of 5 live calls; the scraper result endpoint returned HTTP 5xx (API_DOWN)",
    fallback_tool: "novada_search",
    fallback_hint: "with a 'site:facebook.com' query (links and snippets only)",
  },
  {
    tool: "novada_scrape_tiktok",
    since: "2026-12-21",
    failures_of_5: 4,
    reason: "profile_by_url failed 4 of 5 live calls; the scraper result endpoint returned HTTP 5xx (API_DOWN)",
    fallback_tool: "novada_search",
    fallback_hint: "with a 'site:tiktok.com' query (links and snippets only)",
  },
  {
    tool: "novada_scrape_perplexity",
    since: "2026-12-21",
    failures_of_5: 5,
    reason: "answer_by_search_term failed 5 of 5 live calls with upstream code 11007, scene rejected",
    fallback_tool: "novada_research",
    fallback_hint: "for a sourced answer to the same question",
  },
];
