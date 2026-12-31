# Novada MCP — Changelog

All notable changes are recorded here in reverse chronological order.

---

## [Unreleased]

---

## [0.9.62] — 2026-12-31

The notice for a traffic plan that is about to expire now says how much is unused and that it carries over to a new plan of the same product. Scraping credits in the notices are given in US dollars. Tool names and counts are unchanged.

### Changed
- **The notice for an expiring traffic plan says what is unused and that it is kept (local and hosted `/mcp`).** For residential, rotating ISP and rotating datacenter plans, `novada_account`, `novada_setup` and `novada_proxy` now give the unused amount with the expiry date and say that it carries over when the user buys a new plan of the same product. A plan that is both low and expiring says the same. When the remaining amount is not known, the text is as before; a plan with nothing left still reads "used up". Which plans get a notice, and when, has not changed.
- **Scraping credits in the notices are given in US dollars (local and hosted `/mcp`).** 1 credit is 1 US dollar, so the low-credits notice now reads "USD 6.40 in scraping credits left" instead of "6.40 credits left", also on the line that `novada_search`, `novada_scrape` and the other credit-spending tools add. The tables still read "6.40 credits", and the balance line of `novada_setup` and the JSON balance fields are unchanged.

---

## [0.9.61] — 2026-12-30

The search, scrape, brand-monitoring and fact-checking tools now say when your scraping credits are running low, and a call that gets nothing done because they are used up says so instead of advising a retry. Traffic is shown in decimal units, as plans are sold, so a 10 GB plan reads 10.0 GB; the wallet no longer gets a "running low" or "used up" notice. Tool names and counts are unchanged.

### Added
- **Tools that spend scraping credits say when the credits are running low (local and hosted `/mcp`).** `novada_search`, `novada_scrape`, the dedicated `novada_scrape_*` tools, `novada_ai_monitor` and `novada_verify` add one line after their result when fewer than 10 are left, with the amount and a link. It is a separate text block, so a JSON result still parses.
  - To know the balance they read it at most once per hour per API key; every other call makes the same requests as before. The read runs beside the tool and can hold a finished result for at most half a second. If it fails or takes too long there is no line, and the next read is an hour later. On the hosted server the hour is kept in the shared store; when the store does not answer, the balance is not read. The local server keeps it in the memory of its process: a restart starts it again, and two clients that each run the local server with the same key each make their own read.
  - There is no line on a failed call or on a `novada_ai_monitor` result in which every search failed, for a balance of 0, or when the balance could not be read. At 0, a call that needs credits fails with the insufficient-balance error and its top-up link, in each of these tools (see Fixed). The ChatGPT app and `/claude/mcp` show no line and make no read.

### Changed
- **Traffic is shown in decimal units (local, hosted `/mcp` and the ChatGPT app).** 1 GB is now 1,000,000,000 bytes, as plans are sold, so a 10 GB plan reads "10.0 GB" instead of "9.3 GB". The same plan therefore shows a larger number than before (about 7% for amounts in GB, about 5% in MB); the traffic itself has not changed. This applies to `novada_account` (including `balance_human` and `balance_mb` in the JSON), `novada_setup`, `novada_proxy` and `novada_proxy_account_list`. "Running low" is still below 3 GB, now in the same decimal unit. The amounts on the traffic-usage card (`section="traffic"`) arrive from the API in MB and go through the same formatter; whether the API's own MB is decimal is not confirmed.
- **The wallet no longer produces a "running low" or "used up" notice.** Customers who pay by card keep a wallet near 0, so the notice was noise. In `novada_account` with `section="balance"`, which shows only the wallet, the JSON has no `notices` key any more. `novada_setup` shows the wallet line as it did before 0.9.60.
- **Links in the notices carry `utm_source=mcp&utm_medium=alert`**, so that visits from a notice can be counted, and each notice ends with its link. Other links are unchanged.

### Fixed
- **A call in which nothing succeeded and at least one part was refused for the balance now reports the insufficient balance (local, hosted `/mcp` and the ChatGPT app).** Until now `novada_verify`, `novada_ai_monitor` and `novada_research` advised a retry or called it a service issue; `novada_extract`, `novada_crawl`, `novada_monitor` and `novada_site_copy` gave a general failure when a page render was refused for the balance; `novada_search` did so when its first engine was down and the others were refused. In that case they now fail with the insufficient-balance error and top-up link that `novada_scrape` gives. A partial success and any other failure keep their text.
  - SDK: `extract()` throws this error when a page render is refused for the balance and nothing else could read the page; it used to resolve with the failure text as the result.
- **Hosted: an insufficient balance is no longer sent to our error monitor.** It is a handled condition for the account owner, not a server error; unexpected errors are still reported.

### Known limits
- `novada_research` does not carry the low-credits line, although every call draws on both the wallet-funded traffic and the scraping credits: the tool registry lists it as "mixed", the same as tools that do not always spend credits. `novada_extract`, `novada_crawl`, `novada_site_copy` and `novada_monitor`, also "mixed", spend scraping credits only when a page needs it and do not carry the line either.
- In auto mode, when the plain fetch succeeds but the page needs rendering and the render is refused for the balance, the call is a partial success. `novada_extract` gives the plain page with the refused render as a detail under its hints; `novada_monitor` and `novada_site_copy` use the plain page and do not mention the refusal.
  - With `format="json"`, `novada_extract` does not name the balance when the page was detected as JavaScript-rendered: it only says that the render already failed. When the render was tried because the plain page had too little content, `escalation_error` does name it; when it was tried because a table on a page with enough text looked unfilled, `completeness_note` does.
  - `novada_crawl` drops a page whose render was refused and counts it as failed, without the reason. When no other page was read, it fails with the insufficient-balance error.
- `novada_site_copy` creates its output folder before it reads the pages, so a call that fails for an insufficient balance can leave an empty folder.
- `novada_setup` can still show its older "Capture balance: 0.00 … Top up Capture" line when the balance arrives as an object with a 0 in it.
- The plans JSON of `novada_account` has a `balance_unverified_reason` field (`"check_failed"`) when a Capture balance of 0 could not be double-checked.

### Monitoring (repository only, not in the npm package)
- The daily full-tools probe reports an expired, used-up or missing plan, or an insufficient balance, on its own test account as an account matter with advice to renew or top up, not as a fault of the server or the upstream API.

---

## [0.9.60] — 2026-12-30

`novada_account`, `novada_setup` and `novada_proxy` now say when a balance is running low, used up or about to expire, with a link for the user. The Capture (scraping) balance is read in the form the API sends it, and a 0 whose double-check could not be completed no longer leads to a top-up suggestion. On the hosted server, the page where you connect an app to Novada is redesigned; tool names and counts are unchanged.

### Added
- **`novada_account`, `novada_setup` and `novada_proxy` say when a balance is running low, used up or about to expire (local and hosted `/mcp`).** Each notice names the product and gives a link. A low notice also says how much is left, an expiring notice gives the expiry date, and a static ISP notice gives the number of IPs and the earliest date.
  - Low: under 3 GB on a residential, rotating ISP or rotating datacenter plan; under 10 scraping credits; a wallet balance under 10. Expiring: a traffic plan, or a static ISP IP with auto-renew off, that expires within 72 hours. Low is decided on the amount as displayed. One notice per product, also when a plan is both low and expiring.
  - `novada_account` (sections `summary`, `plans`, `balance`) shows a `Notices` block in the card and a `notices` array in the JSON output; the array is empty when there is nothing to report and absent when none of the balances in that section could be read. When `agent_instruction` in the summary JSON already asks for a Capture top-up, `notices` does not repeat it. `novada_setup` shows the same block. `novada_proxy` adds one line under the ledger line.
  - A balance that could not be read never produces a notice, and neither does a Capture balance of 0 that is not confirmed. No tool makes an additional request for this.
  - The ChatGPT app and `/claude/mcp` do not show these notices.
  - Known limits: Mobile plans have no notice. With more than 200 static ISP IPs, only the first 200 are checked for expiry. A Capture balance of 0 sent as an object, or a negative one, is not passed through the zero check described below, so it gets no notice; a 0 sent as an object can still show the older "Capture balance is 0.00 … top up" text, as before this release. An object-shaped Capture balance is still displayed in MB. Neither shape has been seen from the live API.

### Fixed
- **A Capture (scraping) balance is read in the form the API sends it.** `novada_setup` said "Capture balance: unavailable right now" for funded accounts; it now shows the balance. The existing warning for a Capture balance of 0 now appears in `novada_setup` and, when the wallet still has funds, in the summary JSON of `novada_account`. Local, hosted `/mcp`, and `novada_account` in the ChatGPT app; `/claude/mcp` shows only the wallet balance and is unchanged.
- **A Capture balance of 0 is reported as "unverified" when it could not be double-checked.** A 0 is read again and compared with recent activity; if either check fails, or does not clearly answer "no activity", the result no longer says "exhausted" or suggests a top-up. Local, hosted `/mcp`, and `novada_account` in the ChatGPT app.
- **Hosted sign-in page: "Create one free" opens the sign-up page** (`https://dashboard.novada.com/sign-up/`), and more kinds of invisible characters are removed from the app name it shows.

### Changed
- **Hosted (`mcp.novada.com`): the page where you connect an app to Novada is redesigned** (since 0.9.59; first served by the server-only builds `0.9.59.t2-hosted` and `0.9.59.t3-hosted`). It names the app you are connecting (Claude, ChatGPT or Cursor, recognised by the address you will be sent back to). An app that runs on your own computer, such as VS Code or Claude Code, is shown by the name it gives itself (unless that name starts with "Novada"). Above the key field, the page asks you to continue only if you just started connecting from that app, and never to share the address of the page that opens next. Any other client is "Your AI app", and the page states which address it will send you back to. The page also says what the app will use your account for, and links to the page your API key comes from. The key field is masked but is not a password field, so browsers do not offer to save the key; a button shows or hides what you pasted, and extra spaces, quotes or a leading `Bearer` around it are removed for you. If a key is not accepted, the reason appears under the field. For Cursor, the tab then opens Cursor and offers a button in case it does not open. A link from an app that is unknown or no longer registered shows "This page has expired", tells you to connect again and gives a short reason, with the technical explanation folded below it.
  - A sign-in made for a dedicated endpoint (`/claude/mcp`) now works only on that endpoint; on `/mcp` it gets a 401 that says to connect to the endpoint you signed in to or to sign in again. Sign-ins for `/mcp`, and those made before `0.9.59.t2-hosted`, work as before.
  - Otherwise the OAuth flow for web and loopback clients is unchanged. The redesign does not change any tool list.
- **Hosted (`mcp.novada.com`): tools on `/claude/mcp` carry their title in `annotations.title`** (since 0.9.59; first served by the server-only build `0.9.59.t1-hosted`). Each of the four tools listed there (`novada_extract`, `novada_crawl`, `novada_map`, `novada_account`) now returns its title in `annotations.title` as well as at the top level of its `tools/list` entry; both come from one value. The tool lists on `/mcp` are unchanged.

---

## [0.9.59] — 2026-12-21

A first call to the hosted endpoint with a missing, placeholder or wrong API key now gets a 401 that says what was wrong and where a Novada API key comes from. Six dedicated scraper tools that failed a live check carry a dated "temporarily unavailable" notice and name a working alternative. Tool names and counts are unchanged.

