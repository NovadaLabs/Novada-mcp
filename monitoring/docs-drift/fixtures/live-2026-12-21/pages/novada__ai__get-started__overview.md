> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/get-started/overview.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# Overview

{% hint style="success" %}
🎁 **New to Novada? Claim $10 in free scraping credits.** Open the [**Novada Scraping Solutions plans →**](https://www.novada.com/pricing/scraping-solutions/) page and activate the free-credit offer in one click — no credit card required.
{% endhint %}

One `NOVADA_API_KEY` unlocks every tool Novada ships: search, extract, crawl, research, verify, scrape, monitor, plus proxy and browser provisioning. No separate keys, no tiers to unlock.

## Quick start — two ways to get going

Pick whichever matches how you already work — both end with Novada's tools connected.

### Fastest path: let your agent set it up

Already have an AI coding agent such as Claude Code, Cursor, VS Code, or Windsurf? Paste the prompt below directly into its chat box. It detects your client, asks you for a key, configures itself, and verifies the connection — you do not need to edit a config file.

```
Set up the Novada MCP server for me.
1. Detect which MCP client you're running in (Claude Code, Claude Desktop, Cursor, VS Code, or Windsurf).
2. Add "novada" as a hosted (remote) MCP server at https://mcp.novada.com/mcp. Ask me for my NOVADA_API_KEY — free, no card, at novada.com. If the client supports OAuth, add only the URL; when the authorization page opens, ask me to paste the key there and click Authorize. Otherwise send the key as the header "Authorization: Bearer <key>".
   (Claude Code: claude mcp add --transport http novada https://mcp.novada.com/mcp --header "Authorization: Bearer <key>".
    VS Code: use the "servers" key, not "mcpServers".)
3. Only if this client cannot use remote MCP servers, or I need browser automation, whole-site copy, or static IP purchase or renewal, set up the local server instead: command npx, args ["-y","novada-mcp"], env NOVADA_API_KEY set to my key.
   (Claude Code: claude mcp add novada -e NOVADA_API_KEY=<key> -- npx -y novada-mcp.)
4. Reload if needed, then call novada_setup() to confirm it's working.
5. Tell me it's connected and suggest one tool to try first.
6. Add one line to my persistent agent instructions (CLAUDE.md, AGENTS.md, or your client's equivalent) so future sessions default to Novada MCP tools for web search and access instead of built-in ones.
```

→ [See what this does, step by step](https://developer.novada.com/novada/ai/get-started/set-up-with-an-ai-agent.md)

### Or set it up yourself

* **MCP server** — connect Claude, Cursor, VS Code, or Windsurf to the hosted server with nothing to install.
* **Tools reference** — all active tools, grouped by category (37 on the local server, 29 by default on the hosted server).
* **Usage examples** — real prompts and the tool-call shapes behind them.

## Use case guides

* [**Agent web access**](https://developer.novada.com/novada/ai/use-cases/agent-web-access.md) — search, read, and click through the live web from inside an agent loop.
* [**Deep research**](https://developer.novada.com/novada/ai/use-cases/deep-research.md) — multi-source research with source deduplication in a single call.
* [**Data enrichment**](https://developer.novada.com/novada/ai/use-cases/data-enrichment.md) — structured records from 16 platforms for CRM and lead workflows.
* [**LLM grounding**](https://developer.novada.com/novada/ai/use-cases/llm-grounding.md) — check a claim against the live web before an agent states it as fact.
* [**AI brand monitoring**](https://developer.novada.com/novada/ai/use-cases/ai-brand-monitoring.md) — track how a brand appears on AI-company domains and watch pages for changes.

## Why Novada

* **One key, everything on** — every tool on your connection is active with the same `NOVADA_API_KEY`; no separate product keys or locked tiers.
* **$10 free, no card** — new accounts start with free scraping credit and can call every tool immediately.
* **Hosted first, local when you need it** — point your client at the hosted endpoint with nothing to install, or run `npx novada-mcp` locally for browser automation, whole-site copy, and static IP purchase and renewal. Both use the same key.
* **16 platforms, structured** — Amazon, LinkedIn, TikTok, YouTube, Instagram, X, GitHub, and more return typed records rather than raw HTML.

## How to integrate

* [**MCP server**](https://developer.novada.com/novada/ai/mcp-server.md) — the fastest path; add one config block to Claude, Cursor, or any MCP client.
* [**Direct tool calls**](https://developer.novada.com/novada/ai/mcp-server/tools-reference.md) — call tools such as `novada_search` or `novada_scrape` from any MCP-compatible agent loop.
* [**Proxy and browser**](https://developer.novada.com/novada/ai/use-cases/agent-web-access.md) — retrieve proxy credentials or drive a cloud browser for your own HTTP clients.

## Next steps

* [Hosted MCP quickstart](https://developer.novada.com/novada/ai/mcp-server/hosted-quickstart.md) — connect your first client in under five minutes
* [Tools reference](https://developer.novada.com/novada/ai/mcp-server/tools-reference.md) — the complete tool reference (37 local, 29 hosted)
* [Integrations](https://developer.novada.com/novada/ai/integrations/overview.md) — Claude Code, Claude Desktop, Cursor, VS Code, and Windsurf
* [Use cases](https://developer.novada.com/novada/ai/use-cases.md) — practical patterns for research, enrichment, and grounding
