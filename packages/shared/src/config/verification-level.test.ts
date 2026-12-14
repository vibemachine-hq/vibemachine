// Verification level (task VM-1756): quick / standard / thorough presets for the verification keys, exceptions by
// layer, and the migration of layers that set the old keys to their nearest level with notices.
import { describe, expect, it } from 'vitest';
import {
  getConfigPath,
  migrateConfigLayer,
  nearestVerificationLevel,
  resolveConfig,
  verificationLevelOfLayer,
} from './merge.js';
import { settingsIndex } from './meta.js';
import { DEFAULT_CONFIG, VERIFICATION_KEYS, VERIFICATION_LEVELS, VERIFICATION_PRESETS } from './schema.js';

const at = (layers: Parameters<typeof resolveConfig>[0], path: string) =>
  getConfigPath(resolveConfig(layers).config, path);

describe('verification level presets (VM-1756)', () => {
  it('standard is the built-in default; every preset key is a verification key and documented', () => {
    expect(DEFAULT_CONFIG.verification.level).toBe('standard');
    for (const [k, v] of Object.entries(VERIFICATION_PRESETS.standard))
      expect(getConfigPath(DEFAULT_CONFIG, k)).toEqual(v);
    const meta = new Map(settingsIndex().map((e) => [e.path, e.meta]));
    expect(meta.get('verification.level')?.description).toMatch(/quick = .*standard = .*thorough = /);
    for (const level of VERIFICATION_LEVELS) {
      for (const k of Object.keys(VERIFICATION_PRESETS[level])) expect(VERIFICATION_KEYS).toContain(k);
    }
    // The level and its exceptions share one settings block.
    for (const k of ['verification.level', ...VERIFICATION_KEYS]) expect(meta.get(k)?.subgroup, k).toBe('tests');
  });

  it('a level sets every preset key no layer sets', () => {
    for (const level of VERIFICATION_LEVELS) {
      const { config } = resolveConfig({ project: { verification: { level } } as never });
      for (const [k, v] of Object.entries(VERIFICATION_PRESETS[level])) expect(getConfigPath(config, k), k).toEqual(v);
    }
    expect(at({ global: { verification: { level: 'quick' } } as never }, 'prompt_builder.test.verification')).toBe(
      'queue',
    );
  });

  it('a key set at or below the level’s layer is an exception and wins; one set above follows the level', () => {
    const exception = { prompt_builder: { dev: { ui_checks: 'changed_pages' } } };
    // Same layer: the exception wins.
    expect(
      at({ project: { verification: { level: 'quick' }, ...exception } as never }, 'prompt_builder.dev.ui_checks'),
    ).toBe('changed_pages');
    // Below (a task override under a project level): wins.
    expect(
      at({ project: { verification: { level: 'quick' } }, task: exception } as never, 'prompt_builder.dev.ui_checks'),
    ).toBe('changed_pages');
    // Above (global sets the key, the project picks a level): the level decides, and the key reads as the level's.
    const r = resolveConfig({ global: exception, project: { verification: { level: 'quick' } } } as never);
    expect(r.config.prompt_builder.dev.ui_checks).toBe('off');
    expect(r.explain.find((e) => e.path === 'prompt_builder.dev.ui_checks')?.source).toBe('default');
    // The level of an upper layer does not override a lower layer's key.
    expect(
      at(
        {
          global: { verification: { level: 'thorough' } },
          project: { prompt_builder: { dev: { verification: 'minimal' } } },
        } as never,
        'prompt_builder.dev.verification',
      ),
    ).toBe('minimal');
  });
});

describe('verification keys to the nearest level, once per stored layer (VM-1756)', () => {
  it('picks the level with the fewest exceptions; standard (no change) on a tie', () => {
    expect(nearestVerificationLevel({ 'prompt_builder.dev.verification': 'full' })).toEqual({
      level: 'thorough',
      exceptions: {},
    });
    // minimal alone is one exception of standard, three of quick.
    expect(nearestVerificationLevel({ 'prompt_builder.dev.verification': 'minimal' })).toBeNull();
    expect(
      nearestVerificationLevel({
        'prompt_builder.dev.verification': 'minimal',
        'prompt_builder.dev.ui_checks': 'off',
        'prompt_builder.test.verification': 'queue',
      }),
    ).toEqual({ level: 'quick', exceptions: { 'prompt_builder.test.may_write_tests': true } });
  });

  it('migrates a layer to its level with notices and keeps what it means', () => {
    const old = {
      prompt_builder: {
        dev: { verification: 'minimal', ui_checks: 'off', subagents: 2 },
        test: { verification: 'queue' },
      },
    };
    // The keys stay valid: reading or patching a layer never moves them (an exception stays an exception).
    expect(migrateConfigLayer(old)).toEqual({ doc: old, changes: [] });
    const r = verificationLevelOfLayer(old);
    expect(r.doc).toEqual({
      verification: { level: 'quick' },
      prompt_builder: { dev: { subagents: 2 }, test: { may_write_tests: true } },
    });
    expect(r.changes.map((c) => c.note)).toEqual([
      '`prompt_builder.dev.verification` minimal → `verification.level` quick (its preset sets the same, VM-1756)',
      '`prompt_builder.dev.ui_checks` off → `verification.level` quick (its preset sets the same, VM-1756)',
      '`prompt_builder.test.verification` queue → `verification.level` quick (its preset sets the same, VM-1756)',
      '`prompt_builder.test.may_write_tests` true (the value it had) set as an exception of `verification.level` quick',
    ]);
    // Same effective values before and after.
    for (const k of VERIFICATION_KEYS) {
      expect(at({ project: r.doc as never }, k), k).toEqual(at({ project: old as never }, k));
    }
    // Idempotent, and a layer with a level or nothing to map is left alone.
    expect(verificationLevelOfLayer(r.doc).changes).toEqual([]);
    const own = { verification: { level: 'standard' }, prompt_builder: { dev: { verification: 'full' } } };
    expect(verificationLevelOfLayer(own)).toEqual({ doc: own, changes: [] });
    const near = { prompt_builder: { dev: { verification: 'minimal' } } };
    expect(verificationLevelOfLayer(near)).toEqual({ doc: near, changes: [] });
  });
});
