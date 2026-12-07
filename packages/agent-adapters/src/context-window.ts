/**
 * Fallback context windows per model (task VM-78), used only while the provider has not reported one for a session
 * and none is known for its account and model: Claude reports `modelUsage.<model>.contextWindow` with every result;
 * Codex `exec --json` reports no window, so its models rely on this table. Longest matching prefix wins.
 */
const WINDOWS: readonly [provider: string, modelPrefix: string, tokens: number][] = [
  ['claude', '', 200_000],
  ['codex', '', 272_000],
  // Gemini 4 (VM-1168, https://aistudio.google.com/docs/models, 2026-12-07): 1M input tokens. Flash-Lite's is not
  // stated there: none (the session's reported or measured window only).
  ['gemini', 'gemini-4-', 1_000_000],
];

export function contextWindowOf(provider: string, model: string): number | null {
  // opencode's provider prefix (`google/gemini-4-neon`).
  if (provider === 'gemini') model = model.replace(/^google\//, '');
  let best: { len: number; tokens: number } | null = null;
  for (const [p, prefix, tokens] of WINDOWS) {
    if (p !== provider || !model.startsWith(prefix)) continue;
    if (!best || prefix.length > best.len) best = { len: prefix.length, tokens };
  }
  return best?.tokens ?? null;
}
