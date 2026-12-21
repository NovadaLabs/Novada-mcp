> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/tuo-guan-kuai-su-ru-men.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# 托管 — 快速入门

将客户端直接连接至 `mcp.novada.com`，无需安装任何东西，也无需运行本地 Node 进程。这是推荐大多数用户使用的方式。支持 OAuth：客户端连接时会打开授权页面，在页面中粘贴你的 API 密钥并点击 Authorize 即可。

{% stepper %}
{% step %}

## 获取 API 密钥

请从 Novada 控制台获取 `NOVADA_API_KEY`；托管模式与本地模式使用同一密钥。两种方式都需要它：粘贴到 OAuth 授权页面，或通过请求头传递（见下一步）。
{% endstep %}

{% step %}

## 配置客户端

如果客户端支持 OAuth，只需添加服务器 URL `https://mcp.novada.com/mcp`，在弹出的授权页面中粘贴 API 密钥并点击 Authorize。否则，请使用 Bearer 请求头传递密钥：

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

如果客户端既不支持 OAuth，也不支持自定义请求头，请改用[本地服务器](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/ben-di-kuai-su-ru-men.md)。

{% endstep %}
{% endstepper %}

{% hint style="info" %}
托管服务器默认列出全部 29 个托管工具。如需加载更少的工具，可以在 URL 后添加 `?groups=core` 或 `?tools=search,extract`。其余 8 个工具需要使用本地服务器；如果你需要浏览器自动化、整站复制、静态 IP 开通和续费，或者客户端不支持远程 HTTP 服务器，也请使用[本地模式](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/ben-di-kuai-su-ru-men.md)。详见[工具参考](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/gong-ju-can-kao.md)。
{% endhint %}
