import * as vscode from 'vscode';
import { ChatViewProvider } from './chatView';
import { McpManager } from './mcp';

export function activate(ctx: vscode.ExtensionContext) {
  const mcp = new McpManager();
  const provider = new ChatViewProvider(ctx, mcp);

  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    vscode.commands.registerCommand('localChat.newChat', () => provider.newChat()),
    vscode.commands.registerCommand('localChat.addSelection', () => provider.addSelection()),
    vscode.commands.registerCommand('localChat.addFile', () => provider.addFile()),
    vscode.commands.registerCommand('localChat.reconnectMcp', () => provider.reconnectMcp()),
    vscode.workspace.onDidChangeConfiguration(e => provider.onConfigChanged(e)),
    { dispose: () => mcp.dispose() }
  );
}

export function deactivate() {}
