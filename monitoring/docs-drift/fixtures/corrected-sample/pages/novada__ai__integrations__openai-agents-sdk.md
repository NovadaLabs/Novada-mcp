> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/integrations/openai-agents-sdk.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# OpenAI Agents SDK

<img src="https://cdn.jsdelivr.net/npm/simple-icons@latest/icons/openai.svg" alt="OpenAI logo" height="48" width="48">

## OpenAI Agents SDK

The [OpenAI Agents SDK](https://openai.github.io/openai-agents-python/) (`openai-agents`) connects to Novada's hosted MCP server over Streamable HTTP via `MCPServerStreamableHttp`, using one `NOVADA_API_KEY`.

### Get your key

Create a free account at [novada.com](https://novada.com/) — new signups get $10 of scraping credit, no card required. Copy your key from [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/); it's the same `NOVADA_API_KEY` every Novada integration on this page uses.

### Configure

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
Listing and calling tools over MCP never touches the OpenAI LLM API — no `OPENAI_API_KEY` is required for this step. You only need one once you run an actual `Agent`/`Runner` turn where the model itself decides when to call Novada's tools.
{% endhint %}

### Test it works

Run the script above with a real `NOVADA_API_KEY` set in your environment (no `OPENAI_API_KEY` needed). Against the live endpoint it prints:

```
TOOL_COUNT=30
```

...followed by a `novada_setup` result whose text opens with `# Welcome to Novada` and your live wallet balance — confirming the key authenticated and the round trip to the production server is real.
