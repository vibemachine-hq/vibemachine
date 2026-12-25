// Settings v2 (VM-1682): a per-mode group shows its default and only the modes that differ.
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { applyMergePatch, resolveConfig, type ConfigLayers } from '@vibem/shared';
import { ConfigTable } from './ConfigEditor.js';
import {
  buildPatch,
  countChanges,
  dangerModeRows,
  foldModeRows,
  guardExceptionRows,
  stageModeDefault,
  undoModeEdit,
  unstageModeDefault,
  type StagedEdits,
  inactiveAllowNote,
  type ConfigRow,
  verificationExceptionRows,
  type PendingEdit,
} from './config.js';
import { changeOf } from './SettingField.js';

const MODES = ['dev', 'test', 'merge'] as const;
const row = (path: string, value: unknown, source: ConfigRow['source'] = 'default'): ConfigRow => ({
  path,
  value,
  source,
  overridden: [],
});
const runAs = (merge: string, source: ConfigRow['source'] = 'global') =>
  MODES.map((m) => (m === 'merge' ? row(`run_as.${m}`, merge, source) : row(`run_as.${m}`, 'user')));

describe('foldModeRows (VM-1682)', () => {
  it('one default row in place of the modes, plus the modes that differ; other keys untouched', () => {
    const { rows, folded } = foldModeRows([row('cycle.size', 10), ...runAs('root'), row('stall.limit', 3)]);
    expect(rows.map((r) => [r.path, r.value, r.source])).toEqual([
      ['cycle.size', 10, 'default'],
      ['run_as.default', 'user', 'default'],
      ['run_as.merge', 'root', 'global'],
      ['stall.limit', 3, 'default'],
    ]);
    expect(folded.get('run_as.default')!.hidden.map((m) => m.mode)).toEqual(['dev', 'test']);
  });

  it('object groups fold per key; a stored layer in either form shows the same (the rows are the flat effective)', () => {
    const net = MODES.flatMap((m) => [
      row(`network.${m}.policy`, m === 'merge' ? 'full' : 'allowlist', 'global'),
      row(`network.${m}.allow`, ['example.com'], 'global'),
    ]);
    const { rows } = foldModeRows(net);
    expect(rows.map((r) => r.path)).toEqual([
      'network.default.policy',
      'network.default.allow',
      'network.merge.policy',
    ]);
    expect(rows[0]).toMatchObject({ value: 'allowlist', source: 'global' });
  });

  it('a pending edit shows its mode; a pending default edit sets the default; partial groups are not folded', () => {
    const pending = new Map<string, PendingEdit>([['run_as.dev', { kind: 'set', value: 'user' }]]);
    expect(foldModeRows(runAs('root'), pending).rows.map((r) => r.path)).toEqual([
      'run_as.default',
      'run_as.dev',
      'run_as.merge',
    ]);
    const def = new Map<string, PendingEdit>([['run_as.default', { kind: 'set', value: 'root' }]]);
    const { rows } = foldModeRows(runAs('root'), def);
    expect(rows[0]).toMatchObject({ path: 'run_as.default', value: 'root' });
    // The modes this layer does not name follow the staged default (VM-2530), as they do after the save.
    expect(rows.map((r) => r.path)).toEqual(['run_as.default']);
    expect(buildPatch(def)).toEqual({ run_as: { default: 'root' } });
    // A deep link to a mode keeps its row.
    expect(foldModeRows(runAs('root'), new Map(), 'run_as.test').rows.map((r) => r.path)).toEqual([
      'run_as.default',
      'run_as.test',
      'run_as.merge',
    ]);
    const partial = [row('run_as.dev', 'user'), row('run_as.test', 'user')];
    expect(foldModeRows(partial).rows).toEqual(partial);
  });
});

