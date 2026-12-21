> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/use-cases/deep-research.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# Deep research

Deep research answers questions that require more than one search—comparative analysis, market research, or “what does the evidence actually say?”—using real, attributable sources rather than a single search result.

## Why one search falls short

A single `novada_search` call returns snippets for one query. Real research questions usually require multiple angles searched in parallel, duplicate sources removed, and the strongest pages read in full rather than judged by title alone.

## How it works

`novada_research` generates 3–10 parallel searches from your question, deduplicates the returned sources, extracts full content from the strongest results, and returns numbered source sections. It does not write the final answer. Instead, it returns cited material for the agent to reason over, keeping the synthesis traceable to real sources.

```javascript
novada_research({
  question: "How are competitors pricing MCP-based web access?",
  depth: "deep"
})
```

## Choose a research depth

Use `depth: "quick"` for a focused question with three queries. Use `depth: "deep"` or `"comprehensive"` for broad questions. Higher depth returns more sources and consumes more tokens in one call, rather than requiring more calls.

## Related tools

`novada_research`, `novada_search`, and `novada_verify` for validating a specific claim surfaced during research.
