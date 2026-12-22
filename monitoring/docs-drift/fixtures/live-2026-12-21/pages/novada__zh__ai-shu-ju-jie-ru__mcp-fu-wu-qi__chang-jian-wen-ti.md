> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/chang-jian-wen-ti.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# 常见问题

以下是连接 Novada MCP 服务器时最常见的问题。

<details>

<summary>什么是 Novada MCP？</summary>

Novada MCP 是一项模型上下文协议服务器，可让 AI 智能体和助手实时使用 Novada 的 Web 基础设施能力，包括搜索、提取、抓取、研究、覆盖 16 个平台的结构化采集、监测，以及代理与浏览器资源配置。所有能力均通过一个 API 密钥访问。

</details>

<details>

<summary>每个工具都需要单独的密钥吗？</summary>

不需要。一个 `NOVADA_API_KEY` 即可对全部工具进行身份验证（本地版 37 个，托管版默认 29 个），无需配置单独的产品密钥或区域。

</details>

<details>

<summary>是否提供免费额度？</summary>

新账户无需绑定银行卡即可获得 10 美元免费采集额度，并可用于所有工具。

</details>

<details>

<summary>应该使用本地模式还是托管模式？</summary>

大多数情况下建议使用[托管模式](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/tuo-guan-kuai-su-ru-men.md)：无需安装任何东西，并且支持 OAuth 授权。如果你需要浏览器自动化、整站复制、静态 IP 开通和续费，请使用[本地模式](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/ben-di-kuai-su-ru-men.md)，这些功能托管服务器不提供。

</details>

<details>

<summary>是否需要启用工具组或开通 Pro 等级？</summary>

不需要。每个 API 密钥默认启用其所连接服务器上的全部工具，无需预先申请权限。

</details>

<details>

<summary>在哪里获取 API 密钥？</summary>

登录 Novada 账户控制台，然后前往 API 密钥页面获取。

</details>

<details>

<summary>为什么首次工具调用较慢？</summary>

这是正常现象。客户端需要解析 `npx novada-mcp` 并建立连接，同一会话中的后续调用会更快。如果调用始终较慢，请参阅[托管 MCP 故障排查](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/tuo-guan-gu-zhang-pai-cha.md)，检查可能的网络问题。

</details>

<details>

<summary>什么是 TOON？是否必须使用？</summary>

TOON 是 `novada_scrape` 及相关工具支持的一种可选紧凑输出格式，可以减少大型、结构一致的结果集所占用的 Token。详情请参阅[TOON 格式](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/toon-ge-shi.md)。常规使用无需启用，它主要用于优化大批量调用。

</details>
