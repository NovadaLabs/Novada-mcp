> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/n8n.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# n8n

<img src="https://cdn.simpleicons.org/n8n" alt="n8n 标志" height="48" width="48">

## n8n

n8n 的 **MCP Client Tool** 节点（`n8n-nodes-langchain.toolmcp`）可让 AI Agent 工作流使用一个 `NOVADA_API_KEY`，通过 Streamable HTTP 调用 Novada 托管 MCP 服务器。

### 获取 API 密钥

在 [novada.com](https://novada.com/) 免费注册账户。新用户可获得 10 美元采集额度，无需绑定银行卡。前往 [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/) 复制密钥；本节介绍的所有 Novada 集成都使用同一个 `NOVADA_API_KEY`。

{% hint style="warning" %}
该节点默认或旧版的 **Server Transport: SSE** 模式会在连接 Novada 时一直等待。Novada 使用现代的单端点 Streamable HTTP 服务器；发送带有 `Accept: text/event-stream` 的普通 `GET` 请求时，服务器会返回 `HTTP 200` 后持续保持连接，但不会主动推送 SSE 数据。请改用 **Server Transport: HTTP Streamable**。该选项自节点版本 1.1 起提供，详见 [n8n PR #15454](https://github.com/n8n-io/n8n/pull/15454)。
{% endhint %}

### 配置

{% stepper %}
{% step %}

#### 添加 MCP Client Tool 节点

在包含 AI Agent 的工作流中添加 **MCP Client Tool** 节点，节点版本需为 1.1 或更高版本。
{% endstep %}

{% step %}

#### 选择传输方式

**Server Transport：**&#x9009;择 `HTTP Streamable`，不要使用默认的 `SSE`。
{% endstep %}

{% step %}

#### 配置端点和身份验证

**Endpoint / URL：**&#x586B;写 `https://mcp.novada.com/mcp?apikey=<NOVADA_API_KEY>`，并将 **Authentication** 设置为 `None`。此方式会直接通过 URL 传递 API 密钥。

也可以填写不带参数的 URL `https://mcp.novada.com/mcp`，将 **Authentication** 设置为 `Bearer`，并把 Novada API 密钥填入凭据值。经直接连接生产端点验证，这两种方式均可正常使用。
{% endstep %}

{% step %}

#### 选择工具

**Tools to Include：**&#x9009;择 `All`。Novada 通过该方式提供约 30 个工具；也可以仅选择指定的 `novada_*` 工具。
{% endstep %}
{% endstepper %}

### 验证连接

保存节点并运行工作流，然后打开执行日志。连接成功时，可看到 AI Agent 调用 `novada_*` 工具并收到 JSON 结果，而不是出现超时。还可以通过连接过程是否一直等待来确认节点使用了正确的传输方式。如果连接一直没有响应，请重新打开节点并再次选择 **HTTP Streamable**。[n8n#24967](https://github.com/n8n-io/n8n/issues/24967) 记录了一个尚未解决的问题：传输方式下拉选项可能在未提示的情况下保存失败。

{% hint style="info" %}
本页内容**已完成配置验证，但未进行运行时测试**。验证期间没有可用的 n8n 运行实例，因此未能端到端执行该节点。上述指引依据 n8n 当前关于 MCP Client Tool 节点的官方文档、已合并且引入 HTTP Streamable 支持的 PR，以及对 `mcp.novada.com` 生产端点的直接 HTTP 探测结果。探测确认该端点要求使用 HTTP Streamable，而不是旧版 SSE。
{% endhint %}
