> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/shi-yong-chang-jing/shu-ju-bu-quan.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# 数据补全

利用公开平台数据补充公司、商品或销售线索记录中的缺失信息，无需针对不同网站手动解析 HTML。

## 常见模式

数据补全通常遵循“已有标识符，需要返回结构化事实”的模式。例如，通过公司名称查找 LinkedIn 页面，通过 SKU 获取当前价格和库存状态，或通过账号名称获取粉丝数量。Novada 的平台专用采集工具正是为此类查询设计，可从 Amazon、Walmart、LinkedIn、Instagram、TikTok、X、YouTube、GitHub 等 16 个平台返回带明确字段的记录。

## 示例

从 LinkedIn 获取公司规模，用于补全销售线索列表：

```javascript
novada_scrape_linkedin({
  operation: "company_by_url",
  params: { url: "https://www.linkedin.com/company/example-inc" }
})
```

返回粉丝数量、行业和企业规模区间等字段，可直接写入 CRM 记录，无需再次解析文本。

## 扩展到批量处理

可通过逐条循环调用实现批量操作。对于部分平台，通用 `novada_scrape` 工具也支持批量输入，可在一次交互中完成多个查询。如果目标是批量追踪价格，而不是执行一次性查询，可配合 `novada_monitor` 使用，避免每次运行时重复获取未发生变化的记录。

## 相关工具

`novada_scrape`、`novada_scrape_linkedin`、`novada_scrape_amazon` 及其他平台专用采集工具。完整列表请参阅[工具参考](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/gong-ju-can-kao.md)。
