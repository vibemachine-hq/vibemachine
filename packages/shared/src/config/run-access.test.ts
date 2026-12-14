// Run access ladder (VM-1755): the steps map exactly to today's keys, and a layer's step is read back from them.
import { describe, expect, it } from 'vitest';
import { resolveConfig } from './merge.js';
import {
  isRunAccessKey,
  RUN_ACCESS,
  RUN_ACCESS_KEYS,
  RUN_ACCESS_STEPS,
  runAccessOf,
  runAccessValues,
  runAccessValuesFrom,
  type RunAccessValues,
} from './run-access.js';
import { settingMeta } from './meta.js';

const v = (over: Partial<RunAccessValues> = {}): RunAccessValues => ({
  docker_in_run: false,
  test_machines: false,
  runtime: { dev: 'docker', test: 'docker', merge: 'docker' },
  full_access: false,
  ...over,
});
const lookup = (o: Record<string, unknown>) => (p: string) => o[p];

describe('run access ladder (VM-1755)', () => {
  it('every step maps exactly to today’s keys and reads back as itself without exceptions', () => {
    for (const step of RUN_ACCESS_STEPS) {
      expect(runAccessOf(runAccessValuesFrom(lookup(runAccessValues(step))))).toEqual({ step, exceptions: [] });
    }
    expect(runAccessValues('test_machines')).toEqual({
      'docker_in_run.enabled': true,
      'test_machines.enabled': true,
      'runtime.dev': 'docker',
      'runtime.test': 'docker',
      'runtime.merge': 'docker',
      full_access: false,
    });
    expect(runAccessValues('full')).toMatchObject({ 'runtime.dev': 'host', full_access: true });
  });

  it('the shipped defaults are the container step', () => {
    const c = resolveConfig({ global: {} }).config;
    const values = runAccessValuesFrom((p) => {
      let cur: unknown = c;
      for (const seg of p.split('.')) cur = (cur as Record<string, unknown>)[seg];
      return cur;
    });
    expect(runAccessOf(values)).toEqual({ step: 'container', exceptions: [] });
  });

  it('values off the ladder are exceptions of the highest step reached', () => {
    expect(runAccessOf(v({ test_machines: true }))).toEqual({
      step: 'test_machines',
      exceptions: ['Docker in runs off'],
    });
    expect(runAccessOf(v({ runtime: { dev: 'host', test: 'docker', merge: 'docker' } }))).toEqual({
      step: 'host',
      exceptions: ['Docker in runs off', 'test machines off', 'test and merge runs in containers'],
    });
    // Full access on containers (a legal setup: container root) is the full step with the runtime as exception.
    expect(runAccessOf(v({ full_access: true, docker_in_run: true, test_machines: true }))).toEqual({
      step: 'full',
      exceptions: ['dev, test and merge runs in containers'],
    });
  });

  it('covers only safety keys; owner-only steps name their node switch', () => {
    for (const key of RUN_ACCESS_KEYS) expect(settingMeta(key)?.group, key).toBe('safety');
    expect(isRunAccessKey('runtime.default')).toBe(true);
    expect(isRunAccessKey('run_as.merge')).toBe(true);
    expect(isRunAccessKey('network.dev.policy')).toBe(false);
    expect(isRunAccessKey('runtime')).toBe(false);
    const owner = RUN_ACCESS_STEPS.filter((s) => RUN_ACCESS[s].ownerOnly);
    expect(owner).toEqual(['test_machines', 'full']);
    for (const s of owner) expect(RUN_ACCESS[s].nodeSetting?.key).toMatch(/^runtime\.allow_/);
  });
});
