# Local Chat (LM Studio + MCP)

A chat panel for VS Code that talks to models served by LM Studio and lets them use MCP tools.
No account, no subscription, nothing leaves your machine unless an MCP server you add does so.

## Setup
1. In LM Studio, load a model and start the local server (Developer tab). Default address: `http://localhost:1234/v1`.
2. Install the extension: Extensions view, `...` menu, **Install from VSIX...**, pick `local-chat-mcp-0.1.0.vsix`.
3. Open **Local Chat** in the activity bar and choose a model from the dropdown.

## Using it
- **Add context:** select code and press `Ctrl+Alt+L` (`Cmd+Alt+L` on Mac), or run *Local Chat: Add Current File to Chat*.
- **Code blocks:** each has Copy and Insert at cursor.
- **Stop** cancels generation and any pending tool approval.

## MCP tools
Add servers in Settings under `localChat.mcpServers`:

```json
"localChat.mcpServers": {
  "filesystem": {
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-filesystem", "${workspaceFolder}"]
  },
  "remote": { "url": "https://example.com/mcp" }
}
```

Every tool call asks for approval first. Choose **Always allow this tool** to add it to `localChat.autoApproveTools`
(supports `server__tool` and `server__*`).

Tool calling quality depends on the model. Use one trained for tools (for example Qwen2.5/3 or Llama 3.1+ instruct variants).

## Develop
```
npm install
npm run compile
```
Press F5 in VS Code to launch an Extension Development Host. `npm run package` builds the `.vsix`.
