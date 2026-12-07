/**
 * Cost estimate (SPEC §17.8, task 157) for usage whose provider reports no cost (Codex; Claude Code reports
 * `costUSD` itself). USD per million tokens; versioned so stored estimates can be traced to the table that made them.
 * Unknown models get no estimate (never a guess). Source: Anthropic first-party API prices as of 2026-11-03; cache
 * writes priced as 1-hour cache (2× input, what Claude Code uses). OpenAI models are not listed yet.
 * Gemini (VM-1168): Gemini API paid tier, standard, as read on 2026-12-07 from https://aistudio.google.com/docs/pricing
 * (no prompt-size tiers for these models); caching there is implicit (no write charge), so cache writes cost input.
 * A model id may carry opencode's provider prefix (`google/gemini-…`).
 */
import type { AgentUsage } from '@vibem/shared';

export const PRICE_TABLE_VERSION = '2026-12-07';

interface Price {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

/** Model id prefix (or CLI alias) → price; the longest matching prefix wins. */
export const PRICES: Readonly<Record<string, Price>> = {
  'claude-fable-5-2': { input: 8, output: 40, cache_read: 0.2, cache_write: 16 },
  'claude-opus-5-5': { input: 4, output: 20, cache_read: 0.2, cache_write: 8 },
  'claude-sonnet-5-5': { input: 2, output: 10, cache_read: 0.1, cache_write: 4 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.2 },
  fable: { input: 8, output: 40, cache_read: 0.2, cache_write: 16 },
  opus: { input: 4, output: 20, cache_read: 0.2, cache_write: 8 },
  sonnet: { input: 2, output: 10, cache_read: 0.1, cache_write: 4 },
  haiku: { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.2 },
  'gemini-4-carbon': { input: 4, output: 20, cache_read: 0.2, cache_write: 4 },
  'gemini-4-neon': { input: 3, output: 15, cache_read: 0.15, cache_write: 3 },
  'gemini-4-hydrogen': { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 1.5 },
  // Deprecated: routed to gemini-4-carbon at Carbon rates from 2026-12-15.
  'gemini-4-argon': { input: 4, output: 20, cache_read: 0.2, cache_write: 4 },
  'gemini-3.5-flash-lite': { input: 0.3, output: 2.5, cache_read: 0.03, cache_write: 0.3 },
};

export function priceOf(model: string): Price | undefined {
  const m = model.toLowerCase().replace(/^google\//, '');
  const key = Object.keys(PRICES)
    .filter((k) => m === k || m.startsWith(`${k}-`) || m.startsWith(`${k}[`))
    .sort((a, b) => b.length - a.length)[0];
  return key ? PRICES[key] : undefined;
}

/** Estimated USD of a usage record, or undefined for unknown models. */
export function estimateCostUsd(
  model: string,
  u: Pick<AgentUsage, 'input' | 'output' | 'cache_read' | 'cache_write'>,
): number | undefined {
  const p = priceOf(model);
  if (!p) return undefined;
  const usd =
    (u.input * p.input + u.output * p.output + u.cache_read * p.cache_read + u.cache_write * p.cache_write) / 1e6;
  return Math.round(usd * 1e8) / 1e8;
}
