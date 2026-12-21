> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/integrations/langchain.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# LangChain

<img src="https://cdn.simpleicons.org/langchain" alt="LangChain logo" height="48" width="48">

## LangChain

[LangChain](https://www.langchain.com/) agents can load every Novada tool as native LangChain tools through `langchain-mcp-adapters`, which connects to Novada's hosted MCP server over Streamable HTTP with one `NOVADA_API_KEY`.

### Get your key

Create a free account at [novada.com](https://novada.com/) — new signups get $10 of scraping credit, no card required. Copy your key from [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/); it's the same `NOVADA_API_KEY` every Novada integration on this page uses.

### Configure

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
`langchain-mcp-adapters`'s `MultiServerMCPClient` schema expects `transport` spelled with an **underscore** — `"streamable_http"`. CrewAI's adapter (see its integration page) expects a hyphen instead; mixing the two spellings raises a transport error.
{% endhint %}

### Test it works

Run the script above with a real `NOVADA_API_KEY` set in your environment. Against the live endpoint it prints:

```
TOOL_COUNT=30
```

...followed by a `novada_setup` response that opens with `# Welcome to Novada` and your live wallet balance — confirming the key authenticated and the round trip to the production server is real.
