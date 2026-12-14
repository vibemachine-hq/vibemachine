// `vibem account show`: capacity and plan text.
import { describe, expect, it } from 'vitest';
import type { Account } from '@vibem/shared';
import { capacityText, limitText, planText } from './accounts.js';

describe('account show: capacity (VM-969)', () => {
  it('prints what each provider window holds once it is estimated', () => {
    const now = Date.parse('2026-12-06T12:00:00.000Z');
    const at = (h: number) => new Date(now + h * 3_600_000).toISOString();
    const win = (start: string, cost_usd: number) => ({
      window_start: start,
      input: 0,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      cost_usd,
      runs: 1,
    });
    const a = {
      provider_limits: {
        windows: [
          { name: 'five_hour', utilization: 0.5, resets_at: at(1), status: null, window_minutes: null },
          { name: 'seven_day', utilization: 0.25, resets_at: at(72), status: null, window_minutes: null },
        ],
        updated_at: at(0),
      },
      usage_windows: { five_hour: win(at(-4), 2), weekly: win(at(-96), 15) },
    } as unknown as Account;
    expect(capacityText(a, now)).toBe('about $4.00 per 5 h, $60 per week');
    expect(capacityText({ ...a, provider_limits: null }, now)).toBeUndefined();
  });
});

describe('account show: plan (VM-970)', () => {
  it('names the plan, where it comes from and its ratio', () => {
    expect(planText({ provider: 'claude', plan: 'max_20x', plan_source: 'provider' })).toBe(
      'Max 20x (from the login; 20× the base plan)',
    );
    expect(planText({ provider: 'codex', plan: 'pro', plan_source: 'owner' })).toBe(
      'Pro (set by the owner; 6× the base plan)',
    );
    expect(planText({ provider: 'claude', plan: 'pro', plan_source: 'provider' })).toBe('Pro (from the login)');
    expect(planText({ provider: 'claude', plan: null })).toBeUndefined();
  });
});

describe('account show: provider limits (VM-1984)', () => {
  it('prints the share and reset while ahead; past the reset unknown, not the old share', () => {
    const now = Date.parse('2026-12-14T18:00:00.000Z');
    const a = {
      provider_limits: {
        updated_at: '2026-12-13T19:45:51.000Z',
        windows: [
          // codex-SD on 2026-12-14: yesterday's 20 % whose reset passed hours ago.
          {
            name: 'primary',
            utilization: 0.2,
            resets_at: '2026-12-13T23:59:55.000Z',
            status: null,
            window_minutes: 300,
          },
          {
            name: 'secondary',
            utilization: 0.43,
            resets_at: '2026-12-18T00:00:00.000Z',
            status: null,
            window_minutes: 10080,
          },
        ],
      },
    } as unknown as Account;
    expect(limitText(a, 'five_hour', now)).toBe('reset since the report, unknown (reported 2026-12-13T19:45:51.000Z)');
    expect(limitText(a, 'weekly', now)).toBe(
      '43% used, resets 2026-12-18T00:00:00.000Z (reported 2026-12-13T19:45:51.000Z)',
    );
    expect(limitText({ provider_limits: null } as unknown as Account, 'weekly', now)).toBeUndefined();
  });
});
