> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/integrations/chatgpt-and-openai-api.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# ChatGPT & OpenAI API

<img src="https://cdn.jsdelivr.net/npm/simple-icons@latest/icons/openai.svg" alt="OpenAI logo" height="48" width="48">

## ChatGPT & OpenAI API

There are two distinct ways to plug Novada's hosted MCP server into OpenAI's products: as a **ChatGPT Developer Mode custom connector** (inside the ChatGPT app), or as a **remote MCP tool on the OpenAI Responses API** (from your own code). Both point at the same endpoint and the same `NOVADA_API_KEY`.

### Get your key

Create a free account at [novada.com](https://novada.com/) — new signups get $10 of scraping credit, no card required. Copy your key from [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/); it's the same `NOVADA_API_KEY` every Novada integration on this page uses.

{% hint style="info" %}
Both paths below are **account-gated**: the ChatGPT connector needs a qualifying paid ChatGPT account driven through the web UI, and the Responses API tool needs your own `OPENAI_API_KEY` plus a live model completion. Guidance below comes from OpenAI's current official docs, cross-checked against Novada's live endpoint behavior.
{% endhint %}

### Configure: ChatGPT Developer Mode (custom connector)

Requires a ChatGPT **Plus, Pro, Business, Enterprise, or Education** account with Developer Mode enabled (Business/Enterprise may need an admin to allow it in Workspace Settings).

{% stepper %}
{% step %}

### Enable Developer Mode

Settings → **Security and login** → enable **Developer Mode**.
{% endstep %}

{% step %}

### Create a Developer Mode app

ChatGPT **Plugins** → **+** → create a Developer Mode app pointing at the remote MCP URL.
{% endstep %}

{% step %}

### Configure the server URL

Server URL: `https://mcp.novada.com/mcp?apikey=<NOVADA_API_KEY>`, registered as **No Authentication** — ChatGPT's connector UI has no dedicated raw-API-key or bearer-credential field, so the key is baked directly into the URL and the URL itself becomes the credential.
{% endstep %}

{% step %}

### Enable the app in a conversation

The app appears under **Drafts** and is enabled per-conversation from the composer's Developer Mode tool.
{% endstep %}
{% endstepper %}

Developer Mode does not restrict you to `search`/`fetch` tools — that restriction only applies outside Developer Mode (e.g. Deep Research mode). All of Novada's tools, including write actions, are available once the connector is enabled.

### Configure: OpenAI Responses API (remote MCP tool)

Requires a standard `OPENAI_API_KEY` and a Responses API model that supports the `mcp` tool type. This is Responses-API-only — the older Chat Completions API does not support the `mcp` tool type.

```json
{
  "type": "mcp",
  "server_label": "novada",
  "server_url": "https://mcp.novada.com/mcp?apikey=<NOVADA_API_KEY>",
  "require_approval": "never"
}
```

Full call shape:

```bash
curl https://api.openai.com/v1/responses \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -d '{
    "model": "<a Responses-API model that supports the mcp tool type>",
    "tools": [{
      "type": "mcp",
      "server_label": "novada",
      "server_url": "https://mcp.novada.com/mcp?apikey=<NOVADA_API_KEY>",
      "require_approval": "never"
    }],
    "input": "Use novada_search to look up ..."
  }'
```

`require_approval` can also be `"always"`, or an object scoping `"never"` to specific `tool_names`. Optional fields include `authorization` (an OAuth-style bearer credential sent to the MCP server itself, as an alternative to baking the key into `server_url`), `allowed_tools`, `server_description`, and `defer_loading`.

### Test it works

**Developer Mode connector:** tag Novada from the composer's Developer Mode tool and ask ChatGPT to look something up on the web — a real result (not an error toast) confirms the connector authenticated and Novada's roughly 30 tools are reachable.

**Responses API:** run the `curl` call above with `input` set to something like `"Use novada_setup to confirm the connection"` — a successful response includes tool-call output referencing your live wallet balance, the same signal every other integration on this page checks for.
