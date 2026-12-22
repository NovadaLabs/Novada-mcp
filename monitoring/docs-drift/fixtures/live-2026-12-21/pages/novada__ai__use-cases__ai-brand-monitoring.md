> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/use-cases/ai-brand-monitoring.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# AI brand monitoring

Novada answers two questions that conventional competitive-intelligence tools rarely cover directly: how a brand appears on pages published by AI companies, and whether a specific page has changed since the previous check.

## Visibility on AI-company domains

`novada_ai_monitor` searches indexed public pages on domains such as `openai.com`, `perplexity.ai`, and `anthropic.com` for brand mentions. It returns sentiment by source and competitor co-mentions. The tool reads content already indexed on those domains; it does not query live models. A brand absent from indexed pages therefore returns zero mentions rather than proving that a model has never encountered the brand.

```javascript
novada_ai_monitor({
  brand: "your-product-name",
  models: ["chatgpt", "perplexity"]
})
```

## Detect changes on any page

`novada_monitor` records a snapshot on the first call and reports field-level or full-content differences on later calls. It can monitor a pricing page, changelog, or competitor documentation. Run it against the same URL on a schedule to see what changed instead of re-reading the full page every time.

```javascript
novada_monitor({
  url: "https://competitor.com/pricing",
  fields: ["price"]
})
```

{% hint style="info" %}
**Note:** Hosted mode cannot preserve the `novada_monitor` baseline because every serverless invocation starts cold. It will continue to return `baseline_recorded` instead of a real comparison. Use Local mode or a persistent self-hosted runtime for continuous monitoring.
{% endhint %}

## Related tools

`novada_ai_monitor`, `novada_monitor`, and `novada_search` for a broader one-time sweep beyond AI-company domains.
