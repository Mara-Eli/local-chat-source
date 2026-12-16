# Local Chat (LM Studio + MCP), version 0.1.0

A VS Code extension with a chat panel for models served by [LM Studio](https://lmstudio.ai). The model can also call tools from any MCP server you configure. It needs no account and no subscription, and your prompts go only to the LM Studio address you set (default `http://localhost:1234/v1`) plus whatever MCP servers you add.

> This README describes **version 0.1.0** only. Features added in later versions are not in this build.

## What this version does

- Streams chat replies from the model you pick in the panel header.
- Acts as an MCP client: connects to local (stdio) and remote (HTTP/SSE) MCP servers and runs a tool-calling loop until the model gives a final answer.
- Asks before every tool call, showing the arguments and the result. You can allow one call, always allow that tool, or decline.
- Adds the current selection or file to a message as context chips.
- Code blocks in replies have **Copy** and **Insert at cursor**.
- **Stop** cancels generation and any tool call waiting for approval. The **+** button starts a new chat.

**Not included:** inline autocomplete, edit-in-place diffs, codebase indexing, and saved conversations (a reload starts a fresh chat).

## Requirements

- VS Code 1.90 or newer.
- LM Studio with a model loaded and its local server running (Developer tab).
- Node.js, only if an MCP server you add is started with `npx` or `node`. Node 18+ is also needed to build from source.

## Install

**From the package:** in VS Code open the Extensions view, click the `...` menu, choose **Install from VSIX...**, and pick `local-chat-mcp-0.1.0.vsix`. Reload the window, then open **Local Chat** in the activity bar.

**From this source:**

```
npm install
npm run compile
```
Open the folder in VS Code and press **F5** to launch a test window with the extension loaded. Run `npm run package` to build the `.vsix`.

## Using it

1. Start the LM Studio server and load a model.
2. Open **Local Chat** in the activity bar and choose a model from the dropdown. The refresh button reloads the list.
3. Type a message. **Enter** sends, **Shift+Enter** adds a new line.
4. To give the model code, select it and press `Ctrl+Alt+L` (`Cmd+Alt+L` on Mac), or use the editor right-click menu. A chip appears above the message box; click its x to remove it. *Local Chat: Add Current File to Chat* attaches the whole file (cut off after 60,000 characters).
5. The **Tools** button shows each MCP server's status and tool count, with **Reconnect** and **Edit settings**.

## Settings

| Setting | Default | Purpose |
|---|---|---|
| `localChat.baseUrl` | `http://localhost:1234/v1` | LM Studio's OpenAI-compatible server address. |
| `localChat.model` | empty | Model used for chat. Set by the dropdown. |
| `localChat.temperature` | `0.2` | Sampling temperature. |
| `localChat.systemPrompt` | short coding-assistant prompt | System prompt sent with every request. The workspace folder path is appended. |
| `localChat.maxToolRounds` | `12` | Maximum tool-calling rounds per message. |
| `localChat.autoApproveTools` | `[]` | Tools that run without asking: `server__tool` or `server__*`. |
| `localChat.mcpServers` | `{}` | MCP servers the model can use (see below). |

## Commands

- **Local Chat: New Chat**
- **Local Chat: Add Selection to Chat** (`Ctrl+Alt+L` / `Cmd+Alt+L`)
- **Local Chat: Add Current File to Chat**
- **Local Chat: Reconnect MCP Servers**

## MCP tools

Add servers in settings under `localChat.mcpServers`:

```json
"localChat.mcpServers": {
  "filesystem": {
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-filesystem", "${workspaceFolder}"]
  },
  "remote": { "url": "https://example.com/mcp" }
}
```

Each entry takes either `command` (with optional `args`, `env`, `cwd`) for a local server, or `url` (with optional `headers`) for a remote one. Remote servers try streamable HTTP first and fall back to SSE. `"disabled": true` switches a server off. `${workspaceFolder}` is replaced with the first open folder. Changing this setting reconnects automatically.

Tool names reach the model as `server__tool`. Every call asks for approval unless the tool is listed in `localChat.autoApproveTools`; **Always allow this tool** adds it there. Tool output is cut off after 24,000 characters before it goes back to the model.

Tool-calling quality depends on the model. Use one trained for tools (for example Qwen or Llama 3.1+ instruct models). Some models write tool calls as plain text instead of using the proper format; this version does not run those.

## Troubleshooting

- **Dropdown empty or an error banner shows:** check that the LM Studio server is running and that `localChat.baseUrl` is correct. This version reads only `/v1/models`; if your LM Studio answers that with an empty reply, the list stays empty.
- **Nothing happens when sending:** a model must be selected in the dropdown.
- **A tool server shows "Failed" under Tools:** the error text is listed there. The server command must run on your machine, and connecting times out after 30 seconds.

## Project layout

```
src/extension.ts   activation, commands
src/chatView.ts    chat panel host: messages, approvals, context, models
src/lmstudio.ts   LM Studio client: model list and streaming chat
src/mcp.ts         MCP client manager
src/agent.ts       tool-calling loop
media/main.js      panel UI script
media/main.css     panel styles
```

## Version history

- **0.1.0:** First release. Chat panel for LM Studio models with streaming replies, an MCP client with a tool-calling loop, per-call tool approval ("Allow", "Always allow this tool", "Decline"), selection/file context, and code-block Copy / Insert at cursor.
