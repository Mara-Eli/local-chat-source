import { log } from './logger';

export type ProviderType = 'openai' | 'lmstudio-native';

export interface Provider {
  id: string;
  name: string;
  type: ProviderType;
  baseUrl: string;
  headers?: Record<string, string>;
  defaultModel?: string;
  /** lmstudio-native only: integrations passed to /api/v1/chat (plugin ids or objects). */
  integrations?: Array<string | Record<string, unknown>>;
  contextLength?: number;
  reasoning?: string;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface ToolSpec {
  type: 'function';
  function: { name: string; description: string; parameters: unknown };
}

export interface RequestOpts {
  /** Time allowed until the server starts answering. */
  timeoutMs: number;
  /** Retries for network errors, 429 and 502/503/504 (not for timeouts). */
  retries: number;
  signal?: AbortSignal;
}

export class AuthError extends Error {
  constructor(provider: string, hadKey: boolean) {
    super(
      hadKey
        ? `${provider} rejected the API key. Replace it with "Local Chat: Set API Key".`
        : `${provider} requires an API key. Add one with "Local Chat: Set API Key".`
    );
    this.name = 'AuthError';
  }
}

export class ApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'ApiError';
  }
}

// ---------- URL helpers ----------
/** OpenAI-compatible base. Accepts LM Studio native paths and maps them to /v1. */
export function openaiBase(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '').replace(/\/api\/v[01]$/, '/v1');
}
/** Server origin without any /v1, /api/v1 or /api/v0 suffix. */
export function originOf(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '').replace(/\/(api\/)?v[01]$/, '');
}

function headersFor(p: Provider, apiKey?: string, json = false): Record<string, string> {
  const h: Record<string, string> = {};
  if (json) h['Content-Type'] = 'application/json';
  if (apiKey) h['Authorization'] = `Bearer ${apiKey}`;
  for (const [k, v] of Object.entries(p.headers ?? {})) h[k] = String(v);
  return h;
}

// ---------- fetch with timeout and retries ----------
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>(resolve => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true }
    );
  });

function netDetail(e: unknown): string {
  const cause = (e as any)?.cause;
  return String(cause?.code ?? cause?.message ?? (e instanceof Error ? e.message : e));
}

