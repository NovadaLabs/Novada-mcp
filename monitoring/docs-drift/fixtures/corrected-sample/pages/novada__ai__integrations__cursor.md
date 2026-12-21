> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/integrations/cursor.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# Cursor

<img src="https://cdn.simpleicons.org/cursor" alt="Cursor logo" height="48" width="48">

## Cursor

Cursor talks to remote MCP servers natively, so connecting Novada is just a `url` entry in `mcp.json` — one `NOVADA_API_KEY` over Streamable HTTP, nothing to install.

{% stepper %}
{% step %}

### Get your key

Create a free account at [novada.com](https://novada.com/) — new signups get $10 of scraping credit, no card required. Copy your key from [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/); it's the same `NOVADA_API_KEY` every Novada integration on this page uses.
{% endstep %}

{% step %}

### Configure

Per-project — create `.cursor/mcp.json` in your repo root:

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

Or drop the same block in `~/.cursor/mcp.json` to make Novada available in every project you open.

{% hint style="warning" %}
`mcp.json` stores your key in plain text. Keep it out of version control, or replace the literal value with `${env:NOVADA_API_KEY}` and export the variable in your shell so nothing sensitive gets committed.
{% endhint %}
{% endstep %}

{% step %}

### Test it works

Open Cursor Settings → Tools & MCP — Novada should show as connected with its tool list expandable underneath (around 30 tools). Ask the agent to call `novada_setup`; a live wallet-balance reply confirms the key checks out.
{% endstep %}
{% endstepper %}
