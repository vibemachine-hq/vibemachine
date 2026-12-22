/**
 * Fallback context windows per model (task VM-78), used only while the provider has not reported one for a session
 * and none is known for its account and model: Claude reports `modelUsage.<model>.contextWindow` with every result;
 * Codex `exec --json` reports no window, so its models rely on this table. Longest matching prefix wins.
 */
const WINDOWS: readonly [provider: string, modelPrefix: string, tokens: number][] = [
  ['claude', '', 200_000],
  // Claude Opus 5.6 and Sonnet 5.6 (VM-2217): 1M tokens.
  ['claude', 'claude-opus-5-6', 1_000_000],
  ['claude', 'claude-sonnet-5-6', 1_000_000],
  ['codex', '', 272_000],
];

export function contextWindowOf(provider: string, model: string): number | null {
  let best: { len: number; tokens: number } | null = null;
  for (const [p, prefix, tokens] of WINDOWS) {
    if (p !== provider || !model.startsWith(prefix)) continue;
    if (!best || prefix.length > best.len) best = { len: prefix.length, tokens };
  }
  return best?.tokens ?? null;
}
