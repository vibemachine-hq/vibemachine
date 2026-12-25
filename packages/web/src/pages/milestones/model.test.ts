// Milestones (task 64): order, progress, status breakdown, form bodies, reorder plans, and the create / edit / check
// / reorder / delete flows through the real typed client against an in-memory fake master (If-Match, derived status).
import type { MilestoneView, Task, TaskStatus } from '@vibem/shared';
import { createClient, type FetchInit, type FetchLike } from '@vibem/shared/light';
import { describe, expect, it } from 'vitest';
import {
  breakdownByMilestone,
  checkMilestone,
  createMilestone,
  createMilestoneBody,
  currentOf,
  deleteMilestone,
  editMilestone,
  EMPTY_MILESTONE_FORM,
  findMilestone,
  loadMilestones,
  milestoneFormOf,
  milestonePatchBody,
  dropMilestone,
  dropPlan,
  groupMilestones,
  nothingLeft,
  tableSortOf,
  progressOf,
  segmentsFor,
  sortMilestones,
  tasksOf,
  upsertMilestones,
  validateMilestoneForm,
  type MilestoneClient,
} from './model.js';

const P = '01JPROJ0000000000000000001';

function ms(n: number, over: Partial<MilestoneView> = {}): MilestoneView {
  return {
    id: `01JMILE${String(n).padStart(19, '0')}`,
    version: 1,
    project_id: P,
    key: `M${n}`,
    title: `Milestone ${n}`,
    acceptance: [],
    order: n,
    status: 'open',
    checked: null,
    failed_check: null,
    progress: { total: 0, done: 0, cancelled: 0, open: 0 },
    ...over,
  };
}

function task(n: number, status: TaskStatus, milestone_id: string | null, priority = 2): Task {
  return {
    id: `01JTASK${String(n).padStart(19, '0')}`,
    key: `SH-${n}`,
    status,
    milestone_id,
    priority,
  } as unknown as Task;
}

