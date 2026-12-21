> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/ai/mcp-server/hosted-quickstart.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# Hosted — Quickstart

Connect your client directly to `mcp.novada.com` with nothing to install and no local Node process. This is the recommended option for most users. It supports OAuth: when your client connects, an authorization page opens, where you paste your API key and click Authorize.

{% stepper %}
{% step %}

## Get your API key

Copy your `NOVADA_API_KEY` from the Novada dashboard; hosted and local connections use the same key. You need it either way: paste it on the OAuth authorization page, or send it in a request header (next step).
{% endstep %}

{% step %}

## Configure your client

If your client supports OAuth, add only the server URL `https://mcp.novada.com/mcp`. When the authorization page opens, paste your API key and click **Authorize**. Otherwise, send the API key in a Bearer header:

```json
{
  "mcpServers": {
    "novada": {
      "url": "https://mcp.novada.com/mcp",
      "headers": { "Authorization": "Bearer your_key" }
    }
  }
}
```

If your client supports neither OAuth nor custom headers, use the [local server](https://developer.novada.com/novada/ai/mcp-server/local-quickstart.md) instead.

{% endstep %}
{% endstepper %}

{% hint style="info" %}
The hosted server lists all 29 hosted tools by default. To load fewer, add `?groups=core` or `?tools=search,extract` to the URL. The other 8 tools need the local server, which is also the right choice for browser automation, whole-site copy, or static IP purchase and renewal, or if your client does not support remote HTTP servers. See [Local MCP](https://developer.novada.com/novada/ai/mcp-server/local-quickstart.md) and the [Tools reference](https://developer.novada.com/novada/ai/mcp-server/tools-reference.md).
{% endhint %}
