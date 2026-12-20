# Local Chat (LM Studio + MCP), version 0.2.0

A VS Code extension with a chat panel for local models (LM Studio, Ollama, llama.cpp, vLLM, or any OpenAI-compatible server). The model can also call tools from MCP servers you configure. It needs no account and no subscription, and your prompts go only to the model address you set, plus whatever MCP servers you add.

> This README describes **version 0.2.0** only. Earlier versions (0.1.0 to 0.1.3) are separate builds and are not modified by this one.

## What's new in 0.2.0

- **Chat history.** Every chat is saved and can be reopened, searched, renamed, deleted, or exported as Markdown. The previous chat reopens when VS Code restarts.
- **Error logging.** A *Local Chat* output channel and a rotating log file record requests, retries, MCP activity and errors, with API keys and tokens redacted. *Copy Diagnostics* gathers everything needed for a bug report.
- **Better MCP handling.** Server error output is captured and shown, so "Connection closed" now comes with the actual reason. Per-server restart, automatic restart after a crash, tool timeouts, Stop that cancels a running tool, per-tool on/off switches, `${env:NAME}` variables, a PATH setting for servers VS Code cannot find, and one-click import from LM Studio's `mcp.json`.
- **Broader API support.** Multiple providers with their own API keys, extra request parameters, retries and timeouts, servers that ignore streaming, reasoning shown in a Thinking block, tool calls that a model writes as plain text, and LM Studio's native chat endpoint.

## What it does

- Streams chat replies from the model you pick in the panel header.
- Acts as an MCP client for local (stdio) and remote (HTTP/SSE) servers, with a tool-calling loop.
- Asks before every tool call and shows the arguments and result. You can allow once, always allow a tool, or decline.
- Adds the current selection or file as context chips.
- Code blocks have **Copy** and **Insert at cursor**.

**Not included:** inline autocomplete, edit-in-place diffs, codebase indexing, image or file attachments, MCP resources and prompts, and token streaming in LM Studio native mode.

## Requirements

- VS Code 1.90 or newer.
- A running model server. For LM Studio: load a model and start the local server (Developer tab).
- Node.js, only if an MCP server you add is started with `npx` or `node`. Node 18+ is also needed to build from source.

## Install

**From the package:** open the Extensions view, click the `...` menu, choose **Install from VSIX...**, and pick `local-chat-mcp-0.2.0.vsix`. Reload the window, then open **Local Chat** in the activity bar.

**From this source:**

```
npm install
npm run compile
```

Open the folder in VS Code and press **F5** to launch a test window. Run `npm run package` to build the `.vsix`.

## Using it

1. Start your model server and open **Local Chat**.
2. Pick a model from the dropdown. **Refresh** reloads the list.
3. Type a message. **Enter** sends, **Shift+Enter** adds a new line. **Stop** cancels generation and any running tool.
4. To give the model code, select it and press `Ctrl+Alt+L` (`Cmd+Alt+L` on Mac), or use the editor right-click menu. *Add Current File to Chat* attaches the whole file (cut off after 60,000 characters).

### Chat history

Chats are saved after every message as JSON files in the extension's storage folder, on your machine only. **History** opens a list with search, **Rename** and **Delete** per chat, **Export this chat** (opens Markdown in an editor tab) and **Delete all**. The title comes from your first message. By default the newest 100 chats are kept (`localChat.history.maxConversations`). Turn saving off with `localChat.history.enabled`.

A tool call that was waiting or running when VS Code closed is shown as "Failed (Interrupted)" when the chat is reopened.

### Providers

The built-in **LM Studio** provider uses `localChat.baseUrl`. Add more in `localChat.providers`; a dropdown appears once there are two or more. Each provider keeps its own model choice and its own API key.

```json
"localChat.providers": [
  { "id": "ollama", "name": "Ollama", "baseUrl": "http://localhost:11434/v1" },
  { "id": "vllm", "name": "vLLM", "baseUrl": "http://localhost:8000/v1", "defaultModel": "my-model" }
]
```

Entries take `id` and `baseUrl` (required), plus optional `name`, `type`, `headers` and `defaultModel`.

**API keys.** Click **Key** or run *Local Chat: Set API Key*. Keys are stored in VS Code's encrypted secret storage and sent as `Authorization: Bearer <key>`. A key saved by version 0.1.3 is still used for LM Studio.

**Request parameters.** `localChat.temperature` and `localChat.requestParameters` (for example `{ "top_p": 0.9, "max_tokens": 2048 }`) are sent with every request. `localChat.request.timeoutSec` (default 120) limits the wait for the first response, and `localChat.request.maxRetries` (default 2) retries network errors and 429/502/503/504 replies. Timeouts are not retried.

