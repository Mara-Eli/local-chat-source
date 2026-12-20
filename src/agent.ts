import { ChatMessage, Provider, RequestOpts, nativeChat, streamChat } from './api';
import { McpManager } from './mcp';
import { extractTextToolCalls } from './toolparse';
import { log, fmtErr } from './logger';

export interface AgentHooks {
  onAssistantStart(): void;
  onDelta(text: string): void;
  onReasoning(text: string): void;
  /** finalText is set when the visible text was rewritten (for example text tool calls removed). */
  onAssistantEnd(finalText?: string): void;
  onToolRequest(id: string, name: string, args: unknown, auto: boolean, via?: string): void;
  requestApproval(id: string, toolName: string): Promise<boolean>;
  onToolResult(id: string, text: string, isError: boolean): void;
  onResponseId?(id: string | undefined): void;
}

export interface AgentOptions {
  provider: Provider;
  apiKey?: string;
  model: string;
  system: string;
  history: ChatMessage[];
  mcp: McpManager;
  params: Record<string, unknown>;
  autoApprove: string[];
  maxRounds: number;
  req: RequestOpts;
  signal: AbortSignal;
  hooks: AgentHooks;
  previousResponseId?: string;
}

const MAX_RESULT_CHARS = 24_000;

const isAuto = (patterns: string[], q: string) =>
  patterns.some(p => (p.endsWith('*') ? q.startsWith(p.slice(0, -1)) : p === q));

const stripThink = (s: string) => s.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/^\s*<think>[\s\S]*$/, '').trim();

export function runAgent(o: AgentOptions): Promise<void> {
  return o.provider.type === 'lmstudio-native' ? runNative(o) : runOpenAI(o);
}

