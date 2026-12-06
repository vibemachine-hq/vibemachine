// `vibem account ls` roles (VM-503): the modes whose limits.accounts list names an account, reserved marked.
import { describe, expect, it } from 'vitest';
import type { Account } from '@vibem/shared';
import { capacityText, planText, rolesByAccount } from './accounts.js';

describe('account roles (VM-503)', () => {
  it('lists the modes per account and marks reserved ones', () => {
    const roles = rolesByAccount({
      accounts: { dev: [], design: ['claude-b'], controller: ['claude-b', 'claude-a'] },
      reserved_accounts: ['claude-b', 'claude-c'],
    });
    expect(Object.fromEntries(roles)).toEqual({
      'claude-b': 'roles: design, controller · reserved',
      'claude-a': 'roles: controller',
      'claude-c': 'roles: none · reserved',
    });
    expect(rolesByAccount({}).size).toBe(0);
  });
});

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
