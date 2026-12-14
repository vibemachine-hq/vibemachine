// The verification level (VM-1756): one preset of the verification keys; a value a layer sets wins (an exception).
import { describe, expect, it } from 'vitest';
import { resolveConfig } from './merge.js';
import { DEFAULT_CONFIG, type Config, type ConfigOverrides } from './schema.js';
import {
  foldVerificationLayer,
  isVerificationKey,
  VERIFICATION_DETAIL_KEYS,
  VERIFICATION_PRESET_KEYS,
  VERIFICATION_PRESETS,
  verificationExceptions,
  verificationValues,
} from './verification.js';

const layer = (doc: object) => doc as unknown as ConfigOverrides;
const resolve = (global?: object, project?: object) =>
  resolveConfig({
    ...(global ? { global: layer(global) } : {}),
    ...(project ? { project: layer(project) } : {}),
  }).config;

describe('verification.level (VM-1756)', () => {
  it('standard (the default) is the built-in values', () => {
    expect(DEFAULT_CONFIG.verification.level).toBe('standard');
    expect(verificationValues(DEFAULT_CONFIG)).toEqual(VERIFICATION_PRESETS.standard);
    expect(verificationValues(resolve())).toEqual(VERIFICATION_PRESETS.standard);
  });

  it('documents three presets over the same keys, weakest first', () => {
    expect(Object.keys(VERIFICATION_PRESETS)).toEqual(['quick', 'standard', 'thorough']);
    for (const p of Object.values(VERIFICATION_PRESETS))
      expect(Object.keys(p).sort()).toEqual([...VERIFICATION_PRESET_KEYS].sort());
    expect(VERIFICATION_PRESETS.quick).toMatchObject({
      'prompt_builder.dev.verification': 'minimal',
      'prompt_builder.dev.ui_checks': 'off',
      'prompt_builder.test.verification': 'queue',
      'prompt_builder.test.may_write_tests': false,
      require_test_verification: true,
    });
    expect(VERIFICATION_PRESETS.thorough).toMatchObject({
      'prompt_builder.dev.verification': 'full',
      'prompt_builder.test.verification': 'full',
      'merge.pre_gate.max_packages': 3,
      'merge.pre_gate.max_tasks': 5,
    });
    // Every key the task named is covered: preset or detail.
    for (const k of [
      'prompt_builder.dev.verification',
      'prompt_builder.dev.ui_checks',
      'prompt_builder.dev.subagents',
      'prompt_builder.test.verification',
      'prompt_builder.test.may_write_tests',
      'prompt_builder.test.focus',
      'require_test_verification',
      'merge.pre_gate.shared_paths',
      'merge.pre_gate.max_packages',
      'merge.pre_gate.max_tasks',
      'merge.pre_gate.commands',
    ]) {
      expect(isVerificationKey(k), k).toBe(true);
    }
    expect(VERIFICATION_DETAIL_KEYS).toContain('merge.pre_gate.commands');
  });

  it('a level sets every preset key no layer sets; the source stays the default', () => {
    const { config, explain } = resolveConfig({ global: layer({ verification: { level: 'quick' } }) });
    expect(verificationValues(config)).toEqual(VERIFICATION_PRESETS.quick);
    expect(explain.find((e) => e.path === 'prompt_builder.dev.verification')).toMatchObject({
      value: 'minimal',
      source: 'default',
    });
    expect(verificationValues(resolve({ verification: { level: 'thorough' } }))).toEqual(VERIFICATION_PRESETS.thorough);
  });

  it('a value a layer sets wins over the level, in any layer, and is an exception', () => {
    const c = resolve(
      { verification: { level: 'quick' }, prompt_builder: { dev: { ui_checks: 'changed_pages' } } },
      { require_test_verification: false },
    );
    expect(c.prompt_builder.dev.ui_checks).toBe('changed_pages');
    expect(c.require_test_verification).toBe(false);
    expect(c.prompt_builder.dev.verification).toBe('minimal');
    const v = verificationValues(c);
    expect(verificationExceptions('quick', (k) => v[k])).toEqual([
      'prompt_builder.dev.ui_checks',
      'require_test_verification',
    ]);
  });

  it('a project picks its own level over the global one', () => {
    const c = resolve({ verification: { level: 'thorough' } }, { verification: { level: 'quick' } });
    expect(c.verification.level).toBe('quick');
    expect(verificationValues(c)).toEqual(VERIFICATION_PRESETS.quick);
  });

  it('details are not set by any level', () => {
    const c = resolve({ verification: { level: 'thorough' } });
    expect(c.prompt_builder.dev.subagents).toBeNull();
    expect(c.prompt_builder.test.focus).toEqual([]);
    expect(c.merge.pre_gate.commands).toEqual([]);
  });
});

