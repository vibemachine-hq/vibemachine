// Guard levels (VM-1684, Settings v2): `strict` lowers every run guard no layer sets; a value a layer sets wins.
import { describe, expect, it } from 'vitest';
import { resolveConfig } from './merge.js';
import { DEFAULT_CONFIG, STRICT_RUN_GUARDS, type ConfigOverrides } from './schema.js';

const layer = (doc: object) => doc as unknown as ConfigOverrides;

describe('guards.level (VM-1684)', () => {
  it('normal (the default) is the built-in table', () => {
    expect(DEFAULT_CONFIG.guards.level).toBe('normal');
    expect(resolveConfig({}).config.guards.run).toEqual(DEFAULT_CONFIG.guards.run);
  });

  it('strict halves every run guard of every mode and turns the own raise off', () => {
    expect(STRICT_RUN_GUARDS.dev).toEqual({
      api_calls: 1500,
      tasks_created: 25,
      inbox_items: 5,
      prompt_edits: 5,
      memory_entries: 50,
      self_raise_max: null,
    });
    expect(STRICT_RUN_GUARDS.research.prompt_edits).toBe(1);
    const { config, explain } = resolveConfig({ global: layer({ guards: { level: 'strict' } }) });
    expect(config.guards.run).toEqual(STRICT_RUN_GUARDS);
    expect(explain.find((e) => e.path === 'guards.run.dev.api_calls')).toMatchObject({
      value: 1500,
      source: 'default',
    });
  });

  it('a value a layer sets wins over the level, in any layer; the default + exceptions form too', () => {
    const { config } = resolveConfig({
      global: layer({ guards: { level: 'strict', run: { dev: { api_calls: 4000 } } } }),
      project: layer({ guards: { run: { default: { tasks_created: 7 } } } }),
    });
    expect(config.guards.run.dev.api_calls).toBe(4000);
    expect(config.guards.run.test.api_calls).toBe(1500);
    expect(config.guards.run.merge.tasks_created).toBe(7);
    expect(config.guards.run.research.self_raise_max).toBeNull();
    // A project may relax the level again.
    expect(
      resolveConfig({ global: layer({ guards: { level: 'strict' } }), project: layer({ guards: { level: 'normal' } }) })
        .config.guards.run,
    ).toEqual(DEFAULT_CONFIG.guards.run);
  });
});
