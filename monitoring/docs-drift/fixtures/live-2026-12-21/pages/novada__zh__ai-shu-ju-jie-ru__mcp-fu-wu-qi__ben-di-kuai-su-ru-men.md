> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/ben-di-kuai-su-ru-men.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# 本地 — 快速入门

使用 `npx` 在本地运行 Novada MCP 服务器。这是一个高级选项，适合需要浏览器自动化、整站复制、静态 IP 开通和续费的用户，这些功能托管服务器不提供。大多数用户建议先使用[托管 — 快速入门](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/tuo-guan-kuai-su-ru-men.md)，无需安装任何东西。

{% stepper %}
{% step %}

## 获取 API 密钥

新账户无需绑定银行卡即可获得 10 美元免费采集额度。请从 Novada 控制台获取 `NOVADA_API_KEY`。
{% endstep %}

{% step %}

## 将服务器添加到客户端

### Claude Code

只需执行一条命令，无需编辑配置文件：

```bash
claude mcp add novada -e NOVADA_API_KEY=your_key -- npx -y novada-mcp
```

### Claude Desktop / Cursor / VS Code / Windsurf

将以下内容添加到客户端的 MCP 配置文件中：

```json
{
  "mcpServers": {
    "novada": {
      "command": "npx",
      "args": ["-y", "novada-mcp"],
      "env": { "NOVADA_API_KEY": "your_key" }
    }
  }
}
```

{% hint style="info" %}
**注意：** VS Code 使用 `servers` 配置键，而不是 `mcpServers`。两者结构相同，但顶层键名不同。
{% endhint %}

| 客户端            | 配置文件                                  |
| -------------- | ------------------------------------- |
| Claude Desktop | `claude_desktop_config.json`          |
| Cursor         | `.cursor/mcp.json`                    |
| VS Code        | `.vscode/mcp.json`（使用 `servers` 配置键）  |
| Windsurf       | `~/.codeium/windsurf/mcp_config.json` |
| {% endstep %}  |                                       |

{% step %}

## 完成首次调用

向智能体提出一个需要实时 Web 数据的问题：

```
在 Web 上搜索“novada mcp server”，并给出排名前三的结果。
```

智能体会调用 `novada_search`，并返回按相关性排序的 Markdown 列表，其中包含每条结果的标题、URL 和摘要。传入 `enrich_top: true` 可自动提取排名第一页面的完整正文；传入 `format: "json"` 则可获得结构化响应，而不是 Markdown。
{% endstep %}

{% step %}

## 验证配置

可使用以下两个内置诊断工具，无需测试账户：

* `novada_setup()` — 验证密钥并显示账户余额
* `novada_account()` — 返回完整的钱包余额、套餐和权限快照（别名：`novada_health_all`）
  {% endstep %}
  {% endstepper %}

{% hint style="info" %}
可通过 `npx -y novada-mcp@1.x` 固定版本。如果客户端在每次启动时重新解析 `npx` 包的速度较慢，也可以使用 `npm i -g novada-mcp` 进行全局安装。
{% endhint %}

## 后续步骤

### [本地 — 高级配置](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/ben-di-gao-ji-pei-zhi.md)

配置环境变量、全局安装和版本固定。

### [客户端集成](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng.md)

查看各客户端的完整配置说明。
