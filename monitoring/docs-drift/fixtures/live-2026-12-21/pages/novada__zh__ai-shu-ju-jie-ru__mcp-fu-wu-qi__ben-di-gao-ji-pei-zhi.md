> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/ben-di-gao-ji-pei-zhi.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# 本地 — 高级配置

了解本地 `novada-mcp` 服务器的环境变量、版本固定和全局安装方式。如果你不需要仅本地版提供的工具，[托管 — 快速入门](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/tuo-guan-kuai-su-ru-men.md)无需安装任何东西。

## 环境变量

| 变量                                        | 是否必需      | 用途                                                                  |
| ----------------------------------------- | --------- | ------------------------------------------------------------------- |
| `NOVADA_API_KEY`                          | 是         | 统一 API 密钥，覆盖搜索、提取、抓取、研究、验证、结构化采集和监测，并可自动获取代理与浏览器凭据。                 |
| `NOVADA_DEVELOPER_API_KEY`                | 否         | 供计费和代理管理工具使用，包括账户、IP 白名单、代理子账户和静态 IP 管理。未设置时将回退使用 `NOVADA_API_KEY`。 |
| `NOVADA_BROWSER_WS`                       | 否         | 使用自有 WebSocket 端点覆盖自动配置的 Browser API 凭据。                            |
| `NOVADA_PROXY_ENDPOINT`                   | 直接使用代理时需要 | 仅当通过 `novada_proxy` 将自有 HTTP 客户端接入代理，而不是直接调用工具时必需。                  |
| `NOVADA_PROXY_USER` / `NOVADA_PROXY_PASS` | 否         | 如果未显式设置，系统会使用 `NOVADA_API_KEY` 从账户中自动获取。                            |

```json
{
  "mcpServers": {
    "novada": {
      "command": "npx",
      "args": ["-y", "novada-mcp"],
      "env": {
        "NOVADA_API_KEY": "your_key",
        "NOVADA_DEVELOPER_API_KEY": "your_developer_key"
      }
    }
  }
}
```

## 固定版本

默认情况下，`npx -y novada-mcp` 会在每次启动时解析最新发布版本。如果团队需要一致且可复现的运行行为，请显式指定版本：

```bash
npx -y novada-mcp@1.2.3
```

## 全局安装

部分客户端在每次重启时重新解析 `npx` 包的速度较慢。全局安装可以跳过这一过程：

```bash
npm i -g novada-mcp
# 然后将客户端的 "command" 从 "npx" 改为 "novada-mcp"
```
