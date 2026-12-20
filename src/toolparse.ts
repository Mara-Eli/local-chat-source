import type { ToolCall } from './api';

let counter = 0;
function mk(name: string, args: unknown): ToolCall {
  counter++;
  return {
    id: `call_txt_${Date.now().toString(36)}${counter}`,
    type: 'function',
    function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}) }
  };
}

function fromObj(o: any, known: Set<string>): ToolCall | undefined {
  if (!o || typeof o !== 'object') return undefined;
  const name = o.name ?? o.function?.name ?? o.tool;
  if (typeof name !== 'string' || !known.has(name)) return undefined;
  let args = o.arguments ?? o.parameters ?? o.args ?? o.input ?? o.function?.arguments ?? {};
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      /* leave as the raw string; the agent reports invalid JSON back to the model */
    }
  }
  return mk(name, args);
}

function parseAny(s: string, known: Set<string>): ToolCall[] {
  try {
    const j = JSON.parse(s);
    const arr = Array.isArray(j) ? j : [j];
    return arr.map(x => fromObj(x, known)).filter((x): x is ToolCall => !!x);
  } catch {
    return [];
  }
}

/**
 * Some local models write tool calls as text instead of using the structured format.
 * Recognizes <tool_call>{...}</tool_call>, [TOOL_CALLS][...], fenced JSON blocks and a bare JSON reply.
 * Only calls naming a known tool are accepted, to avoid acting on ordinary JSON in an answer.
 */
export function extractTextToolCalls(text: string, known: Set<string>): { calls: ToolCall[]; cleaned: string } {
  const calls: ToolCall[] = [];
  let cleaned = text;
  const take = (re: RegExp) => {
    cleaned = cleaned.replace(re, (full: string, body: string) => {
      const found = parseAny(body, known);
      if (!found.length) return full;
      calls.push(...found);
      return '';
    });
  };
  take(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi);
  take(/<tool_call>\s*(\{[\s\S]*\})\s*$/i); // closing tag missing at end of output
  take(/\[TOOL_CALLS\]\s*(\[[\s\S]*\])/);
  take(/```(?:json|tool_call|tool)?[ \t]*\r?\n([\s\S]*?)```/gi);
  if (!calls.length) {
    const t = cleaned.trim();
    if (t.startsWith('{') || t.startsWith('[')) {
      const found = parseAny(t, known);
      if (found.length) {
        calls.push(...found);
        cleaned = '';
      }
    }
  }
  return { calls, cleaned: cleaned.trim() };
}
