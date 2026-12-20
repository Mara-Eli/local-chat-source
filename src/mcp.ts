import * as os from 'os';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type { ToolSpec } from './api';
import { log, fmtErr } from './logger';

export interface ServerConfig {
  type?: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
}

export type ServerState = 'connecting' | 'ready' | 'error' | 'closed' | 'disabled';

export interface ToolView {
  name: string;
  qualified: string;
  description: string;
  disabled: boolean;
}

export interface ServerStatus {
  name: string;
  state: ServerState;
  transport: string;
  toolCount: number;
  tools: ToolView[];
  error?: string;
  /** Last lines the server wrote to stderr (stdio servers only). */
  output?: string;
}

export interface McpSettings {
  toolTimeoutMs: number;
  connectTimeoutMs: number;
  autoReconnect: boolean;
  inheritEnv: boolean;
  extraPath: string[];
  disabledTools: string[];
}

export interface VarContext {
  workspaceFolder?: string;
}

interface Tool {
  qualified: string;
  name: string;
  description: string;
  inputSchema: unknown;
}

interface Entry {
  name: string;
  raw: ServerConfig;
  cfg: ServerConfig;
  state: ServerState;
  transport: string;
  error?: string;
  client?: Client;
  tools: Tool[];
  stderr: string;
  gen: number;
  attempts: number;
  closing: boolean;
  timer?: NodeJS.Timeout;
}

const STDERR_CAP = 8000;
const RECONNECT_DELAYS = [2000, 5000, 10000];

export const DEFAULT_MCP_SETTINGS: McpSettings = {
  toolTimeoutMs: 60_000,
  connectTimeoutMs: 30_000,
  autoReconnect: true,
  inheritEnv: true,
  extraPath: [],
  disabledTools: []
};

export class McpManager {
  onChange?: () => void;
  private entries = new Map<string, Entry>();
  private settings: McpSettings = { ...DEFAULT_MCP_SETTINGS };
  private vars: VarContext = {};

  configure(s: Partial<McpSettings>) {
    this.settings = { ...this.settings, ...s };
    this.onChange?.();
  }

