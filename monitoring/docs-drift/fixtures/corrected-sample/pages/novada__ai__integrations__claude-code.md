> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/integrations/claude-code.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# Claude Code

<img src="https://cdn.simpleicons.org/anthropic" alt="Anthropic logo" height="48" width="48">

## Claude Code

[Claude Code](https://claude.com/claude-code) is Anthropic's terminal-based coding agent. Point it at Novada's hosted MCP server with a single `claude mcp add` command and one `NOVADA_API_KEY` over Streamable HTTP.

### Get your key

Create a free account at [novada.com](https://novada.com/) — new signups get $10 of scraping credit, no card required. Copy your key from [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/); it's the same `NOVADA_API_KEY` every Novada integration on this page uses.

### Configure

```bash
claude mcp add --transport http novada https://mcp.novada.com/mcp --header "Authorization: Bearer your_key"
```

Swap `your_key` for the key you copied above.

{% hint style="info" %}
Prefer a local process instead of the hosted endpoint? `claude mcp add novada -e NOVADA_API_KEY=your_key -- npx -y novada-mcp` runs Novada over stdio — see the [Local quickstart](https://developer.novada.com/novada/ai/mcp-server/local-quickstart.md).
{% endhint %}

### Test it works

```bash
claude mcp list
```

Look for `novada: https://mcp.novada.com/mcp (HTTP) - ✓ Connected`. Then ask Claude Code to call `novada_setup` — it replies with your live wallet balance and confirms roughly 30 tools are available.
