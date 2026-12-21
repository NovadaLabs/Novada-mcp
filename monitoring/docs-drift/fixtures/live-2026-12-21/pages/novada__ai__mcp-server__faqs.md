> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/mcp-server/faqs.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# FAQs

These are the most common questions about connecting to the Novada MCP server.

<details>

<summary>What is Novada MCP?</summary>

Novada MCP is a Model Context Protocol server that gives AI agents and assistants real-time access to Novada's web infrastructure: search, extraction, crawling, research, structured scraping across 16 platforms, monitoring, and proxy and browser provisioning — all through one API key.

</details>

<details>

<summary>Does each tool require a separate key?</summary>

No. One `NOVADA_API_KEY` authenticates all tools (37 on the local server, 29 by default on the hosted server). There is no per-product key or separate zone to configure.

</details>

<details>

<summary>Is free credit available?</summary>

New accounts receive $10 in free scraping credit with no credit card required. The credit can be used across all tools.

</details>

<details>

<summary>Should I use Local or Hosted MCP?</summary>

Use [Hosted MCP](https://developer.novada.com/novada/ai/mcp-server/hosted-quickstart.md) for most cases: there is nothing to install, and it supports OAuth authorization. Use [Local MCP](https://developer.novada.com/novada/ai/mcp-server/local-quickstart.md) if you need browser automation, whole-site copy, or static IP purchase and renewal, which the hosted server does not provide.

</details>

<details>

<summary>Do I need to enable tool groups or a Pro tier?</summary>

No. Every tool available on your connection is enabled by default for every API key.

</details>

<details>

<summary>Where can I get an API key?</summary>

Open the API keys page in your Novada account dashboard.

</details>

<details>

<summary>Why is the first tool call slow?</summary>

On the local server, this is expected while the client resolves `npx novada-mcp` and establishes the connection. Later calls in the same session are faster. If every call remains slow, see [Hosted MCP troubleshooting](https://developer.novada.com/novada/ai/mcp-server/hosted-troubleshooting.md) for possible network causes.

</details>

<details>

<summary>What is TOON, and do I need it?</summary>

TOON is an optional compact output format for `novada_scrape` and related tools. It reduces token usage for large, uniform result sets. See [TOON format](https://developer.novada.com/novada/ai/mcp-server/toon-format.md). Typical calls do not require it; it is primarily an optimization for high-volume workloads.

</details>
