// OpenRouter routing settings and the run's routing (task VM-1314).
import { describe, expect, it } from 'vitest';
import { OpenrouterRouting, OpenrouterSettings, openrouterRouting } from './openrouter.js';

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
});
