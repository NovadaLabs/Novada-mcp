> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/shi-yong-chang-jing/llm-shi-shi-yi-ju-zeng-qiang.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# LLM 事实依据增强

在智能体将某项说法作为事实陈述前，先通过实时 Web 信息进行核验。当模型从训练数据中获得的信息可能已经过时、存在错误或不应依靠猜测回答时，这一能力尤为重要。

## 常见模式

`novada_verify` 接收一项事实性陈述，并分别从支持、质疑和事实核查三个角度并行搜索，然后返回 `supported`（支持）、`unsupported`（不支持）、`contested`（存在争议）或 `insufficient_data`（数据不足）等结论及置信度评分。这是一种基于信号的快速核验，并非具有最终权威的裁定。对于低置信度结果，应进一步调查，而不能直接判定相关说法为错误。

```javascript
novada_verify({
  claim: "Company X raised a Series B in 2026",
  context: "as of Q3 2026"
})
```

## 适用场景

* 智能体在面向用户的回答中引用具体数字、日期或事件之前
* 交叉核验 `novada_research` 从单一来源中发现的说法
* 发布前，根据来源材料抽查模型生成的摘要

对于高风险事项，该工具不能替代人工阅读和判断。它适合作为第一轮快速检查，在内容发布前发现模型表述自信但事实错误的说法。

## 相关工具

`novada_verify`、`novada_research`（当结论存在争议时，通常需要使用后者进行更深入的多来源研究）。