async function runOpenAI(o: AgentOptions): Promise<void> {
  const specs = o.mcp.toolSpecs();
  const known = new Set(specs.map(t => t.function.name));

  for (let round = 1; round <= o.maxRounds; round++) {
    if (o.signal.aborted) return;
    log.info('agent', `round ${round}`, { provider: o.provider.id, model: o.model, tools: specs.length });

    o.hooks.onAssistantStart();
    let result;
    try {
      result = await streamChat({
        provider: o.provider,
        apiKey: o.apiKey,
        model: o.model,
        messages: [{ role: 'system', content: o.system }, ...o.history],
        tools: specs,
        params: o.params,
        req: { ...o.req, signal: o.signal },
        onText: t => o.hooks.onDelta(t),
        onReasoning: t => o.hooks.onReasoning(t)
      });
    } catch (e) {
      o.hooks.onAssistantEnd();
      throw e;
    }

    let { content, toolCalls } = result;
    let finalText: string | undefined;
    if (!toolCalls.length && known.size && content) {
      const ex = extractTextToolCalls(content, known);
      if (ex.calls.length) {
        log.info('agent', `model wrote ${ex.calls.length} tool call(s) as text; running them`, ex.calls.map(c => c.function.name));
        toolCalls = ex.calls;
        finalText = ex.cleaned;
      }
    }
    o.hooks.onAssistantEnd(finalText);

    const stored = stripThink(finalText ?? content);
    if (!stored && !toolCalls.length) {
      log.warn('agent', 'empty reply from the model', { finishReason: result.finishReason, reasoningChars: result.reasoning.length });
      throw new Error(
        result.reasoning
          ? 'The model spent its output on reasoning and gave no answer. Try again, or raise the max tokens in localChat.requestParameters.'
          : 'The model returned an empty reply. Try again, or check the model in LM Studio.'
      );
    }
    o.history.push({ role: 'assistant', content: stored, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
    if (!toolCalls.length) return;

    for (const tc of toolCalls) {
      if (!tc.id) tc.id = `call_${Math.random().toString(36).slice(2, 10)}`;
      const name = tc.function.name;
      let args: unknown = {};
      let parseError = '';
      try {
        args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch {
        parseError = 'The tool arguments were not valid JSON. Retry with valid JSON arguments.';
      }

      const auto = isAuto(o.autoApprove, name);
      o.hooks.onToolRequest(tc.id, name, args, auto || !!parseError);

      let text: string;
      let isError = false;
      if (parseError) {
        text = parseError;
        isError = true;
      } else if (!auto && !(await o.hooks.requestApproval(tc.id, name))) {
        text = 'The user declined this tool call.';
        isError = true;
        log.info('agent', `tool ${name} declined by the user`);
      } else if (o.signal.aborted) {
        return;
      } else {
        log.info('agent', `calling ${name}`, auto ? 'auto-approved' : 'approved');
        log.debug('agent', `arguments for ${name}`, args);
        try {
          ({ text, isError } = await o.mcp.call(name, args, o.signal));
        } catch (e) {
          if (o.signal.aborted) return;
          text = `Tool failed: ${fmtErr(e)}`;
          isError = true;
        }
      }
      if (text.length > MAX_RESULT_CHARS) text = text.slice(0, MAX_RESULT_CHARS) + '\n…[truncated]';
      o.hooks.onToolResult(tc.id, text, isError);
      o.history.push({ role: 'tool', tool_call_id: tc.id, content: text });
    }
  }
  throw new Error(`Stopped after ${o.maxRounds} tool rounds. Send another message to continue.`);
}

/** LM Studio's /api/v1/chat runs MCP tools itself and returns the whole turn at once. */
async function runNative(o: AgentOptions): Promise<void> {
  const last = [...o.history].reverse().find(m => m.role === 'user');
  if (!last) return;
  o.hooks.onAssistantStart(); // shows the working state; removed again if nothing is written
  let res;
  try {
    res = await nativeChat({
      provider: o.provider,
      apiKey: o.apiKey,
      model: o.model,
      input: last.content,
      systemPrompt: o.system,
      previousResponseId: o.previousResponseId,
      params: o.params,
      req: { ...o.req, signal: o.signal }
    });
  } catch (e) {
    o.hooks.onAssistantEnd();
    if (o.previousResponseId && /previous_response|resp_/i.test(fmtErr(e))) {
      o.hooks.onResponseId?.(undefined);
      throw new Error('LM Studio could not continue the earlier conversation (its stored response is gone). Start a new chat.');
    }
    throw e;
  }
  o.hooks.onAssistantEnd();

  let open = false;
  const messages: string[] = [];
  const begin = () => {
    if (!open) {
      o.hooks.onAssistantStart();
      open = true;
    }
  };
  const end = () => {
    if (open) {
      o.hooks.onAssistantEnd();
      open = false;
    }
  };
  let n = 0;
  for (const item of res.output) {
    if (item.type === 'reasoning' && item.content?.trim()) {
      begin();
      o.hooks.onReasoning(item.content);
    } else if (item.type === 'message') {
      begin();
      o.hooks.onDelta(item.content ?? '');
      messages.push(item.content ?? '');
      end();
    } else if (item.type === 'tool_call') {
      end();
      const id = `lms_${Date.now().toString(36)}_${n++}`;
      const via = item.provider_info?.plugin_id ?? item.provider_info?.server_label ?? 'LM Studio';
      log.info('agent', `LM Studio ran tool ${item.tool}`, via);
      o.hooks.onToolRequest(id, String(item.tool ?? 'tool'), item.arguments ?? {}, true, via);
      o.hooks.onToolResult(id, String(item.output ?? ''), false);
    } else if (item.type === 'invalid_tool_call') {
      end();
      const id = `lms_${Date.now().toString(36)}_${n++}`;
      const name = item.metadata?.tool_name ?? 'tool';
      log.warn('agent', `LM Studio reported an invalid tool call`, item.reason);
      o.hooks.onToolRequest(id, name, item.arguments ?? {}, true, 'LM Studio');
      o.hooks.onToolResult(id, item.reason ?? 'Invalid tool call', true);
    }
  }
  end();

  o.hooks.onResponseId?.(res.responseId);
  const text = stripThink(messages.join('\n\n'));
  if (!text && !res.output.some(i => i.type === 'tool_call')) throw new Error('LM Studio returned no message. Try again.');
  o.history.push({ role: 'assistant', content: text });
}
