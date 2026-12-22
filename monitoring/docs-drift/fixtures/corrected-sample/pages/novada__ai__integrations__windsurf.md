> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/integrations/windsurf.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# Windsurf

<img src="https://cdn.simpleicons.org/windsurf" alt="Windsurf logo" height="48" width="48">

## Windsurf

Windsurf's Cascade panel connects to remote MCP servers through a `serverUrl` field in its global config — one `NOVADA_API_KEY` over Streamable HTTP, no local process to manage.

### Get your key

Create a free account at [novada.com](https://novada.com/) — new signups get $10 of scraping credit, no card required. Copy your key from [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/); it's the same `NOVADA_API_KEY` every Novada integration on this page uses.

### Configure

Edit `~/.codeium/windsurf/mcp_config.json`:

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

Quit and reopen Windsurf for the change to take effect.

{% hint style="info" %}
Windsurf uses `serverUrl`, not `url`, for remote HTTP servers — a block copied straight from Cursor will fail without any error message. Cascade also caps active MCP tools at 100 across all connected servers combined; Novada's \~30 leave plenty of room for others.
{% endhint %}

### Test it works

Open Cascade's MCP settings panel — Novada should list as connected with its tools visible underneath (around 30 of them). Ask Cascade to run `novada_setup`; a live wallet-balance reply confirms the key works.