describe('danger mode settings (VM-2814)', () => {
  const rows = (on: boolean) => [
    row('guards.level', 'standard'),
    row('controllers.danger_mode', on),
    row('controllers.danger_mode_until', null),
    row('controllers.danger_repos', []),
    row('controllers.danger_host_rules', null),
  ];
  const paths = (r: { rows: ConfigRow[] }) => r.rows.map((x) => x.path);

  it('one row while it is off; all of them while it is on or when asked for', () => {
    expect(paths(dangerModeRows(rows(false)))).toEqual(['guards.level', 'controllers.danger_mode']);
    expect(dangerModeRows(rows(false)).hidden).toBe(3);
    expect(dangerModeRows(rows(true))).toEqual({ rows: rows(true), hidden: 0 });
    expect(dangerModeRows(rows(false), new Map(), null, true).rows).toHaveLength(5);
  });

  it('a pending edit and a deep-linked key keep their rows; a list without the switch is left alone', () => {
    const pending = new Map<string, PendingEdit>([['controllers.danger_repos', { kind: 'set', value: ['shop'] }]]);
    expect(paths(dangerModeRows(rows(false), pending, 'controllers.danger_host_rules')).slice(2)).toEqual([
      'controllers.danger_repos',
      'controllers.danger_host_rules',
    ]);
    const found = [row('controllers.danger_repos', [])];
    expect(dangerModeRows(found)).toEqual({ rows: found, hidden: 0 });
  });

  it('the table offers the hidden ones from the row of the switch', () => {
    const html = renderToString(
      <MemoryRouter>
        <ConfigTable
          rows={rows(false)}
          layer="global"
          pending={new Map()}
          selected={null}
          onSelect={() => undefined}
          onEdit={() => undefined}
          onUndo={() => undefined}
        />
      </MemoryRouter>,
    );
    expect(html).toContain('Show its settings (3)');
    expect(html).toContain('Danger zone');
    expect(html).not.toContain('data-setting="controllers.danger_repos"');
  });
});

describe('one finish timeout (VM-1739)', () => {
  const limits = (merge = 30) =>
    MODES.flatMap((m) => [
      row(`modes.${m}.max_run_minutes`, { dev: 120, test: 60, merge: 30 }[m]),
      row(
        `modes.${m}.finish_timeout_minutes`,
        m === 'merge' ? merge : 30,
        m === 'merge' && merge !== 30 ? 'global' : 'default',
      ),
    ]);

  it('folds only the finish limit into one row; the run lengths stay per mode', () => {
    expect(foldModeRows(limits()).rows.map((r) => [r.path, r.value])).toEqual([
      ['modes.dev.max_run_minutes', 120],
      ['modes.default.finish_timeout_minutes', 30],
      ['modes.test.max_run_minutes', 60],
      ['modes.merge.max_run_minutes', 30],
    ]);
  });

  it('a mode with its own limit shows as the exception; editing the one value writes the default', () => {
    expect(foldModeRows(limits(10)).rows.map((r) => r.path)).toContain('modes.merge.finish_timeout_minutes');
    const edit = new Map<string, PendingEdit>([['modes.default.finish_timeout_minutes', { kind: 'set', value: 45 }]]);
    expect(buildPatch(edit)).toEqual({ modes: { default: { finish_timeout_minutes: 45 } } });
  });
});

describe('ConfigTable with folded groups (VM-1682)', () => {
  const render = (rows: ConfigRow[], pending = new Map<string, PendingEdit>()) =>
    renderToString(
      <MemoryRouter>
        <ConfigTable
          rows={rows}
          layer="global"
          pending={pending}
          selected={null}
          onSelect={() => undefined}
          onEdit={() => undefined}
          onUndo={() => undefined}
        />
      </MemoryRouter>,
    );

  it('shows the default with "+ exception for…" and each exception with "Use the default"', () => {
    const html = render(runAs('root'));
    expect(html).toContain('Container user (default)');
    expect(html).toContain('Container user (merge runs)');
    expect(html).not.toContain('Container user (dev runs)');
    expect(html).toContain('+ exception for…');
    expect(html).toMatch(/<option value="dev">dev<\/option>.*<option value="test">test<\/option>/);
    expect(html).not.toContain('<option value="merge">');
    expect(html).toContain('Use the default (user)');
  });

  it('guards show the level and only the numbers a layer sets (VM-1729)', () => {
    const guards = [
      row('guards.level', 'loose', 'project'),
      ...MODES.map((m) =>
        row(`guards.run.${m}.api_calls`, m === 'test' ? 900 : 6000, m === 'test' ? 'global' : 'default'),
      ),
      row('guards.controller.api_calls', 20000),
      row('guards.rate.run.per_minute', 300),
    ];
    expect(guardExceptionRows(guards).map((r) => r.path)).toEqual([
      'guards.level',
      'guards.run.test.api_calls',
      'guards.rate.run.per_minute',
    ]);
    // A pending edit and a deep-linked number stay visible.
    const pending = new Map<string, PendingEdit>([['guards.run.dev.api_calls', { kind: 'set', value: 7000 }]]);
    expect(
      guardExceptionRows(guards, pending, 'guards.controller.api_calls')
        .map((r) => r.path)
        .filter((p) => p !== 'guards.level' && p !== 'guards.rate.run.per_minute'),
    ).toEqual(['guards.run.dev.api_calls', 'guards.run.test.api_calls', 'guards.controller.api_calls']);
    const html = render(guards);
    expect(html).toContain('Guard level');
    expect(html).toContain('API calls per test run');
    expect(html).not.toContain('API calls per dev run');
    expect(html).not.toContain('per controller session');
  });
});

