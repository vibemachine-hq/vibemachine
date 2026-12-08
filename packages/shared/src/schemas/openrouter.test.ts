// OpenRouter routing settings and the run's routing (task VM-1314).
import { describe, expect, it } from 'vitest';
import {
  isOpenrouterAnthropicModel,
  openrouterHarness,
  OpenrouterRouting,
  OpenrouterSettings,
  openrouterRouting,
} from './openrouter.js';

describe('OpenRouter routing (VM-1314)', () => {
  it('settings: a provider order or a preset, data collection; strict', () => {
    const ok = (v: unknown) => OpenrouterSettings.safeParse(v).success;
    expect(ok({})).toBe(true);
    expect(
      ok({ account_kind: 'api_key', provider_order: ['anthropic', 'deepinfra/fp8'], data_collection: 'allow' }),
    ).toBe(true);
    expect(ok({ preset: 'my_preset-2', data_collection: 'deny' })).toBe(true);
    expect(ok({ provider_order: ['anthropic'], preset: 'x' })).toBe(false);
    expect(ok({ provider_order: [] })).toBe(false);
    expect(ok({ provider_order: Array.from({ length: 21 }, (_, i) => `p${i}`) })).toBe(false);
    expect(ok({ provider_order: ['a', 'a'] })).toBe(false);
    expect(ok({ provider_order: ['Anthropic'] })).toBe(false);
    expect(ok({ preset: '@preset/x' })).toBe(false);
    expect(ok({ data_collection: 'none' })).toBe(false);
    expect(ok({ sort: 'price' })).toBe(false);
  });

  it('a run takes the routing from the settings; deny without them or with invalid ones', () => {
    expect(openrouterRouting(undefined)).toEqual({ data_collection: 'deny' });
    expect(openrouterRouting({ account_kind: 'api_key' })).toEqual({ data_collection: 'deny' });
    expect(openrouterRouting({ provider_order: ['anthropic'], data_collection: 'allow' })).toEqual({
      order: ['anthropic'],
      data_collection: 'allow',
    });
    expect(openrouterRouting({ preset: 'coding' })).toEqual({ preset: 'coding', data_collection: 'deny' });
    // A row written before the schema with a stray key: nothing but deny.
    expect(openrouterRouting({ provider_order: ['anthropic'], data_collection: 'allow', x: 1 })).toEqual({
      data_collection: 'deny',
    });
    expect(OpenrouterRouting.safeParse({ order: ['a'], preset: 'b', data_collection: 'deny' }).success).toBe(false);
    expect(OpenrouterRouting.safeParse({ order: ['a'] }).success).toBe(false);
  });

  it('harness claude (VM-1316): anthropic/* models only, no routing, data collection allowed explicitly', () => {
    const ok = (v: unknown) => OpenrouterSettings.safeParse(v).success;
    expect(ok({ harness: 'claude', data_collection: 'allow' })).toBe(true);
    expect(ok({ harness: 'opencode', provider_order: ['anthropic'] })).toBe(true);
    expect(ok({ harness: 'claude' })).toBe(false);
    expect(ok({ harness: 'claude', data_collection: 'deny' })).toBe(false);
    expect(ok({ harness: 'claude', data_collection: 'allow', provider_order: ['anthropic'] })).toBe(false);
    expect(ok({ harness: 'claude', data_collection: 'allow', preset: 'x' })).toBe(false);
    expect(ok({ harness: 'codex', data_collection: 'allow' })).toBe(false);
    expect(isOpenrouterAnthropicModel('openrouter/anthropic/claude-sonnet-5.5')).toBe(true);
    expect(isOpenrouterAnthropicModel('anthropic/claude-opus-5.5')).toBe(true);
    expect(isOpenrouterAnthropicModel('openrouter/moonshotai/kimi-k3')).toBe(false);
    expect(isOpenrouterAnthropicModel('claude-sonnet-5.5')).toBe(false);
    const cc = { harness: 'claude', data_collection: 'allow' };
    expect(openrouterHarness(cc, 'openrouter/anthropic/claude-sonnet-5.5')).toBe('claude');
    expect(openrouterHarness(cc, 'openrouter/openai/gpt-6-luna')).toBeUndefined();
    expect(openrouterHarness({}, 'openrouter/anthropic/claude-sonnet-5.5')).toBeUndefined();
    expect(openrouterHarness({ harness: 'claude' }, 'openrouter/anthropic/claude-sonnet-5.5')).toBeUndefined();
  });
});
