> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/tuo-guan-gu-zhang-pai-cha.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# 托管 — 故障排查

以下是连接 `mcp.novada.com` 时最常见的四类问题。

| 现象                        | 可能原因与解决方法                                                                                                                                                  |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 工具调用立即失败，并返回身份验证错误        | 密钥未传递到服务器。请确认密钥已写入客户端自身的配置中，即 `Authorization: Bearer` 请求头，而不只是导出到本地 Shell。远程 HTTP 配置不会自动携带本地 Shell 环境变量。                                                             |
| 首次请求较慢，后续请求恢复正常           | 这是正常现象。本地和托管模式在会话首次调用时都需要建立连接。如果每次调用都很慢，请检查到 `mcp.novada.com` 的网络链路，而不是 API 密钥。                                                                            |
| 托管端点返回 `401 Unauthorized` | `Authorization: Bearer` 请求头格式不正确，最常见的原因是缺少 `Bearer` 前缀；也可能是密钥已在控制台中重新生成。写在 URL 中的密钥不会被读取，始终返回 401。                                                  |
| 连接被拒绝，或客户端无法访问服务器         | 部分 MCP 客户端尚不支持远程 HTTP 服务器。请确认客户端明确支持远程 MCP；如果不支持，请改用[本地模式](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/ben-di-kuai-su-ru-men.md)。 |
