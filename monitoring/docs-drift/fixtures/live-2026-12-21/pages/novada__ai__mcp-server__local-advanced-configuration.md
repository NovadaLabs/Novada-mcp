> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/mcp-server/local-advanced-configuration.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# Local — Advanced configuration

Configure environment variables, version pinning, and global installation for the local `novada-mcp` server. If you don't need the local-only tools, the [Hosted — Quickstart](https://developer.novada.com/novada/ai/mcp-server/hosted-quickstart.md) needs nothing installed.

## Environment variables

| Variable                                  | Required                      | Purpose                                                                                                                                                                  |
| ----------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NOVADA_API_KEY`                          | Yes                           | Unified API key for search, extract, crawl, research, verify, scrape, and monitor. It also auto-provisions proxy and browser credentials.                                |
| `NOVADA_DEVELOPER_API_KEY`                | No                            | Used by billing and proxy administration tools, including account, IP whitelist, proxy sub-account, and static IP management. Falls back to `NOVADA_API_KEY` when unset. |
| `NOVADA_BROWSER_WS`                       | No                            | Replaces auto-provisioned Browser API credentials with your own WebSocket endpoint.                                                                                      |
| `NOVADA_PROXY_ENDPOINT`                   | Required for direct proxy use | Required only when routing your own HTTP clients through `novada_proxy` instead of calling tools directly.                                                               |
| `NOVADA_PROXY_USER` / `NOVADA_PROXY_PASS` | No                            | Automatically fetched from your account through `NOVADA_API_KEY` when not explicitly set.                                                                                |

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

## Version pinning

By default, `npx -y novada-mcp` resolves the latest published version on every launch. Pin a version explicitly when your team needs reproducible behavior:

```bash
npx -y novada-mcp@1.2.3
```

## Global installation

Some clients re-resolve `npx` packages slowly after every restart. A global installation avoids that delay:

```bash
npm i -g novada-mcp
# Then set the client's "command" to "novada-mcp" instead of "npx".
```
