> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/gai-shu.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# 概述

通过模型上下文协议（MCP），将任意兼容 MCP 的客户端接入 Novada 的完整工具集，包括搜索、提取、抓取、研究、结构化采集、监测、代理和浏览器。只需一个 `NOVADA_API_KEY` 即可使用所连接服务器上的全部工具（本地版 37 个，托管版默认 29 个），无需按产品单独开通。

### [已经在使用 AI 编程智能体？](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/kai-shi-shi-yong/shi-yong-ai-zhi-neng-ti-zi-dong-pei-zhi.md)

无需执行下方步骤。只需将一段提示词粘贴到 Claude Code、Cursor 或其他智能体中，它就会自动完成配置并验证连接。

## 选择连接方式

|      | 托管 推荐                       | 本地 高级                               |
| ---- | --------------------------- | ----------------------------------- |
| 运行方式 | 通过 HTTP 连接 `mcp.novada.com` | 由客户端通过 stdio 启动 `npx -y novada-mcp` |
| 配置方式 | 仅需一个 URL，无需安装，支持 OAuth 授权   | 每个客户端添加一段配置，需要 Node.js              |
| 工具数量 | 默认 29 个工具                   | 全部 37 个工具                           |
| 适用场景 | 大多数用户                       | 浏览器自动化、整站复制、静态 IP 开通和续费             |

## 快速入门与配置

* [托管 — 快速入门](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/tuo-guan-kuai-su-ru-men.md)：推荐使用。将客户端连接至 `mcp.novada.com`，无需安装任何东西。
* [托管 — 故障排查](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/tuo-guan-gu-zhang-pai-cha.md)：排查托管端点的身份验证问题。
* [本地 — 快速入门](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/ben-di-kuai-su-ru-men.md)：高级选项。通过本地运行 `npx`，使用浏览器自动化、整站复制、静态 IP 开通和续费。
* [本地 — 高级配置](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/ben-di-gao-ji-pei-zhi.md)：配置环境变量、固定版本和全局安装。

## 浏览 MCP 服务器资源

* [工具](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/gong-ju-can-kao.md)：按类别查看全部可用工具，包括仅本地版提供的工具。
* [常见问题](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/chang-jian-wen-ti.md)：查看最常见问题的解答。
* [使用示例](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/shi-yong-shi-li.md)：查看真实提示词及其对应的工具调用方式。
* [TOON 格式](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/toon-ge-shi.md)：减少大型工具结果的 Token 用量。
* [客户端集成](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng.md)：Claude Code、Claude Desktop、Cursor、VS Code、Windsurf。

{% hint style="info" %}
每个 API 密钥默认启用其所连接服务器上的全部工具，无需开通 Pro 等级或另行申请工具组权限。
{% endhint %}