  /**
   * Accepts either {"name": {...}} or the {"mcpServers": {"name": {...}}} wrapper used by
   * LM Studio's mcp.json and most other MCP clients.
   */
  static normalize(raw: unknown): { servers: Record<string, ServerConfig>; warnings: string[] } {
    const warnings: string[] = [];
    const servers: Record<string, ServerConfig> = {};
    let src: any = raw;
    if (src && typeof src === 'object' && !Array.isArray(src) && src.mcpServers && typeof src.mcpServers === 'object') {
      src = src.mcpServers;
    }
    if (!src || typeof src !== 'object' || Array.isArray(src)) return { servers, warnings };
    for (const [name, v] of Object.entries(src)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) {
        warnings.push(`"${name}" is not an object`);
        continue;
      }
      const c = v as any;
      const cfg: ServerConfig = {};
      if (c.type === 'stdio' || c.type === 'http' || c.type === 'sse') cfg.type = c.type;
      else if (c.type === 'streamable-http' || c.type === 'streamableHttp') cfg.type = 'http';
      if (typeof c.command === 'string') cfg.command = c.command;
      if (Array.isArray(c.args)) cfg.args = c.args.map(String);
      if (c.env && typeof c.env === 'object') cfg.env = Object.fromEntries(Object.entries(c.env).map(([k, val]) => [k, String(val)]));
      if (typeof c.cwd === 'string') cfg.cwd = c.cwd;
      if (typeof c.url === 'string') cfg.url = c.url;
      if (c.headers && typeof c.headers === 'object') cfg.headers = Object.fromEntries(Object.entries(c.headers).map(([k, val]) => [k, String(val)]));
      if (c.disabled === true) cfg.disabled = true;
      if (!cfg.command && !cfg.url) warnings.push(`"${name}" needs either "command" or "url"`);
      servers[name] = cfg;
    }
    return { servers, warnings };
  }

  // ---------- public views ----------
  statuses(): ServerStatus[] {
    return [...this.entries.values()].map(e => ({
      name: e.name,
      state: e.state,
      transport: e.transport,
      toolCount: e.tools.filter(t => !this.isDisabled(t)).length,
      tools: e.tools.map(t => ({
        name: t.name,
        qualified: t.qualified,
        description: t.description.slice(0, 200),
        disabled: this.isDisabled(t)
      })),
      error: e.error,
      output: e.stderr.trim() ? e.stderr.trim().slice(-800) : undefined
    }));
  }

  toolSpecs(): ToolSpec[] {
    const out: ToolSpec[] = [];
    for (const e of this.entries.values()) {
      if (e.state !== 'ready') continue;
      for (const t of e.tools) {
        if (this.isDisabled(t)) continue;
        out.push({
          type: 'function',
          function: {
            name: t.qualified,
            description: `[${e.name}] ${t.description}`.slice(0, 1000),
            parameters: t.inputSchema ?? { type: 'object', properties: {} }
          }
        });
      }
    }
    return out;
  }

  describe(qualified: string): { server: string; name: string } | undefined {
    const hit = this.find(qualified);
    return hit && { server: hit.entry.name, name: hit.tool.name };
  }

  private isDisabled(t: Tool) {
    return this.settings.disabledTools.includes(t.qualified);
  }

  private find(qualified: string): { entry: Entry; tool: Tool } | undefined {
    for (const entry of this.entries.values()) {
      const tool = entry.tools.find(t => t.qualified === qualified);
      if (tool) return { entry, tool };
    }
    return undefined;
  }

  // ---------- lifecycle ----------
  async connectAll(servers: Record<string, ServerConfig>, vars: VarContext = {}): Promise<void> {
    this.vars = vars;
    await this.disposeAll();
    this.entries.clear();
    for (const [name, raw] of Object.entries(servers)) {
      this.entries.set(name, {
        name,
        raw,
        cfg: raw,
        state: raw.disabled ? 'disabled' : 'connecting',
        transport: this.transportLabel(raw),
        tools: [],
        stderr: '',
        gen: 0,
        attempts: 0,
        closing: false
      });
    }
    this.onChange?.();
    await Promise.all([...this.entries.values()].filter(e => e.state === 'connecting').map(e => this.open(e, false)));
  }

  /** Restart one server. */
  async reconnect(name: string): Promise<void> {
    const e = this.entries.get(name);
    if (!e || e.raw.disabled) return;
    e.attempts = 0;
    await this.open(e, false);
  }

  private transportLabel(c: ServerConfig): string {
    if (c.type === 'http') return 'http';
    if (c.type === 'sse') return 'sse';
    if (c.type === 'stdio' || c.command) return 'stdio';
    return c.url ? 'http' : 'unknown';
  }

  private sub(s: string): string {
    return s.replace(/\$\{(workspaceFolder|userHome|env:([^}]+))\}/g, (m, key: string, envName?: string) => {
      if (key === 'workspaceFolder') return this.vars.workspaceFolder ?? process.cwd();
      if (key === 'userHome') return os.homedir();
      return process.env[envName ?? ''] ?? '';
    });
  }

  private resolve(c: ServerConfig): ServerConfig {
    const map = (o?: Record<string, string>) => (o ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, this.sub(v)])) : undefined);
    return {
      ...c,
      command: c.command && this.sub(c.command),
      args: c.args?.map(a => this.sub(a)),
      cwd: c.cwd && this.sub(c.cwd),
      url: c.url && this.sub(c.url),
      env: map(c.env),
      headers: map(c.headers)
    };
  }

  private buildEnv(extra: Record<string, string> | undefined): Record<string, string> {
    const env: Record<string, string> = {};
    if (this.settings.inheritEnv) {
      for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
    }
    Object.assign(env, extra ?? {});
    const dirs = this.settings.extraPath.map(p => this.sub(p));
    if (process.platform === 'darwin') dirs.push('/opt/homebrew/bin', '/usr/local/bin');
    if (dirs.length) {
      const key = Object.keys(env).find(k => k.toLowerCase() === 'path') ?? 'PATH';
      env[key] = [...dirs, env[key] ?? process.env.PATH ?? ''].filter(Boolean).join(path.delimiter);
    }
    return env;
  }

  private onStderr(e: Entry, chunk: Buffer) {
    const text = chunk.toString('utf8');
    e.stderr = (e.stderr + text).slice(-STDERR_CAP);
    for (const line of text.split(/\r?\n/)) if (line.trim()) log.debug(`mcp:${e.name}`, line);
  }

  private async open(e: Entry, isRetry: boolean): Promise<void> {
    const gen = ++e.gen;
    if (e.timer) clearTimeout(e.timer);
    e.timer = undefined;
    await this.closeClient(e);
    e.state = 'connecting';
    e.error = undefined;
    e.stderr = '';
    e.tools = [];
    e.cfg = this.resolve(e.raw);
    this.onChange?.();
    const started = Date.now();
    log.info(`mcp:${e.name}`, `connecting (${e.transport})`, e.cfg.command ? [e.cfg.command, ...(e.cfg.args ?? [])].join(' ') : e.cfg.url);

    let timer: NodeJS.Timeout | undefined;
    try {
      const work = this.connectAndList(e, gen);
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out after ${Math.round(this.settings.connectTimeoutMs / 1000)}s while starting the server. If npx is downloading the package for the first time, raise localChat.mcp.connectTimeoutSec.`)),
          this.settings.connectTimeoutMs
        );
      });
      const tools = await Promise.race([work, timeout]);
      if (gen !== e.gen) return; // superseded by a newer open()
      e.tools = tools;
      e.state = 'ready';
      e.attempts = 0;
      log.info(`mcp:${e.name}`, `ready with ${tools.length} tool(s) in ${Date.now() - started}ms`, tools.map(t => t.name));
    } catch (err) {
      if (gen !== e.gen) return;
      const msg = this.explain(e, err);
      e.state = 'error';
      e.error = msg;
      log.error(`mcp:${e.name}`, 'failed to start', msg);
      await this.closeClient(e);
      if (isRetry) this.scheduleReconnect(e);
    } finally {
      if (timer) clearTimeout(timer);
    }
    this.onChange?.();
  }

  private async connectAndList(e: Entry, gen: number): Promise<Tool[]> {
    const cfg = e.cfg;
    if (!cfg.command && !cfg.url) throw new Error('This server needs either a "command" (local server) or a "url" (remote server).');
    const type = cfg.type ?? (cfg.command ? 'stdio' : 'http');
    const mkClient = () => {
      const c = new Client({ name: 'local-chat', version: '0.2.0' }, { capabilities: {} });
      c.onclose = () => this.handleClose(e, gen);
      c.onerror = err => log.warn(`mcp:${e.name}`, 'protocol error', fmtErr(err));
      return c;
    };

    let client = mkClient();
    e.client = client;
    if (type === 'stdio') {
      if (!cfg.command) throw new Error('This server needs a "command" (local server) or a "url" (remote server).');
      const transport = new StdioClientTransport({
        command: cfg.command,
        args: cfg.args ?? [],
        env: this.buildEnv(cfg.env),
        cwd: cfg.cwd,
        stderr: 'pipe'
      });
      transport.stderr?.on('data', (b: Buffer) => this.onStderr(e, b));
      await client.connect(transport);
    } else {
      if (!cfg.url) throw new Error('This server needs a "url".');
      const url = new URL(cfg.url);
      const requestInit = cfg.headers ? { headers: cfg.headers } : undefined;
      if (type === 'sse') {
        await client.connect(new SSEClientTransport(url, { requestInit }));
      } else {
        try {
          await client.connect(new StreamableHTTPClientTransport(url, { requestInit }));
        } catch (err) {
          log.debug(`mcp:${e.name}`, 'streamable HTTP failed, trying SSE', fmtErr(err));
          e.closing = true;
          await client.close().catch(() => {});
          e.closing = false;
          client = mkClient();
          e.client = client;
          await client.connect(new SSEClientTransport(url, { requestInit }));
        }
      }
    }

    const used = new Set<string>();
    const tools: Tool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res = await client.listTools(cursor ? { cursor } : undefined);
      for (const t of res.tools) {
        let q = `${e.name}__${t.name}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
        while (used.has(q)) q = q.slice(0, 60) + Math.floor(Math.random() * 1000);
        used.add(q);
        tools.push({ qualified: q, name: t.name, description: t.description ?? '', inputSchema: t.inputSchema });
      }
      cursor = res.nextCursor;
      if (!cursor) break;
    }
    return tools;
  }

  private handleClose(e: Entry, gen: number) {
    if (gen !== e.gen || e.closing) return;
    if (e.state !== 'ready') return; // startup failures are reported by open()
    e.state = 'closed';
    e.tools = [];
    const tail = e.stderr.trim().slice(-600);
    e.error = 'The server process stopped unexpectedly.' + (tail ? `\nLast output:\n${tail}` : '');
    log.warn(`mcp:${e.name}`, 'connection closed unexpectedly', tail || undefined);
    this.onChange?.();
    this.scheduleReconnect(e);
  }

  private scheduleReconnect(e: Entry) {
    if (!this.settings.autoReconnect || e.attempts >= RECONNECT_DELAYS.length || e.raw.disabled) return;
    const delay = RECONNECT_DELAYS[e.attempts++];
    log.info(`mcp:${e.name}`, `reconnecting in ${delay / 1000}s (attempt ${e.attempts} of ${RECONNECT_DELAYS.length})`);
    e.timer = setTimeout(() => void this.open(e, true), delay);
  }

  private explain(e: Entry, err: unknown): string {
    let msg = fmtErr(err);
    const code = (err as any)?.code;
    const cmd = e.cfg.command ? [e.cfg.command, ...(e.cfg.args ?? [])].join(' ') : '';
    if (code === 'ENOENT' || /\bENOENT\b/.test(msg)) {
      msg = `Command not found: "${e.cfg.command}". VS Code may not see the PATH from your terminal. Use the full path to the command, or add its folder to localChat.mcp.extraPath.`;
    } else if (/connection closed/i.test(msg)) {
      msg = 'The server process exited before it finished starting.' + (cmd ? `\nCommand: ${cmd}` : '');
    }
    const tail = e.stderr.trim();
    if (tail) msg += `\nServer output:\n${tail.slice(-1500)}`;
    else if (/exited before/.test(msg)) msg += '\nThe server printed nothing. Run the same command in a terminal to see why it stops.';
    return msg;
  }

  private async closeClient(e: Entry) {
    const c = e.client;
    e.client = undefined;
    if (!c) return;
    e.closing = true;
    try {
      await c.close();
    } catch {
      /* already closed */
    } finally {
      e.closing = false;
    }
  }

  // ---------- tool calls ----------
  async call(qualified: string, args: unknown, signal?: AbortSignal): Promise<{ text: string; isError: boolean }> {
    const hit = this.find(qualified);
    if (!hit) return { text: `Tool "${qualified}" is not available. Its server may be disconnected; check the Tools panel.`, isError: true };
    const { entry, tool } = hit;
    if (entry.state !== 'ready' || !entry.client) {
      return { text: `Server "${entry.name}" is not connected (${entry.state}). Use Reconnect in the Tools panel.`, isError: true };
    }
    const timeout = this.settings.toolTimeoutMs;
    const attempt = () =>
      entry.client!.callTool({ name: tool.name, arguments: (args ?? {}) as Record<string, unknown> }, undefined, {
        signal,
        timeout,
        resetTimeoutOnProgress: true
      });

    let res: any;
    const t0 = Date.now();
    try {
      try {
        res = await attempt();
      } catch (err) {
        const closed = (err as any)?.code === -32000 || /connection closed/i.test(fmtErr(err));
        if (!closed || !this.settings.autoReconnect || signal?.aborted) throw err;
        log.warn(`mcp:${entry.name}`, 'connection lost during a tool call; restarting the server once');
        await this.open(entry, false);
        if (entry.state !== 'ready' || !entry.client) throw err;
        res = await attempt();
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      const timedOut = (err as any)?.code === -32001 || /timed out/i.test(fmtErr(err));
      const text = timedOut
        ? `The tool "${tool.name}" did not finish within ${Math.round(timeout / 1000)}s. Raise localChat.mcp.toolTimeoutSec if it needs longer.`
        : `Tool failed: ${fmtErr(err)}`;
      log.error(`mcp:${entry.name}`, `tool ${tool.name} failed after ${Date.now() - t0}ms`, fmtErr(err));
      return { text, isError: true };
    }

    const parts: string[] = (res.content ?? []).map((c: any) =>
      c.type === 'text'
        ? String(c.text)
        : c.type === 'resource' && c.resource?.text
        ? String(c.resource.text)
        : `[${c.type} content omitted]`
    );
    if (!parts.length && res.structuredContent) parts.push(JSON.stringify(res.structuredContent, null, 2));
    log.info(`mcp:${entry.name}`, `tool ${tool.name} ${res.isError ? 'returned an error' : 'ok'} in ${Date.now() - t0}ms`);
    return { text: parts.join('\n') || '(no output)', isError: Boolean(res.isError) };
  }

  private async disposeAll() {
    const all = [...this.entries.values()];
    for (const e of all) {
      e.gen++;
      if (e.timer) clearTimeout(e.timer);
    }
    await Promise.all(all.map(e => this.closeClient(e)));
  }

  dispose(): void {
    void this.disposeAll();
  }
}
