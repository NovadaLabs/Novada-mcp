> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/mcp-server/local-quickstart.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# Local — Quickstart

Run Novada's MCP server locally with `npx`. This is an advanced option for users who need browser automation, whole-site copy, or static IP purchase and renewal, which the hosted server does not provide. Most users should start with the [Hosted — Quickstart](https://developer.novada.com/novada/ai/mcp-server/hosted-quickstart.md), which needs nothing installed.

{% stepper %}
{% step %}

## Get your API key

New accounts receive $10 in free scraping credit with no card required. Copy your `NOVADA_API_KEY` from the Novada dashboard.
{% endstep %}

{% step %}

## Add the server to your client

### Claude Code

Run one command; no config file is required:

```bash
claude mcp add novada -e NOVADA_API_KEY=your_key -- npx -y novada-mcp
```

### Claude Desktop / Cursor / VS Code / Windsurf

Add the following block to your client's MCP configuration file:

```json
{
  "mcpServers": {
    "novada": {
      "command": "npx",
      "args": ["-y", "novada-mcp"],
      "env": { "NOVADA_API_KEY": "your_key" }
    }
  }
}
```

{% hint style="info" %}
**Note:** VS Code uses the `servers` key rather than `mcpServers`. The structure is the same, but the top-level key is different.
{% endhint %}

| Client         | Configuration file                         |
| -------------- | ------------------------------------------ |
| Claude Desktop | `claude_desktop_config.json`               |
| Cursor         | `.cursor/mcp.json`                         |
| VS Code        | `.vscode/mcp.json` using the `servers` key |
| Windsurf       | `~/.codeium/windsurf/mcp_config.json`      |
| {% endstep %}  |                                            |

{% step %}

## Make your first call

Ask your agent a question that requires live web data:

```
Search the web for "novada mcp server" and give me the top three results.
```

The agent calls `novada_search` and returns a ranked Markdown list with the title, URL, and snippet for each result. Pass `enrich_top: true` to extract the full content of the top result automatically, or `format: "json"` to receive structured JSON instead of Markdown.
{% endstep %}

{% step %}

## Verify your setup

Use either built-in diagnostic tool; no test account is required:

* `novada_setup()` — validates the key and shows the account balance
* `novada_account()` — returns the complete wallet, plan, and entitlement snapshot (alias: `novada_health_all`)
  {% endstep %}
  {% endstepper %}

{% hint style="info" %}
Pin a version with `npx -y novada-mcp@1.x`. If your client resolves `npx` packages slowly on every launch, install the package globally with `npm i -g novada-mcp`.
{% endhint %}

## Next steps

### [Local — Advanced configuration](https://developer.novada.com/novada/ai/mcp-server/local-advanced-configuration.md)

Environment variables, global installation, and version pinning.

### [Integrations](https://developer.novada.com/novada/ai/integrations/overview.md)

Complete setup instructions for each supported client.
