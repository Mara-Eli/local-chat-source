import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { McpManager } from './mcp';
import { AuthError, ChatMessage, Provider, listModels } from './api';
import { buildProviders } from './providers';
import { runAgent } from './agent';
import { Conversation, ConversationStore, ViewItem, newConversation, titleFrom, toMarkdown } from './store';
import { log, fmtErr } from './logger';

const MAX_FILE_CHARS = 60_000;
const K_PROVIDER = 'localChat.providerId';
const K_MODELS = 'localChat.models';
const K_LAST = 'localChat.lastConversation';

export class ChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = 'localChat.chatView';

  private view?: vscode.WebviewView;
  private conv: Conversation;
  private providers: Provider[] = [];
  private abort?: AbortController;
  private runPromise?: Promise<void>;
  private approvals = new Map<string, { tool: string; resolve: (ok: boolean) => void }>();
  private contexts = new Map<string, { label: string; content: string }>();
  private mcpStarted = false;
  private booted: Promise<void>;

  constructor(private ctx: vscode.ExtensionContext, private mcp: McpManager, private store: ConversationStore) {
    this.reloadProviders();
    const p = this.provider();
    this.conv = newConversation(p.id, this.savedModel(p));
    mcp.onChange = () => this.post({ type: 'mcp', servers: mcp.statuses() });
    this.applyMcpSettings();
    this.booted = this.boot();
  }

  // ---------- small helpers ----------
  private cfg() {
    return vscode.workspace.getConfiguration('localChat');
  }
  private num(key: string, def: number): number {
    const v = Number(this.cfg().get(key));
    return Number.isFinite(v) ? v : def;
  }
  private post(m: unknown) {
    void this.view?.webview.postMessage(m);
  }
  private root(): string | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }
  private historyOn(): boolean {
    return this.cfg().get<boolean>('history.enabled') !== false;
  }

  private async boot() {
    try {
      this.store.maxConversations = this.num('history.maxConversations', 100);
      await this.store.init();
      const last = this.ctx.globalState.get<string>(K_LAST);
      if (last && this.historyOn() && this.store.list().some(s => s.id === last)) {
        const c = await this.store.load(last);
        if (c) {
          this.conv = this.sanitize(c);
          log.info('chat', `restored chat "${c.title}"`);
        }
      }
    } catch (e) {
      log.error('chat', 'could not start the history store', fmtErr(e));
    }
  }

  private sanitize(c: Conversation): Conversation {
    c.view = c.view.map(v =>
      v.k === 'tool' && (v.state === 'pending' || v.state === 'running') ? { ...v, state: 'failed', result: v.result ?? 'Interrupted' } : v
    );
    return c;
  }

  // ---------- providers, keys, models ----------
  private reloadProviders() {
    const c = this.cfg();
    const r = buildProviders(String(c.get('baseUrl') ?? ''), c.get('providers'), String(c.get('model') ?? ''));
    r.warnings.forEach(w => log.warn('config', w));
    this.providers = r.providers;
    for (const p of this.providers) for (const v of Object.values(p.headers ?? {})) log.addSecret(v);
  }
  private provider(): Provider {
    const id = this.ctx.globalState.get<string>(K_PROVIDER);
    return this.providers.find(p => p.id === id) ?? this.providers[0];
  }
  private savedModel(p: Provider): string {
    const m = this.ctx.globalState.get<Record<string, string>>(K_MODELS) ?? {};
    return m[p.id] || p.defaultModel || '';
  }
  private async saveModel(p: Provider, model: string) {
    const m = { ...(this.ctx.globalState.get<Record<string, string>>(K_MODELS) ?? {}) };
    m[p.id] = model;
    await this.ctx.globalState.update(K_MODELS, m);
  }
  private async keyFor(p: Provider): Promise<string | undefined> {
    const k =
      (await this.ctx.secrets.get(`localChat.apiKey.${p.id}`)) ||
      (p.id === 'lmstudio' ? await this.ctx.secrets.get('localChat.apiKey') : undefined) ||
      undefined;
    log.addSecret(k);
    return k;
  }

  private async postProviders() {
    const list = await Promise.all(
      this.providers.map(async p => ({ id: p.id, name: p.name, type: p.type, hasKey: !!(await this.keyFor(p)) }))
    );
    this.post({ type: 'providers', list, selected: this.provider().id });
  }

  private async refreshModels() {
    const p = this.provider();
    const saved = this.savedModel(p);
    try {
      const models = await listModels(p, await this.keyFor(p));
      let selected = saved;
      if (models.length && !models.includes(saved)) selected = models[0];
      if (selected && selected !== saved) await this.saveModel(p, selected);
      this.post({ type: 'models', providerId: p.id, models: models.length ? models : saved ? [saved] : [], selected });
    } catch (e) {
      log.warn('models', `${p.name}: ${fmtErr(e)}`);
      this.post({
        type: 'models',
        providerId: p.id,
        models: saved ? [saved] : [],
        selected: saved,
        error: fmtErr(e),
        auth: e instanceof AuthError
      });
    }
  }

  async setApiKey() {
    const p = await this.pickProvider('Set the API key for which provider?');
    if (!p) return;
    const value = await vscode.window.showInputBox({
      title: `${p.name} API key`,
      prompt: "Stored in VS Code's encrypted secret storage. Leave empty to cancel.",
      password: true,
      ignoreFocusOut: true
    });
    if (!value || !value.trim()) return;
    await this.ctx.secrets.store(`localChat.apiKey.${p.id}`, value.trim());
    log.addSecret(value.trim());
    log.info('keys', `API key saved for ${p.name}`);
    await this.postProviders();
    if (p.id === this.provider().id) void this.refreshModels();
  }

  async clearApiKey() {
    const p = await this.pickProvider('Remove the API key for which provider?');
    if (!p) return;
    await this.ctx.secrets.delete(`localChat.apiKey.${p.id}`);
    if (p.id === 'lmstudio') await this.ctx.secrets.delete('localChat.apiKey');
    log.info('keys', `API key removed for ${p.name}`);
    await this.postProviders();
    if (p.id === this.provider().id) void this.refreshModels();
    void vscode.window.showInformationMessage(`${p.name} API key removed.`);
  }

  private async pickProvider(title: string): Promise<Provider | undefined> {
    if (this.providers.length <= 1) return this.providers[0];
    const pick = await vscode.window.showQuickPick(
      this.providers.map(p => ({ label: p.name, description: p.baseUrl, p })),
      { title, placeHolder: this.provider().name }
    );
    return pick?.p;
  }

  // ---------- MCP ----------
  private applyMcpSettings() {
    const c = this.cfg();
    this.mcp.configure({
      toolTimeoutMs: this.num('mcp.toolTimeoutSec', 60) * 1000,
      connectTimeoutMs: this.num('mcp.connectTimeoutSec', 30) * 1000,
      autoReconnect: c.get<boolean>('mcp.autoReconnect') !== false,
      inheritEnv: c.get<boolean>('mcp.inheritEnv') !== false,
      extraPath: c.get<string[]>('mcp.extraPath') ?? [],
      disabledTools: c.get<string[]>('disabledTools') ?? []
    });
  }

  async reconnectMcp(name?: string) {
    this.mcpStarted = true;
    this.applyMcpSettings();
    if (name) return this.mcp.reconnect(name);
    const { servers, warnings } = McpManager.normalize(this.cfg().get('mcpServers'));
    warnings.forEach(w => log.warn('config', `mcpServers: ${w}`));
    log.info('mcp', `starting ${Object.keys(servers).length} server(s)`);
    await this.mcp.connectAll(servers, { workspaceFolder: this.root() });
  }

  async importLmStudioMcp() {
    let file = path.join(os.homedir(), '.lmstudio', 'mcp.json');
    if (!fs.existsSync(file)) {
      const pick = await vscode.window.showOpenDialog({
        canSelectMany: false,
        title: "Select LM Studio's mcp.json (it was not found in ~/.lmstudio)",
        filters: { JSON: ['json'] }
      });
      if (!pick?.length) return;
      file = pick[0].fsPath;
    }
    let found;
    try {
      found = McpManager.normalize(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (e) {
      log.error('import', `could not read ${file}`, fmtErr(e));
      void vscode.window.showErrorMessage(`Could not read ${file}: ${fmtErr(e)}`);
      return;
    }
    const names = Object.keys(found.servers);
    if (!names.length) {
      void vscode.window.showInformationMessage('No MCP servers found in that file.');
      return;
    }
    const existing = McpManager.normalize(this.cfg().get('mcpServers')).servers;
    const chosen = await vscode.window.showQuickPick(
      names.map(n => ({ label: n, description: n in existing ? 'already added (will be replaced)' : '', picked: !(n in existing) })),
      { canPickMany: true, title: 'Import MCP servers from LM Studio' }
    );
    if (!chosen?.length) return;
    const merged: Record<string, unknown> = { ...existing };
    for (const c of chosen) merged[c.label] = found.servers[c.label];
    await this.cfg().update('mcpServers', merged, vscode.ConfigurationTarget.Global);
    log.info('import', `imported ${chosen.length} MCP server(s) from ${file}`, chosen.map(c => c.label));
    void vscode.window.showInformationMessage(`Imported ${chosen.length} MCP server(s). Connecting…`);
  }

  private async toggleTool(qualified: string, enabled: boolean) {
    const cur = new Set(this.cfg().get<string[]>('disabledTools') ?? []);
    if (enabled) cur.delete(qualified);
    else cur.add(qualified);
    await this.cfg().update('disabledTools', [...cur], vscode.ConfigurationTarget.Global);
  }

  async onConfigChanged(e: vscode.ConfigurationChangeEvent) {
    if (!e.affectsConfiguration('localChat')) return;
    if (e.affectsConfiguration('localChat.logLevel')) log.setLevel(String(this.cfg().get('logLevel') ?? 'info'));
    if (e.affectsConfiguration('localChat.history.maxConversations')) this.store.maxConversations = this.num('history.maxConversations', 100);
    if (e.affectsConfiguration('localChat.showReasoning')) this.postConfig();
    if (
      e.affectsConfiguration('localChat.baseUrl') ||
      e.affectsConfiguration('localChat.providers') ||
      e.affectsConfiguration('localChat.model')
    ) {
      this.reloadProviders();
      await this.postProviders();
      void this.refreshModels();
    }
    if (
      e.affectsConfiguration('localChat.mcpServers') ||
      e.affectsConfiguration('localChat.mcp.inheritEnv') ||
      e.affectsConfiguration('localChat.mcp.extraPath')
    ) {
      void this.reconnectMcp();
    } else if (e.affectsConfiguration('localChat.mcp') || e.affectsConfiguration('localChat.disabledTools')) {
      this.applyMcpSettings();
    }
  }

  // ---------- view lifecycle ----------
  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    const media = vscode.Uri.joinPath(this.ctx.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage(m => {
      this.onMessage(m).catch(e => log.error('view', `handler for "${m?.type}" failed`, fmtErr(e)));
    });
  }

  private postConfig() {
    this.post({ type: 'config', showReasoning: this.cfg().get<boolean>('showReasoning') !== false });
  }
  private postLoad() {
    this.post({ type: 'load', id: this.conv.id, title: this.conv.title, items: this.conv.view });
  }
  private postConversations() {
    this.post({ type: 'conversations', currentId: this.conv.id, items: this.store.list() });
  }

  private async onMessage(m: any) {
    switch (m.type) {
      case 'ready':
        await this.booted;
        this.postConfig();
        await this.postProviders();
        this.postLoad();
        this.postConversations();
        this.post({ type: 'contexts', items: [...this.contexts].map(([id, c]) => ({ id, label: c.label })) });
        this.post({ type: 'mcp', servers: this.mcp.statuses() });
        this.post({ type: 'busy', busy: !!this.runPromise });
        void this.refreshModels();
        if (!this.mcpStarted) void this.reconnectMcp();
        break;
      case 'send':
        void this.handleSend(String(m.text ?? ''), Array.isArray(m.ctx) ? m.ctx : []);
        break;
      case 'stop':
        this.stop();
        break;
      case 'provider': {
        const p = this.providers.find(x => x.id === m.id);
        if (!p) break;
        await this.ctx.globalState.update(K_PROVIDER, p.id);
        await this.postProviders();
        void this.refreshModels();
        break;
      }
      case 'model':
        await this.saveModel(this.provider(), String(m.model));
        break;
      case 'refresh':
        void this.refreshModels();
        break;
      case 'approve': {
        const a = this.approvals.get(m.id);
        if (!a) break;
        if (m.ok && m.always) await this.alwaysAllow(a.tool);
        const item = this.conv.view.find(v => v.k === 'tool' && v.id === m.id);
        if (item && item.k === 'tool') item.state = m.ok ? 'running' : 'denied';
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
        await this.newChat();
        break;
      case 'openConv':
        await this.openConversation(String(m.id));
        break;
      case 'deleteConv':
        await this.deleteConversation(String(m.id));
        break;
      case 'renameConv':
        await this.renameConversation(String(m.id));
        break;
      case 'clearHistory':
        await this.clearHistory();
        break;
      case 'export':
        await this.exportChat();
        break;
      case 'setKey':
        void this.setApiKey();
        break;
      case 'reconnect':
        void this.reconnectMcp(typeof m.name === 'string' ? m.name : undefined);
        break;
      case 'toggleTool':
        await this.toggleTool(String(m.qualified), Boolean(m.enabled));
        break;
      case 'importMcp':
        void this.importLmStudioMcp();
        break;
      case 'openSettings':
        void vscode.commands.executeCommand('workbench.action.openSettings', 'localChat');
        break;
      case 'showLog':
        void vscode.commands.executeCommand('localChat.showLog');
        break;
      case 'webviewError':
        log.error('webview', String(m.message ?? 'unknown error'), m.source);
        break;
    }
  }

  // ---------- conversations ----------
  private async stopAndWait() {
    this.stop();
    await this.runPromise?.catch(() => {});
  }

  private async remember() {
    await this.ctx.globalState.update(K_LAST, this.historyOn() && this.conv.messages.length ? this.conv.id : undefined);
  }

  async newChat() {
    await this.stopAndWait();
    this.contexts.clear();
    const p = this.provider();
    this.conv = newConversation(p.id, this.savedModel(p));
    await this.remember();
    this.postLoad();
    this.post({ type: 'contexts', items: [] });
    this.postConversations();
  }

  async openConversation(id: string) {
    if (id === this.conv.id) return;
    await this.stopAndWait();
    const c = await this.store.load(id);
    if (!c) {
      this.post({ type: 'error', text: 'That chat could not be opened. It may have been removed.' });
      this.postConversations();
      return;
    }
    this.conv = this.sanitize(c);
    await this.remember();
    const p = this.providers.find(x => x.id === c.providerId);
    if (p) {
      await this.ctx.globalState.update(K_PROVIDER, p.id);
      if (c.model) await this.saveModel(p, c.model);
      await this.postProviders();
      void this.refreshModels();
    }
    this.postLoad();
    this.postConversations();
  }

  private async deleteConversation(id: string) {
    const c = this.store.list().find(s => s.id === id);
    const ok = await vscode.window.showWarningMessage(`Delete "${c?.title || 'this chat'}"?`, { modal: true }, 'Delete');
    if (ok !== 'Delete') return;
    if (id === this.conv.id) await this.newChat();
    await this.store.delete(id);
    log.info('chat', `deleted chat ${id}`);
    this.postConversations();
  }

  private async renameConversation(id: string) {
    const c = this.store.list().find(s => s.id === id);
    const title = await vscode.window.showInputBox({ title: 'Rename chat', value: c?.title ?? '' });
    if (!title?.trim()) return;
    if (id === this.conv.id) {
      this.conv.title = title.trim();
      await this.store.save(this.conv);
    } else await this.store.rename(id, title);
    this.postConversations();
  }

  async clearHistory() {
    const ok = await vscode.window.showWarningMessage('Delete all saved chats?', { modal: true }, 'Delete all');
    if (ok !== 'Delete all') return;
    await this.stopAndWait();
    await this.store.deleteAll();
    log.info('chat', 'cleared all history');
    await this.newChat();
  }

  async exportChat() {
    if (!this.conv.view.length) {
      void vscode.window.showInformationMessage('This chat is empty.');
      return;
    }
    const doc = await vscode.workspace.openTextDocument({ content: toMarkdown(this.conv), language: 'markdown' });
    await vscode.window.showTextDocument(doc, { preview: false });
  }

  showHistory() {
    void vscode.commands.executeCommand('localChat.chatView.focus');
    this.post({ type: 'panel', name: 'history' });
  }

  // ---------- context ----------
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

  // ---------- chat ----------
  private stop() {
    this.abort?.abort();
    for (const a of this.approvals.values()) a.resolve(false);
    this.approvals.clear();
  }

  private async persist(conv: Conversation) {
    if (!this.historyOn() || !conv.messages.length) return;
    conv.updatedAt = Date.now();
    await this.store.save(conv);
    if (conv === this.conv) await this.remember();
  }

  private async handleSend(text: string, ctxIds: string[]) {
    if (this.runPromise || !text.trim()) return;
    await this.booted;
    const p = this.provider();
    const model = this.savedModel(p);
    if (!model) {
      this.post({ type: 'error', text: 'No model selected. Load a model in LM Studio, start its server, then press Refresh.' });
      return;
    }

    const conv = this.conv;
    const picked = ctxIds
      .map(id => this.contexts.get(id))
      .filter((c): c is { label: string; content: string } => !!c);
    ctxIds.forEach(id => this.contexts.delete(id));
    const blocks = picked.map(c => `Context from ${c.label}:\n${c.content}`);
    conv.messages.push({ role: 'user', content: blocks.length ? `${blocks.join('\n\n')}\n\n${text}` : text });
    conv.view.push({ k: 'user', text, labels: picked.map(c => c.label) });
    if (!conv.title) {
      conv.title = titleFrom(text);
      this.post({ type: 'title', title: conv.title });
    }
    conv.providerId = p.id;
    conv.model = model;
    await this.persist(conv);
    this.postConversations();

    log.info('chat', `message sent`, { provider: p.id, model, chars: text.length, context: picked.length });
    this.runPromise = this.run(conv, p, model).finally(() => {
      this.runPromise = undefined;
    });
  }

  private async run(conv: Conversation, p: Provider, model: string) {
    const live = () => this.conv === conv;
    const post = (m: unknown) => {
      if (live()) this.post(m);
    };
    const c = this.cfg();
    const showReasoning = c.get<boolean>('showReasoning') !== false;
    this.abort = new AbortController();
    const signal = this.abort.signal;
    const lenBefore = conv.messages.length;
    post({ type: 'busy', busy: true });

    let cur: Extract<ViewItem, { k: 'assistant' }> | undefined;
    const tool = (id: string) => conv.view.find((v): v is Extract<ViewItem, { k: 'tool' }> => v.k === 'tool' && v.id === id);
    const root = this.root();
    const system = String(c.get('systemPrompt') ?? '') + (root ? `\n\nWorkspace folder: ${root}` : '');
    const timeoutMs = this.num('request.timeoutSec', 120) * 1000;

    try {
      await runAgent({
        provider: p,
        apiKey: await this.keyFor(p),
        model,
        system,
        history: conv.messages,
        mcp: this.mcp,
        params: { temperature: this.num('temperature', 0.2), ...(c.get<Record<string, unknown>>('requestParameters') ?? {}) },
        autoApprove: c.get<string[]>('autoApproveTools') ?? [],
        maxRounds: this.num('maxToolRounds', 12),
        req: { timeoutMs: p.type === 'lmstudio-native' ? Math.max(timeoutMs, 600_000) : timeoutMs, retries: this.num('request.maxRetries', 2) },
        signal,
        previousResponseId: conv.lmResponseId,
        hooks: {
          onAssistantStart: () => {
            cur = { k: 'assistant', text: '', reasoning: '' };
            conv.view.push(cur);
            post({ type: 'assistantStart' });
          },
          onDelta: t => {
            if (cur) cur.text += t;
            post({ type: 'delta', text: t });
          },
          onReasoning: t => {
            if (cur) cur.reasoning = (cur.reasoning ?? '') + t;
            if (showReasoning) post({ type: 'reasoning', text: t });
          },
          onAssistantEnd: finalText => {
            if (cur) {
              if (finalText !== undefined) cur.text = finalText;
              if (!cur.text.trim() && !cur.reasoning?.trim()) conv.view.splice(conv.view.indexOf(cur), 1);
            }
            post({ type: 'assistantEnd', text: finalText });
            cur = undefined;
          },
          onToolRequest: (id, name, args, auto, via) => {
            conv.view.push({ k: 'tool', id, name, args, state: auto ? 'running' : 'pending', via });
            post({ type: 'toolRequest', id, name, args, auto, via });
          },
          requestApproval: (id, toolName) =>
            new Promise<boolean>(resolve => {
              if (signal.aborted) return resolve(false);
              this.approvals.set(id, { tool: toolName, resolve });
            }),
          onToolResult: (id, text, isError) => {
            const t = tool(id);
            if (t) {
              t.state = isError ? (t.state === 'denied' ? 'denied' : 'failed') : 'done';
              t.result = text;
            }
            post({ type: 'toolResult', id, text, isError });
          },
          onResponseId: id => {
            conv.lmResponseId = id;
          }
        }
      });
    } catch (e) {
      if (signal.aborted) log.info('chat', 'stopped by the user');
      else {
        const msg = fmtErr(e);
        log.error('chat', msg);
        conv.view.push({ k: 'error', text: msg });
        post({ type: 'error', text: msg, auth: e instanceof AuthError });
      }
    } finally {
      repairHistory(conv.messages, lenBefore);
      await this.persist(conv);
      if (live()) {
        this.postConversations();
        this.post({ type: 'busy', busy: false });
      }
    }
  }

  private async alwaysAllow(toolName: string) {
    const cur = this.cfg().get<string[]>('autoApproveTools') ?? [];
    if (!cur.includes(toolName)) {
      await this.cfg().update('autoApproveTools', [...cur, toolName], vscode.ConfigurationTarget.Global);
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

  // ---------- diagnostics ----------
  async diagnostics(): Promise<string> {
    const p = this.provider();
    const out: string[] = [
      `Local Chat ${this.ctx.extension.packageJSON.version}`,
      `VS Code ${vscode.version} on ${process.platform} ${process.arch}, Node ${process.version}`,
      `Selected: ${p.name} / ${this.savedModel(p) || '(none)'}`,
      '',
      'Providers:'
    ];
    for (const x of this.providers) out.push(`  ${x.name} [${x.type}] ${x.baseUrl} key:${(await this.keyFor(x)) ? 'set' : 'none'}`);
    out.push('', 'MCP servers:');
    const st = this.mcp.statuses();
    if (!st.length) out.push('  (none configured)');
    for (const s of st) out.push(`  ${s.name} [${s.transport}] ${s.state}, ${s.toolCount} tools${s.error ? ' | ' + s.error.split('\n')[0] : ''}`);
    out.push('', 'Recent log:', ...log.recent(80));
    return out.join('\n');
  }

  // ---------- html ----------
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
  <div class="selects">
    <select id="provider" aria-label="Provider" hidden></select>
    <select id="model" aria-label="Model"></select>
  </div>
  <div class="actions">
    <button id="new" title="Start a new chat">New</button>
    <button id="history" title="Saved chats" aria-expanded="false">History</button>
    <button id="mcp" title="MCP servers and tools" aria-expanded="false">Tools</button>
    <button id="key" title="API key">Key</button>
    <button id="refresh" title="Reload the model list">Refresh</button>
    <button id="log" title="Open the log">Log</button>
  </div>
</header>
<section id="historyPanel" class="panel" hidden>
  <input id="search" type="search" placeholder="Search chats" aria-label="Search chats">
  <div id="convList"></div>
  <div class="panel-actions"><button id="export">Export this chat</button><button id="clearAll">Delete all</button></div>
</section>
<section id="mcpPanel" class="panel" hidden></section>
<div id="banner" hidden></div>
<main id="log-area" aria-live="polite"></main>
<footer>
  <div id="chips"></div>
  <textarea id="input" rows="1" placeholder="Ask about your code…  (Enter to send, Shift+Enter for a new line)" aria-label="Message"></textarea>
  <div class="row"><span class="hint" id="hint"></span><button id="send" class="primary">Send</button></div>
</footer>
<script nonce="${nonce}" src="${js}"></script>
</body></html>`;
  }
}

/** Drops a trailing assistant message whose tool calls never got results, so the next request stays valid. */
export function repairHistory(history: ChatMessage[], minLen: number) {
  for (;;) {
    if (history.length <= minLen - 1 || !history.length) return;
    const last = history[history.length - 1];
    if (last.role === 'assistant' && last.tool_calls?.length) {
      const answered = new Set(history.filter(m => m.role === 'tool').map(m => m.tool_call_id));
      if (last.tool_calls.every(c => answered.has(c.id))) return;
      history.pop();
    } else if (last.role === 'tool') {
      const idx = history.map(m => m.role).lastIndexOf('assistant');
      const owner = history[idx];
      const answered = new Set(history.slice(idx + 1).filter(m => m.role === 'tool').map(m => m.tool_call_id));
      if (idx < 0 || owner?.tool_calls?.every(c => answered.has(c.id))) return;
      history.splice(idx);
    } else return;
  }
}
