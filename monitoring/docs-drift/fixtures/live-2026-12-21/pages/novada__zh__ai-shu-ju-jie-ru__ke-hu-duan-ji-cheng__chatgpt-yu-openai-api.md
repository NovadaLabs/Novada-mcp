> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/chatgpt-yu-openai-api.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# ChatGPT 与 OpenAI API

<img src="https://cdn.jsdelivr.net/npm/simple-icons@latest/icons/openai.svg" alt="OpenAI 标志" height="48" width="48">

## ChatGPT 与 OpenAI API

可通过两种不同方式，将 Novada 托管 MCP 服务器接入 OpenAI 产品：在 ChatGPT 应用中创建 **Developer Mode 自定义连接器**，或在自有代码中将 Novada 配置为 **OpenAI Responses API 的远程 MCP 工具**。两种方式均使用相同的端点和同一个 `NOVADA_API_KEY`。

### 获取 API 密钥

在 [novada.com](https://novada.com/) 免费注册账户。新用户可获得 10 美元采集额度，无需绑定银行卡。前往 [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/) 复制密钥；本节介绍的所有 Novada 集成都使用同一个 `NOVADA_API_KEY`。

{% hint style="info" %}
以下两种方式都**受账户条件限制**：ChatGPT 连接器要求使用符合条件的付费 ChatGPT 账户，并通过 Web 界面完成配置；Responses API 工具则需要自有 `OPENAI_API_KEY`，并实际发起一次模型请求。以下指引依据 OpenAI 当前官方文档，并结合 Novada 生产端点的实际行为进行了交叉核对。
{% endhint %}

### 配置 ChatGPT Developer Mode（自定义连接器）

需要使用 ChatGPT **Plus、Pro、Business、Enterprise 或 Education** 账户，并已启用 Developer Mode。对于 Business 或 Enterprise 账户，管理员可能还需要先在 Workspace Settings 中允许使用该功能。

{% stepper %}
{% step %}

### 启用 Developer Mode

前往 Settings → **Security and login**，启用 **Developer Mode**。
{% endstep %}

{% step %}

### 创建 Developer Mode 应用

打开 ChatGPT **Plugins**，点击 **+**，创建一个 Developer Mode 应用，并将其指向远程 MCP URL。
{% endstep %}

{% step %}

### 配置服务器

Server URL 填写 `https://mcp.novada.com/mcp?apikey=<NOVADA_API_KEY>`，Authentication 选择 **No Authentication**。ChatGPT 连接器界面没有专门填写原始 API 密钥或 Bearer 凭据的字段，因此密钥需要直接写入 URL；此时该 URL 本身即为访问凭据。
{% endstep %}

{% step %}

### 启用应用

应用会显示在 **Drafts** 下。可在每个对话的输入区中，通过 Developer Mode 工具启用该应用。
{% endstep %}
{% endstepper %}

Developer Mode 不会将可用工具限制为 `search` 和 `fetch`。该限制仅适用于非 Developer Mode 场景，例如 Deep Research 模式。启用连接器后，可以使用 Novada 提供的所有工具，包括写入类操作。

### 配置 OpenAI Responses API（远程 MCP 工具）

需要一个标准 `OPENAI_API_KEY`，以及支持 `mcp` 工具类型的 Responses API 模型。此能力仅适用于 Responses API；旧版 Chat Completions API 不支持 `mcp` 工具类型。

```json
{
  "type": "mcp",
  "server_label": "novada",
  "server_url": "https://mcp.novada.com/mcp?apikey=<NOVADA_API_KEY>",
  "require_approval": "never"
}
```

完整请求示例：

```bash
curl https://api.openai.com/v1/responses \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -d '{
    "model": "<a Responses-API model that supports the mcp tool type>",
    "tools": [{
      "type": "mcp",
      "server_label": "novada",
      "server_url": "https://mcp.novada.com/mcp?apikey=<NOVADA_API_KEY>",
      "require_approval": "never"
    }],
    "input": "Use novada_search to look up ..."
  }'
```

`require_approval` 也可以设置为 `"always"`，或使用对象将 `"never"` 限定到指定 `tool_names`。可选字段还包括 `authorization`、`allowed_tools`、`server_description` 和 `defer_loading`。其中，`authorization` 可用于向 MCP 服务器发送 OAuth 风格的 Bearer 凭据，作为将 API 密钥直接写入 `server_url` 的替代方式。

### 验证连接

**Developer Mode 连接器：**&#x5728;对话输入区的 Developer Mode 工具中选择 Novada，并让 ChatGPT 在 Web 上查询信息。如果返回真实结果，而不是错误提示，则表示连接器身份验证成功，且可以访问 Novada 约 30 个工具。

**Responses API：**&#x8FD0;行上述 `curl` 请求，并将 `input` 改为类似 `"Use novada_setup to confirm the connection"` 的内容。成功的响应会包含引用实时钱包余额的工具调用结果；这与本节其他集成用于验证连接的信号一致。