describe('milestone list model (task 64)', () => {
  it('groups Current → Open, work left → Nothing left → Done; sorts inside the groups (VM-1443)', () => {
    const p = (total: number, done: number, cancelled = 0) => ({ total, done, cancelled, open: total - done });
    const list = [
      ms(1, { status: 'done', progress: p(2, 2) }),
      ms(2, { progress: p(3, 3) }),
      ms(3, { progress: p(4, 1) }),
      ms(4, { progress: p(0, 0) }),
      ms(5, { progress: p(8, 6) }),
      ms(6, { progress: p(3, 2, 1) }),
      ms(7, { progress: p(4, 3) }),
    ];
    const keys = (l: readonly MilestoneView[]) => l.map((m) => m.key);
    // M2 has nothing left (it waits for its check), so the current one is M3; M6 (2 of 2 counted) has nothing left too.
    const g = groupMilestones(list);
    expect(g.current?.key).toBe('M3');
    expect(keys(g.open)).toEqual(['M4', 'M5', 'M7']);
    expect(keys(g.check)).toEqual(['M2', 'M6']);
    expect(keys(g.done)).toEqual(['M1']);
    expect(nothingLeft(list[3]!)).toBe(false);
    // Progress: share done, highest first (M5 75 % = M7 75 % keep plan order, M4 none last).
    expect(keys(groupMilestones(list, 'progress').open)).toEqual(['M5', 'M7', 'M4']);
    // Done by: earliest finish first, none last.
    const due = (m: MilestoneView) => ({ M5: 30, M7: 10 })[m.key as 'M5' | 'M7'];
    expect(keys(groupMilestones(list, 'due', due).open)).toEqual(['M7', 'M5', 'M4']);
    // Only nothing-left ones open: the first is current.
    expect(groupMilestones([ms(1, { progress: p(1, 1) }), ms(2, { progress: p(1, 1) })]).current?.key).toBe('M1');
    expect(groupMilestones([ms(1, { status: 'done' })]).current).toBeUndefined();
    expect(tableSortOf(null)).toBe('order');
    expect(tableSortOf('due')).toBe('due');
    expect(tableSortOf('-key')).toBe('order');
  });

  it('sorts by order then key number; the current milestone is the first not done', () => {
    const list = [ms(10, { order: 2 }), ms(2, { order: 2 }), ms(1, { status: 'done', order: 1 })];
    expect(sortMilestones(list).map((m) => m.key)).toEqual(['M1', 'M2', 'M10']);
    expect(currentOf(list)?.key).toBe('M2');
    expect(currentOf([ms(1, { status: 'done' })])).toBeUndefined();
    expect(findMilestone(list, 'm10')?.key).toBe('M10');
    expect(findMilestone(list, list[1]!.id)?.key).toBe('M2');
    expect(findMilestone(list, null)).toBeUndefined();
  });

  it('progress leaves cancelled tasks out', () => {
    expect(progressOf(ms(1, { progress: { total: 5, done: 2, cancelled: 1, open: 2 } }))).toEqual({
      done: 2,
      total: 4,
      pct: 50,
    });
    expect(progressOf(ms(1))).toEqual({ done: 0, total: 0, pct: 0 });
  });

  it('breaks tasks down by status segment per milestone; falls back to the master counts while loading', () => {
    const a = ms(1).id;
    const tasks = [
      task(1, 'done', a),
      task(2, 'verified', a),
      task(3, 'review', a),
      task(4, 'in_progress', a),
      task(5, 'blocked', a),
      task(6, 'ready', a),
      task(7, 'waiting', a),
      task(8, 'cancelled', a),
      task(9, 'backlog', null),
    ];
    const b = breakdownByMilestone(tasks);
    expect(b.get(a)).toEqual({ done: 1, verified: 1, review: 1, in_progress: 1, blocked: 1, todo: 2 });
    expect(b.get('none')).toEqual({ done: 0, verified: 0, review: 0, in_progress: 0, blocked: 0, todo: 1 });
    const segs = segmentsFor(ms(1), b.get(a));
    expect(segs.map((s) => s.key)).toEqual(['done', 'verified', 'review', 'in_progress', 'blocked', 'todo']);
    expect(segs[0]!.pct).toBeCloseTo(100 / 7);
    const loading = segmentsFor(ms(1, { progress: { total: 4, done: 1, cancelled: 0, open: 3 } }), undefined);
    expect(loading.filter((s) => s.count).map((s) => [s.key, s.count])).toEqual([
      ['done', 1],
      ['todo', 3],
    ]);
    // Detail list: active work first, done and cancelled last.
    expect(tasksOf(tasks, a).map((t) => t.status)).toEqual([
      'in_progress',
      'review',
      'verified',
      'blocked',
      'waiting',
      'ready',
      'done',
      'cancelled',
    ]);
  });

  it('form bodies: create appends after the last order; patch only carries changes', () => {
    const list = [ms(1), ms(2, { order: 7 })];
    expect(createMilestoneBody({ key: ' m3 ', title: ' Ship ', acceptance: 'a\n\n b ' }, list)).toEqual({
      key: 'M3',
      title: 'Ship',
      acceptance: ['a', 'b'],
      order: 8,
    });
    expect(createMilestoneBody({ ...EMPTY_MILESTONE_FORM, title: 'First' }, [])).toEqual({ title: 'First' });
    const before = milestoneFormOf(ms(1, { acceptance: ['x', 'y'] }));
    expect(milestonePatchBody(before, before)).toEqual({});
    expect(milestonePatchBody(before, { ...before, acceptance: 'x\ny\n' })).toEqual({});
    expect(milestonePatchBody(before, { ...before, title: 'New', acceptance: 'x' })).toEqual({
      title: 'New',
      acceptance: ['x'],
    });
    expect(validateMilestoneForm({ ...EMPTY_MILESTONE_FORM, title: ' ' })).toContain('required');
    expect(validateMilestoneForm({ key: 'X1', title: 't', acceptance: '' })).toContain('M followed by a number');
    expect(validateMilestoneForm({ key: 'm1', title: 't', acceptance: '' }, ['M1'])).toContain('already exists');
    expect(validateMilestoneForm({ key: '', title: 'Мілстоун', acceptance: '' })).toBeNull();
  });

  it('a drop reorders the group in its plan slots and renumbers only what changes (VM-1443)', () => {
    // Plan: M1 (current) M2 M3 (nothing left) M4 M5; the open group is M2, M4, M5.
    const list = [ms(1), ms(2), ms(3), ms(4), ms(5)];
    const group = [list[1]!.id, list[3]!.id, list[4]!.id];
    const plan = (id: string, index: number) => dropPlan(list, group, id, index).map((x) => [x.milestone.key, x.order]);
    // M5 to the top of the group: it takes M2's slot, M2 M4 move down; M1 and M3 keep theirs.
    expect(plan(list[4]!.id, 0)).toEqual([
      ['M5', 2],
      ['M2', 4],
      ['M4', 5],
    ]);
    expect(plan(list[1]!.id, 1)).toEqual([
      ['M4', 2],
      ['M2', 4],
    ]);
    expect(plan(list[1]!.id, 0)).toEqual([]);
    expect(plan(list[4]!.id, 9)).toEqual([]);
    expect(dropPlan(list, group, list[0]!.id, 1)).toEqual([]);
    // Ties are renumbered 1…n.
    const ties = [ms(1, { order: 0 }), ms(2, { order: 0 })];
    expect(dropPlan(ties, [ties[0]!.id, ties[1]!.id], ties[0]!.id, 1).map((x) => [x.milestone.key, x.order])).toEqual([
      ['M2', 1],
      ['M1', 2],
    ]);
    expect(upsertMilestones([ms(1), ms(2)], [ms(2, { title: 'x' }), ms(3)]).map((m) => m.title)).toEqual([
      'Milestone 1',
      'x',
      'Milestone 3',
    ]);
  });
});

