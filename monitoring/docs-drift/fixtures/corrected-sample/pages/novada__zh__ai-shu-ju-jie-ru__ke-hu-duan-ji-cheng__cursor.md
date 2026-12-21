> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/cursor.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# Cursor

<img src="https://cdn.simpleicons.org/cursor" alt="Cursor 标志" height="48" width="48">

## Cursor

Cursor 原生支持远程 MCP 服务器。只需在 `mcp.json` 中添加一个 `url` 条目，即可使用一个 `NOVADA_API_KEY` 通过 Streamable HTTP 连接 Novada，无需安装其他组件。

### 获取 API 密钥

在 [novada.com](https://novada.com/) 免费注册账户。新用户可获得 10 美元采集额度，无需绑定银行卡。前往 [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/) 复制密钥；本节介绍的所有 Novada 集成都使用同一个 `NOVADA_API_KEY`。

### 配置

{% stepper %}
{% step %}

#### 配置当前项目

如需仅对当前项目生效，请在仓库根目录创建 `.cursor/mcp.json`：

```json
{
  "mcpServers": {
    "novada": {
      "url": "https://mcp.novada.com/mcp",
      "headers": { "Authorization": "Bearer your_key" }
    }
  }
}
```

{% endstep %}

{% step %}

#### 配置所有项目

如需让 Novada 对所有项目生效，请将相同配置写入 `~/.cursor/mcp.json`。
{% endstep %}
{% endstepper %}

{% hint style="warning" %}
`mcp.json` 会以明文形式保存 API 密钥。请勿将其提交到版本控制；也可以将明文值替换为 `${env:NOVADA_API_KEY}`，并在 Shell 中设置对应环境变量，避免敏感信息进入代码仓库。
{% endhint %}

### 验证连接

打开 Cursor Settings → Tools & MCP。Novada 应显示为已连接，展开后可看到约 30 个工具。让智能体调用 `novada_setup`；如果返回实时钱包余额，则表示 API 密钥验证成功。
