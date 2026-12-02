// Platform settings by intent (task 548): Basic vs Advanced rows per group, dedicated keys left out, presets valid.
import { DEFAULT_CONFIG, settingsIndex, validateSetting, valueAtPath } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import type { ConfigRow } from '../../ui/config.js';
import { activePreset, CADENCE_PRESETS, groupRows } from './SettingsGroups.js';

const rows: ConfigRow[] = settingsIndex().map((e) => ({
  path: e.path,
  value: e.default,
  source: 'default',
  overridden: [],
}));

describe('groupRows', () => {
  it('Basic shows the few basic keys, Advanced every key; dedicated sections are left out', () => {
    const basic = groupRows(rows, false);
    const adv = groupRows(rows, true);
    const count = (g: typeof basic) => g.reduce((n, x) => n + x.shown.length, 0);
    expect(count(basic)).toBeGreaterThan(5);
    expect(count(basic)).toBeLessThanOrEqual(30);
    expect(count(adv)).toBe(count(basic) + basic.reduce((n, x) => n + x.hidden, 0));
    const all = adv.flatMap((g) => g.shown.map((r) => r.path));
    expect(all).toContain('stall.cooldown_minutes');
    expect(all.some((p) => /^(mcp|skills|prompt_builder|vibem_mcp)\./.test(p))).toBe(false);
    expect(basic.find((g) => g.group === 'cadence')!.shown.map((r) => r.path)).toEqual([
      'alternation.test_review_threshold',
      'alternation.review_gate',
    ]);
  });
});

describe('cadence presets', () => {
  it('every preset value passes the schema; Balanced is the defaults', () => {
    for (const p of CADENCE_PRESETS) {
      for (const [k, v] of Object.entries(p.values)) expect(validateSetting(k, v), `${p.id} ${k}`).toBeNull();
    }
    const dflt = (path: string) => valueAtPath(DEFAULT_CONFIG, path);
    expect(activePreset(CADENCE_PRESETS, dflt)?.id).toBe('balanced');
    expect(activePreset(CADENCE_PRESETS, (p) => (p === 'alternation.test_review_threshold' ? 3 : dflt(p)))).toBeNull();
  });
});