describe('the verification level and its exceptions (VM-1756)', () => {
  const render = (rows: ConfigRow[]) =>
    renderToString(
      <MemoryRouter>
        <ConfigTable
          rows={rows}
          layer="project"
          pending={new Map()}
          selected={null}
          onSelect={() => undefined}
          onEdit={() => undefined}
          onUndo={() => undefined}
        />
      </MemoryRouter>,
    );
  const rows = [
    row('verification.level', 'quick', 'project'),
    row('prompt_builder.dev.verification', 'minimal'),
    row('prompt_builder.dev.ui_checks', 'changed_pages', 'project'),
    row('merge.pre_gate.commands', []),
    row('cycle.max_hours', 4),
  ];

  it('shows the level, the keys a layer sets and other keys; the rest follow the level', () => {
    const r = verificationExceptionRows(rows);
    expect(r.rows.map((x) => x.path)).toEqual([
      'verification.level',
      'prompt_builder.dev.ui_checks',
      'cycle.max_hours',
    ]);
    expect(r.hidden).toBe(2);
    // All of them on request, a pending edit or a deep link.
    expect(verificationExceptionRows(rows, new Map(), null, true).rows).toHaveLength(5);
    const pending = new Map<string, PendingEdit>([['merge.pre_gate.commands', { kind: 'set', value: ['pnpm test'] }]]);
    expect(verificationExceptionRows(rows, pending, 'prompt_builder.dev.verification').hidden).toBe(0);
    // A list without the level's row (search, another section) hides nothing.
    expect(verificationExceptionRows(rows.slice(1)).hidden).toBe(0);
  });

  it('renders the level with a toggle that lists every verification setting', () => {
    const html = render(rows);
    expect(html).toContain('Verification level');
    expect(html).toContain('Show all verification settings (2 follow the level)');
    expect(html).not.toContain('Pre-merge gate commands');
  });
});

describe('an allow list inactive under the network policy (VM-1738)', () => {
  const net = (policies: Record<string, string>, lists: Record<string, string[]> = {}) =>
    MODES.flatMap((m) => [
      row(`network.${m}.policy`, policies[m] ?? 'full', 'global'),
      row(`network.${m}.allow`, lists[m] ?? ['example.com'], 'global'),
      row(`prompt_builder.${m}.forbid`, []),
    ]);
  const renderNet = (rows: ConfigRow[], pending = new Map<string, PendingEdit>()) =>
    renderToString(
      <MemoryRouter>
        <ConfigTable
          rows={rows}
          layer="global"
          pending={pending}
          selected={null}
          onSelect={() => undefined}
          onEdit={() => undefined}
          onUndo={() => undefined}
        />
      </MemoryRouter>,
    );

  it('policy full: the one list says it does nothing; allowlist: no note', () => {
    const html = renderNet(net({}));
    expect(html).toContain('data-testid="allow-inactive"');
    expect(html).toContain('Inactive: the network policy is full, so runs reach any host');
    expect(renderNet(net({ dev: 'allowlist', test: 'allowlist', merge: 'allowlist' }))).not.toContain('allow-inactive');
  });

  it('per mode: only the modes whose runs get full or none; "no network" makes a full list active', () => {
    const mixed = net({ test: 'allowlist' }, { test: ['t.example.com'] });
    const html = renderNet(mixed);
    // The default list (dev, merge: full) is inactive; test's own list decides its runs.
    expect(html.match(/allow-inactive/g)).toHaveLength(1);
    const valueOf = (rows: ConfigRow[]) => (p: string) => rows.find((r) => r.path === p)?.value;
    expect(inactiveAllowNote('network.test.allow', valueOf(mixed))).toBeNull();
    expect(inactiveAllowNote('network.dev.allow', valueOf(mixed))).toContain('so dev runs reach any host');
    const none = net({ merge: 'none' });
    expect(inactiveAllowNote('network.merge.allow', valueOf(none))).toContain('policy is none');
    expect(inactiveAllowNote('network.default.allow', valueOf(none), ['dev', 'merge'])).toContain(
      'no mode it applies to uses the network policy allowlist',
    );
    const forbid = mixed.map((r) => (r.path === 'prompt_builder.dev.forbid' ? { ...r, value: ['network'] } : r));
    expect(inactiveAllowNote('network.dev.allow', valueOf(forbid))).toBeNull();
    expect(inactiveAllowNote('network.dev.policy', valueOf(mixed))).toBeNull();
  });

  it('a staged default policy counts for the modes that follow it', () => {
    // As editRow stages it: the default, and resets of the modes this layer set to the old one.
    const pending = new Map<string, PendingEdit>([
      ['network.default.policy', { kind: 'set', value: 'allowlist' }],
      ...MODES.map((m) => [`network.${m}.policy`, { kind: 'reset' }] as [string, PendingEdit]),
    ]);
    expect(renderNet(net({}), pending)).not.toContain('allow-inactive');
  });
});