async function doFetch(label: string, url: string, init: RequestInit, o: RequestOpts): Promise<Response> {
  let attempt = 0;
  for (;;) {
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    o.signal?.addEventListener('abort', onAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, o.timeoutMs);
    const t0 = Date.now();
    try {
      const res = await fetch(url, { ...init, signal: ctl.signal });
      clearTimeout(timer); // the abort link to the caller's signal stays so streaming can be cancelled
      log.debug('api', `${label} -> ${res.status} (${Date.now() - t0}ms)`);
      const retryable = res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504;
      if (retryable && attempt < o.retries && !o.signal?.aborted) {
        const ra = Number(res.headers.get('retry-after'));
        const wait = Math.min(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 500 * 2 ** attempt, 5000);
        log.warn('api', `${label} returned ${res.status}; retrying in ${wait}ms`, { retry: attempt + 1, of: o.retries });
        try {
          await res.body?.cancel();
        } catch {
          /* ignore */
        }
        o.signal?.removeEventListener('abort', onAbort);
        attempt++;
        await sleep(wait, o.signal);
        if (o.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        continue;
      }
      return res;
    } catch (e) {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      if (o.signal?.aborted) throw e;
      if (e instanceof ApiError || e instanceof AuthError) throw e;
      if (timedOut) {
        throw new ApiError(`${label} timed out after ${Math.round(o.timeoutMs / 1000)}s without a response. The model may still be loading; try again or raise localChat.request.timeoutSec.`);
      }
      if (attempt < o.retries) {
        const wait = Math.min(500 * 2 ** attempt, 4000);
        log.warn('api', `${label} failed (${netDetail(e)}); retrying in ${wait}ms`, { retry: attempt + 1, of: o.retries });
        attempt++;
        await sleep(wait, o.signal);
        if (o.signal?.aborted) throw e;
        continue;
      }
      throw new ApiError(`Can't reach ${label.replace(/\s+\S+$/, '')} at ${new URL(url).origin}. Start the server and check the address in settings. (${netDetail(e)})`);
    }
  }
}

async function failIfBad(res: Response, p: Provider, hadKey: boolean): Promise<void> {
  if (res.ok) return;
  if (res.status === 401 || res.status === 403) {
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    throw new AuthError(p.name, hadKey);
  }
  const text = (await res.text().catch(() => '')).slice(0, 600);
  let msg = text;
  try {
    const j = JSON.parse(text);
    msg = j?.error?.message ?? j?.error ?? j?.message ?? text;
    if (typeof msg !== 'string') msg = JSON.stringify(msg);
  } catch {
    /* plain text body */
  }
  const hint = res.status === 404 ? ' (endpoint not found; the base URL normally ends in /v1)' : '';
  log.error('api', `${p.name} returned ${res.status}`, msg);
  throw new ApiError(`${p.name} returned ${res.status}${hint}: ${msg || res.statusText}`, res.status);
}

// ---------- model lists ----------
function modelId(m: any): string {
  const loaded = Array.isArray(m.loaded_instances) ? m.loaded_instances[0] : undefined;
  return String(loaded?.id ?? m.id ?? m.key ?? m.model_key ?? m.path ?? '');
}
function isLoaded(m: any): boolean {
  return m.state === 'loaded' || (Array.isArray(m.loaded_instances) && m.loaded_instances.length > 0);
}

async function fetchList(label: string, url: string, p: Provider, apiKey: string | undefined, o: RequestOpts) {
  let res: Response;
  try {
    res = await doFetch(label, url, { headers: headersFor(p, apiKey) }, o);
  } catch (e) {
    if (e instanceof ApiError && /Can't reach/.test(e.message)) return { reachable: false as const, items: null, err: e };
    throw e;
  }
  if (res.status === 401 || res.status === 403) throw new AuthError(p.name, !!apiKey);
  if (!res.ok) return { reachable: true as const, items: null };
  try {
    const text = await res.text();
    if (!text.trim()) return { reachable: true as const, items: null };
    const json: any = JSON.parse(text);
    const items = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : Array.isArray(json) ? json : null;
    return { reachable: true as const, items };
  } catch {
    return { reachable: true as const, items: null };
  }
}

export async function listModels(p: Provider, apiKey: string | undefined, signal?: AbortSignal): Promise<string[]> {
  const o: RequestOpts = { timeoutMs: 8000, retries: 1, signal };
  const origin = originOf(p.baseUrl);
  const urls =
    p.type === 'lmstudio-native'
      ? [`${origin}/api/v1/models`, `${origin}/api/v0/models`, `${openaiBase(p.baseUrl)}/models`]
      : [`${openaiBase(p.baseUrl)}/models`, `${origin}/api/v1/models`, `${origin}/api/v0/models`];

  let items: any[] | null = null;
  let unreachable: ApiError | undefined;
  for (const url of urls) {
    const r = await fetchList(`${p.name} models`, url, p, apiKey, o);
    if (!r.reachable) {
      unreachable = (r as any).err;
      break; // no point trying other paths on the same host
    }
    if (r.items && r.items.length) {
      items = r.items;
      break;
    }
  }
  if (unreachable) throw unreachable;
  if (!items) {
    throw new ApiError(
      `${p.name} answered but did not return a model list. Load a model, or type its id into the model setting. ` +
        `If you use LM Studio, also check that CORS is enabled in its server settings.`
    );
  }
  const ids = items
    .filter((m: any) => !/embed/i.test(String(m.type ?? '')) && !/embed/i.test(modelId(m)))
    .sort((a: any, b: any) => Number(isLoaded(b)) - Number(isLoaded(a)))
    .map(modelId)
    .filter(Boolean);
  log.info('api', `${p.name}: ${ids.length} model(s) available`);
  return ids;
}

// ---------- OpenAI-compatible streaming chat ----------
export interface StreamOptions {
  provider: Provider;
  apiKey?: string;
  model: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  params: Record<string, unknown>;
  req: RequestOpts;
  onText: (t: string) => void;
  onReasoning?: (t: string) => void;
}

export interface StreamResult {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
  finishReason?: string;
}

export async function streamChat(o: StreamOptions): Promise<StreamResult> {
  const base = openaiBase(o.provider.baseUrl);
  const body: Record<string, unknown> = { ...o.params, model: o.model, messages: o.messages, stream: true };
  if (o.tools && o.tools.length) body.tools = o.tools;
  else delete body.tools;
  log.debug('api', 'chat request', {
    provider: o.provider.id,
    model: o.model,
    messages: o.messages.length,
    tools: o.tools?.length ?? 0
  });

  const res = await doFetch(
    `${o.provider.name} chat`,
    `${base}/chat/completions`,
    { method: 'POST', headers: headersFor(o.provider, o.apiKey, true), body: JSON.stringify(body) },
    o.req
  );
  await failIfBad(res, o.provider, !!o.apiKey);

  let content = '';
  let reasoning = '';
  let finishReason: string | undefined;
  const calls: ToolCall[] = [];

  // Some servers ignore stream:true and answer with a normal JSON body.
  const ctype = res.headers.get('content-type') ?? '';
  if (!ctype.includes('text/event-stream') && ctype.includes('application/json')) {
    const j: any = await res.json();
    if (j?.error) throw new ApiError(String(j.error.message ?? j.error));
    const choice = j?.choices?.[0];
    const msg = choice?.message ?? {};
    content = typeof msg.content === 'string' ? msg.content : '';
    reasoning = String(msg.reasoning_content ?? msg.reasoning ?? '');
    if (reasoning) o.onReasoning?.(reasoning);
    if (content) o.onText(content);
    for (const tc of msg.tool_calls ?? []) {
      calls.push({
        id: tc.id ?? '',
        type: 'function',
        function: {
          name: String(tc.function?.name ?? ''),
          arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {})
        }
      });
    }
    return { content, reasoning, toolCalls: calls, finishReason: choice?.finish_reason };
  }

  if (!res.body) throw new ApiError(`${o.provider.name} sent an empty response.`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const byIndex = new Map<number, ToolCall>();
  let nextIdx = 0;
  let lastIdx = -1;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let json: any;
      try {
        json = JSON.parse(data);
      } catch {
        log.debug('api', 'skipped unparsable stream chunk', data.slice(0, 200));
        continue;
      }
      if (json.error) throw new ApiError(String(json.error.message ?? JSON.stringify(json.error)));
      const choice = json.choices?.[0];
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      const delta = choice?.delta;
      if (!delta) continue;
      const r = delta.reasoning_content ?? delta.reasoning;
      if (typeof r === 'string' && r) {
        reasoning += r;
        o.onReasoning?.(r);
      }
      if (typeof delta.content === 'string' && delta.content) {
        content += delta.content;
        o.onText(delta.content);
      }
      for (const tc of delta.tool_calls ?? []) {
        // Most servers send an index; a few send whole calls without one.
        let idx: number;
        if (typeof tc.index === 'number') idx = tc.index;
        else if (tc.id) {
          const known = [...byIndex.entries()].find(([, c]) => c.id === tc.id);
          idx = known ? known[0] : nextIdx;
        } else idx = lastIdx >= 0 ? lastIdx : 0;
        let c = byIndex.get(idx);
        if (!c) {
          c = { id: '', type: 'function', function: { name: '', arguments: '' } };
          byIndex.set(idx, c);
          nextIdx = Math.max(nextIdx, idx + 1);
        }
        lastIdx = idx;
        if (tc.id) c.id = tc.id;
        if (tc.function?.name) c.function.name += tc.function.name;
        if (tc.function?.arguments)
          c.function.arguments += typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments);
      }
    }
  }
  calls.push(...[...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c));
  return { content, reasoning, toolCalls: calls, finishReason };
}

