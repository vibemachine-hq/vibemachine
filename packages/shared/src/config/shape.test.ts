// The zod-free config key tree (VM-1464) must match the schema; `VIBEM_UPDATE_CONFIG_SHAPE=1` rewrites it.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { configShape, settingSchema } from './controls.js';
import { CONFIG_SHAPE, configKeysAt, configShapeAt } from './shape.js';

const MARK = '// prettier-ignore\nexport const CONFIG_SHAPE: ConfigShape = ';

describe('CONFIG_SHAPE (VM-1464)', () => {
  it('is the key tree of ConfigSchema', () => {
    const shape = configShape();
    if (process.env.VIBEM_UPDATE_CONFIG_SHAPE === '1') {
      const file = fileURLToPath(new URL('./shape.ts', import.meta.url));
      const src = readFileSync(file, 'utf8');
      const at = src.indexOf(MARK);
      expect(at).toBeGreaterThan(0);
      writeFileSync(file, `${src.slice(0, at)}${MARK}${JSON.stringify(shape, null, 2)};\n`);
      return;
    }
    expect(CONFIG_SHAPE, 'ConfigSchema changed: rerun with VIBEM_UPDATE_CONFIG_SHAPE=1').toEqual(shape);
  });

  it('resolves the same paths as settingSchema', () => {
    for (const path of [
      'schedule.quiet_hours',
      'schedule',
      'modes.dev.effort',
      'modes.anything.effort',
      'model_policy.providers.claude.model',
      'model_policy.providers.x.nope',
      'registry.url',
      'budget.per_run_usd',
      'schedule.quiet_hour',
      'budgett',
      'modes.dev.efort',
      'schedule.quiet_hours.deeper',
      'inbox.auto_resolve_minutes.default.urgent',
      'network.default.policy',
      'run_as.default',
      'network.default.nope',
      'schedule.default',
    ]) {
      expect(configShapeAt(path) !== undefined, path).toBe(settingSchema(path) !== undefined);
    }
  });

  it('lists named keys for hints, none for records', () => {
    expect(configKeysAt('schedule')).toContain('quiet_hours');
    expect(configKeysAt('')).toContain('budget');
    expect(configKeysAt('model_policy.providers')).toEqual([]);
    expect(configKeysAt('nope')).toEqual([]);
  });
});