/** A fake master for the milestone routes (API.md "Tasks and milestones", SPEC §4.4), written from the docs. */
function fakeMaster(tasks: Task[] = []) {
  const list: MilestoneView[] = [];
  const calls: { method: string; path: string; ifMatch?: string; body?: unknown }[] = [];
  const res = (status: number, data: unknown) => ({
    status,
    ok: status < 300,
    statusText: '',
    text: async () => JSON.stringify(data),
  });
  const err = (status: number, code: string, message: string, details?: unknown) =>
    res(status, { error: { code, message, details } });
  const find = (ref: string) => list.find((m) => m.id === ref || m.key === ref.toUpperCase());
  const view = (m: MilestoneView): MilestoneView => {
    const mine = tasks.filter((t) => t.milestone_id === m.id);
    const done = mine.filter((t) => t.status === 'done').length;
    const cancelled = mine.filter((t) => t.status === 'cancelled').length;
    const open = mine.length - done - cancelled;
    return {
      ...m,
      progress: { total: mine.length, done, cancelled, open },
      status: open === 0 && m.checked ? 'done' : 'open',
    };
  };
  const write = (m: MilestoneView, patch: Partial<MilestoneView>) => {
    const next = view({ ...m, ...patch, version: m.version + 1 });
    list[list.indexOf(m)] = next;
    return next;
  };
  const fetch: FetchLike = async (url: string, init: FetchInit) => {
    const path = url.replace(/^.*\/api\/v1/, '').split('?')[0]!;
    const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    const ifMatch = init.headers['if-match'];
    calls.push({ method: init.method, path, ...(ifMatch ? { ifMatch } : {}), ...(body ? { body } : {}) });
    const stale = (m: MilestoneView) => ifMatch !== undefined && ifMatch !== `"${m.version}"`;
    let r: RegExpExecArray | null;
    if (/^\/projects\/[^/]+\/milestones$/.test(path)) {
      if (init.method === 'GET') {
        const q = new URLSearchParams(url.split('?')[1]);
        const [from, limit] = [Number(q.get('cursor') ?? 0), Number(q.get('limit'))];
        const next = from + limit < list.length ? String(from + limit) : null;
        return res(200, { items: sortMilestones(list.map(view)).slice(from, from + limit), next_cursor: next });
      }
      const b = body as { key?: string; title: string; acceptance?: string[]; order?: number };
      const n = list.length ? Math.max(...list.map((m) => Number(m.key.slice(1)))) + 1 : 1;
      const key = b.key ?? `M${n}`;
      if (find(key)) return err(409, 'conflict', `milestone ${key} already exists`);
      const m = view(
        ms(Number(key.slice(1)), {
          key,
          title: b.title,
          acceptance: b.acceptance ?? [],
          ...(b.order !== undefined ? { order: b.order } : {}),
        }),
      );
      list.push(m);
      return res(201, m);
    }
    if ((r = /^\/projects\/([^/]+)\/milestones\/([^/]+)(\/check)?$/.exec(path))) {
      const m = find(r[2]!);
      if (!m) return err(404, 'not_found', 'milestone not found');
      if (stale(m)) return err(409, 'version_conflict', 'stale version', { current: m });
      if (r[3] && init.method === 'POST') {
        const b = body as { passed: boolean; note?: string };
        return res(
          200,
          write(m, { checked: b.passed ? { at: new Date().toISOString(), by: 'owner', note: b.note ?? null } : null }),
        );
      }
      if (init.method === 'PATCH') {
        const b = body as Partial<MilestoneView>;
        return res(200, write(m, { ...b, ...(b.acceptance ? { checked: null } : {}) }));
      }
      if (init.method === 'DELETE') {
        list.splice(list.indexOf(m), 1);
        return res(200, { ok: true });
      }
    }
    return err(404, 'not_found', `no route ${init.method} ${path}`);
  };
  const client = createClient({ baseUrl: 'http://master.test', fetch, idempotencyKeys: 'auto' }) as MilestoneClient;
  return { client, list, calls };
}

