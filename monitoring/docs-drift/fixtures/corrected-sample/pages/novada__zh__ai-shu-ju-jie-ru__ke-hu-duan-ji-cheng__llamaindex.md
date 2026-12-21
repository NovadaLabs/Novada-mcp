> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/llamaindex.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# LlamaIndex

<img src="https://content.gitbook.com/content/IfkcnfStkVE0uWt12ZYP/blobs/HCqYFQqKFrBcl40scWDU/favicon%2096x96.png" alt="LlamaIndex 标志" height="48" width="48">

## LlamaIndex

[LlamaIndex](https://www.llamaindex.ai/) 智能体可通过 `llama-index-tools-mcp` 提供的 `BasicMCPClient` 加载 Novada 工具。该客户端使用一个 `NOVADA_API_KEY`，通过 Streamable HTTP 连接 Novada 托管 MCP 服务器。

### 获取 API 密钥

在 [novada.com](https://novada.com/) 免费注册账户。新用户可获得 10 美元采集额度，无需绑定银行卡。前往 [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/) 复制密钥；本节介绍的所有 Novada 集成都使用同一个 `NOVADA_API_KEY`。

### 配置

```bash
pip install llama-index-tools-mcp llama-index-core
```

```python
import asyncio, os
from llama_index.tools.mcp import BasicMCPClient, McpToolSpec

API_KEY = os.environ["NOVADA_API_KEY"]
URL = "https://mcp.novada.com/mcp"
HEADERS = {"Authorization": f"Bearer {API_KEY}"}

async def main():
    client = BasicMCPClient(URL)
    tool_spec = McpToolSpec(client=client)
    tools = await tool_spec.to_tool_list_async()
    print(f"TOOL_COUNT={len(tools)}")
    setup_tool = next(t for t in tools if t.metadata.name == "novada_setup")
    result = await setup_tool.acall()
    print(result)

asyncio.run(main())
```

{% hint style="info" %}
对于任何 `http(s)://` URL，`BasicMCPClient` 都会自动选择 Streamable HTTP，因此无需像 LangChain 或 CrewAI 那样显式传入 `transport`。只有当 URL 包含 `?transport=sse` 或以 `/sse` 结尾时，它才会回退到 SSE；Novada 端点不属于这两种情况。
{% endhint %}

### 验证连接

在环境变量中设置有效的 `NOVADA_API_KEY`，然后运行上述脚本。连接生产环境端点后，脚本会输出：

```
TOOL_COUNT=30
```

随后会返回以 `# Welcome to Novada` 开头的 `novada_setup` 结果和实时钱包余额，表示 API 密钥已通过验证，并成功完成对生产服务器的实际调用。
