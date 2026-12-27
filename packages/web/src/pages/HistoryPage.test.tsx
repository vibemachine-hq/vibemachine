// History & undo (task 381): flattened field diff and the version list summary.
import { boardData, boardKey } from './board/boardData.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { HistoryEntry, Project, Task } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api } from '../lib/api.js';
import { PROJECTS_KEY, projectKey } from '../ui/projects.js';
import { sortRows } from '../ui/sort.js';
import { ME_KEY } from '../auth/AuthGate.js';
import { renderBothModes } from '../ui/renderModes.js';
import { NOT_ALLOWED } from './settings/CheckAction.js';
import {
  HistoryPage,
  UndoCard,
  UndoTarget,
  VERSION_SORT_COLUMNS,
  actorLabel,
  applyUndo,
  diffLines,
  diffValueText,
  filterItems,
  flatten,
  historyKind,
  listedVersions,
  pickItem,
  previewUndo,
  scopedItems,
  undoActors,
  undoSpanProblems,
  undoTimes,
  versionSummary,
  versionsKey,
} from './HistoryPage.js';

const entry = (version: number, data: Record<string, unknown>, op: HistoryEntry['op'] = 'update') =>
  ({
    seq: version,
    entity: 'config',
    entity_id: 'global',
    project_id: null,
    version,
    op,
    data,
    actor: 'owner',
    event_seq: null,
    at: '2026-11-27T10:00:00.000Z',
  }) as HistoryEntry;

const pages = (items: HistoryEntry[], next_cursor: string | null = null) => ({
  pages: [{ items, next_cursor }],
  pageParams: [undefined],
});

describe('history diff (task 381)', () => {
  it('flattens nested objects to leaf paths and skips bookkeeping fields', () => {
    const m = flatten({ version: 3, updated_at: 'x', data: { modes: { test: { provider: 'codex' } }, tags: [1, 2] } });
    expect([...m]).toEqual([
      ['data.modes.test.provider', '"codex"'],
      ['data.tags', '[1,2]'],
    ]);
  });

  it('lists removed, changed and added paths only', () => {
    const lines = diffLines({ data: { a: 1, b: { c: 'x' }, keep: true } }, { data: { a: 2, keep: true, d: null } });
    expect(lines).toEqual([
      { path: 'data.a', kind: 'del', value: '1' },
      { path: 'data.a', kind: 'add', value: '2' },
      { path: 'data.b.c', kind: 'del', value: '"x"' },
      { path: 'data.d', kind: 'add', value: 'null' },
    ]);
  });

  it('summarises a version by its changed paths', () => {
    const v1 = entry(1, { data: {} }, 'create');
    const v2 = entry(2, { data: { schedule: { timezone: 'Europe/Lisbon' } } });
    const v3 = entry(3, { data: { schedule: { timezone: 'UTC' }, a: 1, b: 2, c: 3 } });
    expect(versionSummary(v1, undefined)).toBe('created');
    expect(versionSummary(v2, v1)).toBe('schedule.timezone');
    expect(versionSummary(v3, v2)).toBe('a, b, c +1');
    expect(versionSummary(entry(4, v3.data), v3)).toBe('no field changes');
  });

  it('names the sections of a config document’s first version and automation actors (task 401)', () => {
    expect(versionSummary(entry(1, { data: { schedule: {}, modes: {} } }, 'create'), undefined)).toBe(
      'created · schedule, modes',
    );
    expect(versionSummary(entry(1, { data: { a: 1, b: 2, c: 3, d: 4 } }, 'create'), undefined)).toBe(
      'created · a, b, c +1',
    );
    const autos = [{ id: '01AUTO', name: 'Deploy dev' }];
    expect(actorLabel('automation:01AUTO', autos)).toBe('automation · Deploy dev');
    expect(actorLabel('automation:01GONE', autos)).toBe('automation:01GONE');
    expect(actorLabel('owner', autos)).toBe('owner');
  });
});

describe('history diff values (VM-380)', () => {
  it('multi-line strings show real lines, indented under the path; other values stay JSON', () => {
    expect(diffValueText(JSON.stringify('gross.\nB2B orders'))).toBe('"gross.\n    B2B orders"');
    expect(diffValueText(JSON.stringify('one line'))).toBe('"one line"');
    expect(diffValueText('3')).toBe('3');
    expect(diffValueText('["a\\nb"]')).toBe('["a\\nb"]');
    expect(diffValueText('"broken')).toBe('"broken');
  });
});

