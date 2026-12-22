> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/crewai.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# CrewAI

<img src="https://cdn.simpleicons.org/crewai" alt="CrewAI 标志" height="48" width="48">

## CrewAI

[CrewAI](https://www.crewai.com/) 智能体可通过 `crewai-tools` 提供的 `MCPServerAdapter` 加载 Novada 工具。该适配器使用一个 `NOVADA_API_KEY`，通过 Streamable HTTP 连接 Novada 托管 MCP 服务器。

### 获取 API 密钥

在 [novada.com](https://novada.com/) 免费注册账户。新用户可获得 10 美元采集额度，无需绑定银行卡。前往 [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/) 复制密钥；本节介绍的所有 Novada 集成都使用同一个 `NOVADA_API_KEY`。

### 配置

```bash
pip install crewai-tools mcpadapt
```

{% hint style="warning" %}
`crewai-tools` 在受保护的 `try/except` 代码块中导入 `mcpadapt`，但没有将其声明为强制依赖。仅执行 `pip install crewai-tools` 时，`MCPServerAdapter` 虽然仍可导入，但运行时会静默缺少 MCP 后端。因此，请按照上述命令显式安装 `mcpadapt`。
{% endhint %}

```python
import os
from crewai_tools import MCPServerAdapter

API_KEY = os.environ["NOVADA_API_KEY"]
URL = "https://mcp.novada.com/mcp"
HEADERS = {"Authorization": f"Bearer {API_KEY}"}
server_params = {"url": URL, "transport": "streamable-http"}

with MCPServerAdapter(server_params) as tools:
    print(f"TOOL_COUNT={len(tools)}")
    setup_tool = next(t for t in tools if t.name == "novada_setup")
    result = setup_tool.run()
    print(result)
```

{% hint style="info" %}
请注意，`transport` 的值是带连字符的 `"streamable-http"`，这是 `mcpadapt.core.MCPAdapt` 的 `TRANSPORTS` 字典键。在此处使用 LangChain 的下划线写法 `"streamable_http"` 会触发 `Invalid transport` 错误。
{% endhint %}

### 验证连接

在环境变量中设置有效的 `NOVADA_API_KEY`，然后运行上述脚本。连接生产环境端点后，脚本会输出：

```
TOOL_COUNT=30
```

随后会返回 `novada_setup` 结果。该结果是 CrewAI 原生工具输出类型的纯字符串，以 `# Welcome to Novada` 开头并包含实时钱包余额，表示已成功完成对生产服务器的实际调用。
