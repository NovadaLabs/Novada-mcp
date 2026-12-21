> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/mcp-server/tools-reference.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# Tools reference

Novada MCP provides **37 tools** on the local server and **29 tools** by default on the hosted server. The tools below are discovered live through `novada_discover`. Every API key can use all the tools available on its connection; no additional tier or tool group must be activated first.

## Tools available only on the local server

These 8 tools are not available on the hosted server (`mcp.novada.com`). To use them, connect through the [local server](https://developer.novada.com/novada/ai/mcp-server/local-quickstart.md). You can't enable them on the hosted server. The hosted server lists all 29 hosted tools by default; to load fewer, add `?groups=core` or `?tools=search,extract` to the URL.

| Tool                     | Description                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------- |
| `novada_browser`         | Automates interactive browser actions in a cloud browser.                             |
| `novada_browser_flow`    | Provides a simplified action-sequence API for the same browser runtime.               |
| `novada_site_copy`       | Copies an entire documentation site to disk as one Markdown file per page.            |
| `novada_ip_whitelist`    | Manages the proxy IP whitelist for Residential and Static ISP products.               |
| `novada_capture_apikey`  | Retrieves or resets the Capture API key.                                              |
| `novada_session_stats`   | Returns per-session tool-call counts and recent call history for the current process. |
| `novada_search_feedback` | Records which search results were useful to improve future ranking.                   |
| `novada_verify`          | Validates a factual claim through three parallel searches and returns a verdict.      |

`novada_static_ip_mgmt` is available on the hosted server for the `list` and `export` actions only. Opening and renewing static IPs requires the local server.

## Content retrieval

| Tool                     | Description                                                                                                                             |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `novada_search`          | Searches the web through Google, DuckDuckGo, or Yandex with geographic, time-range, and domain filters.                                 |
| `novada_extract`         | Extracts main content, title, links, and structured fields from one URL or a batch of up to 10 URLs.                                    |
| `novada_crawl`           | Crawls a site with breadth-first or depth-first traversal, configurable depth, and include or exclude path filters.                     |
| `novada_research`        | Runs multi-step research with 3–10 parallel SERP queries, source deduplication, and full-content extraction from the strongest results. |
| `novada_map`             | Discovers site URLs without extracting content. It checks `sitemap.xml` first and falls back to crawling.                               |
| `novada_site_copy`       | Copies an entire documentation site to disk as one Markdown file per page.                                                              |
| `novada_search_feedback` | Records which search results were useful to improve future ranking.                                                                     |

## Structured scraping and verification

| Tool                       | Description                                                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `novada_scrape`            | Returns structured data from 16 platforms through approximately 87 operations, including Amazon, TikTok, LinkedIn, and YouTube. |
| `novada_scrape_amazon`     | Retrieves Amazon products, reviews, sellers, and bestseller lists through predefined operations.                                |
| `novada_scrape_google`     | Retrieves Google Web Search, AI Mode, Maps, Shopping, Jobs, Hotels, and Videos results.                                         |
| `novada_scrape_bing`       | Retrieves Bing web, video, news, and shopping search results.                                                                   |
| `novada_scrape_duckduckgo` | Retrieves DuckDuckGo web search results.                                                                                        |
| `novada_scrape_yandex`     | Retrieves Yandex web search results with top-level domain selection.                                                            |
| `novada_scrape_youtube`    | Retrieves YouTube video and channel metadata, transcripts, and comments, and supports video or audio downloads.                 |
| `novada_scrape_instagram`  | Retrieves Instagram profiles, posts, Reels, and comments.                                                                       |
| `novada_scrape_facebook`   | Retrieves public Facebook profiles, posts, comments, and events.                                                                |
| `novada_scrape_tiktok`     | Retrieves TikTok profiles, posts by hashtag or discovery page, and individual videos.                                           |
| `novada_scrape_x`          | Retrieves an individual post or a profile by username or URL.                                                                   |
| `novada_scrape_walmart`    | Retrieves Walmart products by keyword, category URL, SKU, ZIP code, or product URL.                                             |
| `novada_scrape_linkedin`   | Retrieves job listings by filters or search URL, and company information by URL.                                                |
| `novada_scrape_github`     | Retrieves repository details by URL or repository listings from a search-results URL.                                           |
| `novada_scrape_perplexity` | Retrieves Perplexity's generated answer for a URL or raw search query.                                                          |
| `novada_ai_monitor`        | Searches indexed public pages on AI-company domains for brand mentions and sentiment.                                           |
| `novada_monitor`           | Detects page changes over time, including price, availability, and full-content differences.                                    |
| `novada_verify`            | Validates a factual claim through three parallel searches — supporting, skeptical, and fact-checking — and returns a verdict.   |

## Proxy

| Tool           | Description                                                                                                     |
| -------------- | --------------------------------------------------------------------------------------------------------------- |
| `novada_proxy` | Returns residential, ISP, datacenter, mobile, static, or dedicated proxy credentials for your own HTTP clients. |

## Browser and rendering

| Tool                  | Description                                                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `novada_browser`      | Automates interactive browser actions including navigation, clicks, typing, screenshots, JavaScript execution, waits, and scrolling. |
| `novada_browser_flow` | Provides a simplified action-sequence API for the same browser runtime.                                                              |

## Account and billing

| Tool                          | Description                                                                                                      |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `novada_account`              | Returns wallet balance, plan quotas, capture logs, and entitlements in one dashboard call.                       |
| `novada_proxy_account_create` | Creates a proxy sub-account. This is a write action and requires confirmation.                                   |
| `novada_proxy_account_list`   | Lists proxy sub-accounts for a product.                                                                          |
| `novada_ip_whitelist`         | Manages the proxy IP whitelist for Residential and Static ISP products.                                          |
| `novada_capture_apikey`       | Retrieves or resets the Capture API key. Resetting requires confirmation.                                        |
| `novada_static_ip_mgmt`       | Opens, renews, exports, or lists static ISP IPs. On the hosted server, only listing and exporting are available. |

## Health and discovery

| Tool                   | Description                                                                                                                |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `novada_discover`      | Lists all available tools with their names, descriptions, categories, and statuses. This page is based on its live output. |
| `novada_setup`         | Runs an onboarding check, validates the API key, and displays next steps.                                                  |
| `novada_session_stats` | Returns per-session tool-call counts and recent call history for the current process.                                      |
