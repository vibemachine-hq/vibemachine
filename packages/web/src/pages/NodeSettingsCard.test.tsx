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
import { StaticRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import {
  cordonHint,
  editedListIssue,
  isSettingSet,
  NODE_SETTING_SECTIONS,
  nodeSettingSection,
  NodeSettingsCard,
  parseSettingInput,
  refusedOnly,
  settingMatches,
  settingPlaceholder,
  settingSectionOf,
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
const render = (n: Node, section?: string, actions?: { cordon: boolean; drain: boolean }) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <StaticRouter location={`/nodes/01N1/settings${section ? `?section=${section}` : ''}`}>
        <NodeSettingsCard node={n} {...(actions ? { actions } : {})} />
      </StaticRouter>
    </QueryClientProvider>,
  );

describe('NodeSettingsCard (task VM-134)', () => {
  it('a dialog shows only the refusal of its own settings (VM-2607)', () => {
    const failed = { settings: { 'capacity.max_runs': 3 } };
    expect(refusedOnly(failed, ['capacity.max_runs'])).toBe(true);
    expect(refusedOnly(failed, ['images.keep'])).toBe(false);
    // A save of several staged rows is not one dialog's.
    expect(refusedOnly({ settings: { a: 1, b: 2 } }, ['a'])).toBe(false);
    expect(refusedOnly({ settings: { a: null, b: null } }, ['a', 'b', 'c'])).toBe(true);
    expect(refusedOnly({}, ['a'])).toBe(false);
    expect(refusedOnly(undefined, ['a'])).toBe(false);
  });

  it('shows the unsaved edits of this node again when its tab is opened (VM-2594)', () => {
    const kept: Record<string, string> = { 'vm-config-draft:node-settings:01N1': '{"reserve.memory_mb":"2000"}' };
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => kept[k] ?? null });
    try {
      const html = render(node());
      expect(html).toContain('value="2000"');
      expect(html).toContain('Save 1 change');
      expect(render({ ...node(), id: '01N2' } as Node)).not.toContain('data-testid="save-bar"');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows the chosen section only, every knob once over all sections; the menu lists them in order (VM-2787)', () => {
    const n = node({ 'runs.swap_mb': 512, 'runtime.network_ceiling': 'allowlist' });
    const pages = NODE_SETTING_SECTIONS.map((s) => ({ key: s.key, html: render(n, s.key) }));
    for (const { key, html } of pages) {
      expect(html.match(/id="node-settings-/g), key).toHaveLength(1);
      expect(html).toContain(`id="node-settings-${key}"`);
      expect(html).not.toContain('undefined');
      expect(html).not.toMatch(/VM-\d+/);
    }
    const all = pages.map((p) => p.html).join('');
    for (const m of NODE_SETTINGS) expect(all.split(`data-key="${m.key}"`), m.key).toHaveLength(2);
    const first = render(n);
    expect(first).toContain('id="node-settings-capacity"');
    const order = NODE_SETTING_SECTIONS.map((s) => first.indexOf(`>${s.label.replace('&', '&amp;')}<`));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(settingSectionOf('disk')).toBe('disk');
    expect(settingSectionOf('nonsense')).toBe('capacity');
    expect(all.match(/Reset section/g)?.length).toBe(5); // capacity (reserve memory), per-run, concurrency, placement, health
    expect(all).toContain('gpu=none');
    expect(all).toContain('Mon-Fri 09:00-18:00');
  });

  it('a row: the default is the placeholder of an empty field, only a set value says so, a pencil only for lists (VM-2787)', () => {
    const row = (html: string, key: string) => html.split(`data-key="${key}"`)[1]!.split('<li')[0]!;
    const n = node({ 'runs.swap_mb': 512 });
    const perRun = render(n, 'per_run');
    expect(row(perRun, 'runs.swap_mb')).toMatch(/value="512"/);
    expect(row(perRun, 'runs.swap_mb')).toContain('>set here<');
    expect(row(perRun, 'runs.swap_mb')).toContain('aria-label="Reset Swap per run to the default"');
    expect(row(perRun, 'runs.cpu_shares')).toMatch(/placeholder="256"/);
    expect(row(perRun, 'runs.cpu_shares')).toMatch(/value=""/);
    expect(row(perRun, 'runs.cpu_shares')).not.toContain('set here');
    // Key, range and description wait behind the help button.
    expect(perRun).not.toContain('runs.cpu_shares</code>');
    expect(perRun).toContain('aria-label="Help: Swap per run"');
    expect(perRun).not.toContain('aria-label="Edit ');
    const runtime = render(n, 'runtime');
    expect(runtime).toContain('aria-label="Edit Allowed modes"');
    expect(runtime).not.toContain('aria-label="Edit Docker in runs"');
    const meta = (k: string) => nodeSettingMeta(k)!;
    // Measured on the machine: the number in force; a value of the owner shows the built-in default once emptied.
    expect(settingPlaceholder(n, meta('allocatable.cpus'))).toBe(String(n.effective_settings!['allocatable.cpus']));
    expect(settingPlaceholder(n, meta('runs.swap_mb'))).toBe('0');
    expect(settingPlaceholder(n, meta('max_runs_per_mode.dev'))).toBe('no limit');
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
  });

  it('the Cordon / drain row points where the actions are, never to buttons that are missing (VM-350)', () => {
    expect(cordonHint({ cordon: false, drain: false })).toBe('Change it with vibem node cordon | drain | uncordon.');
    expect(cordonHint({ cordon: true, drain: false })).toBe('Cordon is in the header; drain with vibem node drain.');
    expect(cordonHint({ cordon: true, drain: true })).toBe('Cordon and Drain are in the header.');
    expect(render(node(), 'placement', { cordon: true, drain: false })).toContain('Cordon is in the header');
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
    expect(parseSettingInput(meta('runs.swap_mb'), '')).toEqual({ value: null });
    expect(parseSettingInput(meta('runtime.docker_in_run'), null)).toEqual({ value: null });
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
