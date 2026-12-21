> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/claude-desktop.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# Claude Desktop

<img src="https://cdn.simpleicons.org/anthropic" alt="Anthropic 标志" height="48" width="48">

## Claude Desktop

Claude Desktop 只能以本地进程方式启动 MCP 服务器。要连接 Novada 托管端点，需要借助社区提供的 [`mcp-remote`](https://www.npmjs.com/package/mcp-remote) 代理。整个过程只需一个 `NOVADA_API_KEY`，无需自行部署服务器。

### 获取 API 密钥

在 [novada.com](https://novada.com/) 免费注册账户。新用户可获得 10 美元采集额度，无需绑定银行卡。前往 [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/) 复制密钥；本节介绍的所有 Novada 集成都使用同一个 `NOVADA_API_KEY`。

### 配置

打开 `claude_desktop_config.json`（Settings → Developer → Edit Config），添加以下内容：

```json
{
  "mcpServers": {
    "novada": {
      "command": "npx",
      "args": ["mcp-remote", "https://mcp.novada.com/mcp", "--header", "Authorization:${AUTH_HEADER}"],
      "env": { "AUTH_HEADER": "Bearer your_key" }
    }
  }
}
```

完全退出 Claude Desktop，然后重新打开。

{% hint style="info" %}
`mcp-remote` 用于在 Claude Desktop 仅支持 stdio 启动方式的情况下，连接远程 Streamable HTTP 服务器。首次运行时，`npx` 会下载该代理，因此完成配置后的第一次工具调用会比后续调用稍慢。
{% endhint %}

### 验证连接

新建对话并打开锤子形状的工具图标。Novada 应显示在工具列表中，展开后可看到约 30 个工具。让 Claude 调用 `novada_setup`；如果返回实时钱包余额，则表示 API 密钥有效，且连接链路已验证。
