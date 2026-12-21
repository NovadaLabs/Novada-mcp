> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/claude-code.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# Claude Code

<img src="https://cdn.simpleicons.org/anthropic" alt="Anthropic 标志" height="48" width="48">

## Claude Code

[Claude Code](https://claude.com/claude-code) 是 Anthropic 推出的终端编程智能体。只需一条 `claude mcp add` 命令和一个 `NOVADA_API_KEY`，即可通过 Streamable HTTP 连接 Novada 托管 MCP 服务器。

### 获取 API 密钥

在 [novada.com](https://novada.com/) 免费注册账户。新用户可获得 10 美元采集额度，无需绑定银行卡。前往 [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/) 复制密钥；本节介绍的所有 Novada 集成都使用同一个 `NOVADA_API_KEY`。

### 配置

```bash
claude mcp add --transport http novada https://mcp.novada.com/mcp --header "Authorization: Bearer your_key"
```

将 `your_key` 替换为上一步复制的密钥。

{% hint style="info" %}
如果希望使用本地进程，而不是托管端点，可执行 `claude mcp add novada -e NOVADA_API_KEY=your_key -- npx -y novada-mcp`，通过 stdio 运行 Novada。详情请参阅[本地快速入门](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/ben-di-kuai-su-ru-men.md)。
{% endhint %}

### 验证连接

```bash
claude mcp list
```

在输出中确认显示 `novada: https://mcp.novada.com/mcp (HTTP) - ✓ Connected`。随后，让 Claude Code 调用 `novada_setup`。如果返回实时钱包余额，并确认约有 30 个工具可用，则表示连接成功。
