// Node settings card (task VM-134): every catalog knob per group with effective value, default and "set".
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  effectiveNodeResources,
  effectiveNodeSettings,
  NODE_SETTINGS,
  nodeSettingMeta,
  type Node,
} from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { isSettingSet, NodeSettingsCard, parseSettingInput, settingText } from './NodeSettingsCard.js';

function node(settings: Record<string, unknown> = {}): Node {
  const base = {
    id: '01N1',
    version: 3,
    name: 'pi',
    status: 'ready',
    labels: { gpu: 'none' },
    taints: [],
    work_windows: ['Mon-Fri 09:00-18:00'],
    capacity: { max_runs: 2, min_free_ram_mb: 1024, max_temp_c: 80, cpu_limit: 2, mem_limit_mb: 3072 },
    resources: { reserve: { memory_mb: 1024 } },
    settings,
    last_heartbeat: { cpus: 4, ram: { total_mb: 8000, free_mb: 4000 }, disk: { total_mb: 100_000, free_mb: 50_000 } },
  };
  const effective_resources = effectiveNodeResources(base.resources, base.last_heartbeat, settings);
  return {
    ...base,
    effective_resources,
    effective_settings: effectiveNodeSettings({ ...base, effective_resources }),
  } as unknown as Node;
}
const render = (n: Node, group: 'resources' | 'runtime' | 'scheduling' | 'maintenance') =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <NodeSettingsCard node={n} initialGroup={group} />
    </QueryClientProvider>,
  );

describe('NodeSettingsCard (task VM-134)', () => {
  it('each group lists all its knobs with description, effective value and default', () => {
    const n = node({ 'runs.swap_mb': 512, 'runtime.network_ceiling': 'allowlist' });
    for (const group of ['resources', 'runtime', 'scheduling', 'maintenance'] as const) {
      const html = render(n, group);
      for (const m of NODE_SETTINGS.filter((s) => s.group === group)) expect(html, m.key).toContain(m.key);
      expect(html).not.toContain('undefined');
    }
    const resources = render(n, 'resources');
    expect(resources).toContain('512 MB');
    expect(resources).toContain('max(768 MB, 10 % of RAM), at most 4 GB');
    expect(render(n, 'runtime')).toContain('allowlist');
    const scheduling = render(n, 'scheduling');
    expect(scheduling).toContain('gpu=none');
    expect(scheduling).toContain('Mon-Fri 09:00-18:00');
    expect(scheduling).toContain('Cordon / Drain above');
    expect(render(n, 'maintenance')).toContain('Not applied yet (VM-199)');
  });

  it('marks what the owner set', () => {
    const n = node({ 'runs.swap_mb': 512 });
    expect(isSettingSet(n, nodeSettingMeta('runs.swap_mb')!)).toBe(true);
    expect(isSettingSet(n, nodeSettingMeta('runs.cpu_shares')!)).toBe(false);
    expect(isSettingSet(n, nodeSettingMeta('reserve.memory_mb')!)).toBe(true);
    expect(isSettingSet(n, nodeSettingMeta('reserve.cpus')!)).toBe(false);
    expect(isSettingSet(n, nodeSettingMeta('max_runs')!)).toBe(true);
    expect(isSettingSet(n, nodeSettingMeta('labels')!)).toBe(true);
    expect(isSettingSet(n, nodeSettingMeta('taints')!)).toBe(false);
  });

  it('parses dialog input per type', () => {
    const meta = (k: string) => nodeSettingMeta(k)!;
    expect(parseSettingInput(meta('runs.swap_mb'), '256')).toEqual({ value: 256 });
    expect(parseSettingInput(meta('runs.swap_mb'), '')).toEqual({
      error: 'Enter a number, or reset to the default.',
    });
    expect(parseSettingInput(meta('per_run_default.memory_mb'), '')).toEqual({ value: null });
    expect(parseSettingInput(meta('runs.oom_score_adj'), '5000')).toEqual({
      error: 'runs.oom_score_adj must be at most 1000',
    });
    expect(parseSettingInput(meta('runtime.dns'), '10.0.1.53\n10.0.1.54')).toEqual({
      value: ['10.0.1.53', '10.0.1.54'],
    });
    expect(parseSettingInput(meta('runtime.docker_in_run'), 'false')).toEqual({ value: false });
    expect(parseSettingInput(meta('runtime.run_image'), '')).toEqual({ value: null });
    expect(settingText(meta('runtime.dns'), ['a', 'b'])).toBe('a\nb');
  });
});
