// Guard levels (VM-1684, Settings v2): `strict` lowers every run guard no layer sets; a value a layer sets wins.
import { describe, expect, it } from 'vitest';
import { resolveConfig } from './merge.js';
import { DEFAULT_CONFIG, LOOSE_RUN_GUARDS, STRICT_RUN_GUARDS, type ConfigOverrides } from './schema.js';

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
    const { config, explain } = resolveConfig({ global: layer({ guards: { level: 'strict' } }) });
    expect(config.guards.run).toEqual(STRICT_RUN_GUARDS);
    // The task types' guards follow the level (VM-1840).
    expect(config.task_types.research.guards).toEqual({
      api_calls: 1000,
      tasks_created: 5,
      inbox_items: 2,
      prompt_edits: 1,
      memory_entries: 25,
      self_raise_max: null,
    });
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
    expect(config.task_types.research.guards.self_raise_max).toBeNull();
    // A project may relax the level again.
    expect(
      resolveConfig({ global: layer({ guards: { level: 'strict' } }), project: layer({ guards: { level: 'normal' } }) })
        .config.guards.run,
    ).toEqual(DEFAULT_CONFIG.guards.run);
  });

  it('loose doubles every run guard of every mode; the own raise is kept (VM-1729)', () => {
    expect(LOOSE_RUN_GUARDS.dev).toEqual({
      api_calls: 6000,
      tasks_created: 100,
      inbox_items: 20,
      prompt_edits: 20,
      memory_entries: 200,
      self_raise_max: null,
    });
    const { config } = resolveConfig({
      global: layer({ guards: { level: 'loose' } }),
      project: layer({
        guards: { run: { dev: { api_calls: 2500 } } },
        task_types: { research: { guards: { api_calls: 900 } } },
      }),
    });
    expect(config.task_types.research.guards).toMatchObject({ api_calls: 900, tasks_created: 20, self_raise_max: 50 });
    expect(config.task_types.design.guards.self_raise_max).toBeNull();
    expect(config.guards.run.dev.api_calls).toBe(2500);
    expect(config.guards.run.test.api_calls).toBe(6000);
    expect(config.guards.run.merge.inbox_items).toBe(DEFAULT_CONFIG.guards.run.merge.inbox_items * 2);
    // The controller guards are not part of the level.
    expect(config.guards.controller).toEqual(DEFAULT_CONFIG.guards.controller);
  });
});
