/**
 * Cost estimate (SPEC §17.8, task 157) for usage whose provider reports no cost (Codex; Claude Code reports
 * `costUSD` itself). USD per million tokens; versioned so stored estimates can be traced to the table that made them.
 * Unknown models get no estimate (never a guess). Source: Anthropic first-party API prices as of 2026-11-03,
 * Claude Opus 5.6 and Sonnet 5.6 as of 2026-12-22 (VM-2217; cache reads 5 % of input); cache
 * writes priced as 1-hour cache (2× input, what Claude Code uses). OpenAI models are not listed yet.
 */
import type { AgentUsage } from '@vibem/shared';

export const PRICE_TABLE_VERSION = '2026-12-22';

interface Price {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

/** Model id prefix (or CLI alias) → price; the longest matching prefix wins. */
export const PRICES: Readonly<Record<string, Price>> = {
  'claude-fable-5-2': { input: 8, output: 40, cache_read: 0.2, cache_write: 16 },
  'claude-opus-5-6': { input: 4, output: 20, cache_read: 0.2, cache_write: 8 },
  'claude-sonnet-5-6': { input: 2, output: 10, cache_read: 0.1, cache_write: 4 },
  'claude-opus-5-5': { input: 4, output: 20, cache_read: 0.2, cache_write: 8 },
  'claude-sonnet-5-5': { input: 2, output: 10, cache_read: 0.1, cache_write: 4 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.2 },
  fable: { input: 8, output: 40, cache_read: 0.2, cache_write: 16 },
  opus: { input: 4, output: 20, cache_read: 0.2, cache_write: 8 },
  sonnet: { input: 2, output: 10, cache_read: 0.1, cache_write: 4 },
  haiku: { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.2 },
};

export function priceOf(model: string): Price | undefined {
  const m = model.toLowerCase();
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
