import type { Provider } from './api';

const asStringMap = (v: unknown): Record<string, string> | undefined => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = String(val);
  return out;
};

/**
 * Builds the provider list: a built-in "LM Studio" entry from localChat.baseUrl,
 * plus any entries from localChat.providers. An extra entry with id "lmstudio" replaces the built-in one.
 */
export function buildProviders(
  baseUrl: string,
  extra: unknown,
  lmStudioModel?: string
): { providers: Provider[]; warnings: string[] } {
  const warnings: string[] = [];
  const list: Provider[] = [
    {
      id: 'lmstudio',
      name: 'LM Studio',
      type: 'openai',
      baseUrl: baseUrl?.trim() || 'http://localhost:1234/v1',
      defaultModel: lmStudioModel || undefined
    }
  ];

  if (extra !== undefined && !Array.isArray(extra)) warnings.push('localChat.providers must be an array');
  if (Array.isArray(extra)) {
    extra.forEach((raw, i) => {
      if (!raw || typeof raw !== 'object') {
        warnings.push(`providers[${i}] is not an object`);
        return;
      }
      const r = raw as Record<string, unknown>;
      const id = String(r.id ?? '').trim();
      const url = String(r.baseUrl ?? '').trim();
      if (!id || !url) {
        warnings.push(`providers[${i}] needs both "id" and "baseUrl"`);
        return;
      }
      const p: Provider = {
        id,
        name: String(r.name ?? id),
        type: r.type === 'lmstudio-native' ? 'lmstudio-native' : 'openai',
        baseUrl: url,
        headers: asStringMap(r.headers),
        defaultModel: typeof r.defaultModel === 'string' && r.defaultModel ? r.defaultModel : undefined,
        integrations: Array.isArray(r.integrations) ? (r.integrations as Provider['integrations']) : undefined,
        contextLength: typeof r.contextLength === 'number' ? r.contextLength : undefined,
        reasoning: typeof r.reasoning === 'string' ? r.reasoning : undefined
      };
      const at = list.findIndex(x => x.id === id);
      if (at >= 0) list[at] = p;
      else list.push(p);
    });
  }
  return { providers: list, warnings };
}
