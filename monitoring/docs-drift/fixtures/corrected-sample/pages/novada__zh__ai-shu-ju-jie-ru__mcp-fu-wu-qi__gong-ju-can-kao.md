> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/gong-ju-can-kao.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# 工具参考

Novada MCP 在本地版提供 **37 个工具**，在托管版默认提供 **29 个工具**。以下工具均通过 `novada_discover` 实时获取。每个 API 密钥都可以使用其所连接服务器上的全部工具，无需开通额外等级或预先启用工具组。

## 仅本地版提供的工具

以下 8 个工具在托管服务器（`mcp.novada.com`）上不可用。如需使用，请通过[本地服务器](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/ben-di-kuai-su-ru-men.md)连接。托管服务器无法启用这些工具。托管服务器默认列出全部 29 个托管工具；如需加载更少的工具，可以在 URL 后添加 `?groups=core` 或 `?tools=search,extract`。

| 工具                       | 说明                                  |
| ------------------------ | ----------------------------------- |
| `novada_browser`         | 在云端浏览器中执行交互式浏览器自动化操作。               |
| `novada_browser_flow`    | 为同一浏览器运行环境提供简化的操作序列 API。            |
| `novada_site_copy`       | 将整个文档站点复制到本地，每个页面保存为一个 Markdown 文件。 |
| `novada_ip_whitelist`    | 管理住宅代理和静态 ISP 代理产品的 IP 白名单。         |
| `novada_capture_apikey`  | 获取或重置 Capture API 密钥。               |
| `novada_session_stats`   | 返回当前进程的会话工具调用次数和最近调用记录。             |
| `novada_search_feedback` | 记录实际有效的搜索结果，用于改进后续结果排序。             |
| `novada_verify`          | 通过三组并行搜索核验一条事实性说法，并返回结论。            |

`novada_static_ip_mgmt` 在托管服务器上仅支持 `list` 和 `export` 操作。开通和续订静态 IP 需要使用本地服务器。

## 内容获取

| 工具                       | 说明                                                        |
| ------------------------ | --------------------------------------------------------- |
| `novada_search`          | 通过 Google、DuckDuckGo 或 Yandex 执行 Web 搜索，支持地理位置、时间范围和域名筛选。 |
| `novada_extract`         | 从单个 URL 中提取正文、标题、链接和结构化字段，也支持单批次处理最多 10 个 URL。            |
| `novada_crawl`           | 使用广度优先或深度优先策略抓取网站，支持配置抓取深度以及路径包含/排除规则。                    |
| `novada_research`        | 执行多步骤研究：并行发起 3 至 10 个 SERP 查询、对来源去重，并提取排名靠前结果的完整正文。       |
| `novada_map`             | 发现网站 URL 而不提取正文。优先读取 sitemap.xml，无法获取时回退为站点抓取。            |
| `novada_site_copy`       | 将整个文档站点复制到本地，每个页面保存为一个 Markdown 文件。                       |
| `novada_search_feedback` | 记录实际有效的搜索结果，用于改进后续结果排序。                                   |

## 结构化采集与验证

| 工具                         | 说明                                                           |
| -------------------------- | ------------------------------------------------------------ |
| `novada_scrape`            | 从 Amazon、TikTok、LinkedIn、YouTube 等 16 个平台获取结构化数据，支持约 87 种操作。 |
| `novada_scrape_amazon`     | 通过预定义操作获取 Amazon 商品、评论、卖家和畅销榜数据。                             |
| `novada_scrape_google`     | 获取 Google Web 搜索、AI Mode、地图、购物、招聘、酒店和视频结果。                   |
| `novada_scrape_bing`       | 获取 Bing Web、视频、新闻和购物搜索结果页数据。                                 |
| `novada_scrape_duckduckgo` | 获取 DuckDuckGo Web 搜索结果页数据。                                   |
| `novada_scrape_yandex`     | 获取 Yandex Web 搜索结果页数据，并支持选择顶级域名。                             |
| `novada_scrape_youtube`    | 获取视频和频道元数据、字幕及评论，并支持下载视频或音频。                                 |
| `novada_scrape_instagram`  | 获取用户主页、帖子、Reels 和评论数据。                                       |
| `novada_scrape_facebook`   | 获取公开主页、帖子、评论和活动数据。                                           |
| `novada_scrape_tiktok`     | 获取用户主页、按话题标签或发现页筛选的帖子，以及单个视频数据。                              |
| `novada_scrape_x`          | 获取单条帖子，或通过用户名和 URL 查询用户主页。                                   |
| `novada_scrape_walmart`    | 通过关键词、分类 URL、SKU、邮政编码或商品 URL 获取商品数据。                         |
| `novada_scrape_linkedin`   | 通过筛选条件或搜索 URL 获取职位列表，并通过 URL 获取公司信息。                         |
| `novada_scrape_github`     | 通过 URL 获取代码仓库详情，或从搜索结果 URL 获取仓库列表。                           |
| `novada_scrape_perplexity` | 通过 URL 或原始搜索词获取 Perplexity 针对查询生成的回答。                        |
| `novada_ai_monitor`        | 搜索 AI 公司域名下已被索引的公开页面，分析品牌提及情况和情感倾向。                          |
| `novada_monitor`           | 持续检测页面变化，包括价格、库存状态或完整正文差异。                                   |
| `novada_verify`            | 通过支持、质疑和事实核查三个并行搜索角度验证事实性陈述，并返回结论。                           |

## 代理

| 工具             | 说明                                      |
| -------------- | --------------------------------------- |
| `novada_proxy` | 为自有 HTTP 客户端提供住宅、ISP、数据中心、移动、静态或独享代理凭据。 |

## 浏览器与渲染

| 工具                    | 说明                                             |
| --------------------- | ---------------------------------------------- |
| `novada_browser`      | 执行交互式浏览器自动化，包括导航、点击、输入、截图、运行 JavaScript、等待和滚动。 |
| `novada_browser_flow` | 基于同一浏览器能力提供简化的连续操作流程 API。                      |

## 账户与计费

| 工具                            | 说明                                    |
| ----------------------------- | ------------------------------------- |
| `novada_account`              | 通过一次控制台调用获取钱包余额、套餐配额、采集日志和功能权限。       |
| `novada_proxy_account_create` | 创建代理子账户。此操作会写入数据，执行前需要确认。             |
| `novada_proxy_account_list`   | 列出指定产品的代理子账户。                         |
| `novada_ip_whitelist`         | 管理住宅代理和静态 ISP 代理产品的 IP 白名单。           |
| `novada_capture_apikey`       | 获取或重置 Capture API 密钥。重置前需要确认。         |
| `novada_static_ip_mgmt`       | 开通、续订、导出或列出静态 ISP IP。在托管服务器上仅支持列出和导出。 |

## 状态检查与工具发现

| 工具                     | 说明                                  |
| ---------------------- | ----------------------------------- |
| `novada_discover`      | 实时列出所有可用工具的名称、说明、类别和状态；本页内容即来源于此工具。 |
| `novada_setup`         | 执行接入检查，验证 API 密钥并显示后续步骤。            |
| `novada_session_stats` | 返回当前进程中每个会话的工具调用次数和近期调用记录。          |
