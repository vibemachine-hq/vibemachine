import { describe, expect, it } from 'vitest';
import { currentUsageWindow } from './account-plan.js';
import type { ProviderLimits, UsageWindow } from './schemas/account.js';

const H = 3_600_000;
const NOW = Date.parse('2026-12-07T18:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const win = (start: number | null, cost = 42): UsageWindow => ({
  window_start: start === null ? null : iso(start),
  input: 10,
  output: 20,
  cache_read: 0,
  cache_write: 0,
  cost_usd: cost,
  runs: 3,
});
const account = (five: UsageWindow, limits: ProviderLimits | null = null) => ({
  provider_limits: limits,
  usage_windows: { five_hour: five, weekly: win(NOW - 24 * H, 300) },
});

describe('currentUsageWindow (VM-1282)', () => {
  it('keeps a window that still runs', () => {
    expect(currentUsageWindow(account(win(NOW - 2 * H)), 'five_hour', NOW).cost_usd).toBe(42);
    expect(currentUsageWindow(account(win(NOW - 2 * H)), 'weekly', NOW).cost_usd).toBe(300);
  });

  it('reads an elapsed or never started window as empty', () => {
    expect(currentUsageWindow(account(win(NOW - 5 * H)), 'five_hour', NOW)).toMatchObject({
      window_start: null,
      cost_usd: 0,
      runs: 0,
    });
    expect(currentUsageWindow(account(win(null)), 'five_hour', NOW).cost_usd).toBe(0);
  });

  it('reads a window that began before a provider reset that has passed as empty', () => {
    const limits = {
      updated_at: iso(NOW - 3 * H),
      windows: [{ name: 'five_hour', utilization: 0.4, resets_at: iso(NOW - H) }],
    } as unknown as ProviderLimits;
    expect(currentUsageWindow(account(win(NOW - 3 * H), limits), 'five_hour', NOW).cost_usd).toBe(0);
    // Ours started after that reset: still the current window.
    expect(currentUsageWindow(account(win(NOW - 0.5 * H), limits), 'five_hour', NOW).cost_usd).toBe(42);
  });
});
