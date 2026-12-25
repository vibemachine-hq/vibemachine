// Settings › Recent changes (VM-1751): per-key changes between config versions, who made them, the one-key revert
// patch through the ordinary config PATCH (owner-only keys keep their rights), the panel and the line under a field.
import type { HistoryEntry } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import {
  ConfigChangesProvider,
  defaultValueText,
  valueText,
  FieldChangeLine,
  RecentChangesPanel,
  type ConfigChanges,
} from './ConfigChanges.js';
import {
  changedBy,
  changeOf,
  configChanges,
  isLatest,
  isOwnerOnly,
  leafValues,
  revertChange,
  revertPatch,
  type ConfigChange,
} from './configChangesModel.js';

const at = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const globalV = (version: number, data: object, actor = 'owner', hoursAgo = 1): HistoryEntry => ({
  seq: version,
  entity: 'config',
  entity_id: 'global',
  project_id: null,
  version,
  op: version === 1 ? 'create' : 'update',
  data: { data, version } as never,
  actor,
  reason: version === 4 ? 'Use the safer policy for the rollout.' : null,
  event_seq: null,
  at: at(hoursAgo),
});
const projectV = (version: number, config_overrides: object, actor = 'owner'): HistoryEntry => ({
  ...globalV(version, {}, actor),
  entity: 'project',
  entity_id: 'P1',
  project_id: 'P1',
  data: { id: 'P1', name: 'Shop', config_overrides } as never,
});

// Newest first, as /history answers.
const GLOBAL = [
  globalV(4, { limits: { max_parallel_runs: 3 }, network: { policy: 'open' } }, 'controller:global', 1),
  globalV(
    3,
    { limits: { max_parallel_runs: 3 }, network: { policy: 'filtered' } },
    'run:01M9QXAV5QDHEHCRRHCC935X1P',
    2,
  ),
  globalV(2, { limits: { max_parallel_runs: 2 }, network: { policy: 'filtered' } }, 'owner', 3),
  globalV(1, { network: { policy: 'filtered' } }, 'migration', 4),
];

