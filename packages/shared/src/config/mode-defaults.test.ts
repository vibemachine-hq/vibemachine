// Settings v2 foundation (VM-1664): a per-mode group's `default` stands for the modes a layer does not name.
import { describe, expect, it } from 'vitest';
import { resolveConfig, validateConfigOverrides } from './merge.js';
import { compactModeCopies, expandModeDefaults, MODE_DEFAULT_GROUPS } from './mode-defaults.js';
import { DEFAULT_CONFIG, type ConfigOverrides } from './schema.js';
import { configShapeAt } from './shape.js';

const MODES = ['dev', 'test', 'merge'] as const;

describe('expandModeDefaults (VM-1664)', () => {
  it('a leaf default fills the modes the layer does not name; named modes are the exceptions', () => {
    expect(expandModeDefaults({ run_as: { default: 'root', test: 'user' }, cycle: { size: 3 } })).toEqual({
      run_as: { dev: 'root', test: 'user', merge: 'root' },
      cycle: { size: 3 },
    });
  });

  it('an object default merges under each mode key by key; nested groups too', () => {
    const out = expandModeDefaults({
      network: { default: { policy: 'allowlist', allow: ['example.com'] }, test: { policy: 'full' } },
      guards: { run: { default: { api_calls: 500 } } },
    }) as Record<string, Record<string, unknown>>;
    expect(out.network!.dev).toEqual({ policy: 'allowlist', allow: ['example.com'] });
    expect(out.network!.test).toEqual({ policy: 'full', allow: ['example.com'] });
    expect(Object.keys(out.network!)).not.toContain('default');
    expect((out.guards!.run as Record<string, unknown>).merge).toEqual({ api_calls: 500 });
  });

  it('leaves a layer without defaults as it is (same object)', () => {
    const doc = { run_as: { dev: 'root' } };
    expect(expandModeDefaults(doc)).toBe(doc);
  });
});

describe('layers with defaults (VM-1664)', () => {
  it('each layer expands on its own: a project default overrides the global exceptions; effective stays flat', () => {
    const { config, explain } = resolveConfig({
      global: { run_as: { default: 'root', merge: 'user' } } as unknown as ConfigOverrides,
      project: { run_as: { default: 'user', dev: 'root' } } as unknown as ConfigOverrides,
    });
    expect(config.run_as).toEqual({ dev: 'root', test: 'user', merge: 'user' });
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
    expect(configShapeAt('inbox.auto_resolve_minutes.default')).toBeDefined();
    // VM-1728: the account lists are gone with their default.
    expect(configShapeAt('limits.accounts.default')).toBeUndefined();
    // VM-1739: the run modes take a default too (the one "Finish and stop" limit).
    expect(configShapeAt('modes.default.finish_timeout_minutes')).toBe(true);
    expect(configShapeAt('models.default')).toBeUndefined();
    for (const g of MODE_DEFAULT_GROUPS) expect(configShapeAt(`${g.path}.default`), g.path).toBeDefined();
  });
});

describe('compactModeCopies (VM-1664): only the differences', () => {
  it('a group set the same for every mode becomes its default; partial or differing groups stay', () => {
    const full = { run_as: Object.fromEntries(MODES.map((m) => [m, 'root'])) };
    expect(compactModeCopies(full)).toEqual({ doc: { run_as: { default: 'root' } }, compacted: ['run_as.default'] });
    const partial = {
      run_as: { dev: 'root', test: 'root' },
      runtime: { ...Object.fromEntries(MODES.map((m) => [m, 'docker'])), dev: 'host' },
    };
    expect(compactModeCopies(partial)).toEqual({ doc: partial, compacted: [] });
  });

  it('the built-in defaults compact to one value per group, and reading them back gives the same config', () => {
    const { doc, compacted } = compactModeCopies(structuredClone(DEFAULT_CONFIG));
    expect(compacted).toEqual(
      expect.arrayContaining([
        'run_as.default',
        'runtime.default',
        'network.default',
        'placement.default',
        'modes.default.finish_timeout_minutes',
      ]),
    );
    // The run guards differ per mode by default: they stay as they are.
    expect(compacted).not.toContain('guards.run.default');
    // VM-1739: of the run modes only the finish limit becomes one value; the run lengths stay per mode.
    expect((doc as { modes: unknown }).modes).toEqual({
      default: { finish_timeout_minutes: 30 },
      dev: { max_run_minutes: 120 },
      test: { max_run_minutes: 60 },
      merge: { max_run_minutes: 30 },
    });
    expect((doc as { network: Record<string, unknown> }).network).toEqual({
      default: DEFAULT_CONFIG.network.dev,
    });
    expect(expandModeDefaults(doc)).toEqual(DEFAULT_CONFIG);
  });
});

describe('one finish timeout (VM-1739)', () => {
  it('a layer with the same finish limit for every mode keeps one value; differing ones stay exceptions', () => {
    const same = {
      modes: {
        dev: { finish_timeout_minutes: 20, max_run_minutes: 90 },
        test: { finish_timeout_minutes: 20 },
        merge: { finish_timeout_minutes: 20 },
      },
    };
    expect(compactModeCopies(same)).toEqual({
      doc: { modes: { default: { finish_timeout_minutes: 20 }, dev: { max_run_minutes: 90 } } },
      compacted: ['modes.default.finish_timeout_minutes'],
    });
    const differing = { modes: { dev: { finish_timeout_minutes: 20 }, test: { finish_timeout_minutes: 45 } } };
    expect(compactModeCopies(differing)).toEqual({ doc: differing, compacted: [] });
  });

  it('the default fills every mode the layer does not name; a mode with its own value is the exception', () => {
    const config = resolveConfig({
      global: {
        modes: { default: { finish_timeout_minutes: 20 }, merge: { finish_timeout_minutes: 10 } },
      } as unknown as ConfigOverrides,
    }).config;
    expect(config.modes.dev).toEqual({ max_run_minutes: 120, finish_timeout_minutes: 20 });
    expect(config.modes.test.finish_timeout_minutes).toBe(20);
    expect(config.modes.merge.finish_timeout_minutes).toBe(10);
    expect(Object.keys(config.modes)).not.toContain('default');
    expect(validateConfigOverrides({ modes: { default: { finish_timeout_minutes: 0 } } }).ok).toBe(false);
  });

  it('labels the one value for every mode', async () => {
    const { settingMeta } = await import('./meta.js');
    expect(settingMeta('modes.default.finish_timeout_minutes')?.label).toBe('Finish and stop limit (default)');
    expect(settingMeta('modes.default.finish_timeout_minutes')?.description).toMatch(/^How long runs asked/);
  });
});

describe('setting metadata of a default (VM-1682)', () => {
  it('words the mode entry for every mode and says what the default does', async () => {
    const { settingMeta } = await import('./meta.js');
    expect(settingMeta('run_as.default')?.label).toBe('Container user (default)');
    expect(settingMeta('network.default.allow')?.label).toBe('Allowed hosts (default)');
    expect(settingMeta('guards.run.default.api_calls')?.label).toBe('API calls per run');
    expect(settingMeta('network.default.policy')?.description).toContain(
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
