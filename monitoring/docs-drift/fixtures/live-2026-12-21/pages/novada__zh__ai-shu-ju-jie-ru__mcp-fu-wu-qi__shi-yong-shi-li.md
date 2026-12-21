> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/shi-yong-shi-li.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# 使用示例

以下五个真实提示词展示了各自触发的工具调用。

## 搜索并自动提取首条结果

提示词：*“Novada 如何介绍 TOON 格式？同时提取排名第一结果的完整正文。”*

```javascript
novada_search({
  query: "novada TOON format",
  enrich_top: true
})
```

返回按相关性排序的 Markdown 结果列表，并附加排名第一页面的完整提取内容。一次调用即可完成搜索与正文获取，无需再手动发起提取请求。

## 多来源研究

提示词：*“研究 TOON 与 JSON 在 LLM Token 用量方面的差异，并提供来源。”*

```javascript
novada_research({
  question: "How does TOON compare to JSON for LLM token usage?",
  depth: "deep"
})
```

并行执行多次搜索，对来源去重，提取排名靠前页面的完整正文，并返回带引用的来源材料。最终回答仍由智能体生成，但其内容基于可追溯的真实资料。

## 获取结构化电商数据

提示词：*“获取 Amazon ASIN B0BWBK8F37 的价格和评分。”*

```javascript
novada_scrape_amazon({
  operation: "product_by_asin",
  params: { asin: "B0BWBK8F37" }
})
```

返回包含标题、价格、评分和库存状态等明确字段的商品记录，无需再解析原始 HTML。

## 监测页面变化

提示词：*“如果这个竞争对手的定价页面发生变化，请告诉我。”*

```javascript
novada_monitor({
  url: "https://example.com/pricing",
  fields: ["price", "availability"]
})
```

首次调用会记录基线。之后对同一 URL 的调用将返回字段级差异，而无需重新读取全部内容。

{% hint style="warning" %}
**注意：** 托管模式下，`novada_monitor` 无法保留基线。无服务器环境中的每次调用均为冷启动，因此只会返回 `baseline_recorded`，无法提供实际变更对比。如需持续监测，请使用本地模式或自行部署持久化运行环境。
{% endhint %}

## 在智能体陈述事实前核验相关说法

提示词：*“TOON 能够将 Token 用量降低 30% 至 60%，这个说法属实吗？”*

```javascript
novada_verify({
  claim: "TOON reduces LLM token usage by 30-60% versus JSON"
})
```

分别从支持、质疑和事实核查三个角度执行独立搜索，并返回结论（支持、不支持、存在争议或数据不足）及置信度评分，而不是依赖模型自身的记忆。
