import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as path from 'path';
import { McpManager, ServerConfig } from './mcp';
import { ChatMessage, listModels } from './lmstudio';
import { runAgent } from './agent';

const MAX_FILE_CHARS = 60_000;

export class ChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = 'localChat.chatView';

  private view?: vscode.WebviewView;
  private history: ChatMessage[] = [];
  private abort?: AbortController;
  private busy = false;
  private mcpStarted = false;
  private approvals = new Map<string, { tool: string; resolve: (ok: boolean) => void }>();
  private contexts = new Map<string, { label: string; content: string }>();

  constructor(private ctx: vscode.ExtensionContext, private mcp: McpManager) {
    mcp.onChange = () => this.post({ type: 'mcp', servers: mcp.statuses() });
  }

  // ---- helpers -----------------------------------------------------------
  private cfg() {
    return vscode.workspace.getConfiguration('localChat');
  }
  private baseUrl(): string {
    return String(this.cfg().get('baseUrl') || 'http://localhost:1234/v1').replace(/\/+$/, '');
  }
  private post(m: unknown) {
    void this.view?.webview.postMessage(m);
  }
  private root(): string | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  // ---- view lifecycle ----------------------------------------------------
  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    const media = vscode.Uri.joinPath(this.ctx.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage(m => this.onMessage(m));
  }

  private async onMessage(m: any) {
    switch (m.type) {
      case 'ready':
        this.post({
          type: 'contexts',
          items: [...this.contexts].map(([id, c]) => ({ id, label: c.label }))
        });
        this.post({ type: 'mcp', servers: this.mcp.statuses() });
        this.post({ type: 'busy', busy: this.busy });
        void this.refreshModels();
        if (!this.mcpStarted) void this.reconnectMcp();
        break;
      case 'send':
        void this.handleSend(String(m.text ?? ''), Array.isArray(m.ctx) ? m.ctx : []);
        break;
      case 'stop':
        this.stop();
        break;
      case 'model':
        await this.cfg().update('model', String(m.model), vscode.ConfigurationTarget.Global);
        break;
      case 'refresh':
        void this.refreshModels();
        break;
      case 'approve': {
        const a = this.approvals.get(m.id);
        if (!a) break;
        if (m.ok && m.always) await this.alwaysAllow(a.tool);
        this.approvals.delete(m.id);
        a.resolve(Boolean(m.ok));
        break;
      }
      case 'insert':
        await this.insertCode(String(m.code ?? ''));
        break;
      case 'removeContext':
        this.contexts.delete(m.id);
        break;
      case 'newChat':
        this.newChat();
        break;
      case 'reconnect':
        void this.reconnectMcp();
        break;
      case 'openSettings':
        void vscode.commands.executeCommand('workbench.action.openSettings', 'localChat');
        break;
    }
  }

  // ---- commands ----------------------------------------------------------
  newChat() {
    this.stop();
    this.history = [];
    this.contexts.clear();
    this.post({ type: 'cleared' });
  }

  async addSelection() {
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.selection.isEmpty) {
      void vscode.window.showInformationMessage('Select some code first.');
      return;
    }
    const sel = ed.selection;
    const label = `${path.basename(ed.document.fileName)}:${sel.start.line + 1}-${sel.end.line + 1}`;
    await this.addContext(label, ed.document.getText(sel), ed.document.languageId);
  }

  async addFile() {
    const ed = vscode.window.activeTextEditor;
    if (!ed) {
      void vscode.window.showInformationMessage('Open a file first.');
      return;
    }
    let text = ed.document.getText();
    if (text.length > MAX_FILE_CHARS) text = text.slice(0, MAX_FILE_CHARS) + '\n…[file truncated]';
    await this.addContext(path.basename(ed.document.fileName), text, ed.document.languageId);
  }

  private async addContext(label: string, content: string, lang: string) {
    const id = crypto.randomUUID();
    this.contexts.set(id, { label, content: '```' + lang + '\n' + content + '\n```' });
    await vscode.commands.executeCommand('localChat.chatView.focus');
    this.post({ type: 'context', item: { id, label } });
  }

  async reconnectMcp() {
    this.mcpStarted = true;
    const servers = this.cfg().get<Record<string, ServerConfig>>('mcpServers') ?? {};
    await this.mcp.connectAll(servers, this.root());
  }

  onConfigChanged(e: vscode.ConfigurationChangeEvent) {
    if (e.affectsConfiguration('localChat.mcpServers')) void this.reconnectMcp();
    if (e.affectsConfiguration('localChat.baseUrl')) void this.refreshModels();
  }

  // ---- models ------------------------------------------------------------
  private async refreshModels() {
    try {
      const models = await listModels(this.baseUrl());
      let selected = String(this.cfg().get('model') ?? '');
      if (!models.includes(selected)) {
        selected = models[0] ?? '';
        await this.cfg().update('model', selected, vscode.ConfigurationTarget.Global);
      }
      this.post({ type: 'models', models, selected });
    } catch (e) {
      this.post({
        type: 'models',
        models: [],
        selected: '',
        error: e instanceof Error ? e.message : String(e)
      });
    }
  }

  // ---- chat --------------------------------------------------------------
  private stop() {
    this.abort?.abort();
    for (const a of this.approvals.values()) a.resolve(false);
    this.approvals.clear();
  }

  private async handleSend(text: string, ctxIds: string[]) {
    if (this.busy || !text.trim()) return;
    const model = String(this.cfg().get('model') ?? '');
    if (!model) {
      this.post({
        type: 'error',
        text: 'No model selected. Load a model in LM Studio, start its server, then press refresh.'
      });
      return;
    }

    const blocks = ctxIds
      .map(id => this.contexts.get(id))
      .filter((c): c is { label: string; content: string } => !!c)
      .map(c => `Context from ${c.label}:\n${c.content}`);
    ctxIds.forEach(id => this.contexts.delete(id));
    this.history.push({
      role: 'user',
      content: blocks.length ? `${blocks.join('\n\n')}\n\n${text}` : text
    });

    const root = this.root();
    const system =
      String(this.cfg().get('systemPrompt') ?? '') + (root ? `\n\nWorkspace folder: ${root}` : '');

    this.busy = true;
    this.post({ type: 'busy', busy: true });
    this.abort = new AbortController();
    const signal = this.abort.signal;
    const historyLenBefore = this.history.length;

    try {
      await runAgent({
        baseUrl: this.baseUrl(),
        model,
        system,
        history: this.history,
        mcp: this.mcp,
        autoApprove: this.cfg().get<string[]>('autoApproveTools') ?? [],
        maxRounds: Number(this.cfg().get('maxToolRounds') ?? 12),
        temperature: Number(this.cfg().get('temperature') ?? 0.2),
        signal,
        hooks: {
          onAssistantStart: () => this.post({ type: 'assistantStart' }),
          onDelta: t => this.post({ type: 'delta', text: t }),
          onAssistantEnd: () => this.post({ type: 'assistantEnd' }),
          onToolRequest: (id, name, args, auto) =>
            this.post({ type: 'toolRequest', id, name, args, auto }),
          requestApproval: (id, tool) =>
            new Promise<boolean>(resolve => {
              if (signal.aborted) return resolve(false);
              this.approvals.set(id, { tool, resolve });
            }),
          onToolResult: (id, text, isError) => this.post({ type: 'toolResult', id, text, isError })
        }
      });
    } catch (e) {
      if (!signal.aborted) {
        this.post({ type: 'error', text: e instanceof Error ? e.message : String(e) });
      }
    } finally {
      // Keep the transcript valid for the next turn if we stopped mid tool-call.
      this.repairHistory(historyLenBefore);
      this.busy = false;
      this.post({ type: 'busy', busy: false });
    }
  }

  /** Drop a trailing assistant message whose tool calls never got results. */
  private repairHistory(minLen: number) {
    for (;;) {
      const last = this.history[this.history.length - 1];
      if (!last || this.history.length < minLen) return;
      if (last.role === 'assistant' && last.tool_calls?.length) {
        const answered = new Set(
          this.history.filter(m => m.role === 'tool').map(m => m.tool_call_id)
        );
        if (last.tool_calls.every(c => answered.has(c.id))) return;
        this.history.pop();
      } else if (last.role === 'tool') {
        // find owning assistant message; if incomplete, unwind
        const idx = this.history.map(m => m.role).lastIndexOf('assistant');
        const owner = this.history[idx];
        const answered = new Set(
          this.history.slice(idx + 1).filter(m => m.role === 'tool').map(m => m.tool_call_id)
        );
        if (owner?.tool_calls?.every(c => answered.has(c.id))) return;
        this.history.splice(idx);
      } else {
        return;
      }
    }
  }

  private async alwaysAllow(tool: string) {
    const cur = this.cfg().get<string[]>('autoApproveTools') ?? [];
    if (!cur.includes(tool)) {
      await this.cfg().update('autoApproveTools', [...cur, tool], vscode.ConfigurationTarget.Global);
    }
  }

  private async insertCode(code: string) {
    const ed = vscode.window.activeTextEditor ?? vscode.window.visibleTextEditors[0];
    if (!ed) {
      void vscode.window.showInformationMessage('Open a file to insert code into.');
      return;
    }
    await ed.edit(b => b.replace(ed.selection, code));
  }

  // ---- html --------------------------------------------------------------
  private html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = crypto.randomBytes(16).toString('hex');
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.css'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.js'));
    return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link href="${css}" rel="stylesheet">
</head><body>
<header>
  <select id="model" aria-label="Model"></select>
  <button id="refresh" title="Refresh models" aria-label="Refresh models">&#8635;</button>
  <button id="mcp" title="MCP servers" aria-label="MCP servers" aria-expanded="false">Tools</button>
  <button id="new" title="New chat" aria-label="New chat">+</button>
</header>
<section id="mcpPanel" hidden></section>
<div id="banner" hidden></div>
<main id="log" aria-live="polite"></main>
<footer>
  <div id="chips"></div>
  <textarea id="input" rows="1" placeholder="Ask about your code…  (Enter to send, Shift+Enter for a new line)" aria-label="Message"></textarea>
  <div class="row"><span class="hint" id="hint"></span><button id="send" class="primary">Send</button></div>
</footer>
<script nonce="${nonce}" src="${js}"></script>
</body></html>`;
  }
}
