> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/integrations/llamaindex.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# LlamaIndex

<img src="https://content.gitbook.com/content/2bDHZXXUFyTtcan31lm9/blobs/AYjbIAYu1UezqT04wx9K/favicon%2096x96.png" alt="LlamaIndex logo" height="48" width="48">

## LlamaIndex

[LlamaIndex](https://www.llamaindex.ai/) agents can load Novada's tools through `llama-index-tools-mcp`'s `BasicMCPClient`, which connects to Novada's hosted MCP server over Streamable HTTP with one `NOVADA_API_KEY`.

{% stepper %}
{% step %}

### Get your key

Create a free account at [novada.com](https://novada.com/) — new signups get $10 of scraping credit, no card required. Copy your key from [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/); it's the same `NOVADA_API_KEY` every Novada integration on this page uses.
{% endstep %}

{% step %}

### Configure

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
`BasicMCPClient` auto-selects Streamable HTTP for any `http(s)://` URL — there's no explicit `transport` argument to pass, unlike LangChain or CrewAI. It only falls back to SSE if the URL declares `?transport=sse` or ends in `/sse`, neither of which applies to Novada's endpoint.
{% endhint %}
{% endstep %}

{% step %}

### Test it works

Run the script above with a real `NOVADA_API_KEY` set in your environment. Against the live endpoint it prints:

```
TOOL_COUNT=30
```

...followed by a `novada_setup` result whose text opens with `# Welcome to Novada` and your live wallet balance — confirming the key authenticated and the round trip to the production server is real.
{% endstep %}
{% endstepper %}
