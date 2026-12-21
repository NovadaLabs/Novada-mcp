> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/use-cases/llm-grounding.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# LLM grounding

Check a claim against the live web before an agent presents it as fact. This is useful when a model's training-data recall may be stale, incorrect, or inappropriate to rely on without verification.

## Common pattern

`novada_verify` accepts a factual claim and runs three parallel searches from different angles: one supporting, one deliberately skeptical, and one framed as a fact check. It returns `supported`, `unsupported`, `contested`, or `insufficient_data`, together with a confidence score. This is a signal-based check, not a final ruling. Treat a low-confidence result as a reason to investigate further rather than proof that a claim is false.

```javascript
novada_verify({
  claim: "Company X raised a Series B in 2026",
  context: "as of Q3 2026"
})
```

## When to use it

* Before an agent cites a specific number, date, or event in a user-facing answer
* To cross-check a claim that `novada_research` surfaced from a single source
* To spot-check model-generated summaries against source material before publication

For high-stakes topics, the tool does not replace reading and evaluating the source yourself. Use it as a fast first pass to catch confident but incorrect claims before publication.

## Related tools

`novada_verify` and `novada_research`, which provides the deeper multi-source review usually required after a contested result.
