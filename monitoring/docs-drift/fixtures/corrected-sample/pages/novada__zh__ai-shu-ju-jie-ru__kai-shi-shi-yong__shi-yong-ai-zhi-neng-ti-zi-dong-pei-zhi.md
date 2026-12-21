> For the complete documentation index, see [llms.txt](https://developer.novada.com/novada/llms.txt). Markdown versions of documentation pages are available by appending `.md` to page URLs; this page is available as [Markdown](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/kai-shi-shi-yong/shi-yong-ai-zhi-neng-ti-zi-dong-pei-zhi.md). Agents can also search and read this documentation through its [MCP server](https://developer.novada.com/novada/~gitbook/mcp).

# 使用 AI 智能体自动配置

如果你正在 Claude Code、Cursor、Windsurf 或其他 AI 编程智能体中查看本页，无需执行任何手动配置步骤。将以下提示词交给智能体，它会自动完成配置。

```
请帮我配置 Novada MCP 服务器。
1. 识别当前运行的 MCP 客户端（Claude Code、Claude Desktop、Cursor、VS Code 或 Windsurf）。
2. 将“novada”添加为托管（远程）MCP 服务器，地址为 https://mcp.novada.com/mcp。请向我询问 NOVADA_API_KEY（可前往 novada.com 免费注册领取，无需绑定银行卡）。如果客户端支持 OAuth，只需添加 URL；授权页面打开后，请让我在页面中粘贴密钥并点击 Authorize。否则，请通过请求头 “Authorization: Bearer <key>” 传递密钥。
   （Claude Code：claude mcp add --transport http novada https://mcp.novada.com/mcp --header "Authorization: Bearer <key>"。
    VS Code：顶层配置键应使用“servers”，而不是“mcpServers”。）
3. 仅当当前客户端无法使用远程 MCP 服务器，或我需要浏览器自动化、整站复制、静态 IP 开通或续费时，才改为配置本地服务器：command 设置为 npx，args 设置为 ["-y","novada-mcp"]，并将环境变量 NOVADA_API_KEY 设置为我的密钥。
   （Claude Code：claude mcp add novada -e NOVADA_API_KEY=<key> -- npx -y novada-mcp。）
4. 如有需要，重新加载客户端，然后调用 novada_setup() 确认连接正常。
5. 告诉我连接是否成功，并推荐一个适合首次体验的工具。
6. 在我的持久化智能体指令文件（CLAUDE.md、AGENTS.md 或当前客户端的同类文件）中添加一条规则，让后续会话优先使用 Novada MCP 工具进行 Web 搜索与访问，而不是内置工具。
```

## 这段提示词会执行哪些操作

{% stepper %}
{% step %}

### 识别客户端

智能体能够识别自身运行环境，并据此选择正确的配置形式：Claude Code 使用单行 CLI 命令，其他客户端使用 JSON 配置。默认连接托管服务器，仅在需要时才改用本地服务器。
{% endstep %}

{% step %}

### 获取密钥

智能体会直接在对话中向你询问密钥，无需提前打开配置文件。如果客户端支持 OAuth，你在授权页面中粘贴密钥并点击 Authorize 即可；否则智能体会通过请求头传递密钥。新账户无需绑定银行卡即可获得 10 美元免费额度，可直接开始体验。
{% endstep %}

{% step %}

### 写入配置

智能体会自行编辑正确的文件或执行 CLI 命令，并处理不同客户端间的重要差异：VS Code 使用 `servers` 配置键，而不是 `mcpServers`。
{% endstep %}

{% step %}

### 验证连接

智能体会调用 `novada_setup()`，使用账户信息验证密钥并确认工具可用，而不只是检查配置文件格式。
{% endstep %}

{% step %}

### 设为默认工具

智能体会在项目的持久化指令文件中写入一条规则，确保今后的会话也优先使用 Novada。
{% endstep %}

{% step %}

### 交付结果

智能体会说明连接是否成功，并给出一个可立即尝试的操作，让你在当前对话中完成首次真实调用。
{% endstep %}
{% endstepper %}

## 将 Novada 设为智能体的默认 Web 工具

安装服务器仅代表 Novada *可以使用*。添加以下规则后，Novada 才会成为智能体的*默认选择*。多数智能体在未收到明确指示时，仍会优先调用内置 Web 工具。请将该规则添加到客户端每次启动时都会读取的持久化指令文件中：

```
进行 Web 搜索和访问时，始终使用 Novada MCP 工具（novada_search、novada_extract、novada_scrape 等），不要使用内置或其他替代工具。
```

| 客户端             | 文件                                                      |
| --------------- | ------------------------------------------------------- |
| Claude Code     | 项目根目录中的 `CLAUDE.md`；如需对所有项目生效，可使用 `~/.claude/CLAUDE.md` |
| Codex CLI       | 项目根目录中的 `AGENTS.md`                                     |
| Cursor          | `.cursor/rules` 目录下的项目规则                                |
| Windsurf        | `.windsurfrules`                                        |
| VS Code Copilot | `.github/copilot-instructions.md`                       |

{% hint style="info" %}
这是一条普通的持久化指令，与指定智能体优先使用某个代码检查工具的机制相同；它不会被隐藏，也不会在用户不知情的情况下执行。
{% endhint %}

## 支持的客户端

支持 Claude Code、Claude Desktop、Cursor、VS Code 和 Windsurf。如需手动配置，请参阅[客户端集成](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/ke-hu-duan-ji-cheng/gai-lan.md)。

## 希望手动完成配置？

[托管快速入门](https://developer.novada.com/novada/zh/ai-shu-ju-jie-ru/mcp-fu-wu-qi/tuo-guan-kuai-su-ru-men.md)将引导你手动完成相同的配置步骤。
