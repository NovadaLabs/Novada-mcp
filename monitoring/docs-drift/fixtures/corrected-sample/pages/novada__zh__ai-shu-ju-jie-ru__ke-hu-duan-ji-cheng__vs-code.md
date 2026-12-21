> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/vs-code.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# VS Code

<img src="https://cdn.jsdelivr.net/npm/simple-icons@latest/icons/visualstudiocode.svg" alt="Visual Studio Code 标志" height="48" width="48">

## VS Code

VS Code 的 Copilot Chat 智能体模式通过 `.vscode/mcp.json` 连接远程 MCP 服务器。使用一个 `NOVADA_API_KEY`，即可通过 Streamable HTTP 接入 Novada。

### 获取 API 密钥

在 [novada.com](https://novada.com/) 免费注册账户。新用户可获得 10 美元采集额度，无需绑定银行卡。前往 [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/) 复制密钥；本节介绍的所有 Novada 集成都使用同一个 `NOVADA_API_KEY`。

### 配置

在 `.vscode/mcp.json` 中添加以下内容：

```json
{
  "servers": {
    "novada": {
      "type": "http",
      "url": "https://mcp.novada.com/mcp",
      "headers": { "Authorization": "Bearer your_key" }
    }
  }
}
```

{% hint style="warning" %}
VS Code 的顶层配置键是 `servers`，不是 `mcpServers`。如果直接粘贴 Cursor 或 Claude Desktop 使用的 `mcpServers` 配置，VS Code 会静默忽略且不显示错误。远程服务器还必须包含 `"type": "http"`；省略该字段同样会导致配置被静默忽略。
{% endhint %}

### 验证连接

打开 Copilot Chat，切换到 Agent 模式，并在工具列表中确认存在约 30 个 Novada 工具。也可以从 Command Palette 运行 **MCP: List Servers**，直接检查连接状态，或让智能体调用 `novada_setup`。
