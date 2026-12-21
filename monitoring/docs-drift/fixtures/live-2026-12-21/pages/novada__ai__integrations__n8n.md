> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/integrations/n8n.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# n8n

<img src="https://cdn.simpleicons.org/n8n" alt="n8n logo" height="48" width="48">

## n8n

n8n's **MCP Client Tool** node (`n8n-nodes-langchain.toolmcp`) can drive an AI Agent workflow against Novada's hosted MCP server over Streamable HTTP with one `NOVADA_API_KEY`.

### Get your key

Create a free account at [novada.com](https://novada.com/) — new signups get $10 of scraping credit, no card required. Copy your key from [dashboard.novada.com/api-key](https://dashboard.novada.com/api-key/); it's the same `NOVADA_API_KEY` every Novada integration on this page uses.

{% hint style="warning" %}
The node's default/legacy **Server Transport: SSE** mode will hang against Novada. Novada's server is a modern single-endpoint Streamable HTTP server — a plain `GET` with `Accept: text/event-stream` returns `HTTP 200` and then hangs with no data, because it never proactively pushes an SSE stream. Select **Server Transport: HTTP Streamable** (shipped in node version ≥1.1 via [n8n PR #15454](https://github.com/n8n-io/n8n/pull/15454)) instead.
{% endhint %}

### Configure

{% stepper %}
{% step %}

#### Add the MCP Client Tool node

Add an **MCP Client Tool** node (node version ≥1.1) to a workflow with an AI Agent.
{% endstep %}

{% step %}

#### Select the server transport

Set **Server Transport** to `HTTP Streamable` — not the default `SSE`.
{% endstep %}

{% step %}

#### Configure the endpoint and authentication

Set **Endpoint / URL** to:

```
https://mcp.novada.com/mcp?apikey=<NOVADA_API_KEY>
```

Set **Authentication** to `None` — the key travels in the URL itself.

Alternatively, leave the URL bare:

```
https://mcp.novada.com/mcp
```

Set **Authentication** to `Bearer`, with the credential value set to your Novada API key. Both were confirmed to work directly against the live endpoint.
{% endstep %}

{% step %}

#### Include tools

Set **Tools to Include** to `All` — Novada exposes roughly 30 tools this way, or select specific `novada_*` tools instead.
{% endstep %}
{% endstepper %}

### Test it works

Save the node and open the workflow's execution log after a run — a successful call shows the AI Agent invoking a `novada_*` tool and getting a JSON result back, not a timeout. You can also confirm the node picked up the right transport by checking that it doesn't hang on connect; if it does, re-open the node and re-select **HTTP Streamable** — [n8n#24967](https://github.com/n8n-io/n8n/issues/24967) is an open bug where the transport dropdown selection can silently fail to save.

{% hint style="info" %}
This page is **config-verified, not runtime-tested** — no running n8n instance was available to exercise the node end-to-end during our verification pass. The guidance above comes from n8n's current official docs for the MCP Client Tool node, the merged PR that shipped HTTP Streamable support, and direct HTTP probes against the live `mcp.novada.com` endpoint confirming it requires that mode rather than legacy SSE.
{% endhint %}
