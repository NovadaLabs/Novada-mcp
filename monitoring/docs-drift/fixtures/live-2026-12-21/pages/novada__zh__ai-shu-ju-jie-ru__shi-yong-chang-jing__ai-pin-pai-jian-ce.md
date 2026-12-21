> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/shi-yong-chang-jing/ai-pin-pai-jian-ce.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# AI 品牌监测

Novada 可以回答传统竞争情报工具很少直接覆盖的两个问题：品牌在 AI 公司发布的页面中如何呈现，以及指定页面自上次检查后是否发生变化。

## 在 AI 公司域名中的曝光

`novada_ai_monitor` 会搜索 `openai.com`、`perplexity.ai` 和 `anthropic.com` 等域名中已被索引的公开页面，查找品牌提及，并按来源返回情感倾向和竞争对手共同提及情况。该工具读取的是这些域名中已被索引的内容，并不会直接向实时模型发起查询。因此，如果品牌未出现在索引页面中，结果将显示为零次提及，而不代表“模型从未听说过该品牌”。

```javascript
novada_ai_monitor({
  brand: "your-product-name",
  models: ["chatgpt", "perplexity"]
})
```

## 检测任意页面的变化

`novada_monitor` 会在首次调用时保存快照，此后每次调用都会返回字段级或完整正文差异，可用于监测定价页面、更新日志或竞争对手文档。按计划任务持续检查同一 URL 后，工具会直接指出实际变化，无需每次重新阅读整个页面。

```javascript
novada_monitor({
  url: "https://competitor.com/pricing",
  fields: ["price"]
})
```

{% hint style="warning" %}
**注意：** 托管模式下，`novada_monitor` 无法保留基线。无服务器环境中的每次调用均为冷启动，因此只会返回 `baseline_recorded`，无法提供实际变更对比。如需持续监测，请使用本地模式或自行部署持久化运行环境。
{% endhint %}

## 相关工具

`novada_ai_monitor`、`novada_monitor`、`novada_search`（用于一次性搜索 AI 公司域名以外的更广泛内容）。
