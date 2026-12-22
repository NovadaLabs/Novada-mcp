> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/langchain.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# LangChain

<img src="https://cdn.simpleicons.org/langchain" alt="LangChain 标志" height="48" width="48">

## LangChain

[LangChain](https://www.langchain.com/) 智能体可通过 `langchain-mcp-adapters` 将 Novada 的全部工具加载为原生 LangChain 工具。该适配器使用一个 `NOVADA_API_KEY`，通过 Streamable HTTP 连接 Novada 托管 MCP 服务器。

### 获取 API 密钥

在 [novada.com](https://novada.com/) 免费注册账户。新用户可获得 10 美元采集额度，无需绑定银行卡。前往 [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/) 复制密钥；本节介绍的所有 Novada 集成都使用同一个 `NOVADA_API_KEY`。

### 配置

```bash
pip install langchain-mcp-adapters
```

```python
import asyncio, json, os
from langchain_mcp_adapters.client import MultiServerMCPClient

API_KEY = os.environ["NOVADA_API_KEY"]
URL = "https://mcp.novada.com/mcp"
HEADERS = {"Authorization": f"Bearer {API_KEY}"}

async def main():
    client = MultiServerMCPClient({
        "novada": {"url": URL, "transport": "streamable_http"}
    })
    tools = await client.get_tools()
    print(f"TOOL_COUNT={len(tools)}")
    setup_tool = next(t for t in tools if t.name == "novada_setup")
    result = await setup_tool.ainvoke({})
    print(result)

asyncio.run(main())
```

{% hint style="info" %}
在 `langchain-mcp-adapters` 的 `MultiServerMCPClient` 配置中，`transport` 的值使用下划线，写作 `"streamable_http"`。CrewAI 适配器要求使用连字符；混用这两种写法会触发传输方式错误。
{% endhint %}

### 验证连接

在环境变量中设置有效的 `NOVADA_API_KEY`，然后运行上述脚本。连接生产环境端点后，脚本会输出：

```
TOOL_COUNT=30
```

随后会返回以 `# Welcome to Novada` 开头的 `novada_setup` 响应和实时钱包余额，表示 API 密钥已通过验证，并成功完成对生产服务器的实际调用。
