> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/openai-agents-sdk.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# OpenAI Agents SDK

<img src="https://cdn.jsdelivr.net/npm/simple-icons@latest/icons/openai.svg" alt="OpenAI 标志" height="48" width="48">

## OpenAI Agents SDK

[OpenAI Agents SDK](https://openai.github.io/openai-agents-python/)（`openai-agents`）通过 `MCPServerStreamableHttp` 连接 Novada 托管 MCP 服务器，并使用一个 `NOVADA_API_KEY` 进行身份验证。

### 获取 API 密钥

在 [novada.com](https://novada.com/) 免费注册账户。新用户可获得 10 美元采集额度，无需绑定银行卡。前往 [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/) 复制密钥；本节介绍的所有 Novada 集成都使用同一个 `NOVADA_API_KEY`。

### 配置

```bash
pip install openai-agents
```

```python
import asyncio, os
from agents.mcp import MCPServerStreamableHttp

API_KEY = os.environ["NOVADA_API_KEY"]
URL = "https://mcp.novada.com/mcp"
HEADERS = {"Authorization": f"Bearer {API_KEY}"}

async def main():
    async with MCPServerStreamableHttp(params={"url": URL}, name="novada") as server:
        tools = await server.list_tools()
        print(f"TOOL_COUNT={len(tools)}")
        result = await server.call_tool("novada_setup", {})
        print(result.content)

asyncio.run(main())
```

{% hint style="info" %}
通过 MCP 列出和调用工具时，不会访问 OpenAI 大语言模型 API，因此此步骤不需要 `OPENAI_API_KEY`。只有在实际运行 `Agent` 或 `Runner`，由模型决定何时调用 Novada 工具时，才需要 OpenAI API 密钥。
{% endhint %}

### 验证连接

在环境变量中设置有效的 `NOVADA_API_KEY`，然后运行上述脚本；此步骤不需要 `OPENAI_API_KEY`。连接生产环境端点后，脚本会输出：

```
TOOL_COUNT=30
```

随后会返回以 `# Welcome to Novada` 开头的 `novada_setup` 结果和实时钱包余额，表示 API 密钥已通过验证，并成功完成对生产服务器的实际调用。
