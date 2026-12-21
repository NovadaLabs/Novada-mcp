> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/mcp-server/toon-format.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# TOON format

TOON is an optional output format supported by `novada_scrape` and the platform-specific scraping tools. It reduces token usage for large, uniform result sets without losing structure.

## The problem TOON solves

JSON repeats every field name for every record. When scraping 20 Amazon listings, the model receives `"title"`, `"price"`, and `"rating"` 20 times each before it reads a single value.

## How it works

TOON — Token-Oriented Object Notation — declares field names once, then streams rows as pipe-separated values instead of repeating JSON objects:

```
products[3|]{title|price|rating}:
  Wireless Mouse|19.99|4.3
  USB-C Hub|34.50|4.6
  Laptop Stand|28.00|4.1
```

The `[3]` value declares the row count in advance, making truncation detectable instead of allowing a partial payload to look complete.

## When to use it

TOON is effective for flat, uniform arrays such as product listings, search rankings, and log-style records — the shape returned by most `novada_scrape` operations. It is less suitable for deeply nested or irregular objects where a row-based layout cannot remain consistent.

## How to request TOON

```javascript
novada_scrape_amazon({
  operation: "products_by_keywords",
  params: { keyword: "wireless mouse" },
  format: "toon"
})
```
