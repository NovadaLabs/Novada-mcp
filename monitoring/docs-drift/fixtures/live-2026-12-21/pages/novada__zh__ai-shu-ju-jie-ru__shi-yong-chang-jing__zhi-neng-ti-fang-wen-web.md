> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/shi-yong-chang-jing/zhi-neng-ti-fang-wen-web.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# 智能体访问 Web

这是其他使用场景的基础：智能体可以在自身推理循环中搜索和读取实时 Web 内容，并与页面交互，而不必等待单独的采集流程完成。

## 常见模式

智能体访问 Web 的需求通常可分为三类：

* **查找信息** — 使用 `novada_search` 获取按相关性排序的结果列表；已有 URL 时，使用 `novada_extract` 提取页面内容。
* **沿链接继续查找** — 当答案分布在多个相互链接的页面中时，使用 `novada_crawl` 或 `novada_map`。
* **执行交互操作** — 当目标内容需要点击、登录或滚动后才会渲染时，使用 `novada_browser`。

## 为什么这对智能体尤为重要

智能体循环中的每次往返都会增加延迟和成本。通过一次调用完成搜索与提取，即在 `novada_search` 中设置 `enrich_top: true`，或一次抓取整个网站分区而不是逐页处理，都可以降低延迟，并减少模型需要推理的工具调用轮次。

## 示例

```javascript
novada_browser({
  actions: [
    { action: "navigate", url: "https://example.com/login", wait_until: "domcontentloaded" },
    { action: "type", selector: "#email", text: "agent@example.com" },
    { action: "click", selector: "#submit" },
    { action: "aria_snapshot" }
  ]
})
```

一次调用即可完成四个步骤并返回一个响应，智能体无需为每次点击单独发起往返请求。

## 相关工具

[novada\_search](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/gong-ju-can-kao.md), `novada_extract`, `novada_crawl`, `novada_map`, `novada_browser`, `novada_browser_flow`.