describe('inbox auto-resolve per item kind (VM-1685)', () => {
  it('shows the default per urgency and only the kinds that differ; assumption stays its own row', () => {
    const kinds = ['question', 'decision', 'proposal', 'blocked'];
    const rows = [
      ...kinds.flatMap((k) => [
        row(`inbox.auto_resolve_minutes.${k}.low`, k === 'blocked' ? null : 1440),
        row(`inbox.auto_resolve_minutes.${k}.normal`, 2880),
        row(`inbox.auto_resolve_minutes.${k}.urgent`, null),
      ]),
      row('inbox.auto_resolve_minutes.assumption', 2880),
    ];
    expect(foldModeRows(rows).rows.map((r) => [r.path, r.value])).toEqual([
      ['inbox.auto_resolve_minutes.default.low', 1440],
      ['inbox.auto_resolve_minutes.default.normal', 2880],
      ['inbox.auto_resolve_minutes.default.urgent', null],
      ['inbox.auto_resolve_minutes.blocked.low', null],
      ['inbox.auto_resolve_minutes.assumption', 2880],
    ]);
  });
});

describe('a default edit saves what the page shows (VM-2530)', () => {
  type Layer = 'global' | 'project';
  /** Stored layers; a group's `default` is not in the overrides' type. */
  type Layers = { global?: Record<string, unknown>; project?: Record<string, unknown> };
  const rowsOf = (layers: Layers) => resolveConfig(layers as ConfigLayers).explain as ConfigRow[];
  const apply = (pending: Map<string, PendingEdit>, edits: StagedEdits) => {
    for (const [path, e] of edits) {
      if (e) pending.set(path, e);
      else pending.delete(path);
    }
  };
  const editDefault = (
    layers: Layers,
    layer: Layer,
    key: string,
    edit: PendingEdit,
    pending = new Map<string, PendingEdit>(),
  ) => {
    const f = foldModeRows(rowsOf(layers), pending, null, layer).folded.get(key)!;
    const staged = stageModeDefault(f, edit, pending, layer);
    pending.set(key, edit);
    apply(pending, staged);
    return pending;
  };
  /** Every mode's value of `key`: as the page shows it with the edits, and after they are saved. */
  const shownAndSaved = (layers: Layers, layer: Layer, key: string, pending: Map<string, PendingEdit>) => {
    const f = foldModeRows(rowsOf(layers), pending, null, layer).folded.get(key)!;
    const next = rowsOf({ ...layers, [layer]: applyMergePatch(layers[layer] ?? {}, buildPatch(pending)) });
    const shown = Object.fromEntries(f.modes.map((m) => [m.mode, m.value]));
    const saved = Object.fromEntries(f.modes.map((m) => [m.mode, next.find((r) => r.path === m.row.path)!.value]));
    return { shown, saved };
  };
  const POLICY = 'network.default.policy';
  const set = (value: unknown): PendingEdit => ({ kind: 'set', value });

  it('an exception of a lower layer stays, the other modes follow (project over platform)', () => {
    const layers: Layers = { global: { network: { default: { policy: 'full' }, test: { policy: 'none' } } } };
    const pending = editDefault(layers, 'project', POLICY, set('allowlist'));
    const { shown, saved } = shownAndSaved(layers, 'project', POLICY, pending);
    expect(shown).toEqual({ dev: 'allowlist', test: 'none', merge: 'allowlist' });
    expect(saved).toEqual(shown);
    const paths = foldModeRows(rowsOf(layers), pending, null, 'project').rows.map((r) => r.path);
    expect(paths).toContain('network.test.policy');
    expect(paths).not.toContain('network.dev.policy');
    // Undoing the default takes the staged exception with it.
    const f = foldModeRows(rowsOf(layers), pending, null, 'project').folded.get(POLICY)!;
    pending.delete(POLICY);
    apply(pending, unstageModeDefault(f, pending));
    expect(pending.size).toBe(0);
  });

  it('the staged value chosen again keeps the edit of the default (VM-3002)', () => {
    const ALLOW = 'network.default.allow';
    const layers: Layers = { global: { network: { default: { allow: ['a.example.com'] } } } };
    const list = ['a.example.com', 'dup.example.com'];
    const pending = editDefault(layers, 'global', ALLOW, set(list));
    const shown = foldModeRows(rowsOf(layers), pending, null, 'global').rows.find((r) => r.path === ALLOW)!;
    expect(changeOf(shown, pending.get(ALLOW), [...list])).toBeNull();
    expect(changeOf(shown, pending.get(ALLOW), [...list, 'b.example.com'])).toEqual(set([...list, 'b.example.com']));
    // Any other row carries its saved value: that one again undoes the edit.
    expect(changeOf({ value: ['a.example.com'] }, set(list), ['a.example.com'])).toBe('undo');
    expect(changeOf({ value: ['a.example.com'] }, undefined, list)).toEqual(set(list));
  });

  it('the value without the edit chosen again undoes the edit of the default (VM-3007)', () => {
    const layers: Layers = { global: { network: { default: { policy: 'full' }, test: { policy: 'none' } } } };
    const shown = (pending: Map<string, PendingEdit>) =>
      foldModeRows(rowsOf(layers), pending, null, 'global').rows.find((r) => r.path === POLICY)!;
    const pending = editDefault(layers, 'global', POLICY, set('allowlist'));
    expect(changeOf(shown(pending), pending.get(POLICY), 'full')).toBe('undo');
    expect(changeOf(shown(pending), pending.get(POLICY), 'none')).toEqual(set('none'));
    // A second edit of the default does not move the way back.
    editDefault(layers, 'global', POLICY, set('none'), pending);
    expect(changeOf(shown(pending), pending.get(POLICY), 'full')).toBe('undo');
    // Two modes the owner edited before make another default: undone, the row shows theirs, not the saved one.
    const own = new Map([
      ['network.dev.policy', set('none')],
      ['network.merge.policy', set('none')],
    ]);
    expect(shown(own).value).toBe('none');
    editDefault(layers, 'global', POLICY, set('allowlist'), own);
    expect(changeOf(shown(own), own.get(POLICY), 'none')).toBe('undo');
    expect(changeOf(shown(own), own.get(POLICY), 'full')).toEqual(set('full'));
  });

  it('built-in exceptions stay, also "never" (null)', () => {
    const key = 'inbox.auto_resolve_minutes.default.low';
    const pending = editDefault({}, 'global', key, set(2880));
    const { shown, saved } = shownAndSaved({}, 'global', key, pending);
    expect(shown).toEqual({ question: 2880, decision: 2880, proposal: null, blocked: null });
    expect(saved).toEqual(shown);
  });

  it.each(['low', 'normal'])('a default row set to "never" (null) is saved as never: %s (VM-2520)', (urgency) => {
    const key = `inbox.auto_resolve_minutes.default.${urgency}`;
    const pending = editDefault({}, 'global', key, set(null));
    const { shown, saved } = shownAndSaved({}, 'global', key, pending);
    expect(shown).toMatchObject({ question: null, decision: null });
    expect(saved).toEqual(shown);
  });

  describe('an exception of a lower layer survives a default that had the same value (VM-2979)', () => {
    const LOW = 'inbox.auto_resolve_minutes.default.low';
    const NEVER = { inbox: { auto_resolve_minutes: { default: { low: null } } } };
    const save = (layers: Layers, layer: Layer, key: string, value: unknown): Layers => {
      const pending = editDefault(layers, layer, key, set(value));
      const { shown, saved } = shownAndSaved(layers, layer, key, pending);
      expect(saved).toEqual(shown);
      return { ...layers, [layer]: applyMergePatch(layers[layer] ?? {}, buildPatch(pending)) };
    };
    const valuesOf = (layers: Layers, key: string) =>
      foldModeRows(rowsOf(layers))
        .folded.get(key)!
        .modes.map((m) => m.value);

    it('auto-resolve off, saved, on again: proposals and blocked items stay at never', () => {
      const off = save({}, 'global', LOW, null);
      expect(valuesOf(off, LOW)).toEqual([null, null, null, null]);
      expect(valuesOf(save(off, 'global', LOW, 1440), LOW)).toEqual([1440, 1440, null, null]);
    });

    it.each<[string, Layers, Layer]>([
      ['a stored default alone', { global: NEVER }, 'global'],
      ['the platform turned it off, the project on', { global: NEVER }, 'project'],
    ])('the kept kinds are listed before the save: %s', (_name, layers, layer) => {
      const pending = editDefault(layers, layer, LOW, set(60));
      const { rows, folded } = foldModeRows(rowsOf(layers), pending, null, layer);
      const paths = rows.map((r) => r.path);
      expect(paths).toContain('inbox.auto_resolve_minutes.proposal.low');
      expect(paths).toContain('inbox.auto_resolve_minutes.blocked.low');
      expect(shownAndSaved(layers, layer, LOW, pending).saved).toEqual({
        question: 60,
        decision: 60,
        proposal: null,
        blocked: null,
      });
      // Undoing the default leaves nothing staged.
      pending.delete(LOW);
      apply(pending, unstageModeDefault(folded.get(LOW)!, pending));
      expect(pending.size).toBe(0);
    });

    it('a kind the owner changed follows the default', () => {
      const all = { inbox: { auto_resolve_minutes: { default: { low: 1440 } } } };
      expect(valuesOf(save({ global: all }, 'global', LOW, 60), LOW)).toEqual([60, 60, 60, 60]);
    });

    it("a platform exception (test: no network) outlives the project's default of the same value", () => {
      const layers: Layers = { global: { network: { test: { policy: 'none' } } } };
      const none = save(layers, 'project', POLICY, 'none');
      expect(valuesOf(save(none, 'project', POLICY, 'allowlist'), POLICY)).toEqual(['allowlist', 'none', 'allowlist']);
    });
  });

  it.each<[string, Layers]>([
    [
      'named modes',
      { project: { network: { dev: { policy: 'full' }, test: { policy: 'none' }, merge: { policy: 'full' } } } },
    ],
    ['a stored default', { project: { network: { default: { policy: 'full' }, test: { policy: 'none' } } } }],
    // The odd one out comes from the layer's own default.
    [
      'a minority default',
      { project: { network: { default: { policy: 'none' }, dev: { policy: 'full' }, merge: { policy: 'full' } } } },
    ],
    [
      'mixed layers',
      { global: { network: { test: { policy: 'none' } } }, project: { network: { dev: { policy: 'full' } } } },
    ],
  ])('set, typed twice and reset agree with the save: %s', (_name, layers) => {
    for (const edit of [set('allowlist'), { kind: 'reset' } as PendingEdit]) {
      const pending = editDefault(layers, 'project', POLICY, edit);
      const { shown, saved } = shownAndSaved(layers, 'project', POLICY, pending);
      expect(saved).toEqual(shown);
      if (edit.kind === 'set') expect(shown).toMatchObject({ dev: 'allowlist', merge: 'allowlist' });
      if (Object.keys(layers.project!.network as object).length > 1) expect(shown.test).toBe('none');
      const again = editDefault(layers, 'project', POLICY, set('allowlist'), pending);
      const second = shownAndSaved(layers, 'project', POLICY, again);
      expect(second.saved).toEqual(second.shown);
      expect(second.shown.test).toBe('none');
    }
  });

  it.each([
    [POLICY, { network: { default: { policy: 'none' } } }, 'full'],
    ['inbox.auto_resolve_minutes.default.low', { inbox: { auto_resolve_minutes: { default: { low: 120 } } } }, 1440],
  ])('a reset default row previews the value it goes back to: %s (VM-2523)', (key, global, back) => {
    const pending = editDefault({ global }, 'global', key, { kind: 'reset' });
    const shown = foldModeRows(rowsOf({ global }), pending, null, 'global').rows.find((r) => r.path === key)!;
    // The row shows the last overridden layer's value while a reset is staged (SettingField).
    expect(shown.overridden.at(-1)).toEqual({ source: 'default', value: back });
  });

  describe('the Save bar counts the rows the owner changed (VM-2983)', () => {
    const LOW = 'inbox.auto_resolve_minutes.default.low';
    const count = (layers: Layers, layer: Layer, pending: Map<string, PendingEdit>) =>
      countChanges(pending, rowsOf(layers), layer);
    const reset: PendingEdit = { kind: 'reset' };

    it.each<[string, Layers, Layer, string, PendingEdit]>([
      ['reset, network', { global: { network: { default: { policy: 'none' } } } }, 'global', POLICY, reset],
      [
        'reset, inbox',
        { global: { inbox: { auto_resolve_minutes: { default: { low: 2880 } } } } },
        'global',
        LOW,
        reset,
      ],
      [
        'reset of a stored "never"',
        { global: { inbox: { auto_resolve_minutes: { default: { low: null } } } } },
        'global',
        LOW,
        reset,
      ],
      [
        'reset beside an exception of the layer',
        { project: { network: { default: { policy: 'allowlist' }, test: { policy: 'none' } } } },
        'project',
        POLICY,
        reset,
      ],
      ['set, followers and kept exceptions', {}, 'global', LOW, set(60)],
      [
        'set, an exception of the layer below',
        { global: { network: { test: { policy: 'none' } } } },
        'project',
        POLICY,
        set('allowlist'),
      ],
    ])('one default row is one change: %s', (_name, layers, layer, key, edit) => {
      const pending = editDefault(layers, layer, key, edit);
      expect(pending.size).toBeGreaterThan(1);
      expect(count(layers, layer, pending)).toBe(1);
    });

    it("a mode's own edit beside it, and any other setting, count too", () => {
      const layers: Layers = { global: { network: { default: { policy: 'full' }, test: { policy: 'none' } } } };
      const pending = editDefault(layers, 'global', POLICY, set('allowlist'));
      expect(count(layers, 'global', pending)).toBe(1);
      // The exception put back to the default.
      expect(count(layers, 'global', new Map(pending).set('network.test.policy', reset))).toBe(2);
      expect(count(layers, 'global', new Map(pending).set('network.test.policy', set('full')))).toBe(2);
      expect(count(layers, 'global', new Map(pending).set('schedule.timezone', set('UTC')))).toBe(2);
      // Without an edit of the default every mode's edit is the owner's.
      expect(count(layers, 'global', new Map([['network.test.policy', reset]]))).toBe(1);
      expect(count(layers, 'global', new Map())).toBe(0);
    });
  });

  it('undo of a mode beside a staged default: an exception gets its saved value, a follower follows', () => {
    const layers: Layers = {
      global: { network: { test: { policy: 'none' }, dev: { policy: 'full' }, merge: { policy: 'full' } } },
    };
    const pending = editDefault(layers, 'global', POLICY, set('allowlist'));
    const { modes } = foldModeRows(rowsOf(layers), pending, null, 'global').folded.get(POLICY)!;
    const by = (mode: string) => modes.find((m) => m.mode === mode)!;
    expect(undoModeEdit(by('test'), set('allowlist'), 'global')).toEqual(set('none'));
    expect(undoModeEdit(by('dev'), set('allowlist'), 'global')).toEqual({ kind: 'reset' });
    expect(undoModeEdit(by('dev'), set('allowlist'), 'project')).toBeNull();
  });

  it('the table lists the kept exception with its saved value, and not the modes that follow', () => {
    const layers: Layers = { global: { network: { default: { policy: 'full' }, test: { policy: 'none' } } } };
    const pending = editDefault(layers, 'project', POLICY, set('allowlist'));
    const html = renderToString(
      <MemoryRouter>
        <ConfigTable
          rows={rowsOf(layers).filter((r) => /^network\..*\.policy$/.test(r.path))}
          layer="project"
          pending={pending}
          selected={null}
          onSelect={() => undefined}
          onEdit={() => undefined}
          onUndo={() => undefined}
        />
      </MemoryRouter>,
    );
    expect(html).toContain('data-setting="network.test.policy"');
    expect(html).toContain('Stays an exception when you save.');
    expect(html).not.toContain('data-setting="network.dev.policy"');
    // One Undo: the default's.
    expect(html.match(/>Undo</g)).toHaveLength(1);
  });
});
