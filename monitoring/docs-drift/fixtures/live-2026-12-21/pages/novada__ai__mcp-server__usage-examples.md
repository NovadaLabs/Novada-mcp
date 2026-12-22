> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/mcp-server/usage-examples.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# Usage examples

The following five prompts show the tool call triggered by each request.

## Search and automatically extract the top result

Prompt: *"What is Novada's take on the TOON format? Include the full content of the top result."*

```javascript
novada_search({
  query: "novada TOON format",
  enrich_top: true
})
```

Returns a ranked Markdown list and appends the full extracted content of the top result. One call replaces a separate search followed by a manual fetch.

## Multi-source research

Prompt: *"Research how TOON compares with JSON for LLM token usage, and include sources."*

```javascript
novada_research({
  question: "How does TOON compare to JSON for LLM token usage?",
  depth: "deep"
})
```

Runs parallel searches, deduplicates sources, extracts full content from the strongest results, and returns cited source material. The agent still writes the answer, but its synthesis is grounded in attributable passages.

## Structured e-commerce data

Prompt: *"Get the price and rating for Amazon ASIN B0BWBK8F37."*

```javascript
novada_scrape_amazon({
  operation: "product_by_asin",
  params: { asin: "B0BWBK8F37" }
})
```

Returns a typed product record containing fields such as title, price, rating, and availability instead of raw HTML.

## Monitor a page for changes

Prompt: *"Tell me if this competitor's pricing page changes."*

```javascript
novada_monitor({
  url: "https://example.com/pricing",
  fields: ["price", "availability"]
})
```

The first call records a baseline. Later calls for the same URL return field-level differences instead of re-reading the entire page.

{% hint style="info" %}
Hosted mode cannot preserve the `novada_monitor` baseline because every serverless invocation starts cold. It will continue to return `baseline_recorded` instead of a real comparison. Use Local mode or a persistent self-hosted runtime for continuous monitoring.
{% endhint %}

## Verify a claim before an agent states it as fact

Prompt: *"Is it true that TOON reduces token usage by 30–60%?"*

```javascript
novada_verify({
  claim: "TOON reduces LLM token usage by 30-60% versus JSON"
})
```

Runs independent searches from supporting, skeptical, and fact-checking angles, then returns a verdict — supported, unsupported, contested, or insufficient data — with a confidence score.