describe('milestone flows against a fake master (task 64)', () => {
  it('loads every milestone, not only the first page (VM-2707)', async () => {
    const { client, list } = fakeMaster([]);
    for (let n = 1; n <= 1005; n++) list.push(ms(n, { order: n }));
    const all = await loadMilestones(P, client);
    expect(all).toHaveLength(1005);
    expect(all.at(-1)!.key).toBe('M1005');
  });

  it('creates, edits with If-Match, checks the acceptance (done when its tasks are done), reorders and deletes', async () => {
    const tasks: Task[] = [];
    const { client, calls } = fakeMaster(tasks);
    const m1 = await createMilestone(
      P,
      { ...EMPTY_MILESTONE_FORM, title: 'MVP', acceptance: 'Login works' },
      [],
      client,
    );
    expect(m1).toMatchObject({ key: 'M1', acceptance: ['Login works'], status: 'open' });
    const m2 = await createMilestone(P, { ...EMPTY_MILESTONE_FORM, title: 'Платежі' }, [m1], client);
    expect(calls.at(-1)!.body).toEqual({ title: 'Платежі', order: 2 });

    const edited = await editMilestone(m1, milestoneFormOf(m1), { ...milestoneFormOf(m1), title: 'MVP v1' }, client);
    expect(edited).toMatchObject({ title: 'MVP v1', version: 2 });
    expect(calls.at(-1)).toMatchObject({ method: 'PATCH', ifMatch: '"1"', body: { title: 'MVP v1' } });
    const n = calls.length;
    expect(await editMilestone(edited, milestoneFormOf(edited), milestoneFormOf(edited), client)).toBe(edited);
    expect(calls.length).toBe(n);
    // A stale write is refused with the current milestone.
    const stale = await editMilestone(m1, milestoneFormOf(m1), { ...milestoneFormOf(m1), title: 'x' }, client).catch(
      (e: unknown) => e,
    );
    expect(stale).toMatchObject({ status: 409, code: 'version_conflict', details: { current: { version: 2 } } });

    tasks.push(task(1, 'done', m1.id), task(2, 'cancelled', m1.id));
    const checked = await checkMilestone(edited, true, ' all green ', client);
    expect(checked).toMatchObject({ status: 'done', checked: { by: 'owner', note: 'all green' }, version: 3 });
    expect(calls.at(-1)).toMatchObject({ path: `/projects/${P}/milestones/${m1.id}/check`, ifMatch: '"2"' });
    const failed = await checkMilestone(checked, false, '', client);
    expect(failed).toMatchObject({ status: 'open', checked: null });
    expect(calls.at(-1)!.body).toEqual({ passed: false });

    const all = await loadMilestones(P, client);
    expect(all.map((m) => m.key)).toEqual(['M1', 'M2']);
    const moved = await dropMilestone(all, [m1.id, m2.id], m2.id, 0, client);
    expect(moved.map((m) => [m.key, m.order])).toEqual([
      ['M2', 1],
      ['M1', 2],
    ]);
    expect((await loadMilestones(P, client)).map((m) => m.key)).toEqual(['M2', 'M1']);

    const latest = (await loadMilestones(P, client)).find((m) => m.key === 'M1')!;
    await deleteMilestone(latest, client);
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', ifMatch: `"${latest.version}"` });
    expect((await loadMilestones(P, client)).map((m) => m.key)).toEqual(['M2']);
  });
});
