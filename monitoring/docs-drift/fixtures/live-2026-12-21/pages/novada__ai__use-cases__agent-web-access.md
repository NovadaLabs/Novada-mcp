> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/use-cases/agent-web-access.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# Agent web access

Agent web access is the foundation for every other use case in this section. It lets an agent search, read, and interact with the live web inside its own reasoning loop instead of waiting for a separate scraping pipeline.

## Common patterns

Most agent web-access requirements fall into three categories:

* **Look something up** — use `novada_search` for a ranked result list, or `novada_extract` when you already have the URL.
* **Follow a trail** — use `novada_crawl` or `novada_map` when the answer is distributed across linked pages.
* **Perform an interactive action** — use `novada_browser` when the target content requires a click, login, or scroll before it renders.

## Why this matters for agents

Every round trip in an agent loop adds latency and cost. Combining search and extraction in one call by setting `enrich_top: true` on `novada_search`, or crawling an entire section in one pass instead of one page at a time, reduces both latency and the number of tool-call turns the model must reason through.

## Example

```javascript
novada_browser({
  actions: [
    { action: "navigate", url: "https://example.com/login", wait_until: "domcontentloaded" },
    { action: "type", selector: "#email", text: "agent@example.com" },
    { action: "click", selector: "#submit" },
    { action: "aria_snapshot" }
  ]
})
```

One call performs four steps and returns one response. The agent does not need a separate round trip for every click.

## Related tools

[`novada_search`](https://developer.novada.com/novada/ai/mcp-server/tools-reference.md), `novada_extract`, `novada_crawl`, `novada_map`, `novada_browser`, and `novada_browser_flow`.
