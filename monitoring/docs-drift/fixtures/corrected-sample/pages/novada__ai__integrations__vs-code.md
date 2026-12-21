> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/integrations/vs-code.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# VS Code

<img src="https://cdn.jsdelivr.net/npm/simple-icons@latest/icons/visualstudiocode.svg" alt="Visual Studio Code logo" height="48" width="48">

## VS Code

VS Code's Copilot Chat (agent mode) reaches remote MCP servers through `.vscode/mcp.json` — one `NOVADA_API_KEY` over Streamable HTTP.

### Get your key

Create a free account at [novada.com](https://novada.com/) — new signups get $10 of scraping credit, no card required. Copy your key from [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/); it's the same `NOVADA_API_KEY` every Novada integration on this page uses.

### Configure

Add to `.vscode/mcp.json`:

```json
{
  "servers": {
    "novada": {
      "type": "http",
      "url": "https://mcp.novada.com/mcp",
      "headers": { "Authorization": "Bearer your_key" }
    }
  }
}
```

{% hint style="warning" %}
VS Code's root key is `servers`, not `mcpServers` — pasting the `mcpServers`-keyed block from Cursor or Claude Desktop here does nothing, silently, with no error. The `"type": "http"` field is also required for a remote server; leave it out and the entry is just as silently ignored.
{% endhint %}

### Test it works

Open Copilot Chat, switch to Agent mode, and check the tools list for Novada's entries (around 30 of them). You can also run **MCP: List Servers** from the Command Palette to confirm the connection status directly, or ask the agent to call `novada_setup`.
