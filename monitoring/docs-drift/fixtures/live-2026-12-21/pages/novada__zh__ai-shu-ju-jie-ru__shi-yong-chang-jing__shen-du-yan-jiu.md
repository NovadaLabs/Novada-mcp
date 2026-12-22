> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/shi-yong-chang-jing/shen-du-yan-jiu.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# 深度研究

对于比较分析、市场研究和“现有证据究竟说明了什么”等无法通过一次搜索回答的问题，可综合多个真实且可追溯的来源，而不是依赖单条搜索结果。

## 为什么一次搜索往往不够

单次 `novada_search` 调用只能返回一个查询对应的结果摘要。真正的研究问题通常需要从多个角度并行搜索、去除重复来源，并实际读取排名靠前页面的正文，而不只是查看标题。

## 工作原理

`novada_research` 会根据问题生成 3 至 10 个并行搜索，对返回的来源去重，提取质量较高页面的完整正文，并以编号分区返回来源内容。该工具不会直接生成最终答案，而是提供保留引用的推理材料，确保智能体的综合结论可以追溯到真实来源。

```javascript
novada_research({
  question: "How are competitors pricing MCP-based web access?",
  depth: "deep"
})
```

## 如何选择研究深度

对于范围明确且需要快速回答的问题，使用 `depth: "quick"`（3 个查询）；对于覆盖面较广的问题，使用 `depth: "deep"` 或 `"comprehensive"`。更高深度会在单次调用中返回更多来源，并消耗更多 Token，但不会增加调用次数。

## 相关工具

`novada_research`、`novada_search`、`novada_verify`（用于核验研究过程中发现的具体说法）。
