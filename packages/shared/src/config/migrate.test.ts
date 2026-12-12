// Retired settings of workflow v2 (VM-1601): every layer reads them as their mapping and names each change.
import { describe, expect, it } from 'vitest';
import { runTimings } from '../constants.js';
import { migrateConfigLayer, normalizeConfigLayer, resolveConfig, validateConfigOverrides } from './merge.js';

describe('runTimings (VM-1601)', () => {
  it('derives min(30, ⌊limit/4⌋) and min(15, ⌊limit/4⌋)', () => {
    expect(runTimings(120)).toEqual({ min_minutes_for_new_task: 30, warn_before_minutes: 15 });
    expect(runTimings(60)).toEqual({ min_minutes_for_new_task: 15, warn_before_minutes: 15 });
    expect(runTimings(180)).toEqual({ min_minutes_for_new_task: 30, warn_before_minutes: 15 });
    expect(runTimings(30)).toEqual({ min_minutes_for_new_task: 7, warn_before_minutes: 7 });
    expect(runTimings(90)).toEqual({ min_minutes_for_new_task: 22, warn_before_minutes: 15 });
    expect(runTimings(3)).toEqual({ min_minutes_for_new_task: 0, warn_before_minutes: 0 });
  });
});

describe('migrateConfigLayer (VM-1601)', () => {
  it('drops every retired key with a note naming its value and why', () => {
    const layer = {
      alternation: { test_every_runs: 3, review_gate: false, test_review_threshold: 20 },
      schedule: { mode_windows: { test: ['22:00-06:00'], dev: [] }, work_windows: ['08:00-23:00'] },
      modes: {
        dev: { min_minutes_for_new_task: 40, warn_before_minutes: 10, effort: 'high' },
        test: { max_run_minutes: 180, min_minutes_for_new_task: 15 },
        merge: { warn_before_minutes: 15 },
      },
      duplicates: { window_minutes: 20 },
      runs: { background_hold_minutes: 20, leftover_grace_minutes: 3 },
      failures: { diagnoses_per_hour: 2, auto_diagnose: 'notify' },
    };
    const { doc, changes } = migrateConfigLayer(layer);
    expect(doc).toEqual({
      alternation: { test_review_threshold: 20 },
      schedule: { work_windows: ['08:00-23:00'] },
      modes: { dev: { effort: 'high' }, test: { max_run_minutes: 180 } },
      failures: { auto_diagnose: 'notify' },
    });
    expect(changes.map((c) => c.note)).toEqual([
      '`alternation.test_every_runs` 3 dropped: the count trigger is gone; test runs follow the review queue and `alternation.test_max_hours`',
      '`alternation.review_gate` false dropped: dev runs always stop at a full review queue',
      '`schedule.mode_windows.dev` [] dropped: mode windows are gone; `schedule.work_windows` still applies',
      '`schedule.mode_windows.test` [22:00-06:00] dropped: mode windows are gone; `schedule.work_windows` still applies',
      '`modes.dev.min_minutes_for_new_task` 40 dropped: derived from the run length (now 30)',
      '`modes.dev.warn_before_minutes` 10 dropped: derived from the run length (now 15)',
      // The layer's own run length counts: test 180 → 30.
      '`modes.test.min_minutes_for_new_task` 15 dropped: derived from the run length (now 30)',
      '`modes.merge.warn_before_minutes` 15 dropped: derived from the run length (now 7)',
      '`duplicates.window_minutes` 20 dropped: now fixed at 10',
      '`runs.background_hold_minutes` 20 dropped: now fixed at 10',
      '`runs.leftover_grace_minutes` 3 dropped: now fixed at 5',
      '`failures.diagnoses_per_hour` 2 dropped: now fixed at 6',
    ]);
    expect(changes.find((c) => c.key === 'schedule.mode_windows.test')).toMatchObject({
      value: ['22:00-06:00'],
      use: 'schedule.work_windows',
    });
    expect(changes.find((c) => c.key === 'alternation.review_gate')?.use).toBeNull();
    expect(changes.find((c) => c.key === 'modes.dev.warn_before_minutes')?.use).toBe('modes.dev.max_run_minutes');
    // The input is not modified; a second pass changes nothing.
    expect(layer.alternation.review_gate).toBe(false);
    expect(migrateConfigLayer(doc)).toEqual({ doc, changes: [] });
  });

  it('keeps a layer without retired keys as it is (same object), objects stored empty included', () => {
    const layer = { alternation: {}, modes: { dev: { effort: 'low' } } };
    const r = migrateConfigLayer(layer);
    expect(r.doc).toBe(layer);
    expect(r.changes).toEqual([]);
    expect(migrateConfigLayer(null)).toEqual({ doc: null, changes: [] });
  });

  it('names the older mappings too: legacy resources, the main channel, retired registry/update keys', () => {
    const { doc, changes } = migrateConfigLayer({
      resources: { mem_limit_mb: 2048, cpus: 2, limits: { cpus: 4 } },
      updates: { channel: 'main', auto_apply: true },
      registry: { prebuild_node_images: false },
      schedule: { mode_windows: { $null: true } },
    });
    expect(doc).toEqual({ resources: { limits: { cpus: 4, memory_mb: 2048 } }, updates: { channel: 'prerelease' } });
    expect(changes.map((c) => c.note)).toEqual([
      '`registry.prebuild_node_images` false dropped: nodes no longer build images (VM-1581)',
      '`updates.auto_apply` true dropped: the self-update pipeline is gone (VM-1582)',
      '`schedule.mode_windows` null dropped: the setting is gone',
      '`updates.channel` main → prerelease (renamed, VM-1360)',
      '`resources.mem_limit_mb` 2048 → `resources.limits.memory_mb`',
      '`resources.cpus` 2 dropped: `resources.limits.cpus` is set in the same layer',
    ]);
  });

  it('every layer reads a stored layer with retired keys (global, project, mode, task)', () => {
    const old = { alternation: { review_gate: false }, schedule: { mode_windows: { dev: ['09:00-17:00'] } } };
    expect(validateConfigOverrides(old)).toEqual({ ok: true, value: {} });
    expect(normalizeConfigLayer(old)).toEqual({});
    const { config } = resolveConfig({
      global: old,
      project: { modes: { dev: { min_minutes_for_new_task: 5 } } },
      mode: { runs: { leftover_grace_minutes: 9 } },
      task: { duplicates: { window_minutes: 1 } },
    } as never);
    expect(config.alternation).toEqual({ test_max_hours: 4, test_review_threshold: 10 });
    expect(config.modes.dev).not.toHaveProperty('min_minutes_for_new_task');
    expect(config).not.toHaveProperty('runs');
  });
});