// ---------- LM Studio native chat (/api/v1/chat) ----------
export interface NativeItem {
  type: string;
  content?: string;
  tool?: string;
  arguments?: unknown;
  output?: string;
  provider_info?: { type?: string; plugin_id?: string; server_label?: string };
  reason?: string;
  metadata?: { type?: string; tool_name?: string };
}
export interface NativeResult {
  output: NativeItem[];
  responseId?: string;
  stats?: Record<string, unknown>;
}

const NATIVE_PARAMS = ['temperature', 'top_p', 'top_k', 'min_p', 'repeat_penalty', 'max_output_tokens'];

export async function nativeChat(o: {
  provider: Provider;
  apiKey?: string;
  model: string;
  input: string;
  systemPrompt?: string;
  previousResponseId?: string;
  params: Record<string, unknown>;
  req: RequestOpts;
}): Promise<NativeResult> {
  const body: Record<string, unknown> = { model: o.model, input: o.input, store: true };
  if (o.systemPrompt?.trim()) body.system_prompt = o.systemPrompt;
  if (o.provider.integrations?.length) body.integrations = o.provider.integrations;
  if (o.provider.contextLength) body.context_length = o.provider.contextLength;
  if (o.provider.reasoning) body.reasoning = o.provider.reasoning;
  if (o.previousResponseId) body.previous_response_id = o.previousResponseId;
  const params = { ...o.params };
  if (params.max_tokens !== undefined && params.max_output_tokens === undefined) params.max_output_tokens = params.max_tokens;
  for (const k of NATIVE_PARAMS) if (params[k] !== undefined && params[k] !== null) body[k] = params[k];

  log.debug('api', 'native chat request', {
    provider: o.provider.id,
    model: o.model,
    integrations: o.provider.integrations?.length ?? 0,
    continued: !!o.previousResponseId
  });
  const res = await doFetch(
    `${o.provider.name} chat`,
    `${originOf(o.provider.baseUrl)}/api/v1/chat`,
    { method: 'POST', headers: headersFor(o.provider, o.apiKey, true), body: JSON.stringify(body) },
    o.req
  );
  await failIfBad(res, o.provider, !!o.apiKey);
  const j: any = await res.json().catch(() => null);
  if (!j || !Array.isArray(j.output)) {
    throw new ApiError(`${o.provider.name} returned an unexpected reply from /api/v1/chat (no "output" list).`);
  }
  if (j.stats) log.debug('api', 'native chat stats', j.stats);
  return { output: j.output, responseId: j.response_id, stats: j.stats };
}