describe('configChanges (VM-1751)', () => {
  it('lists per-key changes between consecutive versions, newest first, with who and when', () => {
    const changes = configChanges(GLOBAL);
    expect(changes.map((c) => [c.version, c.path, c.before, c.after, c.actor])).toEqual([
      [4, 'network.policy', 'filtered', 'open', 'controller:global'],
      [3, 'limits.max_parallel_runs', 2, 3, 'run:01M9QXAV5QDHEHCRRHCC935X1P'],
      [2, 'limits.max_parallel_runs', undefined, 2, 'owner'],
    ]);
    // v1 has nothing before it: no changes from a single version.
    expect(configChanges(GLOBAL.slice(0, 1))).toEqual([]);
  });

  it("reads a project's config_overrides and ignores its other fields", () => {
    const changes = configChanges([
      projectV(3, { cycle: { size: 2 } }),
      projectV(2, { cycle: { size: 4 }, gates: { merge: 'owner' } }, 'controller:01M9'),
      projectV(1, { cycle: { size: 4 }, gates: { merge: 'owner' } }),
    ]);
    expect(changes.map((c) => [c.path, c.before, c.after])).toEqual([
      ['cycle.size', 4, 2],
      ['gates.merge', 'owner', undefined],
    ]);
  });

  it('walks objects to leaves; arrays are one value', () => {
    expect([...leafValues({ a: { b: 1, c: [1, 2] }, d: null })]).toEqual([
      ['a.b', 1],
      ['a.c', [1, 2]],
      ['d', null],
    ]);
  });

  it("a row shows its key's newest change or one under it; only a key's newest change can be reverted", () => {
    const changes: ConfigChange[] = [
      { path: 'limits.accounts.dev', before: 'a', after: 'b', actor: 'owner', at: at(1), version: 5 },
      { path: 'cycle.size', before: 2, after: 3, actor: 'owner', at: at(2), version: 4 },
      { path: 'cycle.size', before: 1, after: 2, actor: 'owner', at: at(3), version: 3 },
    ];
    expect(changeOf(changes, 'limits.accounts')).toBe(changes[0]);
    expect(changeOf(changes, 'cycle.size')).toBe(changes[1]);
    expect(changeOf(changes, 'cycle')).toBe(changes[1]);
    expect(changeOf(changes, 'cycle.sizes')).toBeUndefined();
    expect(isLatest(changes, changes[1]!)).toBe(true);
    expect(isLatest(changes, changes[2]!)).toBe(false);
  });

  it('names who changed it', () => {
    expect(changedBy('owner')).toBe('owner');
    expect(changedBy('controller:global')).toBe('Controller');
    expect(changedBy('controller:01M9ABC')).toBe('project controller');
    expect(changedBy('run:01M9QXAV5QDHEHCRRHCC935X1P')).toBe('run 935X1P');
    expect(changedBy('migration')).toBe('migration');
    expect(changedBy('system:config-migration')).toBe('migration');
  });

  it('a revert patch sets the key back, removes a key that was unset and keeps an explicit null', () => {
    const c = (before: unknown): ConfigChange => ({
      path: 'limits.max_parallel_runs',
      before,
      after: 5,
      actor: 'owner',
      at: at(1),
      version: 2,
    });
    expect(revertPatch(c(3))).toEqual({ limits: { max_parallel_runs: 3 } });
    expect(revertPatch(c(undefined))).toEqual({ limits: { max_parallel_runs: null } });
    expect(revertPatch(c(null))).toEqual({ limits: { max_parallel_runs: { $null: true } } });
  });

  it('a revert of a key that holds dots patches that key, not a nested object (VM-2661)', () => {
    const A = 'a'.repeat(40);
    const B = 'b'.repeat(40);
    const pinned = (v?: string) => ({ tools: { pins: v ? { 'python312Packages.requests': v } : {} } });
    const [second, first] = configChanges([globalV(3, pinned(B)), globalV(2, pinned(A)), globalV(1, pinned())]);
    expect(second).toMatchObject({ path: 'tools.pins.python312Packages.requests', before: A, after: B });
    expect(revertPatch(second!)).toEqual(pinned(A));
    expect(revertPatch(first!)).toEqual({ tools: { pins: { 'python312Packages.requests': null } } });
    const [node] = configChanges([
      globalV(2, { tools: { exclude: { 'pi.example.com': ['gh'] } } }),
      globalV(1, { tools: { exclude: { 'pi.example.com': ['jq'] } } }),
    ]);
    expect(revertPatch(node!)).toEqual({ tools: { exclude: { 'pi.example.com': ['jq'] } } });
  });

  it('reverts through the layer PATCH with If-Match; a refused owner-only key rejects with the master error', async () => {
    const change: ConfigChange = {
      path: 'network.policy',
      before: 'filtered',
      after: 'open',
      actor: 'controller:global',
      at: at(1),
      version: 4,
    };
    expect(isOwnerOnly('network.policy')).toBe(true);
    expect(isOwnerOnly('limits.max_parallel_runs')).toBe(false);
    const patch = vi.fn(async () => ({ ok: true }));
    await revertChange(change, 7, patch);
    expect(patch).toHaveBeenCalledWith({ network: { policy: 'filtered' } }, 7);
    const refused = vi.fn(async () => {
      throw new Error('network.policy: owner-only');
    });
    await expect(revertChange(change, 7, refused)).rejects.toThrow(/owner-only/);
    await expect(revertChange(change, undefined, patch)).rejects.toThrow(/loading/);
    expect(patch).toHaveBeenCalledTimes(1);
  });
});

function render(value: ConfigChanges, node: React.ReactNode) {
  return renderToString(
    <MemoryRouter>
      <ConfigChangesProvider value={value}>{node}</ConfigChangesProvider>
    </MemoryRouter>,
  );
}
const ctx = (over: Partial<ConfigChanges> = {}): ConfigChanges => ({
  changes: configChanges(GLOBAL),
  revert: async () => undefined,
  historyHref: '/activity/history?entity=config',
  loading: false,
  error: null,
  ...over,
});

