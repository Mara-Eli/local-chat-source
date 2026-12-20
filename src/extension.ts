import * as vscode from 'vscode';
import * as path from 'path';
import { ChatViewProvider } from './chatView';
import { McpManager } from './mcp';
import { ConversationStore } from './store';
import { FileSink } from './logfile';
import { log } from './logger';

export function activate(ctx: vscode.ExtensionContext) {
  // ---- logging: Output channel + rotating file in VS Code's per-extension log folder ----
  const channel = vscode.window.createOutputChannel('Local Chat');
  const logFile = path.join(ctx.logUri.fsPath, 'local-chat.log');
  const fileSink = new FileSink(logFile);
  log.addSink({ write: l => channel.appendLine(l) });
  log.addSink(fileSink);
  log.setLevel(String(vscode.workspace.getConfiguration('localChat').get('logLevel') ?? 'info'));
  log.info(
    'ext',
    `Local Chat ${ctx.extension.packageJSON.version} starting`,
    `VS Code ${vscode.version}, ${process.platform} ${process.arch}, Node ${process.version}`
  );

  const mcp = new McpManager();
  const store = new ConversationStore(path.join(ctx.globalStorageUri.fsPath, 'conversations'));
  const provider = new ChatViewProvider(ctx, mcp, store);

  ctx.subscriptions.push(
    channel,
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    vscode.commands.registerCommand('localChat.newChat', () => provider.newChat()),
    vscode.commands.registerCommand('localChat.showHistory', () => provider.showHistory()),
    vscode.commands.registerCommand('localChat.exportChat', () => provider.exportChat()),
    vscode.commands.registerCommand('localChat.clearHistory', () => provider.clearHistory()),
    vscode.commands.registerCommand('localChat.addSelection', () => provider.addSelection()),
    vscode.commands.registerCommand('localChat.addFile', () => provider.addFile()),
    vscode.commands.registerCommand('localChat.setApiKey', () => provider.setApiKey()),
    vscode.commands.registerCommand('localChat.clearApiKey', () => provider.clearApiKey()),
    vscode.commands.registerCommand('localChat.reconnectMcp', () => provider.reconnectMcp()),
    vscode.commands.registerCommand('localChat.importLmStudioMcp', () => provider.importLmStudioMcp()),
    vscode.commands.registerCommand('localChat.showLog', () => channel.show(true)),
    vscode.commands.registerCommand('localChat.openLogFile', async () => {
      try {
        await vscode.window.showTextDocument(vscode.Uri.file(logFile));
      } catch {
        void vscode.window.showInformationMessage('No log file yet.');
      }
    }),
    vscode.commands.registerCommand('localChat.copyDiagnostics', async () => {
      await vscode.env.clipboard.writeText(await provider.diagnostics());
      void vscode.window.showInformationMessage('Diagnostics copied. Secrets are redacted. Paste them when reporting a problem.');
    }),
    vscode.workspace.onDidChangeConfiguration(e => void provider.onConfigChanged(e)),
    { dispose: () => mcp.dispose() }
  );
}

export function deactivate() {}