**Models that behave differently.** Servers that ignore streaming and return one JSON reply work. Reasoning sent in `reasoning_content`, or written between `<think>` tags, appears in a collapsible Thinking block (turn off with `localChat.showReasoning`). Some models write a tool call as text, such as `<tool_call>{...}</tool_call>`, instead of using the structured format; these are detected and run, but only when the name matches a configured tool.

#### LM Studio native mode

Setting `"type": "lmstudio-native"` on a provider sends chats to LM Studio's `/api/v1/chat`. In this mode **LM Studio runs the tools**, not this extension, which is how you reach servers from LM Studio's own `mcp.json`:

```json
"localChat.providers": [
  {
    "id": "lms-native",
    "name": "LM Studio (tools via mcp.json)",
    "type": "lmstudio-native",
    "baseUrl": "http://localhost:1234",
    "integrations": ["mcp/playwright"],
    "contextLength": 8000
  }
]
```

`integrations` is passed through unchanged (plugin ids such as `mcp/playwright`, or plugin and ephemeral MCP objects as described in LM Studio's API docs). Things to know:

- It needs LM Studio 0.4.0 or newer. LM Studio's server settings must allow calling servers from `mcp.json`, and an API token needs that permission if authentication is on.
- The reply arrives as a whole turn rather than token by token, and tool calls appear as cards once the turn finishes.
- This extension's approval prompts do not apply; LM Studio decides what runs.
- Follow-up messages continue from the response id LM Studio returned. If LM Studio no longer has it, you are asked to start a new chat.
- This mode was built from LM Studio's published request and response format and tested against a simulated server, not a real LM Studio.

## MCP tools

Add servers under `localChat.mcpServers`. Both the plain form and the `{ "mcpServers": { ... } }` wrapper used by LM Studio's `mcp.json` are accepted.

```json
"localChat.mcpServers": {
  "filesystem": {
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-filesystem", "${workspaceFolder}"]
  },
  "remote": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ${env:MY_TOKEN}" } }
}
```

Local servers take `command` with optional `args`, `env` and `cwd`. Remote servers take `url` with optional `headers`; streamable HTTP is tried first, then SSE (or set `"type": "http"` / `"sse"`). `"disabled": true` switches one off. Variables `${workspaceFolder}`, `${userHome}` and `${env:NAME}` work in commands, arguments, env values, URLs and headers. Changing the setting reconnects automatically.

**Import from LM Studio:** run *Local Chat: Import MCP Servers from LM Studio (mcp.json)*. It reads `~/.lmstudio/mcp.json` (or asks you to pick a file), lets you choose servers, and adds them to your settings.

**Tools panel.** The **Tools** button lists each server with its state, tool count, and any error with the server's own output. **Restart** restarts one server, and a checkbox per tool hides it from the model (saved in `localChat.disabledTools`).

**Behavior.**
- A crashed server restarts automatically, up to 3 attempts (`localChat.mcp.autoReconnect`). A tool call that hits a dropped connection restarts the server once and retries.
- A tool call that runs longer than `localChat.mcp.toolTimeoutSec` (default 60) is reported as timed out. **Stop** cancels a running tool.
- A server has `localChat.mcp.connectTimeoutSec` (default 30) to start. Raise it if `npx` downloads a package on first run.
- Local servers receive VS Code's environment (`localChat.mcp.inheritEnv`). Add folders to `localChat.mcp.extraPath` if VS Code does not see your terminal's PATH; on macOS `/opt/homebrew/bin` and `/usr/local/bin` are added automatically.
- Tool names reach the model as `server__tool`. Every call asks for approval unless listed in `localChat.autoApproveTools` (`server__tool` or `server__*`); **Always allow this tool** adds it there. Tool output is cut after 24,000 characters.

Tool calling quality depends on the model. Use one trained for tools (for example recent Qwen or Llama 3.1+ instruct models).

## Logging and diagnostics

- **Local Chat: Show Log** opens the *Local Chat* output channel (the **Log** button in the panel does the same).
- **Local Chat: Open Log File** opens the same log as a file in VS Code's log folder for this extension. The file rotates at about 1 MB and keeps one backup.
- `localChat.logLevel` is `info` by default. `debug` adds request summaries (provider, model, message and tool counts, never message text), the arguments passed to tools, and the MCP servers' stderr output.
- API keys, bearer tokens and custom header values are replaced with `***` in every log line.
- **Local Chat: Copy Diagnostics** puts versions, providers (with key set or not), MCP server states and the last 80 log lines on the clipboard.
- Errors from the panel's own script are reported to the same log.

## Settings

| Setting | Default | Purpose |
|---|---|---|
| `localChat.baseUrl` | `http://localhost:1234/v1` | Built-in LM Studio provider address (an `/api/v1` ending also works) |
| `localChat.providers` | `[]` | Extra providers (see above) |
| `localChat.model` | empty | Fallback model id for LM Studio when the list cannot load |
| `localChat.temperature` | `0.2` | Sampling temperature |
| `localChat.requestParameters` | `{}` | Extra parameters merged into every request |
| `localChat.systemPrompt` | coding assistant prompt | System prompt; the workspace folder is appended |
| `localChat.maxToolRounds` | `12` | Tool rounds allowed per message |
| `localChat.autoApproveTools` | `[]` | Tools that run without asking |
| `localChat.disabledTools` | `[]` | Tools hidden from the model |
| `localChat.mcpServers` | `{}` | MCP servers |
| `localChat.mcp.toolTimeoutSec` | `60` | Per-call tool timeout |
| `localChat.mcp.connectTimeoutSec` | `30` | Server start-up timeout |
| `localChat.mcp.autoReconnect` | `true` | Restart crashed servers |
| `localChat.mcp.inheritEnv` | `true` | Pass VS Code's environment to local servers |
| `localChat.mcp.extraPath` | `[]` | Extra PATH folders for local servers |
| `localChat.request.timeoutSec` | `120` | Wait for the first response |
| `localChat.request.maxRetries` | `2` | Retries for transient failures |
| `localChat.history.enabled` | `true` | Save chats |
| `localChat.history.maxConversations` | `100` | Chats kept |
| `localChat.showReasoning` | `true` | Show the Thinking block |
| `localChat.logLevel` | `info` | `error`, `warn`, `info` or `debug` |

## Commands

New Chat, Show Chat History, Export Chat as Markdown, Delete All Saved Chats, Add Selection to Chat (`Ctrl+Alt+L` / `Cmd+Alt+L`), Add Current File to Chat, Set API Key, Remove API Key, Reconnect MCP Servers, Import MCP Servers from LM Studio, Show Log, Open Log File, Copy Diagnostics. New Chat, History and Log are also buttons in the view's title bar.

## Troubleshooting

- **"Can't reach ..." :** start the server (in LM Studio, Developer tab) and check `localChat.baseUrl` or the provider's address.
- **"Answered but did not return a model list":** load a model, or type its id into `localChat.model`; chat works without the list. For LM Studio, also check that CORS is enabled in its server settings.
- **"Requires an API key" or "rejected the API key":** set or replace the key with the **Key** button.
- **MCP server shows Failed:** read the error under **Tools**. It includes the command that was run and anything the server printed. "Command not found" usually means VS Code cannot see your PATH; use the full path to the command or add its folder to `localChat.mcp.extraPath`.
- **An MCP server works in a terminal but not here:** run **Copy Diagnostics** and set `localChat.logLevel` to `debug` for the server's full output.
- **The reply is empty or only reasoning:** raise `max_tokens` in `localChat.requestParameters`, or try again.

## Testing status

The extension logic was tested with automated checks against simulated servers: the history store, the API client (streaming, retries, timeouts, abort, authentication), a real MCP server process (start-up failures, crashes, timeouts, cancellation), the agent loop, the panel controller with a stand-in for the VS Code API, and the panel script in a simulated browser. It has not been run inside a real VS Code window or against a real LM Studio, so expect to report rough edges.

## Project layout

```
src/extension.ts   activation, commands, log sinks
src/chatView.ts    panel controller: history, providers, keys, MCP management, approvals
src/api.ts         model client: model lists, streaming chat, LM Studio native chat
src/agent.ts       tool-calling loop (OpenAI style and LM Studio native)
src/mcp.ts         MCP client manager
src/store.ts       saved-chat storage and Markdown export
src/providers.ts   provider list from settings
src/toolparse.ts   tool calls written as plain text
src/logger.ts      logging and redaction
src/logfile.ts     rotating log file
media/main.js      panel script
media/main.css     panel styles
```

## Version history

- **0.2.0:** chat history, logging and diagnostics, rebuilt MCP handling, multiple providers and broader API support.
- **0.1.3:** API key support, Key button, visible feedback on New chat.
- **0.1.2:** reads LM Studio's native model list and accepts a base URL ending in `/api/v1`.
- **0.1.1:** model-list fallback, saved model kept when the lookup fails, clearer errors.
- **0.1.0:** first release: chat, MCP tools, approvals, context, code-block actions.
