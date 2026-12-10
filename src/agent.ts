import { ChatMessage, streamChat } from './lmstudio';
import { McpManager } from './mcp';

export interface AgentHooks {
  onAssistantStart(): void;
  onDelta(text: string): void;
  onAssistantEnd(): void;
  onToolRequest(id: string, name: string, args: unknown, auto: boolean): void;
  requestApproval(id: string, toolName: string): Promise<boolean>;
  onToolResult(id: string, text: string, isError: boolean): void;
}

export interface AgentOptions {
  baseUrl: string;
  model: string;
  system: string;
  history: ChatMessage[];
  mcp: McpManager;
  autoApprove: string[];
  maxRounds: number;
  temperature: number;
  signal: AbortSignal;
  hooks: AgentHooks;
}

function isAuto(patterns: string[], qualified: string): boolean {
  return patterns.some(p => (p.endsWith('*') ? qualified.startsWith(p.slice(0, -1)) : p === qualified));
}

const MAX_RESULT_CHARS = 24_000;

export async function runAgent(o: AgentOptions): Promise<void> {
  for (let round = 0; round < o.maxRounds; round++) {
    if (o.signal.aborted) return;

    o.hooks.onAssistantStart();
    let result;
    try {
      result = await streamChat({
        baseUrl: o.baseUrl,
        model: o.model,
        messages: [{ role: 'system', content: o.system }, ...o.history],
        tools: o.mcp.toolSpecs(),
        temperature: o.temperature,
        signal: o.signal,
        onText: t => o.hooks.onDelta(t)
      });
    } finally {
      o.hooks.onAssistantEnd();
    }

    const { content, toolCalls } = result;
    o.history.push({
      role: 'assistant',
      content,
      ...(toolCalls.length ? { tool_calls: toolCalls } : {})
    });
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
      } else if (o.signal.aborted) {
        return;
      } else {
        try {
          ({ text, isError } = await o.mcp.call(name, args));
        } catch (e) {
          text = `Tool failed: ${e instanceof Error ? e.message : String(e)}`;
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
