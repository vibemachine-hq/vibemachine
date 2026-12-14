// Usage page account section (task VM-1008): current use of a window and when it runs out at the current pace.
import { describe, expect, it } from 'vitest';
import {
  FORECAST_MIN_ELAPSED_MS,
  limitForecast,
  providerWindowOf,
  shownProviderWindow,
  windowUtilization,
  type ProviderLimits,
} from './account.js';

const H = 3_600_000;
const NOW = Date.parse('2026-12-07T12:00:00Z');
const limits = (u: number, resetInMs: number, name = 'seven_day', status = 'allowed'): ProviderLimits => ({
  updated_at: new Date(NOW).toISOString(),
  windows: [{ name, utilization: u, resets_at: new Date(NOW + resetInMs).toISOString(), status, window_minutes: null }],
});

describe('windowUtilization (VM-1008)', () => {
  it('the reported use, 0 after the reset passed, null when never reported', () => {
    expect(windowUtilization(limits(0.4, H), 'weekly', NOW)).toBe(0.4);
    expect(windowUtilization(limits(0.4, -H), 'weekly', NOW)).toBe(0);
    expect(windowUtilization(limits(0.4, H), 'five_hour', NOW)).toBeNull();
    expect(windowUtilization(null, 'weekly', NOW)).toBeNull();
  });
});

describe('shownProviderWindow (VM-1984)', () => {
  it('the reported share and reset while ahead; past the reset unknown, never the old share', () => {
    const shown = (l: ProviderLimits) => shownProviderWindow(providerWindowOf(l, 'weekly'), NOW);
    expect(shown(limits(0.4, H))).toEqual({
      utilization: 0.4,
      resets_at: new Date(NOW + H).toISOString(),
      reset: false,
    });
    expect(shown(limits(0.2, -H))).toEqual({ utilization: null, resets_at: null, reset: true });
    // No reset reported: the share as is.
    expect(shownProviderWindow({ utilization: 0.3, resets_at: null }, NOW)).toEqual({
      utilization: 0.3,
      resets_at: null,
      reset: false,
    });
    expect(shownProviderWindow(undefined, NOW)).toBeNull();
  });
});

describe('limitForecast (VM-1008)', () => {
  it('projects the pace since the window started to 100 %', () => {
    // 7-day window resetting in 3 days: started 4 days ago; 80 % used → 20 % more takes 1 more day.
    const f = limitForecast(limits(0.8, 3 * 24 * H), 'weekly', NOW)!;
    expect(f.exhaust_at).toBe(new Date(NOW + 24 * H).toISOString());
    expect(f.resets_first).toBe(false);
  });

  it('says the window resets first at a slow pace', () => {
    // 4 days in at 20 %: 16 more days, the reset comes in 3.
    expect(limitForecast(limits(0.2, 3 * 24 * H), 'weekly', NOW)!.resets_first).toBe(true);
    // Codex primary (5 h): 1 h in at 10 % → 9 more hours, reset in 4.
    expect(limitForecast(limits(0.1, 4 * H, 'primary'), 'five_hour', NOW)!.resets_first).toBe(true);
  });

  it('a used-up window runs out now; no pace yet or unknown windows give null', () => {
    expect(limitForecast(limits(1, H, 'five_hour'), 'five_hour', NOW)).toEqual({
      exhaust_at: new Date(NOW).toISOString(),
      resets_first: false,
    });
    expect(limitForecast(limits(0.5, 2 * H, 'five_hour', 'rejected'), 'five_hour', NOW)!.resets_first).toBe(false);
    expect(limitForecast(limits(0, 2 * H, 'five_hour'), 'five_hour', NOW)).toBeNull();
    // Started under 10 minutes ago.
    expect(limitForecast(limits(0.3, 5 * H - FORECAST_MIN_ELAPSED_MS / 2, 'five_hour'), 'five_hour', NOW)).toBeNull();
    expect(limitForecast(limits(0.3, -H), 'weekly', NOW)).toBeNull();
    expect(limitForecast(null, 'weekly', NOW)).toBeNull();
  });
});
