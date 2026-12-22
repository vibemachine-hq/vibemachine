// Cost estimate table (task 157).
import { describe, expect, it } from 'vitest';
import { estimateCostUsd, priceOf, PRICE_TABLE_VERSION } from './pricing.js';

describe('estimateCostUsd', () => {
  it('prices known models by id or CLI alias (longest prefix), unknown models not at all', () => {
    expect(PRICE_TABLE_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const u = { input: 1_000_000, output: 100_000, cache_read: 2_000_000, cache_write: 500_000 };
    // opus 5.5: 4 + 20*0.1 + 0.2*2 + 8*0.5 = 10.4
    expect(estimateCostUsd('claude-opus-5-5', u)).toBe(10.4);
    expect(estimateCostUsd('opus', u)).toBe(10.4);
    expect(
      estimateCostUsd('claude-haiku-5-5', { input: 4, output: 73, cache_read: 30345, cache_write: 6777 }),
    ).toBeCloseTo((4 * 0.1 + 73 * 0.5 + 30345 * 0.01 + 6777 * 0.2) / 1e6, 10);
    expect(priceOf('claude-sonnet-5-5[1m]')).toEqual(priceOf('sonnet'));
    expect(estimateCostUsd('gpt-5.5', u)).toBeUndefined();
    expect(estimateCostUsd('opusx', u)).toBeUndefined();
  });

  it('prices Claude Opus 5.6 and Sonnet 5.6 (VM-2217): $4/$20 and $2/$10, cache reads 5 % of input', () => {
    // A Claude Code result's usage of a dev run (fixture): uncached input, output, cache reads and 1-hour writes.
    const u = { input: 12_000, output: 48_000, cache_read: 3_400_000, cache_write: 150_000 };
    // opus 5.6: 12k*4 + 48k*20 + 3.4M*0.2 + 150k*8 = 0.048 + 0.96 + 0.68 + 1.2 = 2.888
    expect(estimateCostUsd('claude-opus-5-6', u)).toBe(2.888);
    // sonnet 5.6: 12k*2 + 48k*10 + 3.4M*0.1 + 150k*4 = 0.024 + 0.48 + 0.34 + 0.6 = 1.444
    expect(estimateCostUsd('claude-sonnet-5-6', u)).toBe(1.444);
    expect(priceOf('claude-opus-5-6')).toEqual({ input: 4, output: 20, cache_read: 0.2, cache_write: 8 });
    expect(priceOf('claude-sonnet-5-6[1m]')).toEqual(priceOf('claude-sonnet-5-6'));
    // Not mistaken for each other's prefix.
    expect(priceOf('claude-opus-5-6')).not.toEqual(priceOf('claude-sonnet-5-6'));
  });
});
