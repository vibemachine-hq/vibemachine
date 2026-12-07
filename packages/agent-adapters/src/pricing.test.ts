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

  it("gemini (VM-1168): the Gemini API paid tier, with or without opencode's google/ prefix", () => {
    const u = { input: 1_000_000, output: 100_000, cache_read: 2_000_000, cache_write: 500_000 };
    // hydrogen: 1.5 + 7.5*0.1 + 0.075*2 + 1.5*0.5 = 3.15
    expect(estimateCostUsd('gemini-4-hydrogen', u)).toBe(3.15);
    expect(estimateCostUsd('google/gemini-4-hydrogen', u)).toBe(3.15);
    expect(priceOf('gemini-4-neon')).toEqual({ input: 3, output: 15, cache_read: 0.15, cache_write: 3 });
    expect(priceOf('gemini-4-carbon')).toEqual({ input: 4, output: 20, cache_read: 0.2, cache_write: 4 });
    expect(priceOf('gemini-4-argon')).toEqual(priceOf('gemini-4-carbon'));
    expect(priceOf('gemini-3.5-flash-lite')).toEqual({ input: 0.3, output: 2.5, cache_read: 0.03, cache_write: 0.3 });
    // The fixture run of VM-1156: 2 × (200 in, 1000 cached, 34 out) on hydrogen.
    expect(estimateCostUsd('gemini-4-hydrogen', { input: 400, output: 68, cache_read: 2000, cache_write: 0 })).toBe(
      0.00126,
    );
    expect(estimateCostUsd('gemini-9-unknown', u)).toBeUndefined();
  });
});
