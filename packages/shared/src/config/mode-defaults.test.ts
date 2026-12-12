// Settings v2 foundation (VM-1664): a per-mode group's `default` stands for the modes a layer does not name.
import { describe, expect, it } from 'vitest';
import { resolveConfig, validateConfigOverrides } from './merge.js';
import { compactModeCopies, expandModeDefaults, MODE_DEFAULT_GROUPS } from './mode-defaults.js';
import { DEFAULT_CONFIG, type ConfigOverrides } from './schema.js';
import { configShapeAt } from './shape.js';

const MODES = ['dev', 'test', 'merge', 'research', 'design'] as const;

describe('expandModeDefaults (VM-1664)', () => {
  it('a leaf default fills the modes the layer does not name; named modes are the exceptions', () => {
    expect(expandModeDefaults({ run_as: { default: 'root', research: 'user' }, cycle: { size: 3 } })).toEqual({
      run_as: { dev: 'root', test: 'root', merge: 'root', research: 'user', design: 'root' },
      cycle: { size: 3 },
    });
  });

  it('an object default merges under each mode key by key; nested groups and the accounts list too', () => {
    const out = expandModeDefaults({
      network: { default: { policy: 'allowlist', allow: ['example.com'] }, research: { policy: 'full' } },
      guards: { run: { default: { api_calls: 500 } } },
      limits: { accounts: { default: ['a'], controller: [] } },
    }) as Record<string, Record<string, unknown>>;
    expect(out.network!.dev).toEqual({ policy: 'allowlist', allow: ['example.com'] });
    expect(out.network!.research).toEqual({ policy: 'full', allow: ['example.com'] });
    expect(Object.keys(out.network!)).not.toContain('default');
    expect((out.guards!.run as Record<string, unknown>).design).toEqual({ api_calls: 500 });
    const accounts = (out.limits!.accounts ?? {}) as Record<string, unknown>;
    expect(accounts.global_controller).toEqual(['a']);
    expect(accounts.controller).toEqual([]);
  });

  it('leaves a layer without defaults as it is (same object)', () => {
    const doc = { run_as: { dev: 'root' } };
    expect(expandModeDefaults(doc)).toBe(doc);
  });
});

describe('layers with defaults (VM-1664)', () => {
  it('each layer expands on its own: a project default overrides the global exceptions; effective stays flat', () => {
    const { config, explain } = resolveConfig({
      global: { run_as: { default: 'root', research: 'user' } } as unknown as ConfigOverrides,
      project: { run_as: { default: 'user', dev: 'root' } } as unknown as ConfigOverrides,
    });
    expect(config.run_as).toEqual({ dev: 'root', test: 'user', merge: 'user', research: 'user', design: 'user' });
    expect(explain.find((e) => e.path === 'run_as.test')).toMatchObject({
      source: 'project',
      overridden: [
        { source: 'default', value: 'user' },
        { source: 'global', value: 'root' },
      ],
    });
    expect(Object.keys(config.run_as)).not.toContain('default');
  });

  it('validates the default through the modes it fills', () => {
    const bad = validateConfigOverrides({ run_as: { default: 'nobody' } });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.map((e) => e.path)).toContain('run_as.dev');
    expect(validateConfigOverrides({ network: { default: { policy: 'none' } } }).ok).toBe(true);
  });

  it('the CLI key check knows the default of every group, with the shape of its modes', () => {
    expect(configShapeAt('run_as.default')).toBe(true);
    expect(configShapeAt('network.default.allow')).toBe(true);
    expect(configShapeAt('guards.run.default.api_calls')).toBe(true);
    expect(configShapeAt('limits.accounts.default')).toBe(true);
    expect(configShapeAt('modes.default')).toBeUndefined();
    for (const g of MODE_DEFAULT_GROUPS) expect(configShapeAt(`${g.path}.default`), g.path).toBeDefined();
  });
});

describe('compactModeCopies (VM-1664): only the differences', () => {
  it('a group set the same for every mode becomes its default; partial or differing groups stay', () => {
    const full = { run_as: Object.fromEntries(MODES.map((m) => [m, 'root'])) };
    expect(compactModeCopies(full)).toEqual({ doc: { run_as: { default: 'root' } }, compacted: ['run_as'] });
    const partial = {
      run_as: { dev: 'root', test: 'root' },
      runtime: { ...Object.fromEntries(MODES.map((m) => [m, 'docker'])), dev: 'host' },
    };
    expect(compactModeCopies(partial)).toEqual({ doc: partial, compacted: [] });
  });

  it('the built-in defaults compact to one value per group, and reading them back gives the same config', () => {
    const { doc, compacted } = compactModeCopies(structuredClone(DEFAULT_CONFIG));
    expect(compacted).toEqual(expect.arrayContaining(['run_as', 'runtime', 'network', 'placement']));
    // The run guards differ per mode by default: they stay as they are.
    expect(compacted).not.toContain('guards.run');
    expect((doc as { network: Record<string, unknown> }).network).toEqual({
      default: DEFAULT_CONFIG.network.dev,
    });
    expect(expandModeDefaults(doc)).toEqual(DEFAULT_CONFIG);
  });
});

describe('setting metadata of a default (VM-1682)', () => {
  it('words the mode entry for every mode and says what the default does', async () => {
    const { settingMeta } = await import('./meta.js');
    expect(settingMeta('run_as.default')?.label).toBe('Container user (default)');
    expect(settingMeta('network.default.allow')?.label).toBe('Allowed hosts (default)');
    expect(settingMeta('guards.run.default.api_calls')?.label).toBe('API calls per run');
    expect(settingMeta('limits.accounts.default')?.description).toContain(
      'one listed with its own value is an exception',
    );
    expect(settingMeta('run_as.default')?.description).not.toMatch(/\{1\}|default runs/);
    expect(settingMeta('run_as.dev')?.label).toBe('Container user (dev runs)');
  });
});

describe('inbox.auto_resolve_minutes per item kind (VM-1685)', () => {
  it('the default fills every kind the layer does not name, urgency by urgency; assumption stays its own', () => {
    expect(
      expandModeDefaults({
        inbox: { auto_resolve_minutes: { default: { low: 60 }, blocked: { low: null }, assumption: 30 } },
      }),
    ).toEqual({
      inbox: {
        auto_resolve_minutes: {
          question: { low: 60 },
          decision: { low: 60 },
          proposal: { low: 60 },
          blocked: { low: null },
          assumption: 30,
        },
      },
    });
    const { config } = resolveConfig({
      global: { inbox: { auto_resolve_minutes: { default: { normal: 120 } } } } as unknown as ConfigOverrides,
    });
    expect(config.inbox.auto_resolve_minutes.proposal).toEqual({ low: null, normal: 120, urgent: null });
    expect(config.inbox.auto_resolve_minutes.question).toEqual({ low: 1440, normal: 120, urgent: null });
    expect(config.inbox.auto_resolve_minutes.assumption).toBe(2880);
    expect(configShapeAt('inbox.auto_resolve_minutes.default.urgent')).toBe(true);
  });

  it('labels the default per urgency', async () => {
    const { settingMeta } = await import('./meta.js');
    expect(settingMeta('inbox.auto_resolve_minutes.default.low')?.label).toBe('Auto-resolve default (low)');
    expect(settingMeta('inbox.auto_resolve_minutes.default.low')?.description).toMatch(
      /^How long an unanswered item of low urgency waits/,
    );
  });
});
