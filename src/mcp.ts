import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type { ToolSpec } from './lmstudio';

export interface ServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
}

export interface ServerStatus {
  name: string;
  state: 'connecting' | 'ready' | 'error' | 'disabled';
  toolCount: number;
  error?: string;
}

interface McpTool {
  qualified: string;
  server: string;
  name: string;
  description: string;
  inputSchema: unknown;
}

interface Live {
  client: Client;
  close: () => Promise<void>;
}

const CONNECT_TIMEOUT_MS = 30_000;

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms);
    p.then(
      v => { clearTimeout(t); resolve(v); },
      e => { clearTimeout(t); reject(e); }
    );
  });
}

export class McpManager {
  onChange?: () => void;
  private live = new Map<string, Live>();
  private status = new Map<string, ServerStatus>();
  private tools = new Map<string, McpTool>();
  private generation = 0;

  statuses(): ServerStatus[] {
    return [...this.status.values()];
  }

  toolSpecs(): ToolSpec[] {
    return [...this.tools.values()].map(t => ({
      type: 'function',
      function: {
        name: t.qualified,
        description: `[${t.server}] ${t.description}`.slice(0, 1000),
        parameters: t.inputSchema ?? { type: 'object', properties: {} }
      }
    }));
  }

  describe(qualified: string): { server: string; name: string } | undefined {
    const t = this.tools.get(qualified);
    return t && { server: t.server, name: t.name };
  }

  async connectAll(servers: Record<string, ServerConfig>, workspaceRoot?: string): Promise<void> {
    const gen = ++this.generation;
    await this.disposeAll();
    this.status.clear();
    this.tools.clear();

    const entries = Object.entries(servers);
    for (const [name, cfg] of entries) {
      this.status.set(name, {
        name,
        state: cfg.disabled ? 'disabled' : 'connecting',
        toolCount: 0
      });
    }
    this.onChange?.();

    await Promise.all(
      entries
        .filter(([, cfg]) => !cfg.disabled)
        .map(async ([name, cfg]) => {
          try {
            const { live, tools } = await withTimeout(
              this.connectOne(name, this.substitute(cfg, workspaceRoot)),
              CONNECT_TIMEOUT_MS,
              'Connecting'
            );
            if (gen !== this.generation) {
              await live.close().catch(() => {});
              return;
            }
            this.live.set(name, live);
            for (const t of tools) this.tools.set(t.qualified, t);
            this.status.set(name, { name, state: 'ready', toolCount: tools.length });
          } catch (e) {
            if (gen !== this.generation) return;
            this.status.set(name, {
              name,
              state: 'error',
              toolCount: 0,
              error: e instanceof Error ? e.message : String(e)
            });
          }
          this.onChange?.();
        })
    );
  }

  private substitute(cfg: ServerConfig, root?: string): ServerConfig {
    const sub = (s: string) => s.replace(/\$\{workspaceFolder\}/g, root ?? process.cwd());
    return {
      ...cfg,
      command: cfg.command && sub(cfg.command),
      args: cfg.args?.map(sub),
      cwd: cfg.cwd && sub(cfg.cwd),
      url: cfg.url && sub(cfg.url)
    };
  }

  private async connectOne(name: string, cfg: ServerConfig): Promise<{ live: Live; tools: McpTool[] }> {
    const mkClient = () => new Client({ name: 'local-chat', version: '0.1.0' }, { capabilities: {} });
    let client = mkClient();

    if (cfg.command) {
      const transport = new StdioClientTransport({
        command: cfg.command,
        args: cfg.args ?? [],
        env: cfg.env,
        cwd: cfg.cwd,
        stderr: 'ignore'
      });
      await client.connect(transport);
    } else if (cfg.url) {
      const url = new URL(cfg.url);
      const requestInit = cfg.headers ? { headers: cfg.headers } : undefined;
      try {
        await client.connect(new StreamableHTTPClientTransport(url, { requestInit }));
      } catch {
        // Older servers only speak SSE
        client = mkClient();
        await client.connect(new SSEClientTransport(url, { requestInit }));
      }
    } else {
      throw new Error('Set either "command" (local server) or "url" (remote server).');
    }

    const listed = await client.listTools();
    const used = new Set<string>();
    const tools: McpTool[] = listed.tools.map(t => {
      let q = `${name}__${t.name}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
      while (used.has(q) || this.tools.has(q)) q = q.slice(0, 60) + Math.floor(Math.random() * 1000);
      used.add(q);
      return {
        qualified: q,
        server: name,
        name: t.name,
        description: t.description ?? '',
        inputSchema: t.inputSchema
      };
    });
    return { live: { client, close: () => client.close() }, tools };
  }

  async call(qualified: string, args: unknown): Promise<{ text: string; isError: boolean }> {
    const tool = this.tools.get(qualified);
    const live = tool && this.live.get(tool.server);
    if (!tool || !live) return { text: `Tool "${qualified}" is not available.`, isError: true };
    const res: any = await live.client.callTool({
      name: tool.name,
      arguments: (args ?? {}) as Record<string, unknown>
    });
    const parts: string[] = (res.content ?? []).map((c: any) =>
      c.type === 'text' ? String(c.text) : c.type === 'resource' && c.resource?.text ? String(c.resource.text) : `[${c.type} content omitted]`
    );
    return { text: parts.join('\n') || '(no output)', isError: Boolean(res.isError) };
  }

  private async disposeAll(): Promise<void> {
    const lives = [...this.live.values()];
    this.live.clear();
    await Promise.all(lives.map(l => l.close().catch(() => {})));
  }

  dispose(): void {
    this.generation++;
    void this.disposeAll();
  }
}
