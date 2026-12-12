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
import {
  cordonHint,
  editedListIssue,
  isSettingSet,
  NODE_SETTING_SECTIONS,
  nodeSettingSection,
  NodeSettingsCard,
  parseSettingInput,
  settingMatches,
  settingSource,
  settingText,
  unknownOptions,
} from './NodeSettingsCard.js';

function node(settings: Record<string, unknown> = {}): Node {
  const base = {
    id: '01N1',
    version: 3,
    name: 'pi',
    status: 'ready',
    labels: { gpu: 'none' },
    taints: [],
    work_windows: ['Mon-Fri 09:00-18:00'],
    capacity: { max_runs: 2, min_free_ram_mb: 1024, max_temp_c: 80 },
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
const render = (n: Node, _section?: string, actions?: { cordon: boolean; drain: boolean }) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <NodeSettingsCard node={n} {...(actions ? { actions } : {})} />
    </QueryClientProvider>,
  );

describe('NodeSettingsCard (task VM-134)', () => {
  it('every section in order with all its knobs: description, effective value, default and source (VM-363)', () => {
    const n = node({ 'runs.swap_mb': 512, 'runtime.network_ceiling': 'allowlist' });
    const html = render(n);
    for (const m of NODE_SETTINGS) expect(html, m.key).toContain(`data-key="${m.key}"`);
    expect(html).not.toContain('undefined');
    const order = NODE_SETTING_SECTIONS.map((s) => html.indexOf(`id="node-settings-${s.key}"`));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain('aria-label="Settings sections"');
    expect(html).toContain('Find a setting');
    expect(html).toContain('512 MB');
    expect(html).toContain('max(768 MB, 10% of RAM), at most 4 GB');
    expect(html).toContain('allowlist');
    expect(html).toContain('gpu=none');
    expect(html).toContain('Mon-Fri 09:00-18:00');
    expect(html).toContain(
      'follow_master (default) = the master&#x27;s own build as soon as the node has no active runs',
    );
    // The sources: set here, measured, built in; "Reset section" only where something is set.
    expect(html).toContain('>node<');
    expect(html).toContain('>detected<');
    expect(html).toContain('>default<');
    expect(html.match(/Reset section/g)?.length).toBe(5); // capacity (reserve memory), per-run, concurrency, placement, health
    expect(html).not.toMatch(/VM-\d+/);
    expect(html).not.toMatch(/(Cordon|Drain)[^<]*above/);
  });

  it('maps every catalog key to a section and searches label, key and description', () => {
    const used = new Set(NODE_SETTINGS.map((m) => nodeSettingSection(m.key)));
    for (const s of NODE_SETTING_SECTIONS) if (s.key !== 'mounts') expect(used.has(s.key), s.key).toBe(true);
    expect(nodeSettingSection('reserve.memory_mb')).toBe('capacity');
    expect(nodeSettingSection('runs.swap_mb')).toBe('per_run');
    expect(nodeSettingSection('max_runs_per_mode.dev')).toBe('concurrency');
    expect(nodeSettingSection('status')).toBe('placement');
    expect(nodeSettingSection('runtime.dns')).toBe('runtime');
    expect(nodeSettingSection('maintenance.prune_window')).toBe('disk');
    expect(nodeSettingSection('thermal_policy')).toBe('health');
    expect(nodeSettingSection('maintenance.auto_update')).toBe('maintenance');
    const swap = nodeSettingMeta('runs.swap_mb')!;
    expect(settingMatches(swap, 'SWAP')).toBe(true);
    expect(settingMatches(swap, 'runs.swap')).toBe(true);
    expect(settingMatches(swap, 'oom-killed')).toBe(true);
    expect(settingMatches(swap, 'thermal')).toBe(false);
    expect(settingMatches(swap, '  ')).toBe(true);
    const n = node();
    expect(settingSource(n, nodeSettingMeta('reserve.memory_mb')!)).toBe('node');
    expect(settingSource(n, nodeSettingMeta('allocatable.memory_mb')!)).toBe('detected');
    expect(settingSource(n, nodeSettingMeta('runs.swap_mb')!)).toBe('default');
  });

  it('the Cordon / drain row points where the actions are, never to buttons that are missing (VM-350)', () => {
    expect(cordonHint({ cordon: false, drain: false })).toBe('Change it with vibem node cordon | drain | uncordon.');
    expect(cordonHint({ cordon: true, drain: false })).toBe('Cordon is in the header; drain with vibem node drain.');
    expect(cordonHint({ cordon: true, drain: true })).toBe('Cordon and Drain are in the header.');
    expect(render(node(), undefined, { cordon: true, drain: false })).toContain('Cordon is in the header');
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

  it('list editors judge only the items the owner added; stored values the page does not know pass (VM-342)', () => {
    const meta = (k: string) => nodeSettingMeta(k)!;
    const modes = meta('runtime.allowed_modes');
    const stored = ['dev', 'test', 'merge', 'chat', 'warp'];
    expect(unknownOptions(modes, stored)).toEqual(['warp']);
    expect(unknownOptions(modes, null)).toEqual([]);
    // Unticking dev/test keeps the unknown 'warp': no client error, the server decides.
    expect(editedListIssue(modes, ['merge', 'chat', 'warp'], stored)).toBeNull();
    // An unknown value the owner adds is still refused.
    expect(editedListIssue(modes, ['merge', 'bogus'], stored)).toContain('bogus is not one of');
    // string_list: an untouched item outside the page's pattern passes, a new bad one does not.
    const dns = meta('runtime.dns');
    expect(parseSettingInput(dns, 'dns.example\n10.0.1.53', ['dns.example'])).toEqual({
      value: ['dns.example', '10.0.1.53'],
    });
    expect(parseSettingInput(dns, 'dns.example\n10.0.1.53', [])).toHaveProperty('error');
    // The item count is checked when the list grows past the maximum.
    const max = dns.maxItems!;
    const many = Array.from({ length: max + 1 }, (_, i) => `10.0.1.${i + 1}`);
    expect(editedListIssue(dns, many, many.slice(0, max))).toContain(`at most ${max}`);
    expect(editedListIssue(dns, many.slice(1), many)).toBeNull();
  });

  it("Mounts & env (task VM-135): built-in mounts read-only, the owner's mounts and env with mode, scope, secret refs", () => {
    const n = {
      ...node(),
      mounts: [
        {
          id: 'm1',
          source: '/srv/models',
          target: '/data/models',
          mode: 'ro',
          scope: { modes: ['dev', 'test'] },
          required: true,
          description: 'shared model weights',
        },
        {
          id: 'm2',
          source: '/mnt/nas/out',
          target: '/mnt/out',
          mode: 'rw',
          scope: { projects: ['shop'] },
          required: false,
        },
      ],
      env: [
        { name: 'HF_HOME', value: '/data/models', scope: {} },
        { name: 'HF_TOKEN', secret: 'HUB_TOKEN', scope: { projects: ['shop'] } },
      ],
    } as Node;
    const html = render(n, 'mounts');
    expect(html).toContain('Mounts &amp; env');
    expect(html).toContain('/vibem/tools');
    expect(html).toContain('/vibem/cache');
    expect(html).toContain('built in');
    expect(html).toContain('/srv/models');
    expect(html).toContain('m1 · modes dev, test');
    expect(html).toContain('shared model weights');
    expect(html).toContain('m2 · projects shop · skipped when missing');
    // Presence as the node last reported it (VM-226): nothing while unknown.
    expect(html).not.toContain('>present<');
    expect(html).not.toContain('>missing<');
    const reported = render(
      {
        ...n,
        last_heartbeat: {
          ...n.last_heartbeat,
          mount_sources: [
            { source: '/srv/models', present: true, problem: null },
            { source: '/mnt/nas/out', present: false, problem: 'source /mnt/nas/out is missing on this node' },
          ],
        },
      } as Node,
      'mounts',
    );
    expect(reported).toContain('>present<');
    expect(reported).toContain('>missing<');
    expect(reported).toContain('title="source /mnt/nas/out is missing on this node"');
    expect(html).toContain('secret HUB_TOKEN');
    expect(html).toContain('Remove mount /mnt/out');
    expect(html).not.toContain('undefined');
    const empty = render(node(), 'mounts');
    expect(empty).toContain('No mounts of your own yet.');
    expect(empty).toContain('No env vars yet.');
  });
});