### Changed
- **Hosted (`mcp.novada.com`): auth errors on the first call say what was wrong and where the key comes from.**
  - Every 401 for a missing or wrong API key names the credential it expects (a Novada API key, 32 hex characters) and the page it comes from (https://dashboard.novada.com/api-key/); an expired or unknown OAuth token is told to reconnect. This holds on `/mcp` and `/claude/mcp`, from one constant, and the OAuth consent page shows the same texts.
  - These values are recognised before any upstream check and are never sent to the Novada account API: a documentation placeholder (`YOUR_KEY`, `<api-key>`, `${NOVADA_API_KEY}` and similar), a key wrapped in quotes or angle brackets, a doubled `Bearer`, another provider's key. The error names the problem without echoing anything key-shaped.
  - An Authorization header without the `Bearer ` scheme (a bare key, `Token …`, `Basic …`) is told that the prefix is missing. Nothing is sent to the Novada account API.
  - An expired or unknown OAuth token, or a refresh token or authorization code sent as the Bearer value, gets "reconnect the connector". It is no longer sent to the account API.
  - The 401 body carries `error.data.reject_reason`: `missing`, `placeholder`, `malformed`, `upstream_rejected` or `oauth_unknown`.
- **Hosted (`mcp.novada.com`): Cursor's OAuth callback (`cursor://anysphere.cursor-mcp/oauth/callback`) is accepted.** Registration used to refuse it. A client that registers this callback can now complete the OAuth flow, and after Authorize the consent page lets the browser hand the code back to the app. Each allow-listed app is pinned to its exact callback host and path (only a query may follow), so any other URI under its scheme, such as an app deeplink, is rejected, as is every other non-HTTPS, non-loopback scheme (`myapp://`, `javascript:`, `data:`, `file:` and so on); the rejection lists the accepted forms. A `cursor://` client is on the default surface: `/mcp` lists the same 29 tools.
- **Six dedicated scraper tools carry a dated availability notice (local and hosted).** `novada_scrape_yandex`, `novada_scrape_youtube`, `novada_scrape_instagram`, `novada_scrape_facebook`, `novada_scrape_tiktok` and `novada_scrape_perplexity` failed at least 4 of 5 calls in the 2026-12-21 hosted live check.
  - Their descriptions start with "⚠️ Temporarily unavailable since 2026-12-21: <reason>." They name a working alternative (`novada_search` with a targeted query, or `novada_research` instead of Perplexity) when the surface lists it. After 30 days without a re-check the notice says "Not re-checked since, so it may work again."
  - When one of them throws a Novada error, the error's `agent_instruction` adds the same dated notice and the alternative; while the notice is active it replaces the generic "Retry ONCE" line. Caller-input errors are unchanged.
  - Their descriptions no longer call their operations "verified-working", and `novada_discover` lists them as "⚠️ flagged since 2026-12-21" instead of "✅ active". The `novada_scrape_yandex` errors no longer call `yandex.ru` "verified working", and only a `yandex.com` request is told to switch to a regional `yandex_domain`.
  - The MCP Registry listing (`server.json`) carries no notice, so it does not change with the date.
  - The tools stay registered and listed. Hosted `/mcp` lists the same 29 names as 0.9.58, `/claude/mcp` 4, ChatGPT 15.

### Telemetry (hosted)
- Auth-rejection rows record `reject_reason`. This needs the `mcp_events.reject_reason` column (`hosted-server/migrations/2026-12-21-mcp-events-reject-reason.sql`), applied before the deploy.
- `initialize` rows carry the client name and version from the handshake. `tool_call` rows carry a client name derived from the User-Agent: never null, `unknown:<family>` when not recognised.
- A rejected placeholder, OAuth-shaped value, another provider's key, or a value that fails the key format check stores no HQ identity; a value wrapped in quotes, brackets or a doubled `Bearer` keeps it, because it may be a real key.

### Added (repository only, not in the npm package)
- `monitoring/docs-drift/`: a weekly GitHub Actions check of the developer.novada.com AI/MCP pages against the repo (endpoint, auth form, tool counts). It sends a problems-only DingTalk alert and reports RED "could not run" when a page cannot be checked.
- `scripts/metrics/first_call_metrics.py`: first-call success metrics M1–M3 from the telemetry exports (stdlib only).

### Integration fixes on the release branch
- I1: no "verified working" claim inside a flagged tool's description or errors.
- I2: the `/claude/mcp` missing-credential text names the API-key page.
- I3: a header without the `Bearer ` scheme is told the prefix is missing.
- I4: the crash-loop test polls for its log lines instead of sleeping 2.5 s (test only).
- I5: a value that fails the key format check stores no HQ identity; a value wrapped in quotes, brackets or a doubled `Bearer` keeps it, because it may be a real key.
- I6: the availability-notice tests hold on any date (test only).
- I7: `scripts/check-hosted-drift.mjs` and the docs-drift scripts run when invoked through a symlinked path.
- I8: a docs excerpt stays inside one code span in the DingTalk alert.
- I9: source comments and the metrics output no longer point into the git-ignored `reports/` folder.
- I10: the distribution `claims_consistent` check skips the docs-drift page snapshots, which quote the live docs verbatim (repository only).
- I11: the MCP Registry listing (`server.json`) carries no availability notice, so it no longer changes with the date.
- I12: `novada_discover` shows a flagged tool as "⚠️ flagged since <date>" ("not re-checked" once stale) instead of "✅ active", without the "verified-working" claim.
- I13: the code-10000 hint follows the `yandex_domain` sent, so only a `yandex.com` request is told to switch TLD; while a flag is active the generic "Retry ONCE" line is dropped.
- I14: page text in a docs-drift alert cannot form a link or code span outside the excerpt's code span.

---

## [0.9.58] — 2026-12-15

Google's own verification, "unusual traffic" and consent pages are no longer returned as page content. `novada_research` now counts a source as read in full only when it quotes the page itself.

### Fixed
- **`novada_extract`: Google's verification, "unusual traffic" and consent pages are reported as blocked.**
  - **The problem:** reading a Google redirect link (the `redirect_url` of a `novada_search` result) could land on Google's own bot-check page instead of the destination. That page came back as `content_ok:true`.
  - **The result now:** when Google serves one of these pages, the read fails with `content_ok:false | blocked:true`, `status:blocked` and `anti_bot: google`. This holds on every fetch tier, in every format, in batch, and in the hosted `/claude/mcp` reader. The result advises using the search result's snippet or another source.
  - **How the pages are recognised:**
    - The verification and `/sorry/` pages are recognised by their structure as well as their wording, so they are caught in any language.
    - The consent page is recognised by its German or English title.
    - A page is judged together with the address it was served from, so a page elsewhere that only quotes these words is unaffected.
  - **Browser tier:** with `render="render"`, these pages are no longer retried on the browser tier. `render="browser"` still uses it.
- **`novada_extract` batch: block pages say `status:blocked` in the entry header in auto mode too.** In 0.9.57 a batch entry in auto mode said `status:needs_render` in its header, and `status:blocked` appeared only in the error text.
- **`novada_research`: a source is "full" only when the page itself is quoted.**
  - **The problem:** a source was labelled "full content extracted" whenever its extraction did not fail. That happened even when its section showed only the search snippet, for example after a Google verification page or on a page with no relevant passage.
  - **One state per source:** the header count, the progress message, the Sources table and the section headers now all come from one state for each source.
  - **The rule:** a source is full only when extraction returned `content_ok:true` and a passage from the page is shown. Otherwise it is snippet-only. When the page was read but had nothing relevant, its note adds "(fetched page had no relevant passage)".
  - **Plain-text, Markdown and JSON sources** still count as full when they have content.

---

## [0.9.57] — 2026-12-15

Google redirect links from country domains are no longer returned as real URLs, pages with an empty table convert again, and block pages and archive copies are no longer reported as good content.

### Fixed
- **`novada_search`, `novada_research`, `novada_ai_monitor` and `novada_scrape_google`: Google redirect links from every Google country domain are recognised.** Links such as `https://www.google.com.hk/url?…` were only recognised on `google.com`, so a result could carry a Google redirect as its URL. Redirects on `google.<cc>`, `google.com.<cc>` and `google.co.<cc>` (with or without `www.`) on `/url` and `/goto` are now resolved to the destination or flagged `url_unavailable`. An unresolved result keeps `url` empty and, when the redirect can be followed, carries `redirect_url`, a `https://www.google.com/url?…` (or `/goto?…`) link that can be passed to `novada_extract`; reading it starts with a plain fetch and moves to the render tier only if that is blocked, as for any other page. `novada_research` reads such sources through the redirect and cites them as "via Google redirect". A `q=` parameter is read as the destination only when the link has no `url=` parameter. `novada_scrape_google` (`web_search`) flags results with an empty or redirect link instead of returning them as they came.
- **Pages with an empty `<table>` no longer fail to convert.** A table without cells (for example the empty product-details table on some Amazon product pages) made HTML-to-markdown conversion throw, so the whole page failed in `novada_extract`, `novada_crawl` and the hosted `/claude/mcp` reader. Empty tables are now skipped and the rest of the page converts as before.
- **`novada_extract` no longer stalls on HTML pages with many unmatched `[`.** Scoring the extracted text counted markdown links with a pattern whose time grew with the square of the input, so about 64 KB of `[` kept the server busy for about 15 s. Links are now counted in linear time with the same result (compared with the old pattern on every short bracket string and on generated inputs, zero differences).
- **Block pages and archive copies are no longer reported as good content.** A Cloudflare "you have been blocked" page could come back as `content_ok:true` with the block page as content, from any fetch tier. Such pages now fail with `content_ok:false | blocked:true` and `status:blocked` on every tier (static, render, browser), in every format and in batch. A copy served from the Wayback Machine is still returned, but as `status:archive_copy` with its capture date and archive URL, and not as `content_ok:true`.

### Changed
- **`novada_extract` cache:** only good live results are cached. The cache key covers every input and the caller's credentials (kept only as a hash), so different callers never share an entry. A cache hit says `source: cache` in JSON as well as in markdown.

---

## [0.9.56] — 2026-12-13

A separate four-tool reader endpoint at `mcp.novada.com/claude/mcp`, and several text-processing steps that slowed down sharply on unusual markup now run in linear time.

### Added
- **Hosted server: new endpoint `https://mcp.novada.com/claude/mcp` with four tools — `novada_extract`, `novada_crawl`, `novada_map` and `novada_account`.** Pages are fetched with one plain request from the server under a fixed user agent; redirects and DNS answers are checked on every hop, and private or metadata addresses are refused. When a page cannot be read this way — for example the site answers with a check page instead of the content, the page needs JavaScript, a TLS error, or a response larger than 10 MB — the tool returns that reason instead of content. `novada_account` shows the wallet balance only. Sign-in uses the same OAuth flow as `/mcp`. The default `/mcp` endpoint and its tools are unchanged.

### Fixed
- **Several text-processing steps no longer slow down sharply on unusual or very large markup.** HTML-to-markdown conversion, tag and block stripping, sitemap `<loc>` parsing and element lookup took time that grew with the square of the input on some pages, so a single page could keep the hosted server busy for tens of seconds. They now run in linear time (worst measured input for these steps: 45 s → 0.37 s). Output is unchanged: the new code was compared with the old on recorded real pages and generated inputs with zero differences. A timing table of adversarial inputs now runs in CI.
- **The retry after a TLS certificate error now honours the 10 MB response cap** instead of downloading the whole body.

### Changed
- `@mixmark-io/domino` and `cheerio-select` are now direct dependencies, pinned to the versions that were already installed.

---

## [0.9.55] — 2026-12-07

Rate-limited IPs no longer lock out valid keys, `novada_map` finds links on deep-path sites and with `search`, and `novada_search` accounts for every upstream result.

### Fixed
- **Hosted server (`mcp.novada.com`): no more false "not-yet-verified API key" lockouts.** After more than 60 rate-limited requests from one IP in a minute, valid keys behind that IP could get a misleading 429 "missing, invalid or not-yet-verified API key" (even for tools/list or a tool call with budget left) until the minute rolled over. The 429 telemetry cap no longer shares the pre-auth counter. Rejection telemetry for 401 and 429 is capped separately (up to 2×60 rows per IP per minute).
- **`novada_map` no longer returns almost nothing on sites with deep paths.** `max_depth` now limits link hops only (it was also applied as a path-depth filter, so a site whose links are 3–5 segments deep returned 1–2 URLs with a false "fewer crawlable links" notice). Links held back by the per-section cap are used to fill free slots instead of being dropped. A crawl that stops at `limit` reports `map_partial reason:limit_reached`; `limit:1` returns one URL; with `search`, map keeps crawling (up to 100 URLs / ~45 s) until `limit` matches are found instead of filtering only the first `limit` URLs.
- **`novada_search` accounts for every upstream result.** Results without a usable link are kept and flagged (`url_unavailable`), never skipped. When fewer results come back than upstream sent, or than `num` asked for, the header and JSON show `upstream_rows` and `dropped`, with reasons `duplicate`, `excluded_social` and `more_available`. `goto_links_unresolved` counts only returned results. "No results found" appears only when upstream sent nothing, and it names the date or domain filter to relax. The all-links-unavailable warning gives the real reason (unresolved Google redirect vs. no link from upstream). No hint suggests an engine that was already tried.

### Changed
- **`novada_map`: a sub-path start URL (e.g. `https://example.com/docs`) now crawls only inside that sub-path** when the site has no sitemap. Links outside it are neither listed nor followed, so they no longer use up `limit`.

---

## [0.9.54] — 2026-12-03

Fresh npm installs no longer hang for 30–60 s on account calls, and `novada_setup` never reports an unverified key as working.

### Fixed
- **Account calls hung for 30 s on fresh npm installs.** npm resolves `axios ^1.15.0` to the newest release; from axios 1.21 an empty multipart body combined with `maxBodyLength` was never fully sent, so every body-less developer-api call (wallet balance, plan balances) waited for the 30 s timeout. `novada_setup` made two such calls (about 60 s). The body is now sent as a finished buffer with an exact `Content-Length`, and the axios range/lockfile is raised to 1.22 so tests run what customers install.
- **`novada_setup` reported a fake key as working.** Any non-auth failure (timeout, network, 5xx, rate limit) used to fall back to "✅ You're ready — your API key works". It now reports the new `key_state: unverified` — "did not respond" only when the account API never answered, "returned an error" when it did — and skips the product-readiness calls. A definite auth failure still reports `present_but_invalid`, a successful read still `ready`.
- **Developer-api calls through an unresponsive HTTPS proxy hung indefinitely.** axios' own timeout does not fire while a proxy accepts the connection but never answers; requests now carry a hard `AbortSignal` deadline and report "timed out after N ms".

---

## [0.9.53] — 2026-11-30

Batch extracts fetch each page exactly once, incomplete pages are disclosed beyond empty tables, the hosted rate limit counts tool calls only, and scraper errors carry the upstream code.

### Fixed
- **`novada_extract` now discloses incomplete pages beyond empty tables** (issue #46): JS-filled values outside tables (calculator `<output>`, client-side bindings, `aria-busy` regions) set `hydration_suspect` and, with `render="auto"`, escalate as before; collapsed sections are reported as `collapsed_sections` (`included` / `not_loaded`), and content a render could not load returns `status:partial` instead of `success`. If the check itself fails, the result says `completeness_check:failed` instead of looking complete. The detectors run as one bounded pass over the page.
- **Scraper code 11007 ("Scene error") is reported as a structured, non-retryable scrape error** instead of an unknown failure.
- **Hosted server (`mcp.novada.com`): the per-IP limit now counts tool calls only** (issue #43): `initialize`, notifications and `tools/list` no longer use up the 60 tool calls/min budget (they have their own 240/min allowance); JSON-RPC batches are charged per message; rejected requests are refunded; GET returns 405 (the server never streams server-initiated messages). The limit and what counts are stated in the initialize instructions.
- **`novada_scrape_duckduckgo` (and `novada_scrape` on duckduckgo.com) results now carry a top-level `link`**: upstream puts the result URL only at `source.link`. `novada_search` already mapped it; both now share one mapping, and a record that already has `link` or `url` is unchanged.
- **Scraper errors returned with an HTTP error status now carry the upstream code and message**: e.g. bing's HTTP 502 `{"code":10000,"msg":"serp capture failed"}` used to surface as "Novada API is temporarily unavailable." A known code takes the same class and retry flag as on an HTTP-200 response (502 + an invalid-key code is permanent, not "retry"); an unknown code keeps the status's class and still shows the code. Upstream messages are capped at 300 characters.
- **Scraper error messages on HTTP 200 envelopes now also carry the upstream code and are capped at 300 characters**, the same as errors returned with an HTTP error status.

### Changed
- **`novada_extract` batch mode (2+ URLs) no longer auto-escalates** (issue #42). With `render="auto"` (the default), each URL in a batch is fetched once at its starting tier (a plain fetch, or the tier the site is registered/remembered to need (render when that is browser and no browser is configured)) and never switches tiers or tries the Wayback Machine (archive.org) fallback on its own — one JS-heavy page used to spend its whole 50s per-URL ceiling escalating and come back as `Request exceeded the 50s total ceiling and was aborted` while the rest of the batch succeeded. A page that needed another tier (JS shell, bot challenge, little/no content, an empty JS-filled table, a blocked static fetch, requested fields all unresolved, a failed render/browser fetch, a bot challenge on the JS render, or a near-empty page that a single-URL call would send to archive.org) is now marked `escalation_skipped:true` on its batch entry, with an `agent_instruction` naming the follow-up call for that reason (`novada_extract` on that single URL, `render="render"` when requested fields were missing, `render="browser"` after a JS-render bot challenge, or the single URL alone to allow the archive.org fallback); every follow-up call re-attaches the caller's parameters that change the result (`fields`, a non-default `format`, `query`, `country`, `max_chars`, `clean`, `wait_for`, `wait_ms`, `project`). The batch-level render retry for unresolved fields is removed for the same reason. An explicit `render="render"`/`"js"`/`"browser"` still renders every URL as requested, and single-URL calls are unchanged. A ceiling abort inside such a batch now says the ceiling is per-URL and no longer suggests `render="static"` (the time went to the one starting-tier fetch).
- **`novadaScraperSubmit()` (library export) now throws a `NovadaError` instead of the raw `AxiosError`** when an HTTP 4xx/5xx response (other than 401/403/429) carries a scraper envelope code. Callers that checked `instanceof AxiosError` or `.response.status` for these responses should read `code`, `retryable` and `businessCode` on the `NovadaError`. Non-envelope bodies and 401/403/429 are still re-thrown as the raw `AxiosError`.

---

## [0.9.52] — 2026-11-19

Follow-ups from the 0.9.51 verification: a ceiling abort now names the tiers it reached and returns within 50s, non-UTF-8 pages decode correctly, and `novada_research` no longer treats a sentence-initial pronoun as a comparison entity.

### Fixed
- **A `novada_extract` ceiling abort now names every tier it reached before the abort fired**, same as the "all tiers failed" message — `novada_extract` on zeit.de/apnews.com previously hit the 50s total ceiling with a generic "Request exceeded the 50s total ceiling" message that couldn't confirm which tiers (if any) were attempted. The ladder's per-tier attempt log is now a single shared record read by both the normal failure path and the ceiling-abort path, instead of a second mechanism; when the ceiling fires mid-way through the very first tier (nothing has finished yet), the message says so explicitly rather than silently omitting the tier line. The internal abort timer also now fires ~1s before the stated 50s ceiling, leaving headroom for response formatting/transport so the caller-visible latency stays at or under the advertised cap (previously measured 0.8–0.9s over).
- **Non-UTF-8 pages no longer come back as mojibake**: since 0.9.51's byte-exact fetch (#4), every response was still unconditionally decoded as UTF-8 regardless of its real charset. HTML is now decoded using the `Content-Type` header's `charset=` parameter, else a sniffed `<meta charset>`/`<meta http-equiv="Content-Type" ... charset=...>` tag, else UTF-8 — the same precedence browsers use. Shift_JIS, GBK/GB2312/GB18030, EUC-KR, and windows-1252 pages are all affected; UTF-8 pages (the overwhelming majority) are unchanged. An unrecognized/garbled charset label never fails the fetch — it falls back to the previous UTF-8 decode.
- **`novada_research` no longer misreads a sentence-initial pronoun as a comparison entity** — a question starting "We compared O2 vs Telekom..." (or German "Wir...") extracted "We"/"Wir" as a spurious 3rd comparand, because capitalization at the start of a sentence satisfied the same check a real brand name does. Fixed via a per-language pronoun/determiner table plus one position-sensitive rule: a pronoun is dropped only when it stands alone or is followed by a lowercase word (the real-pronoun shape); it's kept when it's ALL CAPS (an acronym/brand, e.g. "WIR" the bank, "IT" the department) or followed by another comparand-shaped token (the first word of a real brand, e.g. "Us Weekly", "She Media") — a first pass at this (blanket exclusion) dropped exactly those real brand names, caught in review before release. A dropped pronoun is also excluded from the residual topic text appended to each per-comparand search query, which otherwise still leaked it in (e.g. "Novada We web scraping"), caught in a second review pass. Prior comparand fixtures (O2/Telekom/Deutsche Telekom, AWS vs Azure vs GCP vs Oracle Cloud) are unaffected.
- **Removed a redundant double-bound on `novada_research`'s first generated query**: query #1 was bounded to the engine's query-length limit once when seeded and again by the pass that already bounds every generated query — `boundQuery()` is idempotent, so the seed-time call did nothing the final pass doesn't already do. No behavior change.

---

## [0.9.51] — 2026-11-19

`novada_extract` escalation now reaches the browser tier for every blocked site, PDFs parse again, and failures say which tiers were tried. On a 24-site production comparison: 22/24 vs 18/24 for 0.9.50, no regressions.

### Fixed
- **`novada_extract` `render="auto"` ladder now reaches browser, not just render** (#41 follow-up): a blocked static/proxy fetch escalated to render only — if render ALSO hit a block-class failure, the request gave up instead of trying a configured browser tier next. The three tiers (static/proxy, render, browser) are now one ordered loop that stops at the first real content or when every available tier has been tried; a 400/401/404/410 still never enters the ladder, and an explicit `render="static"`/`render="render"` is unaffected.
- **The escalation discriminator now sees a status hidden behind a wrapped error's `.cause`**, not only inside an `AggregateError`'s `.errors` list — a DOMAIN_REGISTRY/route-memory-pinned host (e.g. apnews.com) calls the proxy fetch directly with no outer race, and its own internal "direct vs proxy" race wraps a failed leg as `new Error(..., { cause })`; the real 403/429/503 only lived on `.cause` and was invisible to the escalation gate, so these hosts never escalated even though the ladder appeared to run.
- **The ladder is now budget-aware**: when a configured browser tier is next in line, render's own per-request timeout is capped (ceiling minus a reserved ~15s browser slice, floored at ~10s) instead of being left at its full ~48s default — so a slow/blocked render can no longer consume the whole shared 50s ceiling and leave browser zero chance to run. No new global timeout; the existing per-URL ceiling is unchanged, and render keeps its full timeout when there is no next tier to protect time for.
- **A failed ladder now names every tier it tried, with how long each one took** (`All N tiers failed: static: ... (123ms); render: ... (2474ms)`), redacted, instead of only the first (pre-escalation) error — so a caller can tell render/browser were genuinely attempted and blocked, not silently skipped.
- **A Wayback/archive.org rescue now has to pass the same content-quality gate as any other tier**: web.archive.org's own "not archived" banner page was being adopted as `source: wayback` success purely because it was longer than the near-empty live page. A real archive.org "not found" response (live-verified) runs well past a generic short-stub word-count floor once its donate/nav/footer chrome is counted, so this is a dedicated check for Wayback's own canonical wording, not a word-capped one — a banner-only archive page is now rejected (extraction stays a failure); a real, substantive archived article is unaffected.
- **PDF extraction no longer corrupts the file it just fetched**: the static/proxy fetch path decoded every response as text by default, which silently drops bytes that are not valid UTF-8 — real-world PDFs (irs.gov/pub/irs-pdf/f1040.pdf, a SEC 10-K PDF) lost enough bytes to break the xref/trailer table, surfacing as pdf-parse's "Invalid Root reference" even though the fetch itself had "succeeded". The fetch now always requests the raw bytes and only decodes to text for non-PDF content, so the PDF parser gets the exact file that was served.
- **A DOMAIN_REGISTRY pin no longer caps which tiers are reachable** — it only chooses where the ladder starts. The three separate per-pin code paths (static/auto, render, browser) are now one ladder over the fixed order static→render→browser, parameterized by a start tier: a "static"-pinned host (e.g. apnews.com) blocked at both static and render now reaches the browser tier exactly like an unpinned host does; a "render"-pinned host (medium.com, nike.com, indeed.com, google.com, ziprecruiter.com, and others) blocked at render now reaches browser too, instead of stopping after render with zero fallback — the same bug, previously fixed only for the "static" pin; a "browser"-pinned host whose browser tier is unavailable or fails still falls back to render, unchanged. An explicit caller `render=` value still fixes both ends exactly as before (no ladder for an explicit "static"/"render" request; an explicit "browser" request still falls back to render on failure).
- **The browser tier resolves its own credentials using the real caller's key**, not the server's (which is deliberately stripped from env on hosted) — this lazy, on-demand resolution was a guaranteed no-op there before, which is the root cause of the pin-as-ceiling bug above.
- **Browser credential auto-provisioning is de-duplicated and the failure path is cached**: concurrent calls for the same API key now share one in-flight provisioning request instead of each starting its own, and a failure is cached briefly (not just a success) — so a call that loses the provisioning race no longer leaves its result to be silently discarded, and a near-simultaneous call doesn't re-pay (and re-lose) the same slow or failing round-trip. The race's own timeout is also more realistic (4s → 8s), closer to this endpoint's observed real-world latency.

---

## [0.9.50] — 2026-11-19

Reliability release from a 64-site layer study and the team's usage reports (issues #1, #39, #41, #43–#47). On the hosted endpoint the default `novada_extract` success rate went from 66% to 78–80% on the same panel, anti-bot sites from 1/8 to 5–6/8, with zero instant (no-attempt) failures and zero failures reported as success. The code is smaller than before: duplicated runtime checks and fallback policies were merged, not extended.

### Fixed
- **Hosted endpoint no longer pretends to be Vercel.** The server now declares its runtime once (`local` / `hosted` / `serverless`) and every capability check reads that one value. On the EC2-hosted endpoint this re-enables the browser tier, which was off because the code treated the server as a serverless function. No new environment variable.
- **`novada_extract` `render="auto"` escalates on blocked fetches** (#41): HTTP 403/429/503/520–530 and 418/419/420/444 (e.g. Hacker News' 419), connection resets and timeouts now move on to render, then browser. 404, 410, 400 and 401 still fail as before; an explicit `render="static"` never escalates.
- **Browser-pinned sites fall back to render** when the browser tier is unavailable, instead of failing instantly; the failure message lists the tiers tried (#45).
- **Failures are reported as failures.** Every tool marks its own failure results at the source, and both transports turn that into `isError: true`; results whose text merely mentions "error" stay successful. Batch extract no longer counts failed items as successful, and telemetry records ceiling timeouts as timeouts.
- **Wrong page no longer reported as success:** a deep URL that the server redirects to the site's homepage or to an archive snapshot fails immediately (no billed escalation) with a pointer to the archived copy; a body that is only a CDN error stub or a cookie wall fails honestly. Same-site redirects (http→https, www, trailing slash, locale) are unaffected.
- **JS-gated tables** that come back empty from a static fetch escalate to render (#46).
- **DNS `ENOTFOUND`** tries a second resolver and reports whether the domain does not exist (permanent) or the resolver failed (#47).
- **`novada_search` falls back to other engines on an upstream failure** (#39) using the same single policy as `novada_research`, and says which engine answered. A successful search with zero results is returned as-is (one billed call, no automatic extra searches).
- **`novada_research` bounds every generated sub-query** (#1): long questions are condensed to keywords, so sub-queries no longer exceed the engine's length limit.
- **Rate limits:** gateway 429 results include `retry_after_seconds` in the body, not only the HTTP header (#43).
- **Platform scrapers:** records that echo the request identifier with every content field empty count as "no results", not success. `novada_scrape_x` operations show their latest live-check result instead of a stale "ok".
- **Hosted tool list** comes from one hidden-tool list instead of two hand-synced copies (#44).

## [0.9.49] — 2026-11-16

`novada_research` returns relevant, non-duplicate sources for comparison and non-English questions.

### Fixed
- **`novada_research` sub-query generation and source dedup** (owner report 2026-11-14: a German business-broadband question returned irrelevant, near-duplicate results). Comparison questions — English `vs`/`versus`/`compare X, Y and Z` and German `Vergleich`/comma lists, including Oxford-comma lists — now get one targeted query per named comparand (`"O2 Geschäftskunden Internet"`, `"Telekom Geschäftskunden Internet"`, `"Deutsche Telekom Geschäftskunden Internet"`, …) plus one side-by-side query, instead of the full question padded with a generic (and, for non-English questions, English) filler suffix; a two-word brand like "Deutsche Telekom" is kept whole instead of being truncated mid-name. The generic (non-comparison) suffix table is now per-language (English/German), computed years (`new Date()`) replace the hard-coded "2024 2025 trends"/"best practices 2025", and every generated query is deduped so no future suffix addition can reintroduce a near-duplicate search. Source dedup (`normalizeUrl`, used by `novada_research`/`novada_crawl`/`novada_map`/`novada_site_copy`) now strips known non-content query params (`locale`, `hl`, `utm_*`, `fbclid`, `gclid`, …) before comparing URLs, so the same article served under different locale/tracking params (e.g. three `facebook.com/fb-answers/...` locale variants) collapses to one source instead of three; a meaningful param on an unrelated page (`?id=`, `?q=`) is left untouched.

---

## [0.9.48] — 2026-11-12

Accept numeric and boolean values sent as strings, for form-based tool playgrounds such as Arcade.

### Fixed
- Accept numeric and boolean values sent as strings (form-based playgrounds such as Arcade). `num: "3"` or `verify: "true"` no longer fail with "expected number/boolean, received string" — every number/integer/boolean parameter on every tool (including nested fields, e.g. `novada_search`'s `extract_options.top_n` and `novada_browser`'s `actions[].ms`) is now coerced from a stringified value, driven by the tool's own advertised schema, on stdio and on the hosted endpoint (default and OpenAI surfaces). Advertised `inputSchema`s are unchanged; a decimal string on an integer field, an out-of-range value, or a non-`"true"`/`"false"` string on a boolean field is still rejected with the same error a real mistyped value gets. An empty string on an optional field is now treated as omitted.

---

## [0.9.47] — 2026-11-12

OpenAI plugin review, round 2. The hosted endpoint no longer describes local-only behavior (saving output files, environment variables), descriptions drop wording about getting past site protections and named third-party sites, and the OpenAI surface narrows to 15 tools.

### Changed
- **Hosted descriptions and schemas leave out what only applies to the local server** (`_core/description_surface.ts`). Description text can now be marked `{{local}}…{{/local}}` or `{{hosted}}…{{/hosted}}` and is kept only on the matching runtime. The hosted endpoint never writes output files, so `novada_extract`'s "Auto-saved … ~/Downloads" line, the "Project grouping" lines (search, extract, research, scrape), `novada_proxy`'s environment-variable setup sentence, and the `NOVADA_DEVELOPER_API_KEY` auth lines on the account tools are now local-only. The OpenAI scan had read the auto-save line as a user-visible side effect on a `readOnlyHint` tool. Hosted `tools/list` also stops advertising parameters that do nothing there: `project` (every tool) and `novada_proxy`'s `verify`. The schemas still accept them, so existing callers are not rejected. npm output is unchanged apart from the wording below.
- **Neutral wording, all clients.** `novada_extract` no longer names anti-bot vendors ("Auto-handles Cloudflare/DataDome/Kasada", "works on anti-bot pages") — it now says it starts with a plain fetch and switches to JS rendering or a full browser when the page needs it; its `render` parameter drops the `NOVADA_BROWSER_WS` requirement (the Browser API is auto-provisioned from the API key). `novada_search`'s `engine` parameter no longer calls one engine "recommended" and another slower; `source_type` and `exclude_social` describe site categories instead of listing named sites; the `exclude_domains` example uses `example.com`; the description's opening line no longer redirects to `novada_research` (the "Not for" line still routes). `novada_ai_monitor`'s brand example no longer names another company.

### Changed (hosted server — mcp.novada.com, not part of the npm package)
- **OpenAI surface: 17 → 15 tools.** `novada_proxy` (returns proxy connection settings, of no use inside ChatGPT) and `novada_scrape_perplexity` (scrapes another AI product's answers) are no longer listed or callable for ChatGPT/OpenAI clients; `initialize` instructions updated. Every other client keeps the unchanged 29-tool surface.

---

## [0.9.46] — 2026-11-06

OpenAI plugin review release. Search, research, and Google scraping return real destination URLs instead of Google's relative click-tracking links; tool descriptions drop comparative wording; and the hosted endpoint serves ChatGPT/OpenAI clients a reviewed 17-tool surface on the same URL.

### Changed
- **Tool descriptions no longer compare options with evaluative wording** (OpenAI plugin review flagged `novada_search`'s description as comparing/preferring; applied to every client, not only OpenAI). Removed superlatives, magnitude claims, and "cheaper/faster than X" phrasing — e.g. `novada_search`'s "(faster, more thorough)" and "fastest/most reliable … slower fallbacks", `novada_extract`'s "15-100x faster on static sites", `novada_crawl`'s "novada_map — much faster", `novada_research`'s "novada_search — faster/cheaper", the SERP scrapers' "cheaper than a raw-SERP scrape" / "raw SERP dump", `novada_proxy`'s "strongest"/"fastest/cheapest", and "slower" in three `render`/`max_depth` parameter descriptions. Routing guidance stays ("use novada_research for…"), and neutral facts about our own options stay ("adds rendering time"). `novada_scrape_perplexity` no longer mentions the broken chatgpt.com scraper. Tier A tool-selection eval unchanged (60% exact / 64% acceptable, identical per-task picks).
- **Cross-references to sibling tools are marked up for per-surface rendering** (`{{sibling:…}}`, `_core/description_surface.ts`): mentions of `novada_scrape`, `novada_map`, and `novada_monitor` in other tools' descriptions are dropped on a surface that does not list those tools. No visible change on npm or the default hosted surface.

### Added (hosted server — mcp.novada.com, not part of the npm package)
- **Per-client tool surface for OpenAI** (`hosted-server/vercel/api/_surface.ts`). The same `https://mcp.novada.com/mcp` URL now serves OAuth clients whose registered redirect URIs are on `chatgpt.com` or `openai.com` (exact host or subdomain, https only) a 17-tool surface: search, extract, crawl, research, the Google/Bing/DuckDuckGo/Yandex/Amazon/Walmart/Perplexity/YouTube/GitHub scrapers, proxy, ai_monitor, account, proxy_account_list. On that surface the platform scrapers are annotated `readOnlyHint: false` (each call queues an upstream scrape job), descriptions drop mentions of tools it does not list, hidden backward-compat aliases are not callable, the one-time onboarding notice (it advertises free credits) is not appended, error guidance does not point at the local npm server, and `initialize` returns routing `instructions`. The surface is resolved per request from the access token's `client_id` (cached per process; client records are immutable), so already-connected clients switch without reconnecting. API-key callers and every other OAuth client keep the unchanged 29-tool surface. `config/surfaces.json` gains an `openai` entry; `scripts/check-hosted-drift.mjs` gate (d) requires it to equal the code list and stay a subset of `hosted`.

### Changed (hosted server)
- `POST /register` accepts `token_endpoint_auth_method` `client_secret_post` / `client_secret_basic` and registers the client as public (`"none"` in the response, no secret issued) instead of returning 400; `/token` takes `client_id` from an HTTP Basic header when the body omits it.
- `/mcp` CORS preflight allows the `mcp-protocol-version` header.
- 401 responses no longer mention "$10 free credits" (they still point to https://novada.com for a key): these are pre-auth responses, so the caller's client is unknown and the wording cannot be scoped to non-OpenAI clients.
- The hosted wall-clock timeout's resume hint names the tool to re-call (the platform scraper itself), instead of always `novada_scrape`.

### Fixed
- **`novada_search`, `novada_research`, and `novada_scrape_google` no longer return Google click-tracking "goto" redirects as a relative path** (e.g. `link: "/goto?url=CAES..."`). Reproduced live against production `scraper.novada.com` (2026-11-04): a 5-result `novada_search` call returned 9 `/goto?url=` occurrences, and `novada_research`'s extraction step — which calls `novadaExtract({url: source.url})` on the raw link — failed for every such source (`sources_extracted: 0 full + N snippet-only`), since a relative path is not a fetchable URL. A new shared resolver (`src/utils/google_redirect.ts`) resolves every Google-wrapped link to its real destination. When the upstream result carries a `redirect_link` (`https://www.google.com/url?sa=t&...&url=<token>&ved=...`), its full query is replayed verbatim against Google's `/url` endpoint and the destination is read from the page's `var redirectUrl` / `<meta refresh>` — one request per result. Live-measured 2026-11-05: for fresh tokens, Google's `/goto?url=<token>` answered with its "verifying your request" interstitial instead of a 302 for 4/4 tokens, while the `/url` replay resolved 4/4 from both a residential IP and the production EC2 host; end-to-end, 3 spaced searches resolved 12 of 13 wrapped results (the same queries before this change: 6 of 14). The `/goto?url=<token>` 302 remains the second path, and when it returns the interstitial the resolver follows its embedded continuation token exactly once (the token is JS-escaped as `url\x3d...` in the page). A bare `/url?url=<token>` request (without the rest of the query) is never sent — it only ever returns a generic notice page. A result that still cannot be resolved is KEPT with its title and snippet but no link (`url_unavailable: true`) — never a relative path; when every result in a batch is unresolvable the response says so explicitly (`url_resolution_warning`). Decoding the opaque token locally (no network call) was investigated and rejected — it base64url-decodes to an encrypted protobuf blob with no recoverable URL. Wired into `novada_search`/`novada_research` (`search.ts`'s `parseAndResolveScraperSearchResults`, the one choke point both share) and into `novada_scrape_google`/`novada_scrape(platform="google.com")` (the generic `scrape.ts` engine, a separate raw-record code path). Unresolved links are counted (`goto_links_unresolved` in json, an Agent Hints line in markdown/csv/html/toon). Every outbound request targets hardcoded `https://www.google.com/{goto,url}` URLs; a token is only taken from a Google redirect host, so an upstream link on any other host is never fetched. Zero network-call / zero-diff for every record whose link is already a plain absolute URL — i.e. every other platform's scrape output, and most Google results too.
- **`novada_scrape_google` (and `novada_scrape(platform="google.com")`) no longer leak raw base64 favicon/image data** in `json` and `markdown` output. A Google organic result's `favicon` field (and the nested `about_this_result.source.icon`) is a `data:image/png;base64,...` blob, live-measured at ~19KB EACH — `csv`/`excel`/`html` already dropped these columns via `curateTabularRecords`; `json` and `markdown` rendered them raw. A new recursive `stripBase64Blobs()` (reusing the same `isBase64Blob` detector) replaces any base64-blob value with a short `[base64 image data stripped]` marker in those two formats only; `csv`/`excel`/`html`'s existing column-drop behavior is unchanged.
- **`novada_search`'s `time_range`/`start_date`/`end_date` params now actually filter Google and DuckDuckGo results.** Live-verified (2026-11-04) that the previous implementation sent a literal `time_range=week` form field to the upstream `google_search` scraper, which silently ignored it — a `time_range="week"` query returned results dated from 2025 and 2026 months out, not the last 7 days. The google.com engine now maps to Google's own `tbs=qdr:{d|w|m|y}` (relative) or `tbs=cdr:1,cd_min:M/D/YYYY,cd_max:M/D/YYYY` (custom range, when `start_date`/`end_date` is given — wins over `time_range`); both shapes were live-verified against known date windows. The duckduckgo.com engine now maps to `df={d|w|m|y}` (the catalog's own declared enum for this op). The yandex.com engine's equivalent (`within`, enum `["0","77","1","2"]`) is NOT self-evidently a day/week/month/year encoding and was left unmapped (same pre-existing, documented no-op) rather than guess at an unverified code — see `reports/search-goto-links-2026-11-04.md` for the open follow-up.

---

## [0.9.45] — 2026-11-01

Credential-safety and pricing-truth release. Proxy dial credentials are masked everywhere by default and can be revealed only on the local server with an explicit user confirmation; the hosted endpoint drops the obsolete monthly free-call cap and serves the read-only static-IP functions.

### Added
- **`novada_static_ip_mgmt` gains a `reveal_credentials` action, local MCP server only** (owner decision 2026-11-01, option A; final scope per a same-day follow-up decision below): static-ISP dial credentials stay masked everywhere by default, but a user who explicitly asks (e.g. to configure their own static IPs in AdsPower or another proxy-aware tool) can get the REAL `account`/`password` pair through this read-only action — gated behind the same two-step `approval_token` flow as `open`/`renew` (`evaluateApprovalGate`, `../utils/approval.ts`), or a single MCP-elicitation-confirmed call on clients that support it (see the Security entry below). Filters are identical to `list` (`status`/`region`/`key_word`/`page`/`limit`/`is_auto_renew`); `limit` is additionally capped at 50 (the response says so when it clamps a higher requested value). The preview call (no `approval_token`) shows masked `ip`/`port`/`region`/`expire_time` rows only — no credentials — plus a count and a warning that the real credentials may be retained in the AI client's own chat history. The execute call (with the matching `approval_token`) returns `{ip, port, region, expire_time, username, password}` per row plus two ready-to-paste formats, `dial_string` (`ip:port:username:password`) and `proxy_url` (`http://username:password@ip:port`), built only from fields the API actually returned. **Not available on the hosted endpoint** — see below.

### Changed
- **`novada_static_ip_mgmt`'s plain read-only actions are now served on the hosted endpoint** (`mcp.novada.com`): `list`/`export` are dispatchable there like any other tool (hosted tool count 28 → 29). Its two billable WRITE actions, `open` and `renew`, are still refused on hosted — and so, per a 2026-11-01 FOLLOW-UP, FINAL owner decision, is `reveal_credentials`: real dial credentials need a human-in-the-loop confirmation (MCP elicitation) that the stateless hosted endpoint cannot perform (see the Security entry below), and falling back to an agent-carried `approval_token` alone there would be the exact hole elicitation exists to close locally, so it is refused outright rather than served with a weaker guarantee. All three actions are refused at the ACTION level, inside the tool itself (`assertActionAvailableOnRuntime()`, thrown as a `NovadaError` before either the approval gate, elicitation, or any upstream call runs), not via whole-tool hiding. `novada_static_ip_mgmt` was removed from `HOSTED_HIDDEN` (`hosted-server/vercel/api/mcp.ts`) and its mirror (`novada_discover`'s `HOSTED_HIDDEN_TOOLS`, `npm-package/src/tools/discover.ts`).

### Changed (hosted server — mcp.novada.com, not part of the npm package)
- **The monthly free-call gateway cap is removed entirely (owner decision, 2026-10-29).** `mcp.novada.com`'s "1,000 free calls per token per month" limit was a one-time new-user promotion that has ended, not a recurring allowance — every call is now billed to the caller's own Novada account, same as calling the REST API directly; new accounts still get $10 free credits. Removed: the per-token monthly KV quota counter (`decrementQuota`/`refundQuota`/`monthKey`), the paid-tier plan resolution and over-cap exemption (`enforceGatewayCap`, `resolvePlan`, `shouldAllowOverCap`, `classifyPlanFromUsageRecord`, `fetchAggregateBalance`/`parseBalanceValue`, the approval-gate preview-charge exemption), and the `FREE_PLAN_MONTHLY_QUOTA` env var (no longer read). `CAP_EXEMPT_TOOLS`/`ACCOUNT_TOOL_NAMES` survive unchanged and now drive only the gateway status footer. Auth, rate limiting (60 req/min/IP), OAuth, and token caching are unchanged.
- **Gateway status footer collapses from three variants to two.** The old `"⚠ gateway: N/M free calls remaining this month · cost: unknown…"` and `"gateway: uncapped (paid account) · cost: unknown…"` lines are gone. Billable tools now carry `"gateway: usage is billed to your Novada account — balance and charges at dashboard.novada.com"`; `CAP_EXEMPT_TOOLS` (`novada_setup`, `novada_discover`, `novada_account` + aliases) carry `"gateway: no charge for this call"`. The over-cap rejection message (`"## Free Gateway Cap Reached"`) and its `_meta.quota_remaining` success-path field are both gone.
- **Telemetry rows keep their schema (no DB migration)** — `charged`/`over_cap_allowed`/`quota_remaining`/`plan` are now always `null` ("no cap applies") instead of a free/pro classification; `validateToken` no longer returns a meaningless `quota_remaining`. The HQ push payload shape is unchanged (`buildHqPayload` already defaulted these to `0`/`""` for a `null` row).
- Updated the gateway's nightly contract canary (`contract-test.py`): `COST_VISIBILITY` now checks the two-variant footer contract; `BILLING_TRUTH` (which guarded a funded key against the now-removed cap) is deleted.
- Docs/landing pages that claimed a free monthly call count (`hosted-server/docs/*`, `hosted-server/landing/*`, `hosted-server/vercel/README.md`, `hosted-server/smithery.yaml`) now describe usage-based billing with a $10 new-account credit instead.

### Security
- **Static ISP IP dial credentials (account/password) are now masked** in `novada_static_ip_mgmt` (`list`/`export`/`open`/`renew`) and in `novada_plan_balance_all`/`novada_account(section="plans"/"summary")`'s per-IP `raw` field — both hit the same `/v1/static_house/list` endpoint, which returns a per-IP dial username/password pair in cleartext. A new shared helper, `maskCredentials()` (`_core/developer_api.ts`), recursively masks a table-driven set of credential-bearing field names (password/passwd/pwd/pass/secret/token/api_key/apikey → `***`; account/username/user_name → `<PROXY_USER>`, matching `novada_proxy`'s existing convention) without touching IPs, ports, regions, statuses, or expiry dates. `sanitizeServerMsg` (`_core/errors.ts`) gained a matching rule so a credential echoed back in an UPSTREAM ERROR message is masked too, not just the success path. `novada_capture_apikey`'s own existing `****<last4>` masking is unchanged (out of scope — already correct for both its `get` and `reset` actions).
- **`access_token` added to the masked fields, plus a drift guard**: a test reads the local developer-API/scraper-API reference mirror and fails if any credential-looking field name there is neither masked nor explicitly listed as safe (with a reason), so a future field such as `dial_password` cannot slip past the exact-match table unnoticed.
- **`evaluateApprovalGate()`'s signed payload now binds the caller's own tool name** (`../utils/approval.ts`, 2026-11-01 follow-up to an independent security review of `reveal_credentials`): a new required `toolName` argument (e.g. `"novada_static_ip_mgmt"`) is folded into the HMAC-signed canonical payload as `{ ...params, __tool: toolName }` for all four gated tools (`proxy_account_create`, `ip_whitelist` add/del/remark, `capture_apikey` reset, `static_ip_mgmt` open/renew/reveal_credentials). Previously cross-tool replay was prevented only because each tool's gated params happened to differ in shape — a token minted for one tool could, in principle, verify unmodified against a different tool whose params object reduced to the same bytes (most exposed: `proxy_account_create`, which has no `action` discriminator field at all). A table-driven test now cross-checks every real gated call site pairwise.
- **`novada_static_ip_mgmt`'s `reveal_credentials` action now uses real MCP elicitation as the human confirmation on the local stdio server**, when the connected MCP client advertises elicitation support (`clientCapabilities.elicitation.form`, negotiated at `initialize`). Previously the only confirmation mechanism was a two-step `approval_token` round-trip that passes THROUGH the agent — a prompt-injected or careless agent could simply make both calls itself with no human ever seeing the request. With elicitation: a single tool call fetches the filtered IP count, sends the client a human-facing confirmation (count + a warning that credentials will appear in the conversation and may persist in the client's own chat history) via `server.elicitInput`, and only an explicit `accept` reveals the real `username`/`password`; `decline`/`cancel`/an elicitation-transport failure all return a non-throwing `status:"declined"` response with no credentials anywhere in it. `approval_token` is not read at all on this path — a pre-minted or replayed token has zero effect and cannot bypass the human-in-the-loop step. Local clients without elicitation support keep the unchanged `approval_token` fallback. **The hosted endpoint, always** — `mcp.novada.com` builds a fresh `Server`+`StreamableHTTPServerTransport` per stateless HTTP request and closes it again before any client reply could arrive, so a server-initiated request needing a later reply cannot complete there — cannot perform elicitation at all; per a same-day FOLLOW-UP, FINAL owner decision, falling back to the agent-carried `approval_token` alone on hosted was judged NOT an acceptable substitute (it would reopen the exact hole elicitation exists to close), so `reveal_credentials` is refused outright on hosted instead (see the Changed entry above) rather than left on that fallback. The capability check and `elicitInput` call live only in the stdio entry point (`index.ts`) and are injected into the tool as a plain callback (`ElicitConfirmFn`) — `static_ip_mgmt.ts` has no MCP-SDK/transport dependency and no forked logic between stdio and hosted.

### Fixed
- **`novada_static_ip_mgmt`'s `list`/`export` default to `status="1"` (in-use)** when the caller omits `status`, instead of returning every IP the account has ever owned (including long-expired/released ones). A new `summary` field reports how many expired/released IPs exist and how to see them (`status:"2"`/`status:"3"`); an explicit `status` (including `""` for all) is still honored exactly.
- **`novada_plan_balance_all`'s static-ISP `active_ip_count`** (surfaced via `novada_account(section="plans"/"summary")`, the HOSTED-reachable path) used to count IPs of EVERY lifecycle status as "active" (no `status` filter was sent). It now scopes to `status="1"` and adds `expired_ip_count`/`released_ip_count` as additive, backward-compatible fields (best-effort — a failed count probe omits the field rather than failing the whole response).
- **`novada_account(section="traffic")`'s card rendering** no longer shows static ISP as a misleading `0.0 MB`; it now renders the `applicable:false` "billed per-IP, not by traffic" note the JSON output always carried.
- **3 `novada_account` backward-compat aliases** (`novada_wallet_balance`, `novada_capture_logs`, `novada_account_summary`) silently dropped ALL caller args, including `format` — a caller asking for `format:"json"` always got a card back. They now forward `...args` like their 3 siblings (`wallet_usage_record`/`traffic_daily`/`plan_balance_all`) already did.

---

## [0.9.44] — 2026-10-26

Error-honesty and listing release. Scraper HTTP failures now come back as structured errors on both the npm package and `mcp.novada.com`, and the package/registry listing carries the new one-line description.

### Changed (npm package)
- **New package description and MCP Registry listing.** `package.json` and `server.json` now read "One MCP server for all web data. Scrape, search, crawl, and AI research in one install."; `server.json` adds `title` ("Novada MCP") and `websiteUrl`. The registry description is generated by `scripts/gen-server-json.mjs`, so the change lives there.

### Fixed
- **`novada_scrape` HTTP errors (429/5xx) from the submit and result-retrieval steps are now structured, honest errors** instead of a plain, unclassified string. `scrape.ts`'s submit/poll catch blocks now classify an AxiosError with a real HTTP response through the shared `classifyError()`/`classifyScraperHttpError()` taxonomy (429 → `RATE_LIMITED` with retry guidance; 402/11006 → `PRODUCT_UNAVAILABLE`; 5xx → `API_DOWN`; 401 → `INVALID_API_KEY`; 403 → transient `API_DOWN` at both steps — previously only at submit, so a result-step 403 was reported as a permanent unknown error) at the throw site, with resume-by-`task_id` guidance when a task already exists. Root cause: the hosted gateway (`hosted-server/vercel/api/mcp.ts`) never called `classifyError()` on a thrown plain `Error` — only the npm-package's local stdio dispatch did — so a 429 from the result-retrieval step reached hosted callers as a bare `"Tool error: Failed to retrieve scraper results: Request failed with status code 429"` with no code, failure class, or `agent_instruction`. `mcp.ts`'s generic error fallback now routes through the SAME `classifyError()` the stdio dispatch already uses, fixing this class of gap for every tool, not just `novada_scrape`.
- **Nightly canary's `NO_LYING_ZERO` (invariant 3) upstream-signal recognizer now includes 429/rate-limit** (`hosted-server/scripts/contract/contract-test.py`) — it already promised "Upstream flakiness (timeout, backend error, rate-limit) → SKIP" in its own docstring but never implemented the rate-limit case. Covered by two new `--self-test` scenarios ((h)/(i), a mirror pair).

### Fixed (hosted deploy tooling — not part of the npm package)
- **`deploy-hosted.sh` records the real rollback target.** It used to print the deployment it had just shipped as the "rollback target"; it now reads the deployment serving `mcp.novada.com` before deploying. Its live-version probe now sends the `Accept` header Streamable HTTP requires (it previously always printed `UNKNOWN`).

---

## [0.9.43] — 2026-10-26

Documentation-truth and hygiene release after an end-to-end product evaluation. Tool behaviour is unchanged except where a tool's own text or output framing was wrong.

### Changed (npm package)
- **`novada_proxy` says what it returns.** Its description, the `novada_discover` catalog line, the CLI help and the `novada-agent` skill now state that the tool returns a proxy config **template** — username shown as `<PROXY_USER>`, password as `***` — and never prints credentials. (The output was already masked; the text claimed otherwise.)
- **`novada_setup` never names a tool the session cannot call.** On the hosted surface it no longer lists `novada_browser` or the Browser-WS add-on. `novadaSetup()` takes an optional visible-tool set as a third argument, the same mechanism `novada_discover` already used.
- **`novada_discover` reports 9 hosted-hidden tools (including `novada_browser`)**, derived from one exported list (`HOSTED_HIDDEN_TOOLS`) that a test keeps equal to the hosted server's `HOSTED_HIDDEN` set.
- **Developer-API 401 errors point at `https://dashboard.novada.com/api-key/`** instead of an internal host that the redactor turned into `[novada-internal-host]`.
- **The shipped `novada-proxy` skill** refers to `novada_proxy` with `type=…` instead of six tool names that no longer exist.
- **Smaller tarball:** sourcemaps are no longer published (`!build/**/*.map`), 439 → 225 files. The dead `benchmark` npm script (no directory, `tsx` never a dependency) is removed.
- Removed `scripts/verify-c1-live.mjs` (one-off probe with a hard-coded macOS path; tracked despite the repo's own `.gitignore` rule, unreferenced).

### Added
- **Official MCP Registry publishing via GitHub Actions OIDC.** A manually triggered, secretless workflow validates and publishes `server.json` under the repository-owned `io.github.NovadaLabs/*` namespace with only `contents: read` and `id-token: write` permissions.
- Root `LICENSE` (MIT) so GitHub detects the license.
- Tests: hosted-surface `novada_setup` visibility, hosted-hidden list parity, 401 message wording, `novada_extract format=json` output parses as JSON.

### Fixed (hosted server — `mcp.novada.com`, not part of the npm package)
- **JSON results are no longer corrupted by the `gateway:` footer.** When a tool result is JSON (`format=json`), the footer is returned as a second content block instead of being appended to the JSON text (`api/_footer.ts`, 7 tests).
- **Nightly canary no longer reports the canary account's own expired plan as a production failure.** A truthful `PRODUCT_UNAVAILABLE` refusal with ledger evidence is classified `XFAIL: CANARY_ACCOUNT_PLAN` (issue #18) in `scripts/contract/contract-test.py`; every other error still fails.
- **`vendor/package.json` version drift.** `deploy-hosted.sh` and `sync-to-hosted.mjs` now keep the vendor shim's version equal to the npm package (it had reported 0.9.3 since June; the vendored `config.js` reads it at runtime). Vendor re-synced in this release.

### Docs
- **README rewritten** (164 → 81 lines): outcome line, what the server is good at, example prompts, hosted quickstart, an honest comparison with Firecrawl, Tavily and Bright Data. Removed claims that did not match the code: the `confirm:true` write-gate (writes use a two-step approval token), "6 categories", "4.9× more compact", and browser automation on the hosted surface. `npm-package/README.md` links are absolute so they work on npmjs.com.
- `docs/TOOLS.md` and `ARCHITECTURE.md` corrected (14 working platforms / ~76 operations, hosted browser exclusion, approval-token wording); `CLAUDE.md` lists the real top-level directories; `HANDOFF.md` / `PROJECT_STATE.md` marked historical; `CONTRIBUTING.md` carries the release checklist (the pre-monorepo `promote-to-public.sh` is no longer referenced).

---

## [0.9.42] — 2026-10-22

### Fixed
- **Transient upstream submit failures (code 500/10000) are now retried once, across every `novada_scrape*` tool and `novada_search`.** A single submit-phase retry closes a class of first-attempt-flake failures that previously surfaced directly to the caller. On hosted, submit and polling now share one per-call deadline (never a 0ms timeout from an unbounded first attempt eating the whole budget) so the combined submit+poll never silently exceeds the advertised call budget.

### Added (hosted server — `mcp.novada.com`, not part of the npm package)
- **`/.well-known/openai-apps-challenge`** for OpenAI Apps submission domain verification: serves the exact value of `OPENAI_APPS_CHALLENGE_TOKEN` as `text/plain` (trimmed, no JSON, `cache-control: no-store`) when the env var is set; 404 when unset; 405 for any method other than GET/HEAD. Reachable without auth, routed ahead of the auth gate and pre-auth rate limiter so OpenAI's verifier is never rejected.

---

## [0.9.41] — 2026-10-14

Claude Directory readiness release. Every change below passed an independent code review, a calibrated directory-review examiner (95 rules from Anthropic's published criteria; final exam 0 blocking findings, LLM judge 198/198) and CI before release. The hosted server has run this code since 2026-10-13.

### Changed (npm package)
- **Tool count 38 → 37: `novada_scrape_shein` is no longer registered.** All of its operations are verified broken upstream (60s+ hang); a platform tool with zero working operations is now never listed (generic rule, not a special case). Generic `novada_scrape` still reaches SHEIN slugs with a warning. Restoring a fixed operation is a one-row catalog change.
- **YouTube `transcript_by_video` removed from `novada_scrape_youtube`'s operations** (upstream subtitle extraction fails for every video); the other 12 operations are unchanged.
- **`novada_scrape_yandex` rejects `yandex_domain="yandex.com"` before any network call** with an actionable error naming working regional domains (`yandex.ru`, `yandex.com.tr`) — that domain fails upstream every time. Data row in a known-broken-values table, dated 2026-10-13.
- **Tool annotations corrected:** `novada_proxy_account_create` and `novada_browser` are now `destructiveHint: true` (they create billable resources / act on third-party pages).
- **Tool descriptions:** removed text that directed the model's behavior or promoted the product; sibling-tool mentions are rendered per surface (a description never names a tool its server does not list); platform and operation counts are derived from the catalog's working operations; `novada_scrape` names its target API (Novada Scraper API) with a docs link; `novada_research` documents its response cap; alias name lists removed from descriptions (aliases still route).

### Fixed (npm package)
- **No error message can contain `undefined` any more.** Scraper timeouts and network failures without an HTTP response are classified (new `TIMEOUT` code, or `API_DOWN`), state how long the call waited and whether a `task_id` resume is possible. Previously surfaced as `Scraper API error (HTTP undefined): undefined`.
- **SERP capture failures (upstream code 10000) carry per-engine retry guidance** instead of a bare message.

### Changed (hosted server — `mcp.novada.com`, not part of the npm package)
- **BREAKING for URL-key clients: credentials are no longer accepted in the URL** (`/<key>/mcp`, `?apikey=`, `?api_key=`, `?token=`, `?pathKey=`). Use `Authorization: Bearer <key>` or OAuth sign-in (live: `/.well-known/oauth-authorization-server`, dynamic client registration). URL-key requests get a 401 with migration guidance.
- `novada_browser` hidden on hosted (it cannot hold a browser session on serverless and always failed there); hosted lists 28 tools.
- Sentry error reports are scrubbed (no query string, body, cookies or headers beyond user-agent/content-type/accept; credentials redacted; `sendDefaultPii: false`).
- KV calls on the request path fail open consistently (a KV outage no longer turns tool calls into bare JSON-RPC errors).
- Nightly production canary opens one `canary-failure` issue on failure and closes it on recovery.

---

## [0.9.37] — 2026-08-26

Combined release candidate merging two independently code-reviewed branches: account error-classification/param fixes (`fix/account-not-provisioned`) and hosted-server telemetry delivery hardening (`fix/telemetry-100`). Zero file overlap between the two branches — merged clean, no conflicts.

### Fixed
- **`novada_account` / `novada_plan_balance_all`: business code 11009 now classifies as "not provisioned," not a generic service error** — including the Static ISP product, which was missed by the original class-sweep and is now checked alongside every other product on the shared not-provisioned path (class-not-instance fix).
- **`novada_account` (`section=usage`, capture logs): `capture_recent` no longer errors** — the request now passes both `start_time` and `end_time` to the underlying `capture_logs` call (the first fix passed only `start_time` and was incomplete).

### Changed (hosted server — `mcp.novada.com`, not part of the npm package)
- **Telemetry delivery hardened toward 100% outbox durability**: events are captured before the response is awaited (no more fire-and-forget drops on cold shutdown), a reconcile sweep re-sends unconfirmed pushes, a dead-state is introduced for permanently-undeliverable events instead of retrying forever, and new health/canary scripts (`telemetry-health.mjs`, `telemetry-delivery-canary.mjs`) monitor delivery in production. The reconcile sweep is triggered by a **GitHub Actions scheduled workflow** (`.github/workflows/reconcile-cron.yml`) POSTing to `/api/reconcile` roughly every **5-15 minutes** — not a Vercel Cron, because this project runs on the Vercel Hobby plan, which doesn't support per-minute cron (upgrade to Vercel Pro for native per-minute cron). Delivery still reaches **eventually 100%, nothing permanently dropped** regardless of cadence, since the drainer retries the same undelivered backlog until it succeeds. Ships with an **unapplied** migration (`hosted-server/migrations/2026-08-26-mcp-events-push-status-dead.sql`) — owner must apply it before deploy.

---

## [0.9.32] — 2026-07-22

Correctness patch found by dogfooding `novada_extract`/`novada_site_copy` against Novada's own `.md` docs (TOW2-307), plus a correction to one external-audit claim. No new tools — count stays **38** (self-host) / **30** (hosted).

### Fixed
- **Markdown / plain-text bodies are no longer corrupted by Turndown (TOW2-307).** `novada_extract` and `novada_site_copy` used to run every non-PDF/non-JSON response body through Turndown (the HTML→markdown converter), *including* bodies the origin already served as `text/markdown` or `text/plain`. Turndown assumes HTML input: its text-node escaping pass escapes every markdown-significant character (`*`, `_`, `[`, `]`, backtick), and its whitespace pass collapses real newlines — so a `.md` docs page (e.g. developer.novada.com's GitBook `.md` endpoints) arrived escaped and flattened before an agent or disk ever saw it. Both tools now branch on content-type and return `text/markdown`/`text/plain` bodies **verbatim**, ahead of the HTML default.
- **Anti-HTML guard on the passthrough gate.** `text/markdown` (an explicit, trusted declaration) always passes through; `text/plain` passes through **only when the body isn't actually HTML**. Origins that mislabel HTML as `text/plain` (raw CDNs, misconfigured servers) now fall through to real HTML extraction instead of (a) leaking raw `<…>` tags into the output and (b) short-circuiting `novada_site_copy`'s JS-render escalation. Mirrors the `application/json` branch's long-standing `startsWith("<")` guard, in both `extract.ts` response branches and `site_copy.ts`.
- **Honest content-type label.** The `novada_extract` passthrough header now reports the *real* `Content-Type` the origin sent (charset stripped), not a label inferred from the body's shape — a markdown-shaped `text/plain` body is reported as `text/plain`.
- **Tool count in resource descriptions is now dynamic.** `novada://guide` and `novada://llms-txt` derive the count from `TOOL_REGISTRY.length` instead of a hardcoded number that had drifted (was "23").

### Testing / Notes
- **The audited "raw 429 leak" is not real — corrected with a regression test.** An external audit reported that concurrent scrapes surface a raw, unclassified `Request failed with status code 429` bypassing the error envelope. Reproducing the exact path (the result-poll `axios.get` throwing a 429) shows: `novada_scrape` *does* rewrap the AxiosError into a plain `Error` (by design), but the `429` substring survives, and `classifyError()` — which `dispatch()` applies to **every** thrown error at the MCP boundary regardless of type — still classifies it as `RATE_LIMITED` (failure_class:quota + `retry_after_ms` + reduce-concurrency guidance). No raw string reaches the agent. Locked in with a test; no code change needed. (Backend extractor outages and the static-catalog health gap surfaced by the same audit remain tracked as TOW2-305 — a Novada backend issue, not fixable in this wrapper.)
- Full suite **1864 tests / 115 files** green, `tsc --noEmit` clean. New prove-the-tester regression tests cover markdown/plain passthrough AND HTML-mislabeled-as-`text/plain` on *both* the `extract` and `site_copy` paths (each verified to fail against the pre-fix code). Independent `code-reviewer` pass on the diff — not the author's own review.

---

## [0.9.31] — 2026-07-21

Reliability + honesty patch. Shipped after an independent external audit (found issues → fix-loop → re-audit CLEAN). No new tools — this hardens what's there. Backend extractor outages surfaced during the audit (github/x/yandex/bing/youtube) are tracked separately as a Novada backend issue (TOW2-305), not fixable in this wrapper.

### Fixed
- **YouTube wrong-target guard (data integrity).** `novada_scrape_youtube` video-metadata ops (`video_by_url`, `video_by_id`) now verify the returned video id matches the requested one. A mismatch returns a dedicated `WRONG_TARGET` error (permanent, non-retryable, and — unlike the old path — surfaced to alerting) instead of silently presenting a different video as `success`. Scoped to metadata ops and matched on identity fields only (id/url), so it never false-rejects a valid result. Fixes an audited case where a request for one video returned another as success.
- **Honest backend-failure copy.** When a scraper's backend fails, the tool now states the data source is temporarily unavailable / under maintenance on Novada's side — not the caller's request, parameters, or key — and points to `novada_extract` as an alternative, instead of the misleading "wait 30s and retry / contact support."
- **`server.json` generated from the registry at build.** It was shipping stale (v0.9.17, 11 tools, named removed tools `novada_unblock`/`novada_health`, "4 engines incl. Bing"). Now `scripts/gen-server-json.mjs` derives `version`, `packages[].version`, `tools`, and the summary description from `package.json` + the tool registry; a CI guard (`server-json-sync.test.ts`) fails the build on any drift (incl. the install-target `packages[].version`).
- **Self-report consistency.** `novada_search` is correctly documented as 3 engines (Google, DuckDuckGo, Yandex) across registry/resources/CLI/prompts — Bing is a scrape platform, not a search engine. The README hidden-tools rationale now names the actual 8 hosted-hidden tools. `novada_research`'s field descriptions state that either `question` or `query` is required.

### Changed (docs, since 0.9.30)
- Linked free-credits banner + "how to choose a tool" decision map in both READMEs; trimmed both to a compact core-tools table (Bright Data–style progressive disclosure) with the full 38-tool reference moved to `docs/TOOLS.md`; added a top-of-README differentiator hook and an "honest tool surface" point to "Why Novada."

---

## [0.9.30] — 2026-07-20

Tools v2: the scraper surface grows from one generic tool to a curated per-platform family, and the hosted gateway's tool list is now mechanically derived from the same registry instead of hand-maintained. Shipped after a full 7-phase test-engineering audit (BLOCKED → fixed → re-audit CLEAN): preflight now enforces backend-required params, hosted hidden-tool gate is fail-closed. Known upstream issue: `novada_scrape_yandex` intermittently fails at the Novada backend (escalated).

### Added
- **15 dedicated per-platform scraper tools** (`novada_scrape_amazon`, `_google`, `_bing`, `_duckduckgo`, `_yandex`, `_youtube`, `_instagram`, `_facebook`, `_tiktok`, `_x`, `_walmart`, `_shein`, `_linkedin`, `_github`, `_perplexity`) alongside the existing generic `novada_scrape`. Each exposes a closed, typed `operation` enum scoped to that platform's verified-working operations only — no cross-platform operation guessing, no 11008 (invalid platform) errors. ChatGPT has no dedicated tool: both of its catalog operations are backend-dead. Curated tool count: **23 → 38**.
- **Config-driven factory for platform scrapers** (`src/tools/platform_scraper.ts`): `createPlatformScraperTool(config)` takes one declarative `PlatformScraperConfig` (platform domain, operation-name → catalog `scraper_id` map, description text) and generates the tool definition, registry entry, Zod schema, and handler in one call. Adding a platform is one new config file (see `src/tools/scrape_amazon.ts` for the reference) — `core.ts` and `registry.ts` never need to change again per platform. All 15 tools aggregate through `src/tools/platform_scrapers.ts`.
- **Catalog-cross-check guard**: a test asserts every `scraper_id` referenced by a platform-scraper config actually exists in `src/data/scraper_catalog.ts` (the single verified-operations source), so a typo'd or renamed operation id fails the build instead of surfacing as a live 11008/11008-class error.
- **Hosted surface now core-derived, not hand-curated.** `mcp.novada.com` computes its visible tool list as the npm package's registry (38) minus an explicit `HOSTED_HIDDEN` exclusion set (8 tools that don't apply to a stateless serverless endpoint: write-gated account mutations, per-process debug state, `novada_browser_flow`) — instead of maintaining a second hand-written tool list that can silently drift. Hosted-visible count: **15 → 30**.

### Testing
This adds tools (curated **23 → 38**, hosted **15 → 30**), so the standard net ran on every one of the 6 commits in this line, plus the extra checks that specifically come with adding tools — same gates every release, nothing skipped because this batch was large:
- **Full net, every commit:** vitest green throughout (climbed 1700 → 1714 → 1742 → 1775 → 1825 → **1826 tests**, 110 files, as tools/guards were added — never regressed), `tsc --noEmit` (lint) clean, and the v8-provider coverage ratchet gate passing (global thresholds set below the measured baseline; only ever raised, never lowered, to make a red run green).
- **Hosted drift guard** (`scripts/check-hosted-drift.mjs`, **7 gates**): derivation (`mcp.ts`'s `TOOLS` is provably built from core's `CORE_TOOLS`, not a hand-curated literal), a runtime-filter-presence gate, an anti-mutation gate, and 4 name-set checks (registry vs. `config/surfaces.json` vs. the live `HOSTED_HIDDEN` set vs. the pinned `hosted-15` eval fixture). Re-hardened mid-line after review caught the 2026-07-20 rewrite silently dropping the mutation gate; fault-injection proven before merge.
- **Catalog-cross-check guard** (`tests/tools/platform-scraper-catalog.test.ts`) — new this line: asserts every platform-scraper config's `operation` resolves to a real, `status:"ok"` slug in `src/data/scraper_catalog.ts`, generically across the whole `PLATFORM_SCRAPER_TOOLS` family (no platform hardcoded), so a typo'd or `backend_broken` slug fails CI instead of shipping. Proven non-inert via synthetic-fixture self-checks (typo'd slug / backend_broken slug / unknown-platform config each correctly fail; a valid op correctly passes).
- **Eval harness (Layer 5, tool selection):** Tier-A — the deterministic, zero-cost bag-of-words regression sentinel — ran on every batch, gated against a committed baseline (`eval/baseline-tier-a.json`). Exact-match accuracy is tracked honestly across the whole line as harder, more specific tools were added (50% → 55% → 46.7% → 60% → 68%, 17/25 tasks at the final 38-tool count): the two dips are documented, expected friction from a crude lexical-overlap heuristic meeting longer descriptions, not regressions — zero previously-passing task ever flipped to failing, and the forbidden-hit set never grew unexpectedly. Tier-B — a blind, real-model-in-the-loop selection test at the full 38-tool scale (`eval/model-eval-runner.mjs`'s harness; the run itself used a fresh Sonnet agent given only the 38 tool descriptions — name + full text, exactly what an MCP client sees — plus 35 requests with every task-ID/hint stripped: the 25-task eval set + 10 adversarial prompts hand-authored to hit the known confusion zones) scored **34/35 by the strict key, 35/35 effective**: the one nominal "miss" (a Shopify-storefront request — no dedicated tool exists for it) picked `novada_extract`, and on review the agent was right and the eval key was wrong (`novada_scrape` can't handle Shopify either — it isn't one of the 16 catalog platforms). Every one of the 15 platform-specific prompts routed to its exact tool, and every documented cross-tool disambiguation (search-answer vs. raw-SERP vs. single-URL vs. brand-sentiment vs. change-over-time vs. claim-check) held. Full report: `reports/2026-07-20-tools-v2/2026-07-20-tools-v2-tier-b-selection.md`.
- **Live smoke against the real production API:** the catalog → wire-format mapping was validated against the live `scraper.novada.com/request` endpoint (owner's key, read from the environment only, deleted after the run) across **8 platforms, one per category, zero errors** — Google (`google_search`, inline SERP), Amazon/Walmart/LinkedIn/YouTube/TikTok/GitHub (task-based: `code:200` + `task_id`), Perplexity (inline HTML, ~75s) — no `11006`/`10001`/auth failures on any call. Plus a real end-to-end run through `dispatch()` on the fresh build: `novada_scrape_google` returned a formatted 9-record result in 3.2s; `novada_scrape_amazon` returned the correct `status:"processing"` + `task_id` + re-poll hint in 47.6s — both the inline and async/polling code paths confirmed correct on the first call. Full report: `reports/2026-07-20-tools-v2/2026-07-20-tools-v2-live-validation.md`.
- **Review, every phase:** an independent verifier plus a `code-reviewer` pass on each of the 6 commits — never the author reviewing their own diff (see `reports/2026-07-20-tools-v2/2026-07-20-tools-v2-verify-amazon-scaffold.md` and `...-verify-hosted-exposure.md` for two of the full independent-verification writeups, each with every command actually re-run rather than taken on faith). The hosted derive-from-core refactor got the deepest scrutiny: dual review (independent verifier + code-reviewer) caught **2 HIGH-severity bugs** (a direct-call regression and a `?tools=` validation gap introduced by the derivation) before they were fixed and re-confirmed green, pre-merge.
- **Docs/count guards** (because this release adds tools, not just changes behavior): `discover.test.ts` and a new root-README guard assert the 23→38/15→30 counts everywhere a customer or agent looks first (root `README.md`, both `README.md`s, `novada-agent`/`novada-scrape` `SKILL.md`, `--help`, `ARCHITECTURE.md`) — closing a gap where only `npm-package/README.md` was previously guarded and the root README could silently drift; the collision-matrix baseline was re-recorded, and one new eval task was added per new platform tool (T11–T25).

### Notes
- **The preflight OR/AND bug — caught by scaffold-first, before it could replicate.** The shared scrape preflight originally treated every operation's required catalog params as OR-alternates (any one satisfies the check) — correct for search-engine alias keys (`q`/`keyword`/`query` are the same thing) but wrong wherever multiple params are independently mandatory (Amazon's `keyword` **and** `domain`, for example). Building the very first platform tool (`novada_scrape_amazon`, the deliberate Option-B scaffold) surfaced this immediately, before the pattern had a chance to spread. The fix is a hand-verified `AND_REQUIRED_OPS` allowlist in `src/tools/scrape.ts` (`mode:"all"` vs. `mode:"any"`), extended op-by-op only after checking real evidence — a catalog `dflt` value is a UI placeholder, not proof of a backend-side optional default (`google_comment_url` was deliberately left as OR because an existing test proves the backend accepts a partial call). Fixing the mechanism once, before scaffolding, meant the other 14 platforms only needed a config entry when they hit an AND-required op — not a 15x repeat of the same bug hunt.
- **The hosted derive-from-core refactor killed a hand-curated duplicate.** Before this line, `mcp.novada.com`'s tool list was a second, hand-maintained literal in `hosted-server/vercel/api/mcp.ts` — a second source of truth that could (and historically did) silently drift from the npm registry. It is now `CORE_TOOLS.map(...)`, filtered by the explicit `HOSTED_HIDDEN` exclusion set — adding a platform now requires zero hosted-side edits, ever.
- **ChatGPT has no dedicated tool.** Both of its catalog operations are `backend_broken` (the submit step hangs past 120s) — there is nothing verified to expose, so `novada_scrape_chatgpt` was deliberately not created rather than shipping an always-failing enum.
- **Generic `novada_scrape` is now largely redundant.** With 15 platform-specific tools covering the same ground behind tighter, closed enums, the generic tool's main remaining job is the platforms that don't have a dedicated tool yet — worth a deprecation-or-redirect look in a future release; not decided here.
- These are the same gates run for every release in this changelog — full net + lint + coverage, hosted drift guard, catalog-cross-check when tools are added, eval gate, independent review — not a one-off audit assembled for this line.

---

## [0.9.28] — 2026-07-14

Behavior telemetry with radical transparency: the hosted gateway now records usage metadata — and discloses exactly what, in-band.

### Added
- **Usage telemetry (hosted gateway only).** One event per tool call: tool name, parameter NAMES (never values), outcome code, latency, plan, quota state, client info from the handshake, serving region. For URL-taking tools, the target HOSTNAME only — never the path, query string, port, credentials, or fragment. Search queries are not collected at all. Emitted after the response (zero added latency), fail-open (telemetry can never fail a request), and disabled entirely unless configured.
- **`novada://privacy` resource** — the full field-by-field disclosure of what is and is not logged, readable in-band by any agent. `novada_setup` now points to it. The local npm server (`npx novada-mcp`) sends no telemetry; the disclosure says so.
- Aggregated, k-anonymized (≥3 distinct customers) weekly domain-demand statistics power tool/parser prioritization — individual customer targets are never identifiable.

## [0.9.27] — 2026-07-14

Truthfulness release: every state the server reports about itself now equals reality — or says `unknown`. No interface changes; no new required parameters.

### Fixed
- **`server_version` frozen at 0.9.3.** `novada_setup`/`novada_discover` reported a stale constant while the real server ran 0.9.26. All version surfaces now read ONE canonical source and always equal `serverInfo.version` — enforced by a deploy-gate contract test, so it can never silently drift again.
- **Lying-zero prices (`novada_scrape`).** `initial_price: 0` / `buybox_prices.final_price: 0` / `unit_price: ""` while a real price existed in the same record → unknown values are now `null`, and buybox `final_price` is reconciled from the record's trustworthy price when derivable. Genuine prices are untouched.
- **Error 11006 disambiguated.** One upstream code meant both "unknown operation id" and "product not activated". Now: `unknown_operation` (rejected before dispatch, free, valid operations listed) vs `not_activated` (points to dashboard activation).
- **Ghost resource.** Tool descriptions told agents to read `novada://scraper-platforms`, but hosted `resources/read` returned -32601. The hosted server now implements the full MCP resources capability (5 resources); unknown URIs return proper JSON-RPC errors.

### Added
- **A truthful status line on every hosted response:** free plan "N/1000 free calls remaining", paid accounts "uncapped (paid account)", meta tools "free call — no quota consumed". Cost is reported as explicitly `unknown` (no per-call billing signal exists upstream) — never a fabricated number.
- **`novada_health` `probe:true`** — performs ONE real minimal render through your key (billed, and disclosed as such) and reports the observed result. Default health output now states clearly it reflects entitlement status only, not live render capability.
- **Response-level warnings for silent no-ops:** `country` on `novada_browser` and `novada_proxy type=isp` is accepted but not applied — responses now say so instead of letting agents assume geo-routing happened.
- **Deploy-gate contract test** (`hosted-server/scripts/contract/`): 6 report-vs-reality invariants (version agreement, no silent no-op, no lying zero, advertised capability resolves, cost visibility, health truth) run on every deploy; drift fails the deploy before customers see it.

---

## [0.9.26] — 2026-07-13

Hosted gateway: paying accounts are no longer blocked by the free monthly cap (P0), and meta tools now work in every state.

### Fixed
- **Paid-tier cap exemption (P0, hosted).** The hosted gateway's 1000 calls/month free cap blocked every caller once exhausted — including paying customers whose calls bill their own Novada balance. The gateway now resolves account standing lazily at the cap boundary: accounts with real payment history (any successful order where `pay_money − coupon_money > 0`) or a positive balance pass beyond the cap; trial/coupon-only accounts remain capped. Zero checks and zero added latency below the cap; plan cached in KV (pro 30d / free 6h), dual-keyed by token hash and account uid so multi-key accounts share one resolution; fail-safe defaults to prior behavior if the upstream lookup is unavailable.
- **Meta tools never blocked (hosted).** `novada_discover`, `novada_account` (and its aliases), and `novada_setup` no longer consume quota and keep working even when a key is over the cap — a blocked user can always self-diagnose. Previously even `novada_discover` returned the cap error.
- **Cap error message tells the truth.** It now states the actual block condition (no payment history and no remaining balance) and the fastest unblock path: a top-up takes effect on the next call (live balance check); purchase-history classification applies within ~6 hours. Previously it claimed the cap was "independent of your Novada balance," which is no longer true.
- Stale "5000 calls/month free" copy corrected to 1000 in `DIRECTORIES.md` (both occurrences).

### Changed
- Hosted cap enforcement extracted to a pure, unit-testable module (`_plan.ts`: `classifyPlanFromUsageRecord`, `enforceGatewayCap`); 42 new tests (hosted suite now 52). npm package tool code unchanged — this release aligns versions with the hosted deploy.

---

## [0.9.25] — 2026-07-13

Scraper catalog rebuilt from a single verified source (16 platforms / 87 operations, each live-tested), a scrape format-routing bug fixed, geo-targeted extraction, and sharper agent guidance for depth and cost.

### Added
- **`novada_extract` `country` parameter.** Pass `country="de"` (ISO 3166-1 alpha-2) to route a render/unblocker fetch through an exit IP in that country — for localized pricing, geo-restricted content, and per-country monitoring (e.g. comparing a product price across European countries). Live-verified: `de` → German exit IP, `us` → US exit IP. Render-only (no effect on a pure static fetch); in batch mode the same country applies to all URLs.
- **`novada_discover` `platform` parameter.** A free call — `novada_discover({platform:"amazon.com"})` returns that platform's operations, required params, format, and status, so an agent can find the exact `scraper_id` without guessing (a wrong guess is a billed failure).
- **Single-source scraper catalog** (`src/data/scraper_catalog.ts`): 16 platforms / 87 operations, each with slug, param schema, wire format, and live-verified status — the authoritative source the tool descriptions, resource, and preflight all derive from.

### Fixed
- **`novada_scrape` format routing (bug).** Format (flat params vs `scraper_params` JSON) is now decided per-operation, not per-platform. This fixes 6 Google operations (Maps details ×4, comment, shopping) that previously failed through the MCP because they were sent flat params but require the JSON format.
- **Known-broken operations are now flagged on every failure path**, not only on success — 8 operations with confirmed backend issues (3 Amazon global-product, 3 SHEIN products, 2 ChatGPT) surface a clear "known backend issue (verified 2026-07-13)" note instead of a bare timeout.
- **`novada_extract` no longer suggests a backend-broken scrape operation** in its upgrade hints.

### Changed
- **Honest platform accounting:** the tool surface now states 16 implemented platforms / 87 operations (the dashboard lists ~107, but 91 are pre-registered shells with no backend and return 11006 — documented in the `novada://scraper-platforms` resource).
- **Agent guidance (skills):** `novada_search` returns snippets only — the skill now requires escalating to `novada_extract` (read the page) or `novada_research` (reads full sources) before answering an accuracy- or recency-sensitive question, with an explicit `search → extract → research` ladder. Cost guidance added: one `novada_research` call beats N manual search+extract; transient errors are auto-retried server-side, so do not manually re-fire (avoids double-charging).
- New `novada-proxy` and `novada-site-copy` skills; `novada-agent` skill corrected (23 tools; `bing` removed from the advertised search engines — it is not in the supported set).

### Known issues (backend — reported to Novada)
- 8 operations fail backend-side (see above); the download endpoint rate-limits (429) under rapid polling; `novada_browser`'s `country` param is accepted but not yet geo-routed (honest warning shown).

---

## [0.9.24] — 2026-07-10

`mcp.novada.com` is now a bare API endpoint (matching Bright Data / Firecrawl / Tavily), plus a quota-fairness fix and clearer price-field documentation.

### Changed
- **`mcp.novada.com` stripped to a pure MCP endpoint.** Removed the marketing mini-site (index/faq/pricing/tools/playground/chat/configure pages) that previously lived alongside the API — every path other than `/mcp` and `/:key/mcp` now returns a bare JSON pointer (`{name, endpoint, documentation_url}`) or a clean 404, matching how comparable MCP/API providers structure their endpoint subdomain. The marketing content's future home is `novada.com` (tracked separately — out of scope for this repo).

### Fixed
- **Hosted free-gateway quota is no longer charged on a degraded `novada_account` response.** When `novada_account` (and its composed sub-tools: wallet balance, usage, plans, traffic, capture logs, summary, health) gracefully degrades due to an upstream Novada API hiccup, the call is now refunded instead of silently consuming the customer's monthly quota for a response that didn't contain real data.
- **`novada_scrape` price-field reliability documented.** The tool description and `novada://scraper-platforms` resource now explain which Amazon price fields are trustworthy (`final_price`/`price`, check `_price_source`) versus frequently-zero-by-design (`initial_price`, `buybox_prices.final_price`) versus raw/unreliable upstream data (`buybox_prices.unit_price`) — previously this precedence only existed in code comments, invisible to callers.

---

## [0.9.23] — 2026-07-10

Static-ISP account reporting fixed to match how the product is actually billed, plus real upstream token verification on the hosted endpoint (with a KV cache to keep it fast).

### Fixed
- **Static-ISP no longer reports a bare 404.** `novada_account section="plans"` and `section="traffic"` were calling the flow-metered balance/traffic endpoints (`static_flow/balance`, `static_flow/consume_log`) for the static-ISP product — endpoints that structurally do not apply, since static-ISP is billed per-IP (open/renew/list), not by traffic volume. `plans` now reports static via `static_house/list` (active IP count, region breakdown); `traffic` now returns `applicable: false` with an explanation instead of a raw 404.
- **`traffic_daily` all-failed false positive:** requesting `products:["static"]` alone previously reported `all_failed: true` even though nothing failed, because the selected-product count was miscounted after static was removed from the flow fan-out. Fixed.

### Security (hosted)
- **`validateToken` now performs real upstream verification** against Novada's API instead of a format-only check (≥16 alphanumeric chars). Root cause: a misconfigured MCP connector was accepted with a token belonging to a different Novada account, and nothing flagged it because the server never confirmed the key was real. An explicit upstream rejection now returns 401 immediately, before any tool dispatch. A timeout or network error does not reject (fails open to the prior behavior) so hosted availability isn't coupled to upstream latency.
- **Verification result is cached (Vercel KV, 90s TTL, hashed key)** so this adds a real network call only on a token's first use per cache window — not on every single tool call. Failure/timeout outcomes are never cached.

---

## [0.9.22] — 2026-07-09

Caller-key billing fix (P0) — customers now consume against their own Novada API key on the hosted endpoint, never a fallback server key — plus an extract confidence-gate fix and a hosted timeout increase.

### Fixed
- **Caller-key billing (P0):** the hosted endpoint no longer falls back to a server-side `NOVADA_API_KEY` when a caller's token is absent — `stripServerConsumptionCreds()` deletes all server consumption credentials from the process environment at cold start, so there is no fallback target. A missing or invalid token now returns 401 and points to novada.com; every billable call is charged against the caller's own key.
- **`novada_extract` `fields` confidence gate:** the proximity-based field extractor could return a low-confidence value (e.g. picking a stray number out of unrelated prose) without flagging it. Extraction now applies a confidence floor — sub-floor values are returned as `value: null` with `low_confidence: true` and the original guess preserved as `low_confidence_value`, and are excluded from the extraction-quality count.
- **`novada_ip_whitelist` apiKey forwarding:** the tool now forwards the caller's own API key to the whitelist dispatch instead of relying on server defaults.
- **Hosted 56s wall-clock cap raised to 300s** (Vercel `maxDuration` 60→300) to reduce timeouts on slower operations; scrape tool guidance updated to recommend narrower params / `render=static` / the local server for still-slow jobs.

---

## [0.9.21] — 2026-07-08

Agent-first simplification: the visible tool surface was reduced from 33 to 23 tools derived from a single registry source, with all hidden tools still dispatchable. Accompanied by a honesty pass across engine lists, account card content, and param docs, plus live-caught card field fixes (TOW2-256).

### Changed
- **Surface consolidation (33 → 23 tools):** visible tools now derive from a single registry; 6 proxy variant tools and 4 scraper stub tools are hidden from the default surface but remain fully dispatchable via `NOVADA_TOOLS`. Eliminates routing confusion and duplicate discovery entries.
- **`novada_verify` restored to visible set:** owner decision — kept accessible on the default surface.
- **`agent_instruction` scope tightened:** only the 5 universal API-key errors carry `agent_instruction`; business-logic errors no longer emit it.

### Fixed
- **Account card live-caught:** usage card date/amount fields corrected to match the real API response shape; `plans[].expires_at` now populated instead of "—".
- **Bing removed from search engines:** `novada_search` no longer advertises Bing as an option; removed from every surface that still listed it (degraded backend, returns zero results).
- **`novada_account` honesty:** no invented currency in the account card; dead `mode` param removed.
- **`task_id` resume + browser snapshot documented:** `task_id` resume path and browser aria_snapshot usage documented in tool descriptions.
- **Date-param aliases:** `start_time`/`end_time` aliased consistently across account tools.
- **Dead `unblock.ts` removed** (had been accidentally resurrected; deleted again alongside its test).

### Docs
- Customer-facing README updated to reflect 23-tool surface; `novada_verify` re-added to catalog.

---

## [0.9.20] — 2026-07-07

Proxy account list clean-up and account identity line (TOW2-251, TOW2-252).

### Fixed
- **`novada_proxy_account_list` pure projection:** response no longer includes a lying `*_balance:0` blob from the raw API; only the intended fields are surfaced.
- **Account identity line:** the account card now shows which API key is in use (masked `...last4`) and the as-of timestamp, so agents can confirm they are operating under the right credential.
- **`apiKey` forwarding aligned:** `proxy_account_list` and `proxy_account_create` now forward the caller's `apiKey` to the developer API, consistent with all sibling tools.

---

## [0.9.19] — 2026-07-07

One-time first-run notice (TOW2-242).

### Added
- **First-run notice:** new users see a one-time message on first tool invocation — "$10 free credits at novada.com" — shown exactly once per install, then suppressed.

---

## [0.9.18] — 2026-07-07

Diagnostic fix campaign across scrape, account, and search tools (TOW2-236~241).

### Fixed
- **`novada_scrape` Amazon price:** real listing price now surfaced from product variations (was returning 0 when the main price field was absent); `unit_price` is no longer promoted to listing price.
- **`novada_scrape` availability:** `is_available` and `availability` fields reconciled — previously inconsistent across response shapes; negative availability strings handled correctly.
- **`novada_scrape` subcategory rank pollution:** `subcategory_rank` entries that leaked ASIN or BSR data into the field are filtered out; product `description` cleaned of trailing noise.
- **`novada_account` polymorphic balance:** the account card no longer renders "—" for plan balances on mobile or other non-standard balance shapes; balance field is resolved across all polymorphic response variants.
- **`novada_search` dangling feedback instruction:** `novada_search` no longer emits a trailing `novada_search_feedback` `agent_instruction` when the feedback tool is unreachable, preventing phantom tool calls.
- **Yahoo removed:** Yahoo is unsupported — removed from engine enum, schemas, docs, and all surfaces that still listed it.
- **P3 polish:** snippet whitespace and deduplication, extract Chrome UA, field separator consistency.

---

## [0.9.17] — 2026-07-05

Purity/consistency release: a 3-round "claim vs reality" audit (~20 review agents) aligned every agent-facing description, count, and example with what the code actually does. No behavior change except two additive group-key aliases.

### Fixed
- **`?groups=` portability:** the scrape tool-group key was `scraper` on npm but `scrape` on hosted — an agent carrying its `NOVADA_GROUPS` config across surfaces silently got zero scrape tools. Both keys now work on both surfaces.
- **Platform truth:** `novada_scrape` claims corrected from "129 platforms" to the real **13 platforms (~78 operations)**; removed phantom platforms (Reddit/Glassdoor/Zillow/Airbnb) from server.json, manifests, README, and the hosted playground preset (which errored 11006 on click).
- **Engine truth:** Yahoo is not supported — removed from every surface that still advertised it (registry/discover, hosted tools/list, resources, prompts, website EN+中文); `novada_search` = 4 engines (Google, Bing, DuckDuckGo, Yandex).
- **README/SKILL examples:** fabricated scrape operation-ids replaced with real `PLATFORM_OPERATIONS` keys (each verified); `select_paths` examples fixed to glob arrays (were regex strings that fail).
- **Error-path honesty:** dead `novada_health_all()` recovery hints → `novada_account(section="summary")`; transient failures no longer misreported as permanent "not activated"; proxy success-path no longer echoes real username bytes; scrape 401/403 split.
- **Description sync:** research returns extractive cited source material (not a synthesized report); extract `format=html` cap documented as 100K (was "10K"); scrape lists all 6 accepted formats and notes json is wrapper-fenced; `novada_monitor` on hosted carries a session-scoped caveat; browser/proxy `country` documented as accepted-but-not-applied.
- **Site/billing copy:** removed fictional pricing claims; quota message now points to balance top-up; tool counts unified (hosted 15 / npm 22).

> Note: 0.9.4–0.9.16 entries are being backfilled; see git history in the interim.

---

## [0.9.3] — 2026-07-03

P0 "one API key, everywhere" + agent-first correctness pass (Loop 1→2→3: audit → adversarial test → fix → review), shipped to npm + hosted. A single `NOVADA_API_KEY` now unlocks Search, Scraper, Extract, Web Unblocker, and (locally) Browser — including on the hosted `mcp.novada.com` endpoint, where the caller's key is now threaded to every product instead of falling back to the server account.

### Fixed
- **Health probe false-negative (P0):** the Web Unblocker health probe sent `js_render:false`, which the backend answers with `code=5001` ("Internal Server Error"), mislabeling an *active* Web Unblocker as "not_activated". Proven by isolation test: same key, `js_render:false`→`5001`, `js_render:true`→`code=0` with data (encoding irrelevant). Probe now sends `js_render:true`, and only `code=5001` maps to "not_activated" (any other non-zero code surfaces as a real error). Fixes `novada_health` + `novada_health_all` (both the Extract/Web-Unblocker and Unblock rows); the proxy probe uses the auto-fetch-aware resolver.
- **Unified key on the hosted endpoint (P0):** Web Unblocker / Proxy / Browser now use the caller's per-request `NOVADA_API_KEY` (threaded via `getWebUnblockerKey`→`store.apiKey`, `resolveProxyCredentials(apiKey)`, `resolveBrowserWs(apiKey)`) instead of falling back to the server's env key; hosted dispatch is wrapped in `withCredentials({apiKey})` so store-reading resolvers see the caller key. Credential caches are now keyed by an API-key fingerprint (tenant-safe). Reconciled the duplicate `getWebUnblockerKey`. **Breaking:** a non-real / format-only token no longer silently rides the server credential — pass a real Novada API key.
- **Browser mode on serverless (P0):** `render="browser"` (and `auto` escalation) now fails fast with a clear, actionable error on the hosted (Vercel) endpoint instead of a raw Playwright `connectOverCDP` `AuthorizationError`; `auto` falls back to the Web Unblocker tier.
- **Stale-version shadow (P0):** all documented client configs now pin `novada-mcp@latest`, so a globally-installed old build can no longer silently shadow `npx`. Added a "staying on the latest version" troubleshooting note + a no-global-install convention.
- **Dead scraper-status route:** removed the `api-m.novada.com/v1/scraper/{task_id}` GET fallback (returned HTTP 404) and the now-orphaned `SCRAPER_STATUS_BASE` / `SCRAPERAPI_BASE` constants. A `not_found` for a just-submitted task now carries a propagation-aware retry hint instead of a definitive give-up.
- **Structured errors:** `novada_setup` / `novada_session_stats` no longer dump raw ZodError JSON on invalid params.

### Changed
- **Tool descriptions & routing (agent-first "right prompt → right tool"):** corrected `novada_scrape` formats (dropped `csv`/`html`/`xlsx` the schema rejects; documented `toon`); `novada_scraper_submit` no longer claims "any URL" (it is platform + operation only); `novada_ai_monitor` clarified as a domain-filtered web search (not a direct model query); `novada_discover` category legend corrected; `novada_verify` wording aligned. Sharpened "Best for / Not for" to disambiguate `extract` vs `unblock` vs `scrape` and `search` vs `research` vs `map` vs `crawl` vs `site_copy`.
- **Three previously-unwired tools are now usable:** `novada_scraper_task_mgmt`, `novada_static_ip_mgmt`, `novada_capture_apikey` were implemented but never registered — now wired into the tool surface (account group). `novada_capture_apikey` masks the returned key (`****last4`); the two management tools gate writes behind `confirm:true`.
- `novada_setup` env table now lists `NOVADA_WEB_UNBLOCKER_KEY` and notes a single `NOVADA_API_KEY` already covers it.

### Security
- Input hardening on the newly-wired management tools: regex/length constraints on task ids, region, IP list, and keyword params (untrusted-input rule).

---

## [0.9.2] — 2026-07-03

Round 3 Fix & Verify revamp — **shipped to npm + hosted on 2026-07-03**. Also: NOV-682 — over-long search queries are now truncated at a word boundary (with a `query_truncated` marker in all response paths) instead of throwing.

### Fixed
- **36 defects** across `crawl` (glob + dedup), `discover` (category gating), `extract` (credential redaction + `urls` alias + block-page detection), `fields` (description quality), `map` (sitemap honesty), `research` (synthesis), `search` (sentinel + time_range + JSON), `verify` (stance mitigation) — each independently verified and reviewed. Detail: Linear NOV-680.
- `monitor` improvements shipped as **preview** — deepest stable-hash layer pending an architecture decision (hash extract's structured `content`, not a parsed markdown blob).

### Process
- Internal test workflow: test repo reduced to `main` + `staging`; auto-mirror hook scoped; gated `promote-to-public.sh` release script. Detail: Linear NOV-684 / NOV-688.

---

## [0.9.1] — 2026-07-02

Availability, config-accuracy, and safety fixes (NOV-673/674 follow-up), plus a customer-docs consistency pass.

### Fixed
- **`novada_search` default-engine `-32001`**: two submit timeouts hard-coded to `60000` now use `TIMEOUTS.SEARCH_TOTAL_CEILING`, so the default engine no longer times out under the transport ceiling.
- **`novada_search` cache correctness**: cache key now includes `country` + `language` — geo/locale variants no longer collide on a shared cached result.
- **`novada_search` no-task_id path**: a raw `throw new Error(rawJSON)` is now `makeNovadaError(API_DOWN, …)`, so failures surface as a classified error carrying `agent_instruction`.
- **`novada_browser_flow` SSRF guard**: replaced a hand-rolled host regex with the shared `isBlockedHost` allowlist used elsewhere, closing a bypass gap.

### Changed
- **Error / health / setup wording**: dashboard link `dashboard.novada.com/overview/` (403) → `/api-key/` (200); `novada_health` not-activated line reworded with a real activation URL; `novada_setup` "Status: Ready" softened to avoid over-claiming.

### Docs
- Removed the non-existent `/sse` hosted route from every client guide (it 404s) — hosted auth is a **Bearer header or `?token=` on the same `/mcp` endpoint**.
- Version pins aligned to the published release; tool count corrected to **38** across all pages; `novada_unblock` documented as ungrouped (select via `NOVADA_TOOLS`).

---

## [0.9.0] — 2026-07-01

Consolidation release. Merges the red-team hardening campaign into a single version and supersedes the 0.8.5–0.8.10 line (NOV-578 series), which shipped to npm without individual changelog entries.

### Security / data-leak (Taxonomy B — NOV-674)
- **Path + PII redaction**: `/Users/…` and `/home/…` in any error/output → `[local-path]` (single-boundary `redactSecrets`).
- **Proxy username masking**: masked across url/env/curl formats × `novada_proxy` / `novada_proxy_static` / `novada_proxy_dedicated`; zone-suffixed usernames in error text → `[proxy-username]`; usage examples use a `<PROXY_USER>` placeholder.
- **Auth classification**: developer-API codes 401 / 11000 / 10002 → `INVALID_API_KEY` (failure_class=auth, retry_recommended=false) instead of a misleading not_found / invalid_params.
- **Input caps at the schema boundary**: query ≤ 500 chars, research question ≤ 2000, scraper payload ≤ 60 KB — rejected synchronously before any HTTP call.
- **`novada_unblock` timeout ceiling**: `Math.min(timeout, 120_000)` + `Promise.race` guard — no more transport `-32001`.
- **`novada_verify` injection rejection**: CRLF / null-byte / `javascript:` claims rejected; HTML sanitized so no false `supported` verdict.

### Schema-contract integrity (Taxonomy A — NOV-673)
- **`required[]` correctness**: defaulted params no longer appear in JSON-Schema `required[]` across ~25 tools (root-caused to Zod v4 `toJSONSchema()` verbatim passthrough).
- Removed false `additionalProperties:false`; removed `outputSchema` where no `structuredContent` was returned (fixes `-32600`); `idempotentHint:false` on `novada_monitor` / `novada_verify`.
- Global ZodError handler now emits `agent_instruction`.
- Deleted dead `mode` / `limit` crawl aliases (undocumented, no backend support).

### Fixed (NOV-662–666)
- outputSchema/structuredContent contract on search/extract/map/verify.
- `novada_scraper_status` / `novada_scraper_result`: propagation-aware `not_found` (checks task existence on the primary `!downloadUrl` branch + code 10000).

### Improved (NOV-668–672)
- **Kufer/webbasys availability**: detects CSS-sprite course status (skips `<a>` link text; keys on a recognized status keyword) — no more false "available" on `ausgebucht` courses.
- **German label-value tables**: 50-entry `GERMAN_LABEL_MAP` wired into infobox + label-value row extraction (Beginn/Status/Anmeldeschluss/…); table cell cap 200, `<dl>` cap 80.
- Batch `novada_extract` returns a compact inline summary; `truncatePreservingTable` keeps bottom-of-page tables intact; contextual `agent_instruction`.

### Fixed (FIX-5)
- `novada_health` / `novada_health_all`: env vars set-but-unprobed now render **"configured (not verified)"** (`configured_unverified` status) instead of a misleading **"active"**. Env-absent still shows "not configured".

### Process
- Fix / verify / orchestrator separation (never self-verify); 50 Sonnet-4.6 red-team agents → 165 findings → 2 taxonomies; 3 fix groups × 3 independent live-verify groups with real credentials.

---

## [0.8.4] — 2026-04-25 (pending review)

### Added
- **`novada://scraper-platforms` MCP resource**: Full catalog of 129 supported scraper platforms with operation IDs and required params. Agents can now discover which platform/operation to use without reading external docs. Covers 10 categories: e-commerce, search engines, social media, jobs, real estate, finance, reviews, tech, travel, news.
- **Browser action `aria_snapshot`**: Returns Playwright's accessibility tree as YAML — semantic role+name refs, ~70% smaller than raw HTML, stable selectors. Uses `page.ariaSnapshot()` (Playwright v1.46+ API). Better than `snapshot` for element discovery.
- **MCP Prompt `scrape_platform_data`**: Slash command guiding agents through platform/operation discovery → novada_scrape call → Error 11006 fallback workflow.
- **MCP Prompt `browser_stateful_workflow`**: Slash command guiding agents through aria_snapshot-first browser automation with session_id state management.

### Improved
- **`novada_browser` description**: Removed stale "no state persists" text (wrong since v0.8.2 added sessions). Now documents `session_id` usage, session TTL, and all available actions.
- **`novada_scrape` description**: References `novada://scraper-platforms` resource instead of external docs URL.
- **`novada_unblock` description**: Clarified distinction from `novada_extract(render="render")` — unblock returns raw HTML, extract returns cleaned text.
- **`novada://guide` resource**: Added Failure Recovery Patterns (4 scenarios with exact next steps) and Token Efficiency Tips (5 patterns for reducing token usage).
- **`operation` field in ScrapeParamsSchema**: Expanded from 3 to 8 example operation IDs, references `novada://scraper-platforms` resource.
- **`snapshot` action**: Added tip comment pointing to `aria_snapshot` as the preferred alternative.

### Tests
- 439 passing (was 366 in v0.8.3, +73 new tests)
- New: 2 aria_snapshot tests (`tests/tools/browser.test.ts`)
- New: 40 prompt tests (`tests/prompts/index.test.ts`) — all 5 prompts, optional args, error handling
- New: 31 resource tests (`tests/resources/index.test.ts`) — all 4 resources, content verification

---

## [0.8.3] — 2026-04-24

### Added
- **`novada_health` tool** (11th tool): instantly shows which Novada products are active on your API key. Runs parallel probes for Search, Web Unblocker, Scraper API, Proxy, and Browser API. Returns a markdown status table with activation links for anything not yet enabled — great for first-time setup and debugging.
- **Browser action `hover`**: hover over a CSS selector (triggers CSS hover states, dropdown menus, tooltips).
- **Browser action `press_key`**: press a keyboard key (Enter, Tab, Escape, ArrowDown, Space, etc.). Optional `selector` focuses an element first.
- **Browser action `select`**: select a value from a `<select>` dropdown by value or label text.

### Fixed
- **Scraper API error 11006 message**: replaced dead-end "Contact support@novada.com" with a direct self-serve activation link — `dashboard.novada.com/overview/scraper/` — so users can unblock themselves without waiting for support.

### Tests
- 366 passing (was 351 in v0.8.2, +15 new tests)
- New: 11 health tool tests (`tests/tools/health.test.ts`) — probes, masking, Next Steps section
- New: 4 browser action tests for hover, press\_key (with/without selector), select

---

## [0.8.2] — 2026-04-24

### Added
- **PDF extraction**: `novada_extract` now handles PDF URLs transparently — detects `Content-Type: application/pdf` and `.pdf` extension, extracts plain text + page count via pdf-parse. No new tool needed; works the same as HTML extraction.
- **Persistent browser sessions**: `novada_browser` now accepts a `session_id` parameter — reuse the same browser page (cookies, localStorage, login state) across multiple calls.
- **New browser actions**: `close_session` (explicitly release a named session) and `list_sessions` (see all active session IDs).
- **Session TTL**: Browser sessions expire after 10 minutes of inactivity with automatic cleanup on next access.
- **Claude plugin manifest**: `claude-plugin.json` created (local only, in .gitignore).
- **Token efficiency documentation**: `docs/TOKEN_EFFICIENCY.md` with benchmark table vs Bright Data (local only).
- **Quick Install section**: README.md now includes a Quick Install section for Claude Code.
- **PDF size cap**: PDFs larger than 10 MB are rejected with a helpful error message.

### Fixed
- **PDF detection in all fetch modes**: `extractSingle` previously only detected PDFs via `routeFetch`. Now also detects PDFs directly when `render="render"` or `render="static"` modes call `fetchWithRender`/`fetchViaProxy` directly.
- **PDF escalation guard**: Added `!html.startsWith("pdf_pages:")` guard to prevent unnecessary JS rendering escalation when PDF content is already extracted.
- **Browser mock missing `close` method**: `tests/tools/browser.test.ts` mock page now includes `close: vi.fn()` required by session cleanup.

### Tests
- 351 passing (was 326 in v0.8.1, +25 new tests)
- New: `tests/utils/pdf.test.ts` (13 tests — `isPdfResponse`, `extractPdf` size guard, mock-based text/metadata extraction)
- New: 8 session management tests in `tests/utils/browser.test.ts`
- New: 4 session tool tests in `tests/tools/browser.test.ts`

---

## [0.8.0] 2026-04-23

**10-tool MCP — full capability release.** Upgrades v0.6.7 (5 tools) to v0.8.0 (10 tools + smart routing + quality extraction).

### New Tools
- `novada_scrape` — structured data from 129 platforms via Scraper API
- `novada_proxy` — proxy connection strings (url/env/curl)
- `novada_verify` — fact-checking via multi-source search + evidence synthesis
- `novada_unblock` — forced JS render via Web Unblocker or Browser API CDP
- `novada_browser` — cloud browser automation via CDP (up to 20 chained actions)

### Smart Routing & Performance
- **Auto-escalation chain** — static → render → browser, with bot-challenge detection at each step
- **Race fetch** — Scraper API and direct fetch race in parallel; 866ms → 108ms latency
- **Domain registry** — 70-entry pre-routing table; known JS-heavy sites skip the static probe entirely
- **Session circuit breaker** — proxy availability cached per session

### Content Quality
- Content limit raised 8,000 → 25,000 chars with paragraph-boundary truncation
- Inline links (`[text](url)`), bold/italic/code preserved in markdown output
- Density scoring (simplified Mozilla Readability) for main content selection
- JSON-LD / schema.org structured data extraction (Product, Article, Event, Person, etc.)
- Bot challenge detection — Cloudflare, Akamai, Imperva signal coverage
- Extraction quality score 0–100 exposed as `quality:N` in metadata

### Field-Targeted Extraction
- `fields` param on `novada_extract` — `["price", "author", "rating"]` → `## Requested Fields` block
- Source priority: JSON-LD → regex patterns → key:value scan → not_found

### Tests
- 258 passing (was 66 in v0.5.0). Full unit coverage across all 10 tools + utilities.

### Known Blockers (account-level)
- `novada_search`, `novada_research`, `novada_verify`: SERP backend needs activation
- `novada_scrape`: Error 11006 — Scraper API product not yet activated on this account

---

## [1.1.0] 2026-04-23

### Added
- **Domain registry** (`src/utils/domains.ts`) — 70-entry lookup table mapping known domains to optimal fetch method (static/render/browser). Eliminates auto-detection probe for known sites. `lookupDomain(url)` checks exact match → www-stripped → subdomain fallback.
  - Static: github.com, wikipedia.org, stackoverflow.com, news.ycombinator.com, docs.python.org, npmjs.com, arxiv.org, 20+ news/blog domains
  - Render: amazon.* (all regions), twitter/x.com, youtube.com, linkedin.com, tiktok.com, walmart.com, bestbuy.com, airbnb.com, imdb.com, 20+ e-commerce domains
  - Browser: booking.com, glassdoor.com, ticketmaster.com, stubhub.com (fingerprinting-heavy)
- **Integrated into `novada_extract`** — when `render: "auto"`, registry entry is used as `effectiveMode`. Known render/browser domains skip the static probe entirely.
- **Field-targeted extraction** (`src/utils/fields.ts`) — `fields` param on `novada_extract`. Pass `["price", "author", "rating"]`, get `## Requested Fields` block in output.
  - Source priority: JSON-LD structured data → regex pattern matching → generic `key: value` scan → not_found
  - Built-in patterns: price (5 currency formats), date, author ("By X"), rating (X/5, X stars), availability (in/out of stock)
  - Each result tagged with source: `*(from schema)*`, `*(pattern)*`, or `—` for not found
- **`fields` added to `ExtractParamsSchema`** (`src/tools/types.ts`) — optional, max 20 fields

### Tests
- 258 passing (was 240). +18: domains (10), fields (8).

---

## [1.0.1] 2026-04-23

### Performance
- **Race proxy+direct** (`src/utils/http.ts`) — `fetchViaProxy` now starts Scraper API and direct fetch simultaneously. Saves ~400ms per call when Scraper API returns 404. Session circuit breaker caches result. Benchmark: 866ms → 108ms.

### Content Quality
- **Content limit** — `extractMainContent` raised from 8,000 → 25,000 chars. Paragraph-boundary truncation replaces mid-sentence cut.
- **Inline links** — `<a href>` now rendered as `[text](url)` in markdown body. Wikipedia: 0 → 165 inline links.
- **Bold/italic** — `<strong>/<b>` → `**text**`, `<em>/<i>` → `*italic*`, `<code>` → backtick inline.
- **Boilerplate removal** — table-layout nav selectors + `td[bgcolor]` cell removal. HN nav leak fixed.
- **`extractMainContent` accepts `baseUrl`** — inline links resolve to absolute URLs.

### Added — Content Intelligence
- **Density scoring** (`scoreCandidateElement`) — simplified Mozilla Readability algorithm in Cheerio. Scores `div/section/article/main` by `text_len × (1 - link_density) + heading_bonus + para_bonus`. Used as fallback when CSS selectors miss.
- **JSON-LD extraction** (`extractStructuredData`) — parses `<script type="application/ld+json">`. Supports Product (price, brand, rating, availability), Article/NewsArticle (headline, author, datePublished), Event, Person, Organization, WebPage. Priority-ordered by schema type.
- **Bot challenge detection** (`detectBotChallenge`) — Cloudflare (just a moment, cf-browser-verification, __cf_chl_opt), Akamai (_abck, bm_sz), Imperva (incap_ses), heuristic signals (tiny body + blank title). Auto-escalates to browser in `novada_extract`.
- **Extraction quality score** (`scoreExtraction`) — 0–100 per extraction. Factors: structured data (+30), content length, link density, headings, code blocks, render mode, bot challenge penalty. Exposed as `quality:N` in metadata line.
- **Structured data block** — `## Structured Data` section prepended to extract output when JSON-LD found.

### Tests
- 240 passing (was 222). +18 new: JSON-LD (7), density scoring (2), bot challenge (6), quality score (3).

---

## [1.0.0] 2026-04-23

### Added — Full 10-tool MCP
Merged `feature/full-capability-sdk`. Upgraded from v0.7.0 (5 tools) to v1.0.0 (10 tools).

**New tools:**
- `novada_scrape` — structured data from 129 platforms via Scraper API. Outputs: markdown/json/csv/html/xlsx.
- `novada_proxy` — proxy connection strings in url/env/curl format. Country, city, session_id targeting.
- `novada_verify` — fact-checking via multi-source search + evidence synthesis.
- `novada_unblock` — forced JS render via Web Unblocker or Browser API CDP. 50K char truncation.
- `novada_browser` — cloud browser automation via CDP (Playwright). Up to 20 chained actions: navigate, click, type, screenshot, snapshot, evaluate, wait, scroll.

**Smart routing** (`src/utils/router.ts`): static → render → browser auto-escalation. Cost metadata: low/medium/high per call.

**SDK export** (`src/sdk/index.ts`): `NovadaClient` class with typed methods for all 10 tools.

### Known Blockers (account-level, not code bugs)
- `novada_search`, `novada_research`, `novada_verify`: `scraper.novada.com/search` returns 404 — backend needs sync search endpoint.
- `novada_scrape`: Error 11006 — Scraper API product not activated on this account.

### Functional Test Results (47 real API calls, 2026-04-23)
| Tool | Pass Rate | Notes |
|------|-----------|-------|
| novada_extract | 4/5 (80%) | JSON rejection correct |
| novada_crawl | 4/4 (100%) | |
| novada_map | 5/5 (100%) | |
| novada_proxy | 6/6 (100%) | |
| novada_unblock | 4/4 (100%) | Steam+Amazon bypassed; Booking.com needs browser |
| novada_browser | 4/4 (100%) | CDP healthy, 5.6–9.2s/session |
| novada_search | 0/5 | SERP backend blocked |
| novada_research | 0/4 | Depends on search |
| novada_verify | 0/5 | Depends on search |
| novada_scrape | 0/4 | Account activation needed |

---

## [0.6.7] — 2026-04-20

### Added
- **Smart routing** in `novada_extract` and `novada_crawl`: auto-escalates from static → render (Web Unblocker) → Browser API when JS-heavy content detected
- **`novada_proxy` tool** (6th tool): returns proxy credentials in `url`, `env`, or `curl` format for use in HTTP clients
- **Browser API** via `playwright-core`: set `NOVADA_BROWSER_WS=wss://...` to enable full CDP-controlled browser rendering
- **Research source extraction**: `novada_research` now fetches top 3 sources in full — not just snippets
- **TypeScript SDK**: `NovadaClient` class exported from `novada-search/sdk` with typed methods
- **`render` param** on `novada_extract` and `novada_crawl`: `auto` (default), `static`, `render`, `browser`
- **Multi-credential support**: `NOVADA_BROWSER_WS`, `NOVADA_PROXY_USER/PASS/ENDPOINT` env vars
- **nova CLI**: `proxy` subcommand + `--render` flag on extract/crawl

### Fixed
- `novada_extract` / `novada_crawl` now detect and handle JS-heavy sites (Cloudflare, SPAs, React apps) instead of silently returning empty shells
- `novada_research` now returns actual source content, not just URL snippets

### Changed
- All tool descriptions updated for agent-optimal clarity (problem-first, not product-first)

## [0.6.0] - 2026-04-10

### Added
- **novada_map** tool — fast URL discovery via BFS crawl without content extraction. Filter results by search term.
- **Zod validation** — all tool parameters validated with Zod schemas. Clear error messages for invalid inputs.
- **cheerio HTML parsing** — replaced regex-based HTML extraction with cheerio for reliable content extraction from complex pages.
- **Structured error classification** — errors categorized as INVALID_API_KEY, RATE_LIMITED, URL_UNREACHABLE, API_DOWN with retry guidance.
- **Rich tool descriptions** — each tool now includes "Best for", "Not recommended for", "Common mistakes", usage examples, and return descriptions.
- **cleanParams utility** — removes empty values before API calls.
- **extractLinks function** — cheerio-based link extraction with deduplication and relative URL resolution.
- **CHANGELOG.md** and **.env.example** files.
- 51 new tests (117 total, up from 66).
- **Tool function tests** — mocked axios tests for novadaSearch, novadaExtract, novadaResearch covering success, error, and edge case paths.
- **URL scheme validation** — only HTTP/HTTPS URLs accepted. Blocks file://, ftp://, localhost, and RFC 1918 private IP ranges (SSRF protection).
- **Input schemas generated from Zod** — tool inputSchema now auto-generated via zod-to-json-schema, eliminating schema drift.
- **Failure reporting** — research tool now reports failed search count in output.

### Changed
- Tool descriptions rewritten to follow Firecrawl pattern with agent guidance.
- Validation errors now return Zod's structured error messages instead of generic strings.
- HTML content extraction now handles tables, blockquotes, and code blocks correctly.
- Error responses include error code, retry guidance, and documentation URL.
- SIGINT handler for graceful shutdown.
- Proxy fallback now logs a warning when falling back to direct fetch.
- HTML content selector threshold raised from 100 to 200 chars (reduces false matches).
- HTML truncation for `format: "html"` now cuts at tag boundaries instead of mid-tag.
- Relative URL resolution now uses `new URL(href, base)` for all path types.

### Fixed
- **SECURITY**: Upgraded axios to >= 1.15.0 to patch critical SSRF vulnerability (GHSA-3p68-rc4w-qgx5).
- **SECURITY**: API keys stripped from all error messages via `sanitizeMessage()` — prevents credential leaks in error responses.
- **SECURITY**: Proxy 401/403 errors no longer silently swallowed — auth failures are now re-thrown instead of falling back to direct fetch.
- HTML parser no longer fails on deeply nested divs or encoded entities.
- Link extraction now handles relative URLs and protocol-relative URLs (`//`) correctly.
- Table cell content no longer duplicated in markdown output.
- Map tool seed URL now normalized in dedup set (prevents duplicate seed in output).
- Map and crawl tools now filter discovered links through `isContentLink` (skip assets, auth pages).
- cleanParams utility now actually wired into search tool (was previously dead code).

## [0.5.0] - 2026-03-29

### Added
- Initial release with novada_search, novada_extract, novada_crawl, novada_research tools.
- Proxy infrastructure integration (100M+ IPs, 195 countries).
- Multi-engine search (Google, Bing, DuckDuckGo, Yahoo, Yandex).
- BFS/DFS crawling with concurrent page fetching.
- Exponential backoff retry logic.
- 66 unit tests.
