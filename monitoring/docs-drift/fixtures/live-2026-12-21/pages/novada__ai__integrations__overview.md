> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/integrations/overview.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# Overview

Novada's hosted MCP server plugs into coding agents, IDEs, orchestration frameworks, and chat platforms without changing which key you use or which tools you get. Pick your client below for the exact, tested setup steps.

## Coding agents & IDEs

### Claude Code

One `claude mcp add` command over Streamable HTTP — no config file to hand-edit.

{% content-ref url="/pages/3e33bca2ba84121a76f7fd1cfe1c512d6c9d2b52" %}
[Claude Code](https://developer.novada.com/novada/ai/integrations/claude-code.md)
{% endcontent-ref %}

### Claude Desktop

Bridges through the `mcp-remote` proxy since Desktop only launches local processes.

{% content-ref url="/pages/2e9f4afc2e5611ba3b73383aed6c8e7179db537c" %}
[Claude Desktop](https://developer.novada.com/novada/ai/integrations/claude-desktop.md)
{% endcontent-ref %}

### Cursor

Native remote MCP support — a `url` entry in `mcp.json`, per-project or global.

{% content-ref url="/pages/3a2df5bcabe3dd2dd606f4c9d7ecc4de4b041717" %}
[Cursor](https://developer.novada.com/novada/ai/integrations/cursor.md)
{% endcontent-ref %}

### VS Code

Copilot Chat's agent mode, configured through `.vscode/mcp.json` — mind the `servers` key.

{% content-ref url="/pages/0862433bb6a10c94cf480a654f2dd81097037565" %}
[VS Code](https://developer.novada.com/novada/ai/integrations/vs-code.md)
{% endcontent-ref %}

### Windsurf

Cascade's global config, connected via `serverUrl` instead of `url`.

{% content-ref url="/pages/d7f7369d9964abb8c985d07e06d51841fb66cd3a" %}
[Windsurf](https://developer.novada.com/novada/ai/integrations/windsurf.md)
{% endcontent-ref %}

## Agent frameworks

### LangChain

`langchain-mcp-adapters`' `MultiServerMCPClient`, transport spelled `streamable_http`.

{% content-ref url="/pages/f80038c16f8e631a156c2b53f9aed78ad8327152" %}
[LangChain](https://developer.novada.com/novada/ai/integrations/langchain.md)
{% endcontent-ref %}

### LlamaIndex

`llama-index-tools-mcp`'s `BasicMCPClient` — auto-detects Streamable HTTP, no transport flag needed.

{% content-ref url="/pages/b591c83c638a77e68aac2b5e3f1b4f5d05b7a2bf" %}
[LlamaIndex](https://developer.novada.com/novada/ai/integrations/llamaindex.md)
{% endcontent-ref %}

### CrewAI

`crewai-tools`' `MCPServerAdapter` — needs `mcpadapt` installed alongside it, transport spelled `streamable-http`.

{% content-ref url="/pages/f186b4843372c2315a867998111f4460d1dbe0ae" %}
[CrewAI](https://developer.novada.com/novada/ai/integrations/crewai.md)
{% endcontent-ref %}

### OpenAI Agents SDK

`MCPServerStreamableHttp` — connects and lists tools without ever touching the OpenAI LLM API.

{% content-ref url="/pages/fb39ddde6b0ea5f05f6c38e4a69dbb14f1cd985d" %}
[OpenAI Agents SDK](https://developer.novada.com/novada/ai/integrations/openai-agents-sdk.md)
{% endcontent-ref %}

## Automation & chat platforms

### n8n

The MCP Client Tool node, set to **HTTP Streamable** transport (not the legacy SSE default).

{% content-ref url="/pages/2de1e70fe2ca5108b08efca0aac5d5ca9e54735a" %}
[n8n](https://developer.novada.com/novada/ai/integrations/n8n.md)
{% endcontent-ref %}

### ChatGPT & OpenAI API

A Developer Mode custom connector inside ChatGPT, or a remote `mcp` tool on the Responses API.

{% content-ref url="/pages/1fa1e263c3cc841c828eb715df37b15d0e5e0959" %}
[ChatGPT & OpenAI API](https://developer.novada.com/novada/ai/integrations/chatgpt-and-openai-api.md)
{% endcontent-ref %}
