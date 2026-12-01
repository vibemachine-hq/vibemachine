// Full machine access (decision 67, task VM-36): the config a full-access project's runs see.
import { describe, expect, it } from 'vitest';
import { withFullAccess } from './full-access.js';
import { DEFAULT_CONFIG, type Config } from './schema.js';

describe('withFullAccess', () => {
  it('off: the same config object', () => {
    expect(withFullAccess(DEFAULT_CONFIG)).toBe(DEFAULT_CONFIG);
  });

  it('on: network full and nothing forbidden in every work mode; runtime and run_as stay', () => {
    const narrow = {
      ...DEFAULT_CONFIG,
      full_access: true,
      runtime: { ...DEFAULT_CONFIG.runtime, dev: 'host' },
      network: {
        ...DEFAULT_CONFIG.network,
        dev: { policy: 'none', allow: [] },
        test: { policy: 'allowlist', allow: ['a.example.com'] },
      },
      prompt_builder: {
        ...DEFAULT_CONFIG.prompt_builder,
        dev: { ...DEFAULT_CONFIG.prompt_builder.dev, forbid: ['sudo'] },
      },
    } as Config;
    const c = withFullAccess(narrow);
    for (const mode of ['dev', 'test', 'merge', 'research'] as const) {
      expect(c.network[mode].policy).toBe('full');
      expect(c.prompt_builder[mode].forbid).toEqual([]);
    }
    expect(c.network.test.allow).toEqual(['a.example.com']);
    expect(c.runtime.dev).toBe('host');
    expect(c.run_as).toEqual(DEFAULT_CONFIG.run_as);
    // The input is not changed.
    expect(narrow.network.dev.policy).toBe('none');
  });
});