describe('foldVerificationLayer (VM-1756 migration)', () => {
  const effectiveGlobal = (doc: unknown): Config | null => {
    try {
      return resolveConfig({ global: doc as ConfigOverrides }).config;
    } catch {
      return null;
    }
  };

  it('leaves a layer without verification keys, with a level, or closest to its level as it is', () => {
    for (const doc of [
      {},
      { cycle: { max_hours: 2 } },
      { verification: { level: 'quick' }, prompt_builder: { dev: { verification: 'full' } } },
      { prompt_builder: { dev: { ui_checks: 'off' } } },
      { prompt_builder: { dev: { verification: 'targeted' } } },
    ]) {
      expect(foldVerificationLayer(doc, effectiveGlobal)).toEqual({ doc, changes: [] });
    }
  });

  it('maps a layer to the nearest level plus exceptions, keeping every effective value', () => {
    const doc = {
      cycle: { max_hours: 2 },
      prompt_builder: {
        dev: { verification: 'minimal', ui_checks: 'off', subagents: 2 },
        test: { verification: 'queue', may_write_tests: true },
      },
    };
    const before = verificationValues(effectiveGlobal(doc)!);
    const { doc: out, changes } = foldVerificationLayer(doc, effectiveGlobal);
    expect(out).toEqual({
      cycle: { max_hours: 2 },
      verification: { level: 'quick' },
      prompt_builder: { dev: { subagents: 2 }, test: { may_write_tests: true } },
    });
    expect(verificationValues(effectiveGlobal(out)!)).toEqual(before);
    expect(changes.map((c) => c.key)).toEqual([
      'verification.level',
      'prompt_builder.dev.verification',
      'prompt_builder.dev.ui_checks',
      'prompt_builder.test.verification',
      'prompt_builder.test.may_write_tests',
    ]);
    expect(changes[0]!.note).toContain('closest to the level Quick');
    expect(changes[1]!.note).toBe('`prompt_builder.dev.verification` minimal dropped: the level Quick sets it');
    expect(changes[4]!.note).toBe('`prompt_builder.test.may_write_tests` true kept as an exception of the level Quick');
  });

  it('writes the keys the new level would change as exceptions', () => {
    // dev full + both gate thresholds = thorough; test verification queue stays an exception.
    const doc = {
      prompt_builder: { dev: { verification: 'full' }, test: { verification: 'queue' } },
      merge: { pre_gate: { max_packages: 3, max_tasks: 5, commands: ['pnpm test'] } },
    };
    const { doc: out, changes } = foldVerificationLayer(doc, effectiveGlobal);
    expect(out).toEqual({
      verification: { level: 'thorough' },
      prompt_builder: { test: { verification: 'queue' } },
      merge: { pre_gate: { commands: ['pnpm test'] } },
    });
    expect(verificationValues(effectiveGlobal(out)!)).toEqual(verificationValues(effectiveGlobal(doc)!));
    expect(changes).toHaveLength(5);
  });

  it('a project layer is folded against the global layer below it', () => {
    const global = { verification: { level: 'quick' } };
    const effectiveProject = (doc: unknown) => {
      try {
        return resolveConfig({ global: layer(global), project: doc as ConfigOverrides }).config;
      } catch {
        return null;
      }
    };
    // Close to quick (the inherited level): nothing to do.
    const near = { prompt_builder: { dev: { ui_checks: 'changed_pages' } } };
    expect(foldVerificationLayer(near, effectiveProject).changes).toEqual([]);
    // Standard values set explicitly: the project gets standard.
    const std = {
      prompt_builder: {
        dev: { verification: 'targeted', ui_checks: 'changed_pages' },
        test: { verification: 'full', may_write_tests: true },
      },
    };
    const { doc: out } = foldVerificationLayer(std, effectiveProject);
    expect(out).toEqual({ verification: { level: 'standard' } });
    expect(verificationValues(effectiveProject(out)!)).toEqual(verificationValues(effectiveProject(std)!));
  });
});
