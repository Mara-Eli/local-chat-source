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

function unreachable(baseUrl: string, err: unknown): Error {
  const detail = err instanceof Error ? err.message : String(err);
  return new Error(
    `Can't reach LM Studio at ${baseUrl}. Open LM Studio, load a model, and start the local server (Developer tab). (${detail})`
  );
}

export async function listModels(baseUrl: string): Promise<string[]> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl}/models`);
  } catch (e) {
    throw unreachable(baseUrl, e);
  }
  if (!res.ok) throw new Error(`LM Studio returned ${res.status} when listing models.`);
  const json: any = await res.json();
  return (json.data ?? [])
    .map((m: any) => String(m.id))
    // embedding models can't chat
    .filter((id: string) => !/embed/i.test(id));
}

export interface StreamOptions {
  baseUrl: string;
  model: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  temperature?: number;
  signal?: AbortSignal;
  onText: (t: string) => void;
}

export async function streamChat(o: StreamOptions): Promise<{ content: string; toolCalls: ToolCall[] }> {
  const body: any = {
    model: o.model,
    messages: o.messages,
    stream: true,
    temperature: o.temperature
  };
  if (o.tools && o.tools.length) body.tools = o.tools;

  let res: Response;
  try {
    res = await fetch(`${o.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: o.signal
    });
  } catch (e) {
    if (o.signal?.aborted) throw e;
    throw unreachable(o.baseUrl, e);
  }
  if (!res.ok || !res.body) {
    throw new Error(`LM Studio returned ${res.status}: ${(await res.text()).slice(0, 400)}`);
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let content = '';
  const calls: Record<number, ToolCall> = {};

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
        continue;
      }
      if (json.error) throw new Error(json.error.message ?? 'Model error');
      const delta = json.choices?.[0]?.delta;
      if (!delta) continue;
      if (delta.content) {
        content += delta.content;
        o.onText(delta.content);
      }
      for (const tc of delta.tool_calls ?? []) {
        const idx = tc.index ?? 0;
        const c = (calls[idx] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
        if (tc.id) c.id = tc.id;
        if (tc.function?.name) c.function.name += tc.function.name;
        if (tc.function?.arguments) c.function.arguments += tc.function.arguments;
      }
    }
  }
  return { content, toolCalls: Object.values(calls) };
}
