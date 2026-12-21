> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/integrations/crewai.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# CrewAI

<img src="https://cdn.simpleicons.org/crewai" alt="CrewAI logo" height="48" width="48">

## CrewAI

[CrewAI](https://www.crewai.com/) agents can load Novada's tools through `crewai-tools`' `MCPServerAdapter`, which connects to Novada's hosted MCP server over Streamable HTTP with one `NOVADA_API_KEY`.

### Get your key

Create a free account at [novada.com](https://novada.com/) — new signups get $10 of scraping credit, no card required. Copy your key from [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/); it's the same `NOVADA_API_KEY` every Novada integration on this page uses.

### Configure

```bash
pip install crewai-tools mcpadapt
```

{% hint style="warning" %}
`crewai-tools` imports `mcpadapt` under a guarded `try/except` but does not declare it as a hard dependency — `pip install crewai-tools` alone leaves `MCPServerAdapter` importable but silently missing its MCP backend at runtime. Install `mcpadapt` explicitly alongside it, as shown above.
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
Note the transport value is `"streamable-http"` with a **hyphen** — this is `mcpadapt.core.MCPAdapt`'s `TRANSPORTS` dict key. LangChain's underscore spelling (`"streamable_http"`) raises `Invalid transport` here.
{% endhint %}

### Test it works

Run the script above with a real `NOVADA_API_KEY` set in your environment. Against the live endpoint it prints:

```
TOOL_COUNT=30
```

...followed by a `novada_setup` result — a plain string, CrewAI's native tool-output type — that opens with `# Welcome to Novada` and your live wallet balance, confirming the round trip to the production server is real.