describe('RecentChangesPanel and FieldChangeLine (VM-1751)', () => {
  it('the panel lists key, before → after, who, when and Revert; owner-only keys are marked', () => {
    const html = render(ctx(), <RecentChangesPanel />);
    expect(html).toContain('Recent changes');
    expect(html).toContain('network.policy');
    expect(html).toMatch(/filtered<\/span>.*→.*open/s);
    expect(html).toContain('Controller · 1 h ago');
    expect(html).toContain('owner-only');
    expect(html).toContain('Use the safer policy for the rollout.');
    expect(html).toContain('not set in this layer');
    expect(html.match(/>Revert</g)).toHaveLength(2);
    expect(html).toContain('href="/activity/history?entity=config"');
  });

  it('a long value is cut with the full text as its tooltip', () => {
    const long = 'Проверка 長い '.repeat(30);
    const change: ConfigChange = {
      path: 'prompt_builder.dev.extra',
      before: undefined,
      after: long,
      actor: 'owner',
      at: at(1),
      version: 3,
    };
    const html = render(ctx({ changes: [change] }), <RecentChangesPanel />);
    expect(html).toContain(`title="${long}"`);
    expect(html).toContain(`>${long.slice(0, 160)}…<`);
  });

  it('explains the default value a global revert inherits', () => {
    expect(defaultValueText('models.dev.claude.effort')).toBe('medium (default)');
    expect(defaultValueText('unknown.path')).toBe('the default');
  });

  it('names the shipped value of a permission and words a key without a value one way (VM-2075)', () => {
    expect(defaultValueText('permissions.dev.tasks.read')).toBe('allow (default)');
    expect(defaultValueText('permissions.dev.tasks.verify')).toBe('deny (default)');
    // A wildcard has no single shipped value; an unknown capability neither.
    expect(defaultValueText('permissions.dev.tasks.*')).toBe('the default');
    expect(defaultValueText('permissions.dev.nosuch.thing')).toBe('the default');
    expect(valueText('unknown.path', null)).toBe('not set in this layer');
    expect(valueText('unknown.path', undefined)).toBe('not set in this layer');
    expect(valueText('integrations.roles.repo_host', null)).toBe('not set in this layer');
  });

  it('empty, loading and error states', () => {
    expect(render(ctx({ changes: [] }), <RecentChangesPanel />)).toContain('No changes recorded yet.');
    expect(render(ctx({ loading: true, changes: [] }), <RecentChangesPanel />)).toContain('Loading…');
    expect(render(ctx({ error: new Error('boom') }), <RecentChangesPanel />)).toContain('Boom.');
  });

  it('a superseded change has no Revert; more than ten show a Show more', () => {
    const many: ConfigChange[] = Array.from({ length: 12 }, (_, i) => ({
      path: 'cycle.max_hours',
      before: i,
      after: i + 1,
      actor: 'owner',
      at: at(i + 1),
      version: 20 - i,
    }));
    const html = render(ctx({ changes: many }), <RecentChangesPanel />);
    expect(html.match(/>Revert</g)).toHaveLength(1);
    expect(html).toContain('superseded');
    expect(html).toContain('Show more (2)');
    // Rows carry the setting's label, not the words of its path.
    expect(html).toContain('aria-label="Revert Longest dev phase"');
  });

  it('the field line names who and when with Revert; nothing for an unchanged key or outside a provider', () => {
    const html = render(ctx(), <FieldChangeLine path="network.policy" />);
    expect(html).toContain('Changed 1 h ago by Controller');
    expect(html).toContain('aria-label="Revert');
    // Beside Reset, a revert that would only take the value out of the layer is left out (VM-2814).
    const change = (before: unknown): ConfigChange => ({
      path: 'cluster.scheduler',
      before,
      after: 'off',
      actor: 'owner',
      at: at(1),
      version: 4,
    });
    const line = (before: unknown) =>
      render(ctx({ changes: [change(before)] }), <FieldChangeLine path="cluster.scheduler" hasReset />);
    expect(line(undefined)).toContain('Changed 1 h ago by owner');
    expect(line(undefined)).not.toContain('Revert');
    expect(line('on')).toContain('aria-label="Revert');
    expect(render(ctx(), <FieldChangeLine path="cycle.size" />)).toBe('');
    expect(renderToString(<FieldChangeLine path="network.policy" />)).toBe('');
  });
});
