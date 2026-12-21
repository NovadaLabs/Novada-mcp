> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/integrations/claude-desktop.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# Claude Desktop

<img src="https://cdn.simpleicons.org/anthropic" alt="Anthropic logo" height="48" width="48">

## Claude Desktop

Claude Desktop only launches MCP servers as local processes, so reaching Novada's hosted endpoint means bridging through the community [`mcp-remote`](https://www.npmjs.com/package/mcp-remote) proxy — one `NOVADA_API_KEY`, no server of your own to run.

{% stepper %}
{% step %}

### Get your key

Create a free account at [novada.com](https://novada.com/) — new signups get $10 of scraping credit, no card required. Copy your key from [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/); it's the same `NOVADA_API_KEY` every Novada integration on this page uses.
{% endstep %}

{% step %}

### Configure

Open `claude_desktop_config.json` (Settings → Developer → Edit Config) and add:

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

Fully quit and reopen Claude Desktop.

{% hint style="info" %}
`mcp-remote` bridges Claude Desktop's stdio-only launcher to a remote Streamable HTTP server. `npx` downloads it on the very first run, so the first tool call after setup is a little slower than every one after.
{% endhint %}
{% endstep %}

{% step %}

### Test it works

Start a new chat and open the hammer/tools icon — Novada should be listed with roughly 30 tools underneath it. Ask Claude to run `novada_setup`; a live wallet-balance reply confirms the key is valid and the round trip is real.
{% endstep %}
{% endstepper %}
