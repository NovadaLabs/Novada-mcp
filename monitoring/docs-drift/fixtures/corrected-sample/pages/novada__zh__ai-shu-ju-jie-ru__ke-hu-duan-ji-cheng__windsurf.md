> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/windsurf.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# Windsurf

<img src="https://cdn.simpleicons.org/windsurf" alt="Windsurf 标志" height="48" width="48">

## Windsurf

Windsurf 的 Cascade 面板通过全局配置中的 `serverUrl` 字段连接远程 MCP 服务器。使用一个 `NOVADA_API_KEY`，即可通过 Streamable HTTP 接入 Novada，无需管理本地进程。

### 获取 API 密钥

在 [novada.com](https://novada.com/) 免费注册账户。新用户可获得 10 美元采集额度，无需绑定银行卡。前往 [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/) 复制密钥；本节介绍的所有 Novada 集成都使用同一个 `NOVADA_API_KEY`。

### 配置

编辑 `~/.codeium/windsurf/mcp_config.json`：

```json
{
  "mcpServers": {
    "novada": {
      "serverUrl": "https://mcp.novada.com/mcp",
      "headers": { "Authorization": "Bearer your_key" }
    }
  }
}
```

退出并重新打开 Windsurf，使配置生效。

{% hint style="info" %}
Windsurf 为远程 HTTP 服务器使用 `serverUrl`，而不是 `url`。直接粘贴 Cursor 的配置会失败，且不会显示错误信息。Cascade 对所有已连接服务器的启用工具总数上限为 100 个；Novada 约有 30 个工具，因此仍可同时接入其他服务器。
{% endhint %}

### 验证连接

打开 Cascade 的 MCP 设置面板。Novada 应显示为已连接，并在下方列出约 30 个工具。让 Cascade 运行 `novada_setup`；如果返回实时钱包余额，则表示 API 密钥有效。
