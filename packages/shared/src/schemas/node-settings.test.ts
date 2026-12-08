import { describe, expect, it } from 'vitest';
import {
  effectiveNodeSettings,
  narrowNetwork,
  NODE_SETTING_GROUPS,
  NODE_SETTINGS,
  NodeSettings,
  nodeSetting,
  nodeSettingDefaultText,
  nodeSettingIssue,
  nodeSettingsProblems,
  parseNodeSettingText,
  formatNodeSetting,
  nodeSettingMeta,
  type NodeSettingKey,
} from './node-settings.js';
import { effectiveNodeResources, runPressureLimits } from './node.js';

describe('node settings catalog (task VM-134)', () => {
  it('lists every knob the owner asked for, each with a group, description and default', () => {
    const keys = NODE_SETTINGS.map((s) => s.key);
    for (const k of [
      'reserve.cpus',
      'allocatable.pids',
      'per_run_max.disk_gb',
      'per_run_default.memory_mb',
      'runs.swap_mb',
      'max_runs',
      'max_runs_per_mode.terminal',
      'min_free_ram_mb',
      'max_temp_c',
      'thermal_policy',
      'runs.cpu_shares',
      'runs.memory_high_pct',
      'runs.oom_score_adj',
      'disk.gc_threshold_pct',
      'disk.images_budget_gb',
      'runtime.allowed_runtimes',
      'runtime.allowed_modes',
      'runtime.run_image',
      'runtime.docker_in_run',
      'runtime.docker_in_run_max_mb',
      'runtime.run_image_ttl_hours',
      'runtime.network_ceiling',
      'runtime.dns',
      'runtime.extra_hosts',
      'runtime.devices',
      'runtime.gpus',
      'runtime.allow_full_access',
      'labels',
      'taints',
      'work_windows',
      'status',
      'preferred_projects',
      'maintenance.auto_update',
      'maintenance.prune_window',
    ]) {
      expect(keys, k).toContain(k);
    }
    expect(new Set(keys).size).toBe(keys.length);
    for (const s of NODE_SETTINGS) {
      expect(NODE_SETTING_GROUPS).toContain(s.group);
      expect(s.description.length, s.key).toBeGreaterThan(10);
      expect(nodeSettingDefaultText(s), s.key).not.toBe('');
      // A default is itself a valid value.
      if (s.type !== 'status') expect(nodeSettingIssue(s.key, s.default), s.key).toBeNull();
    }
  });

  it('parses CLI text per type and resets with "default"', () => {
    expect(parseNodeSettingText('runs.swap_mb', '512')).toBe(512);
    expect(parseNodeSettingText('runs.swap_mb', 'default')).toBeNull();
    expect(parseNodeSettingText('runtime.docker_in_run', 'off')).toBe(false);
    expect(parseNodeSettingText('runtime.allowed_modes', 'dev, test')).toEqual(['dev', 'test']);
    expect(parseNodeSettingText('runtime.dns', 'none')).toEqual([]);
    expect(parseNodeSettingText('labels', 'gpu=yes,zone=a')).toEqual({ gpu: 'yes', zone: 'a' });
    expect(parseNodeSettingText('max_runs_per_mode.dev', 'none')).toBeNull();
    expect(() => parseNodeSettingText('runs.swap_mb', 'lots')).toThrow('needs a number');
    expect(() => parseNodeSettingText('nope', '1')).toThrow('unknown node setting nope');
    expect(() => parseNodeSettingText('status', 'cordoned')).toThrow('vibem node cordon');
  });

  it('checks values against bounds, options, patterns and window syntax', () => {
    expect(nodeSettingIssue('runs.oom_score_adj', 1001)).toBe('runs.oom_score_adj must be at most 1000');
    expect(nodeSettingIssue('runs.swap_mb', 1.5)).toBe('runs.swap_mb must be a whole number');
    expect(nodeSettingIssue('thermal_policy', 'melt')).toBe('thermal_policy must be one of throttle, refuse, off');
    expect(nodeSettingIssue('runtime.allowed_runtimes', ['docker', 'vm'])).toContain('vm is not one of docker, host');
    expect(nodeSettingIssue('runtime.extra_hosts', ['nocolon'])).toContain('expected host:ip');
    expect(nodeSettingIssue('runtime.dns', ['10.0.1.53'])).toBeNull();
    expect(nodeSettingIssue('maintenance.prune_window', 'Sun 03:00-04:00')).toBeNull();
    expect(nodeSettingIssue('maintenance.prune_window', 'sometime')).toContain('expected [days ]HH:MM-HH:MM');
    expect(nodeSettingIssue('runtime.docker_in_run', null)).toBeNull();
    expect(nodeSettingIssue('status', 'ready')).toContain('cordon');
  });

  it('stored settings take only settings-stored keys; cross-key problems are reported', () => {
    expect(NodeSettings.safeParse({ 'runs.swap_mb': 256 }).success).toBe(true);
    const bad = NodeSettings.safeParse({ 'reserve.cpus': 1, 'runs.swap_mb': -1 });
    expect(bad.success).toBe(false);
    expect(bad.error!.issues.map((i) => i.message)).toEqual([
      'reserve.cpus is not a stored node setting',
      'runs.swap_mb must be at least 0',
    ]);
    expect(nodeSettingsProblems({ 'disk.gc_target_pct': 90 })).toEqual([
      'disk.gc_target_pct (90) must be below disk.gc_threshold_pct (90)',
    ]);
  });

  it('effective values join stored settings, resources, capacity and node fields', () => {
    const settings = { 'runs.swap_mb': 256, 'per_run_default.cpus': 2 };
    const effective_resources = effectiveNodeResources({}, { cpus: 4, ram: { total_mb: 8000 } }, settings);
    const eff = effectiveNodeSettings({
      status: 'ready',
      labels: { gpu: 'yes' },
      taints: [],
      work_windows: ['Mon-Fri 09:00-18:00'],
      capacity: { max_runs: 2, min_free_ram_mb: 1024, max_temp_c: 80 },
      settings,
      effective_resources,
    });
    expect(eff).toMatchObject({
      'runs.swap_mb': 256,
      'runs.cpu_shares': 256,
      'per_run_default.cpus': 2,
      // An automatic per-run default is the per-run max.
      'per_run_default.memory_mb': effective_resources.limits_per_run_max.memory_mb,
      'reserve.memory_mb': 800,
      'allocatable.cpus': 4,
      max_runs: 2,
      labels: { gpu: 'yes' },
      work_windows: ['Mon-Fri 09:00-18:00'],
      'runtime.allowed_modes': ['dev', 'test', 'merge', 'controller', 'chat', 'terminal', 'research', 'design'],
      'maintenance.prune_window': null,
    });
    expect(Object.keys(eff).sort()).toEqual(NODE_SETTINGS.map((s) => s.key).sort());
    // Defaults are copies: changing one never changes the catalog.
    nodeSetting({}, 'runtime.dns').push('1.1.1.1');
    expect(nodeSetting({}, 'runtime.dns')).toEqual([]);
  });

  it('formats values with units', () => {
    expect(formatNodeSetting(nodeSettingMeta('runs.swap_mb')!, 512)).toBe('512 MB');
    expect(formatNodeSetting(nodeSettingMeta('runs.memory_high_pct')!, 95)).toBe('95%');
    expect(formatNodeSetting(nodeSettingMeta('runtime.gpus')!, false)).toBe('no');
    expect(formatNodeSetting(nodeSettingMeta('runtime.dns')!, [])).toBe('none');
    // A named default reads as itself, not '—' (VM-706).
    expect(formatNodeSetting(nodeSettingMeta('max_runs_per_mode.dev')!, null)).toBe('no limit');
    expect(nodeSettingMeta('max_runs_per_mode.terminal')!.label).toBe('Max terminals');
    expect(nodeSettingDefaultText(nodeSettingMeta('reserve.memory_mb')!)).toContain('10% of RAM');
  });

  it('disk thresholds and image/cache budgets shape disk pressure', () => {
    const hb = {
      disk: { total_mb: 100 * 1024, free_mb: 30 * 1024 },
      disk_usage: { total_mb: 10 * 1024, images_mb: 6 * 1024, caches_mb: 1024 },
    };
    const base = effectiveNodeResources({ allocatable: { disk_gb: 40 } }, hb);
    expect(base.disk.pressure).toBe(false);
    const images = effectiveNodeResources({ allocatable: { disk_gb: 40 } }, hb, { 'disk.images_budget_gb': 5 });
    expect(images.disk).toMatchObject({ pressure: true, accepting_runs: false });
    expect(images.disk.pressure_reasons).toEqual(['images 6144 MB above their 5 GB budget']);
    const threshold = effectiveNodeResources({ allocatable: { disk_gb: 40 } }, hb, { 'disk.gc_threshold_pct': 20 });
    expect(threshold.disk.pressure_reasons![0]).toContain('above 20% of the 40960 MB budget');
    const floor = effectiveNodeResources({ allocatable: { disk_gb: 40 } }, hb, { 'disk.host_floor_pct': 40 });
    expect(floor.disk).toMatchObject({ below_floor: true, accepting_runs: false });
  });

  it('run pressure limits follow the node settings', () => {
    expect(runPressureLimits(2000)).toEqual({ memoryHighMb: 1900, oomScoreAdj: 800, cpuShares: 256 });
    expect(runPressureLimits(2000, { memory_high_pct: 100, oom_score_adj: 300, cpu_shares: 64 })).toEqual({
      oomScoreAdj: 300,
      cpuShares: 64,
    });
    expect(runPressureLimits(2000, { memory_high_pct: 80 }).memoryHighMb).toBe(1600);
  });

  it('a network ceiling only narrows', () => {
    expect(narrowNetwork('full', 'allowlist')).toBe('allowlist');
    expect(narrowNetwork('none', 'full')).toBe('none');
    expect(narrowNetwork('allowlist', 'none')).toBe('none');
  });

  it('typed keys cover every settings-stored catalog key', () => {
    const typed: Record<NodeSettingKey, true> = {
      'per_run_default.cpus': true,
      'per_run_default.memory_mb': true,
      'runs.swap_mb': true,
      'runs.cpu_shares': true,
      'runs.memory_high_pct': true,
      'runs.oom_score_adj': true,
      'max_runs_per_mode.dev': true,
      'max_runs_per_mode.test': true,
      'max_runs_per_mode.merge': true,
      'max_runs_per_mode.controller': true,
      'max_runs_per_mode.chat': true,
      'max_runs_per_mode.terminal': true,
      'max_runs_per_mode.research': true,
      'max_runs_per_mode.design': true,
      'placement.memory_mode': true,
      max_load_per_core: true,
      thermal_policy: true,
      'disk.gc_threshold_pct': true,
      'disk.gc_target_pct': true,
      'disk.host_floor_pct': true,
      'disk.images_budget_gb': true,
      'disk.caches_budget_gb': true,
      'runtime.allowed_runtimes': true,
      'runtime.allowed_modes': true,
      'runtime.run_image': true,
      'runtime.docker_in_run': true,
      'runtime.docker_in_run_max_mb': true,
      'runtime.run_image_ttl_hours': true,
      'runtime.network_ceiling': true,
      'runtime.dns': true,
      'runtime.extra_hosts': true,
      'runtime.devices': true,
      'runtime.gpus': true,
      'runtime.allow_full_access': true,
      'runtime.allow_host_exec': true,
      'runtime.allow_test_machines': true,
      preferred_projects: true,
      'maintenance.auto_update': true,
      'maintenance.prune_window': true,
      'maintenance.update_check': true,
    };
    expect(Object.keys(typed).sort()).toEqual(
      NODE_SETTINGS.filter((s) => s.storage === 'settings')
        .map((s) => s.key)
        .sort(),
    );
  });
});
