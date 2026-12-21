> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/toon-ge-shi.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# TOON 格式

TOON 是 `novada_scrape` 和各平台专用采集工具支持的一种可选输出格式。它可以在不破坏数据结构的前提下，减少大型、规则一致的结果集所占用的 Token。

## TOON 解决的问题

JSON 会在每条记录中重复所有字段名。例如，采集 20 条 Amazon 商品数据时，模型在读取任何字段值之前，`"title"`、`"price"` 和 `"rating"` 就已经各重复了 20 次。

## 工作原理

TOON（Token-Oriented Object Notation，面向 Token 的对象表示法）只声明一次字段名，然后使用竖线分隔的值逐行输出数据，不再重复 JSON 对象：

```
products[3|]{title|price|rating}:
  Wireless Mouse|19.99|4.3
  USB-C Hub|34.50|4.6
  Laptop Stand|28.00|4.1
```

`[3]` 会预先声明行数，因此可以检测结果是否被截断，避免将不完整的载荷误判为完整结果。

## 适用场景

TOON 适合扁平、结构一致的数组，这也是大多数 `novada_scrape` 结果采用的数据结构，例如商品列表、搜索排名和日志类记录。对于深层嵌套或结构不规则的对象，基于行的布局难以保持一致，通常不建议使用 TOON。

## 如何请求 TOON 格式

```javascript
novada_scrape_amazon({
  operation: "products_by_keywords",
  params: { keyword: "wireless mouse" },
  format: "toon"
})
```

工具和参数均保持不变，仅输出编码不同。如果代码需要以编程方式解析结果，请使用 `"json"`；如果要将结果直接作为上下文传递给 LLM，请使用 `"toon"`。
