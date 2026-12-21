> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/mcp-server/overview.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# Overview

Connect any MCP-compatible client to Novada's complete tool set through the Model Context Protocol: search, extract, crawl, research, scrape, monitor, proxy, and browser. One `NOVADA_API_KEY` provides access to every tool on your connection (37 tools on the local server, 29 by default on the hosted server), with no separate provisioning per product.

## Already have an AI coding agent?

Skip the manual steps. Paste one prompt into Claude Code, Cursor, or another agent and it will configure itself and verify the connection.

[Set up your agent](https://developer.novada.com/novada/ai/get-started/set-up-with-an-ai-agent.md)

## Choose your connection

|             | Hosted — Recommended                                      | Local — Advanced                                                        |
| ----------- | --------------------------------------------------------- | ----------------------------------------------------------------------- |
| How it runs | Your client connects to `mcp.novada.com` over HTTP        | Your client launches `npx -y novada-mcp` over stdio                     |
| Setup       | One URL, nothing to install; supports OAuth authorization | One config block per client; requires Node.js                           |
| Tools       | 29 tools by default                                       | All 37 tools                                                            |
| Best for    | Most users                                                | Browser automation, whole-site copy, and static IP purchase and renewal |

### Hosted — Quickstart

Recommended. Point a client at `mcp.novada.com` with nothing to install.

[Open Hosted — Quickstart](https://developer.novada.com/novada/ai/mcp-server/hosted-quickstart.md)

### Hosted — Troubleshooting

Resolve authentication and connectivity issues with the hosted endpoint.

[Open Hosted — Troubleshooting](https://developer.novada.com/novada/ai/mcp-server/hosted-troubleshooting.md)

### Local — Quickstart

Advanced option. Run the server locally with `npx` for browser automation, whole-site copy, and static IP purchase and renewal.

[Open Local — Quickstart](https://developer.novada.com/novada/ai/mcp-server/local-quickstart.md)

### Local — Advanced configuration

Configure environment variables, version pinning, and global installation.

[Open Local — Advanced configuration](https://developer.novada.com/novada/ai/mcp-server/local-advanced-configuration.md)

## Explore MCP server resources

### Tools reference

All active tools, grouped by category, including which tools are available only on the local server.

[Open Tools reference](https://developer.novada.com/novada/ai/mcp-server/tools-reference.md)

### FAQs

Answers to the most common questions.

[Open FAQs](https://developer.novada.com/novada/ai/mcp-server/faqs.md)

### Usage examples

Real prompts and the tool-call shapes behind them.

[Open Usage examples](https://developer.novada.com/novada/ai/mcp-server/usage-examples.md)

### TOON format

Reduce token usage for large tool results.

[Open TOON format](https://developer.novada.com/novada/ai/mcp-server/toon-format.md)

### Integrations

Claude Code, Claude Desktop, Cursor, VS Code, and Windsurf.

[Open Integrations](https://developer.novada.com/novada/ai/integrations/overview.md)

{% hint style="info" %}
Every tool available on your connection is enabled by default for every API key. There is no Pro tier or tool-group gate to unlock first.
{% endhint %}
