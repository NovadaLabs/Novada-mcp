> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/use-cases/data-enrichment.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# Data enrichment

Use public platform data to fill gaps in company, product, or lead records without manually parsing HTML for each site.

## Common pattern

Enrichment work typically follows the pattern “I have an identifier and need structured facts”: a company name to its LinkedIn page, a SKU to current price and availability, or a handle to follower count. Novada's platform-specific scraping tools return typed records for this exact lookup pattern across 16 platforms, including Amazon, Walmart, LinkedIn, Instagram, TikTok, X, YouTube, and GitHub.

## Example

Enrich a lead list with company size from LinkedIn:

```javascript
novada_scrape_linkedin({
  operation: "company_by_url",
  params: { url: "https://www.linkedin.com/company/example-inc" }
})
```

The response includes follower count, industry, and company-size band as fields that can be written directly to a CRM record.

## Scale to larger workloads

Loop over records for batch enrichment. The generic `novada_scrape` tool also accepts batch input for some platforms when several lookups are needed in one turn. For ongoing price tracking rather than one-time lookups, combine it with `novada_monitor` to avoid retrieving unchanged records on every run.

## Related tools

`novada_scrape`, `novada_scrape_linkedin`, `novada_scrape_amazon`, and the other platform-specific scraping tools. See the complete [Tools reference](https://developer.novada.com/novada/ai/mcp-server/tools-reference.md).
