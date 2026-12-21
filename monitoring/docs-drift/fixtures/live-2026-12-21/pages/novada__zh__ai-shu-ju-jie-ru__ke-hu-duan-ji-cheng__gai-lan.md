> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/gai-lan.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# 概览

Novada 托管 MCP 服务器可接入编程智能体、IDE、智能体编排框架和聊天平台。无论使用哪种客户端，API 密钥和可用工具均保持一致。请根据当前使用的客户端，选择对应的已验证配置步骤。

## 编程智能体与 IDE

### Claude Code

通过一条 `claude mcp add` 命令使用 Streamable HTTP 完成连接，无需手动编辑配置文件。

{% content-ref url="/pages/523b6c21e2f6a05276a4afa6887c4403c834bd67" %}
[Claude Code](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/claude-code.md)
{% endcontent-ref %}

### Claude Desktop

Claude Desktop 只能启动本地进程，因此需要通过 `mcp-remote` 代理连接远程 MCP 服务器。

{% content-ref url="/pages/6aef0c68072f75adda929fd137b44044551c7f63" %}
[Claude Desktop](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/claude-desktop.md)
{% endcontent-ref %}

### Cursor

原生支持远程 MCP。在项目级或全局 `mcp.json` 中添加 `url` 配置即可。

{% content-ref url="/pages/2a7a4eba299870ef5ac55509776fc11583980191" %}
[Cursor](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/cursor.md)
{% endcontent-ref %}

### VS Code

通过 `.vscode/mcp.json` 接入 Copilot Chat 的智能体模式，请注意顶层配置键应使用 `servers`。

{% content-ref url="/pages/e76b651414c6f3af73b834e891e7861dfe0526c9" %}
[VS Code](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/vs-code.md)
{% endcontent-ref %}

### Windsurf

通过 Cascade 的全局配置接入，远程服务器字段应使用 `serverUrl`，而不是 `url`。

{% content-ref url="/pages/ab071b9c6b37a5be13dd94809f634a9ce8b09c7e" %}
[Windsurf](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/windsurf.md)
{% endcontent-ref %}

## 智能体框架

### LangChain

使用 `langchain-mcp-adapters` 提供的 `MultiServerMCPClient`，其中 `transport` 的值为 `streamable_http`。

{% content-ref url="/pages/3cda25692fa78c8ec53478c7efa9dca0d7d1ea3a" %}
[LangChain](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/langchain.md)
{% endcontent-ref %}

### LlamaIndex

使用 `llama-index-tools-mcp` 提供的 `BasicMCPClient`。客户端会自动识别 Streamable HTTP，无需显式指定传输方式。

{% content-ref url="/pages/f5c0cb69a9ff0b90cdcef61ae1996c6310794bd7" %}
[LlamaIndex](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/llamaindex.md)
{% endcontent-ref %}

### CrewAI

使用 `crewai-tools` 提供的 `MCPServerAdapter`。需同时安装 `mcpadapt`，其中 `transport` 的值为 `streamable-http`。

{% content-ref url="/pages/7f0df9bbabd48bf4051ec8a4c08a95d583671f87" %}
[CrewAI](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/crewai.md)
{% endcontent-ref %}

### OpenAI Agents SDK

使用 `MCPServerStreamableHttp` 连接并列出工具，此过程无需调用 OpenAI 大语言模型 API。

{% content-ref url="/pages/55ff5d067ff139b8623f95c5f17a5112a8edaf7c" %}
[OpenAI Agents SDK](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/openai-agents-sdk.md)
{% endcontent-ref %}

## 自动化与聊天平台

### n8n

使用 MCP Client Tool 节点，并将传输方式设置为 **HTTP Streamable**，不要使用旧版默认的 SSE。

{% content-ref url="/pages/0ccc1edc0c500f00f005f3b4d689094fe82a1cc3" %}
[n8n](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/n8n.md)
{% endcontent-ref %}

### ChatGPT 与 OpenAI API

可在 ChatGPT 中添加 Developer Mode 自定义连接器，或在 Responses API 中将 Novada 配置为远程 `mcp` 工具。

{% content-ref url="/pages/80a32ddf6871e879fc78080022b3031544306416" %}
[ChatGPT 与 OpenAI API](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/chatgpt-yu-openai-api.md)
{% endcontent-ref %}