describe('task picker over every task (VM-698)', () => {
  const items = [
    { id: 'SHO-1', label: 'SHO-1 Checkout: apply VAT per country' },
    { id: 'SHO-300', label: 'SHO-300 Bulk task 297' },
    { id: 'SHO-301', label: 'SHO-301 Квартира: лічильники' },
  ];
  it('picks the linked item, the first without a link, and never the first for an unknown link', () => {
    expect(pickItem(items, 'SHO-300')).toEqual({ id: 'SHO-300', missing: false });
    expect(pickItem([{ ...items[1]!, alt: '01TASKULID' }], '01TASKULID')).toEqual({ id: 'SHO-300', missing: false });
    expect(pickItem(items, null)).toEqual({ id: 'SHO-1', missing: false });
    expect(pickItem(items, 'SHO-999')).toEqual({ id: null, missing: true });
    expect(pickItem([], null)).toEqual({ id: null, missing: false });
  });
  it('search matches every word of key and title, case-insensitively, and keeps the selected item', () => {
    expect(filterItems(items, 'bulk 297', null).map((i) => i.id)).toEqual(['SHO-300']);
    expect(filterItems(items, 'лічильники', null).map((i) => i.id)).toEqual(['SHO-301']);
    expect(filterItems(items, 'sho-30', 'SHO-1').map((i) => i.id)).toEqual(['SHO-1', 'SHO-300', 'SHO-301']);
    expect(filterItems(items, '  ', null)).toHaveLength(3);
  });

  // The audit's project: 422 tasks; the picker read the first 200 and fell back to SHO-1 for SHO-300.
  const project = { id: 'P1', slug: 'shop', name: 'Shop', status: 'active' } as Project;
  const tasks = Array.from({ length: 422 }, (_, i) => ({
    id: `T${i}`,
    key: `SHO-${422 - i}`,
    title: `Bulk task ${421 - i}`,
  }));
  const render = (id: string) => {
    const c = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    c.setQueryData(PROJECTS_KEY, [project]);
    c.setQueryData(boardKey('P1'), boardData(tasks as unknown as Task[]));
    return renderToString(
      <QueryClientProvider client={c}>
        <StaticRouter location={`/activity/history?entity=task&project=shop&id=${id}`}>
          <HistoryPage />
        </StaticRouter>
      </QueryClientProvider>,
    );
  };
  it('a link to a task past the first 200 opens that task; every task is an option, in key order', () => {
    const html = render('SHO-300');
    expect(html).toMatch(/<option value="SHO-300" selected="">SHO-300 Bulk task 299</);
    expect(html).toContain('Loading the history');
    expect(html.match(/<option value="SHO-/g)).toHaveLength(422);
    expect(html.indexOf('value="SHO-2"')).toBeLessThan(html.indexOf('value="SHO-10"'));
  });
  it('an unknown task id says not found and offers no versions or Revert', () => {
    const html = render('SHO-999');
    expect(html).toContain('Task SHO-999 not found');
    expect(html).toContain('SHO-999 (not found)');
    expect(html).not.toContain('task · SHO-1 ');
    expect(html).not.toContain('Revert');
  });
});

describe('a linked project the list does not have (VM-2544)', () => {
  const shop = { id: 'P1', slug: 'shop', name: 'Shop', status: 'active' } as Project;
  const render = (query: string, linked?: Project | null) => {
    const c = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    c.setQueryData(PROJECTS_KEY, [shop]);
    if (linked !== undefined) c.setQueryData(projectKey('gone'), linked);
    for (const id of ['P1', 'P9']) {
      c.setQueryData(versionsKey('project', id), pages([entry(2, { name: 'b' }), entry(1, { name: 'a' }, 'create')]));
    }
    return renderToString(
      <QueryClientProvider client={c}>
        <StaticRouter location={`/activity/history?${query}`}>
          <HistoryPage />
        </StaticRouter>
      </QueryClientProvider>,
    );
  };
  const gone = { id: 'P9', slug: 'gone', name: 'Hunt gone', status: 'deleted' } as Project;

  it('says it is in the trash or not found, for every kind of a project, without a Revert', () => {
    for (const kind of ['project', 'task', 'milestone']) {
      const trashed = render(`entity=${kind}&project=gone&id=HG-1`, gone);
      expect(trashed).toContain('Project Hunt gone is in the trash');
      expect(trashed).toContain('href="/projects?status=trash"');
      const unknown = render(`entity=${kind}&project=gone`, null);
      expect(unknown).toContain('Project gone not found');
      for (const html of [trashed, unknown, render(`entity=${kind}&project=gone`)]) {
        expect(html).not.toMatch(/Revert to|project · Shop|Shop has no/);
      }
    }
  });

  it('shows the internal project; without a project in the link, the first one', () => {
    const internal = { ...gone, name: 'Global controller', status: 'active' } as Project;
    expect(render('entity=project&project=gone', internal)).toContain('project · Global controller');
    expect(render('entity=project')).toContain('project · Shop');
    expect(render('entity=config&project=gone')).not.toContain('not found');
  });
});

describe('skills and pipelines (VM-2541)', () => {
  const project = { id: 'P1', slug: 'shop', name: 'Shop', status: 'active' } as Project;
  const render = (query: string) => {
    const c = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    c.setQueryData(PROJECTS_KEY, [project]);
    c.setQueryData(
      ['skills', 'list', 'history'],
      [
        { id: 'builtin:handoff', name: 'handoff', scope: 'builtin', project_id: null },
        { id: 'S1', name: 'deploy', scope: 'global', project_id: null },
        { id: 'S2', name: 'audit', scope: 'project', project_id: 'P1' },
      ],
    );
    c.setQueryData(['pipelines', 'list', 'all'], [{ id: 'L1', name: 'ship', project_id: 'P1' }]);
    for (const [kind, id] of [
      ['skill', 'S1'],
      ['pipeline', 'L1'],
    ] as const)
      c.setQueryData(
        versionsKey(kind, id),
        pages([
          { ...entry(2, { content: 'new' }), entity: kind },
          { ...entry(1, { content: 'old' }, 'create'), entity: kind },
        ]),
      );
    return renderToString(
      <QueryClientProvider client={c}>
        <StaticRouter location={`/activity/history?${query}`}>
          <HistoryPage />
        </StaticRouter>
      </QueryClientProvider>,
    );
  };

  it("a skill's link shows its versions, diff and Revert, not the global config", () => {
    const html = render('entity=skill&id=S1');
    expect(html).toContain('skill · deploy · Global');
    expect(html).toContain('- content: &quot;old&quot;');
    expect(html).toContain('+ content: &quot;new&quot;');
    expect(html).toContain('Revert to v1');
    expect(html).not.toContain('global layer');
    expect(html).not.toContain('handoff');
    expect(html).not.toContain('aria-label="Project"');
  });

  it("a pipeline's link shows its versions and links to the pipeline", () => {
    const html = render('entity=pipeline&id=L1');
    expect(html).toContain('pipeline · ship · Shop');
    expect(html).toContain('href="/projects/shop/automation/pipelines/ship"');
    expect(html).toContain('Revert to v1');
  });

  it('an unknown skill or entity type offers no Revert', () => {
    expect(render('entity=skill&id=S9')).toContain('Skill S9 not found');
    const html = render('entity=widget&id=1');
    expect(html).toContain('No history of');
    for (const h of [html, render('entity=skill&id=S9')]) expect(h).not.toMatch(/Revert to|global layer/);
    expect(historyKind(null)).toBe('config');
    expect(historyKind('widget')).toBeNull();
  });

  it('items carry their scope, by name', () => {
    const rows = [
      { id: '1', name: 'b', project_id: null },
      { id: '2', name: 'a', project_id: 'P1' },
    ];
    expect(scopedItems(rows, [project]).map((i) => i.label)).toEqual(['a · Shop', 'b · Global']);
  });
});

describe('more versions than one page (VM-2537)', () => {
  const at = (v: number, op: HistoryEntry['op'] = 'update') => entry(v, { data: { a: v, b: 1 } }, op);
  const render = (query: string, items: HistoryEntry[], next: string | null = null) => {
    const c = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    c.setQueryData(PROJECTS_KEY, []);
    c.setQueryData(versionsKey('config', 'global'), pages(items, next));
    return renderToString(
      <QueryClientProvider client={c}>
        <StaticRouter location={`/activity/history${query}`}>
          <HistoryPage />
        </StaticRouter>
      </QueryClientProvider>,
    );
  };

  it('offers the older ones; the oldest loaded version waits for the one before it', () => {
    const html = render('', [at(20), at(19), at(18)], 'c1');
    expect(html).toContain('Showing the newest 2 versions');
    expect(html).toContain('Load older');
    expect(html).toContain('>v19<');
    expect(html).not.toContain('>v18<');
    expect(listedVersions([at(2), at(1, 'create')], false)).toHaveLength(2);
    expect(render('', [at(2), at(1, 'create')])).not.toContain('Load older');
  });

  it('a linked version is never replaced by the newest one', () => {
    const loading = render('?v=3', [at(20), at(19), at(18)], 'c1');
    expect(loading).toContain('Loading older versions');
    expect(loading).not.toContain('Revert to');
    const unknown = render('?v=99', [at(20), at(19), at(18)], 'c1');
    expect(unknown).toContain('Version 99 is not in this history.');
    expect(unknown).not.toContain('Revert to');
    expect(render('?v=19', [at(20), at(19), at(18)], 'c1')).toContain('Revert to v18');
  });

  it('the oldest kept version does not list every field as added', () => {
    const html = render('?v=18', [at(19), at(18)]);
    expect(html).toContain('oldest kept version');
    expect(html).toContain('The version before this one is no longer kept');
    expect(html).not.toContain('+ a: 18');
    expect(html).not.toContain('Revert to');
  });
});

describe('history version sort (VM-1129)', () => {
  it('newest version first by default; by actor and by change', () => {
    const list = [
      { ...entry(3, {}), actor: 'run:B' },
      { ...entry(2, {}, 'update'), actor: 'owner' },
      { ...entry(1, {}, 'create'), actor: 'run:A' },
    ] as HistoryEntry[];
    const v = (key: string, dir: 'asc' | 'desc') =>
      sortRows(list, { key, dir }, VERSION_SORT_COLUMNS).map((h) => h.version);
    expect(v('time', 'desc')).toEqual([3, 2, 1]);
    expect(v('time', 'asc')).toEqual([1, 2, 3]);
    expect(v('actor', 'asc')).toEqual([2, 1, 3]);
    expect(v('change', 'asc')).toEqual([1, 3, 2]);
  });
});

describe('undo plan rows (VM-2074)', () => {
  const row = (label?: string) =>
    renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <UndoTarget entity="milestone" id="01M9WEJB4XV0Z7EXMZ5PTA1D6K" label={label} />
      </QueryClientProvider>,
    );

  it("names the item by the plan's label, the id only as its title", () => {
    const html = row('M0 · Hunt milestone v2');
    expect(html).toContain('>M0 · Hunt milestone v2</span>');
    expect(html).toContain('title="01M9WEJB4XV0Z7EXMZ5PTA1D6K"');
    expect(html).not.toContain('font-mono');
  });

  it('falls back to the raw id without a label (an older master)', () => {
    expect(row()).toContain('font-mono');
  });
});

describe('actors of an undo (VM-2645)', () => {
  it('offers the owner, everyone in the range and the present choice, each once', () => {
    const changed = [{ actor: 'run:1' }, { actor: 'owner' }, { actor: 'system' }];
    expect(undoActors(changed, 'owner')).toEqual(['owner', 'run:1', 'system']);
    // A shorter range without the chosen actor does not switch the choice.
    expect(undoActors([], 'run:1')).toEqual(['owner', 'run:1']);
  });
});

describe('undo of a previewed plan (VM-2543)', () => {
  afterEach(() => vi.restoreAllMocks());
  const since = '2026-12-23T10:00:00.000Z';
  const result = (plan: string, dry_run: boolean) => ({ plan, dry_run, items: [] });

  it('applies the plan of the preview over the same range', async () => {
    const spy = vi.spyOn(api.ops, 'undoHistory');
    spy.mockResolvedValueOnce(result('7.aa', true) as never).mockResolvedValueOnce(result('7.aa', false) as never);
    const done = await applyUndo('owner', await previewUndo('owner', since));
    expect(spy.mock.calls.map(([a]) => a.body)).toEqual([
      { actor: 'owner', since, dry_run: true },
      { actor: 'owner', since, plan: '7.aa', dry_run: false },
    ]);
    expect(done).toMatchObject({ dry_run: false, since });
    expect(done.changed).toBeUndefined();
  });

  it('shows the new plan when it has changed, and passes other errors on', async () => {
    const old = { ...result('7.aa', true), since };
    const spy = vi.spyOn(api.ops, 'undoHistory');
    spy
      .mockRejectedValueOnce(new ApiError(409, 'conflict', 'changed', { reason: 'plan_changed' }))
      .mockResolvedValueOnce(result('9.bb', true) as never);
    expect(await applyUndo('owner', old)).toMatchObject({ dry_run: true, plan: '9.bb', since, changed: true });
    const other = new ApiError(409, 'conflict', 'dangerous', { reason: 'dangerous_grant' });
    spy.mockRejectedValueOnce(other);
    await expect(applyUndo('owner', old)).rejects.toBe(other);
  });

  it('keeps the end of the range from the preview to the undo and to a new plan (VM-2846)', async () => {
    const until = '2026-12-23T11:00:00.000Z';
    const spy = vi.spyOn(api.ops, 'undoHistory');
    spy
      .mockResolvedValueOnce(result('7.aa', true) as never)
      .mockRejectedValueOnce(new ApiError(409, 'conflict', 'changed', { reason: 'plan_changed' }))
      .mockResolvedValueOnce(result('9.bb', true) as never);
    const plan = await applyUndo('owner', await previewUndo('owner', since, until));
    expect(plan).toMatchObject({ plan: '9.bb', since, until, changed: true });
    expect(spy.mock.calls.map(([a]) => a.body)).toEqual([
      { actor: 'owner', since, until, dry_run: true },
      { actor: 'owner', since, until, plan: '7.aa', dry_run: false },
      { actor: 'owner', since, until, dry_run: true },
    ]);
  });
});

describe('range of an undo (VM-2846)', () => {
  // Typed times are local; so is this clock.
  const now = new Date('2026-12-23T12:00').getTime();
  const span = (over: Partial<Parameters<typeof undoTimes>[0]> = {}) => ({
    range: '1h' as const,
    from: '',
    until: '',
    ...over,
  });
  const problem = (over: Partial<Parameters<typeof undoTimes>[0]>) => undoSpanProblems(span(over), now)[0]?.text;

  it('a preset counts back from now; typed times go out in UTC', () => {
    expect(undoTimes(span(), now)).toEqual({ since: new Date(now - 3_600_000).toISOString() });
    expect(undoTimes(span({ range: 'from', from: '2026-12-20T09:00', until: '2026-12-20T10:00' }), now)).toEqual({
      since: new Date('2026-12-20T09:00').toISOString(),
      until: new Date('2026-12-20T10:00').toISOString(),
    });
  });

  it('refuses a missing start, times in the future and an end before the start', () => {
    expect(problem({})).toBeUndefined();
    expect(problem({ until: '2026-12-23T11:30' })).toBeUndefined();
    expect(problem({ until: '2026-12-23T10:30' })).toBe('Until must be after the start of the range.');
    expect(problem({ until: '2026-12-23T12:30' })).toBe('Until is in the future.');
    expect(problem({ range: 'from' })).toBe('Pick the start of the range.');
    expect(problem({ range: 'from', from: '2026-12-24T09:00' })).toBe('From is in the future.');
  });

  it('offers Until in expert mode only, and nothing to a reader without the right', () => {
    const card = (scope: string) => renderBothModes(<UndoCard />, { seed: (qc) => qc.setQueryData(ME_KEY, { scope }) });
    const owner = card('owner');
    expect(owner.expert).toContain('Until (empty = now)');
    expect(owner.expert).toContain('From a time…');
    expect(owner.simple).not.toContain('Until');
    expect(owner.expert).not.toContain(NOT_ALLOWED);
    expect(card('run').expert).toContain(NOT_ALLOWED);
  });
});
