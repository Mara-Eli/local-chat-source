import * as fs from 'fs';
import * as path from 'path';
import type { ChatMessage } from './api';
import { log, fmtErr } from './logger';

export type ViewItem =
  | { k: 'user'; text: string; labels: string[] }
  | { k: 'assistant'; text: string; reasoning?: string }
  | {
      k: 'tool';
      id: string;
      name: string;
      args: unknown;
      state: 'pending' | 'running' | 'done' | 'failed' | 'denied';
      result?: string;
      via?: string;
    }
  | { k: 'error'; text: string };

export interface Conversation {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  providerId: string;
  model: string;
  messages: ChatMessage[];
  view: ViewItem[];
  /** LM Studio native chats continue from this response id. */
  lmResponseId?: string;
}

export interface ConversationSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  providerId: string;
  model: string;
  turns: number;
}

const summarize = (c: Conversation): ConversationSummary => ({
  id: c.id,
  title: c.title,
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
  providerId: c.providerId,
  model: c.model,
  turns: c.view.filter(v => v.k === 'user').length
});

export function newConversation(providerId: string, model: string): Conversation {
  const now = Date.now();
  return {
    id: `c_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    title: '',
    createdAt: now,
    updatedAt: now,
    providerId,
    model,
    messages: [],
    view: []
  };
}

export function titleFrom(text: string): string {
  const first = text.trim().split(/\r?\n/)[0].replace(/\s+/g, ' ');
  return first.length > 60 ? first.slice(0, 57) + '…' : first || 'New chat';
}

/** One JSON file per conversation plus an index. Writes are queued and atomic (temp file + rename). */
export class ConversationStore {
  private index = new Map<string, ConversationSummary>();
  private q: Promise<unknown> = Promise.resolve();
  private ready = false;

  constructor(private dir: string, public maxConversations = 100) {}

  private run<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.q.then(fn, fn);
    this.q = p.catch(() => {});
    return p;
  }

  private file(id: string) {
    return path.join(this.dir, `${id.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
  }

  private async writeAtomic(file: string, data: string) {
    const tmp = file + '.tmp';
    await fs.promises.writeFile(tmp, data, 'utf8');
    await fs.promises.rename(tmp, file);
  }

  init(): Promise<void> {
    return this.run(async () => {
      await fs.promises.mkdir(this.dir, { recursive: true });
      this.index.clear();
      let names: string[] = [];
      try {
        names = (await fs.promises.readdir(this.dir)).filter(n => n.endsWith('.json') && n !== 'index.json');
      } catch (e) {
        log.error('store', 'could not read the history folder', fmtErr(e));
      }
      for (const n of names) {
        try {
          const c = JSON.parse(await fs.promises.readFile(path.join(this.dir, n), 'utf8')) as Conversation;
          if (c && c.id && Array.isArray(c.messages) && Array.isArray(c.view)) this.index.set(c.id, summarize(c));
        } catch (e) {
          log.warn('store', `skipped unreadable history file ${n}`, fmtErr(e));
        }
      }
      this.ready = true;
      log.info('store', `loaded ${this.index.size} saved chat(s)`);
    });
  }

  list(): ConversationSummary[] {
    return [...this.index.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  load(id: string): Promise<Conversation | undefined> {
    return this.run(async () => {
      try {
        return JSON.parse(await fs.promises.readFile(this.file(id), 'utf8')) as Conversation;
      } catch (e) {
        log.warn('store', `could not open chat ${id}`, fmtErr(e));
        return undefined;
      }
    });
  }

  save(c: Conversation): Promise<void> {
    const snapshot = JSON.stringify(c);
    const summary = summarize(c);
    return this.run(async () => {
      if (!this.ready) await fs.promises.mkdir(this.dir, { recursive: true });
      await this.writeAtomic(this.file(c.id), snapshot);
      this.index.set(c.id, summary);
      // keep only the newest N conversations
      const extra = this.list().slice(this.maxConversations);
      for (const s of extra) {
        await fs.promises.rm(this.file(s.id), { force: true });
        this.index.delete(s.id);
        log.info('store', `pruned old chat "${s.title}"`);
      }
    }).catch(e => {
      log.error('store', `could not save chat ${c.id}`, fmtErr(e));
    });
  }

  delete(id: string): Promise<void> {
    return this.run(async () => {
      await fs.promises.rm(this.file(id), { force: true });
      this.index.delete(id);
    });
  }

  deleteAll(): Promise<void> {
    return this.run(async () => {
      for (const id of [...this.index.keys()]) await fs.promises.rm(this.file(id), { force: true });
      this.index.clear();
    });
  }

  async rename(id: string, title: string): Promise<void> {
    const c = await this.load(id);
    if (!c) return;
    c.title = title.trim() || c.title;
    await this.save(c);
  }
}

export function toMarkdown(c: Conversation): string {
  const out: string[] = [`# ${c.title || 'Chat'}`, '', `_${new Date(c.updatedAt).toLocaleString()} · ${c.model || 'unknown model'}_`, ''];
  for (const v of c.view) {
    if (v.k === 'user') {
      out.push('## You', '', v.labels.length ? `_Context: ${v.labels.join(', ')}_\n` : '', v.text, '');
    } else if (v.k === 'assistant') {
      if (v.reasoning?.trim()) out.push('<details><summary>Thinking</summary>', '', v.reasoning.trim(), '', '</details>', '');
      out.push('## Assistant', '', v.text, '');
    } else if (v.k === 'tool') {
      out.push(`### Tool: \`${v.name}\` (${v.state})`, '', '```json', JSON.stringify(v.args, null, 2), '```', '');
      if (v.result) out.push('```', v.result.slice(0, 4000), '```', '');
    } else {
      out.push(`> Error: ${v.text}`, '');
    }
  }
  return out.join('\n');
}
