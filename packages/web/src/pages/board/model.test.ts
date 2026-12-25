// Task board (task 63): status moves, filters, form bodies, and the create / edit / move flows end to end through
// the real typed client against an in-memory fake master (status machine of API.md "Status actions", If-Match).
import { QueryClient } from '@tanstack/react-query';
import type { LaneView, Task, TaskStatus } from '@vibem/shared';
import { createClient, type FetchInit, type FetchLike } from '@vibem/shared/light';
import { describe, expect, it } from 'vitest';
import {
  actOnTask,
  boardColumns,
  columnOfStatus,
  columnViews,
  doneSince,
  DEFAULT_PREFS,
  laneSaved,
  lanesKey,
  withSavedLane,
  dropFor,
  landingIndex,
  moveTargets,
  neighbourZone,
  ownerWaitNote,
  ownerWaits,
  parsePrefs,
  phoneColumn,
  phoneGroups,
  barActions,
  toggleCollapsed,
  waitingAge,
  zonesOf,
  clearedFilters,
  isFiltered,
  createBody,
  createTask,
  duplicateCandidates,
  editTask,
  EMPTY_FORM,
  formDirty,
  formOf,
  groupByStatus,
  legalActions,
  loadBoard,
  matchesFilter,
  moveFor,
  moveTask,
  NO_FILTER,
  parseFilter,
  patchBody,
  sourceLabel,
  taskFlags,
  mergedFlag,
  allCycles,
  activeFilters,
  validateForm,
  formProblem,
  type BoardClient,
} from './model.js';

const P = '01JPROJ0000000000000000001';

function task(over: Partial<Task> = {}): Task {
  return {
    id: '01JTASK0000000000000000001',
    version: 1,
    key: 'SH-1',
    project_id: P,
    title: 'Checkout',
    description: '',
    acceptance: [],
    type: 'feature',
    status: 'ready',
    source: 'owner',
    untrusted: false,
    external_url: null,
    trust_approved_by: null,
    priority: 2,
    size: 'M',
    milestone_id: null,
    parent_id: null,
    for_task_id: null,
    allow_tasks: false,
    depends_on: [],
    labels: [],
    mode: 'any',
    requirements: {},
    model_override: {},
    run_profile: null,
    owner_review: false,
    attempts: 0,
    max_attempts: 3,
    handoff: null,
    assumptions: [],
    waiting_on: null,
    created_by: 'owner',
    created_at: '2026-11-26T10:00:00.000Z',
    updated_at: '2026-11-26T10:00:00.000Z',
    started_at: null,
    done_at: null,
    ...over,
  };
}

/**
 * A fake master for the task routes. Its status machine is written from API.md (owner rules), independently of the
 * board's table, so a mismatch between what the board offers and what the master accepts fails a test.
 */
function fakeMaster() {
  const tasks: Task[] = [];
  const calls: { method: string; path: string; ifMatch?: string; body?: unknown }[] = [];
  let seq = 0;
  const OPEN: TaskStatus[] = ['backlog', 'ready', 'in_progress', 'review', 'verified', 'blocked', 'waiting'];
  const rules: Record<string, { from: TaskStatus[]; to: (t: Task) => Partial<Task> }> = {
    start: { from: ['ready'], to: () => ({ status: 'in_progress' }) },
    review: { from: ['in_progress'], to: () => ({ status: 'review' }) },
    verify: { from: ['review'], to: (t) => ({ status: t.owner_review ? 'verified' : 'done' }) },
    done: { from: OPEN, to: () => ({ status: 'done' }) },
    reject: {
      from: ['review', 'verified'],
      to: (t) => ({ status: t.attempts + 1 >= t.max_attempts ? 'blocked' : 'ready', attempts: t.attempts + 1 }),
    },
    block: { from: OPEN.filter((s) => s !== 'blocked'), to: () => ({ status: 'blocked' }) },
    reopen: {
      from: ['backlog', 'in_progress', 'review', 'verified', 'done', 'blocked', 'waiting', 'cancelled'],
      to: () => ({ status: 'ready' }),
    },
    unready: { from: ['ready'], to: () => ({ status: 'backlog' }) },
    cancel: { from: OPEN, to: () => ({ status: 'cancelled' }) },
  };
  const res = (status: number, data: unknown) => ({
    status,
    ok: status < 300,
    statusText: '',
    text: async () => JSON.stringify(data),
  });
  const err = (status: number, code: string, message: string, details?: unknown) =>
    res(status, { error: { code, message, details } });
  const find = (ref: string) => tasks.find((t) => t.id === ref || t.key === ref.toUpperCase());
  const write = (t: Task, patch: Partial<Task>): Task => {
    const next = { ...t, ...patch, version: t.version + 1, updated_at: new Date().toISOString() };
    tasks[tasks.indexOf(t)] = next;
    return next;
  };
  const fetch: FetchLike = async (url: string, init: FetchInit) => {
    const path = url.replace(/^.*\/api\/v1/, '').split('?')[0]!;
    const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    const ifMatch = init.headers['if-match'];
    calls.push({ method: init.method, path, ...(ifMatch ? { ifMatch } : {}), ...(body ? { body } : {}) });
    const stale = (t: Task) => ifMatch !== undefined && ifMatch !== `"${t.version}"`;
    let m: RegExpExecArray | null;
    if ((m = /^\/projects\/([^/]+)\/tasks$/.exec(path))) {
      if (init.method === 'GET')
        return res(200, { items: tasks.filter((t) => t.project_id === m![1]), next_cursor: null });
      const b = body as Partial<Task> & { title: string; parent_id?: string; depends_on?: string[] };
      if (b.status && b.status !== 'ready' && b.status !== 'backlog') return err(400, 'validation_failed', 'status');
      const deps = (b.depends_on ?? []).map((d) => find(d)?.id);
      if (deps.some((d) => !d)) return err(400, 'validation_failed', 'unknown dependency');
      seq += 1;
      const t = task({
        ...b,
        id: `01JTASK${String(seq).padStart(19, '0')}`,
        key: `SH-${seq}`,
        project_id: m[1]!,
        depends_on: deps as string[],
        parent_id: b.parent_id ? (find(b.parent_id)?.id ?? null) : null,
        status: b.status ?? 'ready',
      });
      tasks.push(t);
      return res(201, t);
    }
    if ((m = /^\/tasks\/([^/]+)$/.exec(path)) && init.method === 'PATCH') {
      const t = find(m[1]!);
      if (!t) return err(404, 'not_found', 'task not found');
      if (stale(t)) return err(409, 'version_conflict', `stale version`, { current: t });
      const b = { ...body } as Partial<Task>;
      if ('status' in b) return err(400, 'validation_failed', 'status changes go through actions');
      if (b.depends_on) b.depends_on = b.depends_on.map((d) => find(d)?.id ?? d);
      return res(200, write(t, b));
    }
    if ((m = /^\/tasks\/([^/]+)\/([a-z]+)$/.exec(path)) && init.method === 'POST') {
      const t = find(m[1]!);
      const rule = rules[m[2]!];
      if (!t || !rule) return err(404, 'not_found', 'not found');
      if (stale(t)) return err(409, 'version_conflict', 'stale version', { current: t });
      if (!rule.from.includes(t.status)) {
        return err(409, 'invalid_transition', `cannot ${m[2]} a task that is ${t.status}`);
      }
      const note = (body as { note?: string } | undefined)?.note;
      return res(200, write(t, { ...rule.to(t), ...(m[2] === 'reject' && note ? { handoff: note } : {}) }));
    }
    return err(404, 'not_found', `no route ${init.method} ${path}`);
  };
  const client = createClient({ baseUrl: 'http://master.test', fetch, idempotencyKeys: 'auto' }) as BoardClient;
  return { client, tasks, calls };
}

describe('status moves (task 63)', () => {
  it('each column has exactly one way in, following the status machine', () => {
    expect(moveFor(task({ status: 'ready' }), 'in_progress')).toEqual({ ok: true, action: 'start', note: false });
    expect(moveFor(task({ status: 'in_progress' }), 'review')).toMatchObject({ ok: true, action: 'review' });
    expect(moveFor(task({ status: 'review' }), 'done')).toMatchObject({ ok: true, action: 'done' });
    expect(moveFor(task({ status: 'review', owner_review: true }), 'verified')).toMatchObject({ action: 'verify' });
    expect(moveFor(task({ status: 'done' }), 'ready')).toMatchObject({ ok: true, action: 'reopen' });
    expect(moveFor(task({ status: 'ready' }), 'blocked')).toEqual({ ok: true, action: 'block', note: true });
    expect(moveFor(task({ status: 'blocked' }), 'cancelled')).toMatchObject({ ok: true, action: 'cancel' });
  });

  it('refuses illegal drops with a reason', () => {
    const no = (from: TaskStatus, to: TaskStatus, over: Partial<Task> = {}) => {
      const m = moveFor(task({ status: from, ...over }), to);
      expect(m.ok, `${from} → ${to}`).toBe(false);
      return m.ok ? '' : m.reason;
    };
    expect(no('backlog', 'in_progress')).toContain('cannot go to in progress');
    expect(no('ready', 'review')).toBeTruthy();
    expect(no('done', 'blocked')).toBeTruthy();
    expect(no('cancelled', 'done')).toBeTruthy();
    expect(no('in_progress', 'backlog')).toContain('Only ready tasks');
    // Ready → backlog by dragging below the divider (task 542).
    expect(moveFor(task({ status: 'ready' }), 'backlog')).toEqual({ ok: true, action: 'unready', note: false });
    expect(no('ready', 'waiting')).toContain('cross-project');
    expect(no('review', 'verified')).toContain('owner review');
    expect(no('ready', 'ready')).toContain('Already');
  });

  it('drawer actions: what the owner may do now; verify only with owner review', () => {
    expect(legalActions(task({ status: 'ready' }))).toEqual(['start', 'done', 'unready', 'block', 'cancel']);
    expect(legalActions(task({ status: 'review' }))).toEqual(['done', 'reject', 'reopen', 'block', 'cancel']);
    expect(legalActions(task({ status: 'review', owner_review: true }))).toContain('verify');
    expect(legalActions(task({ status: 'done' }))).toEqual(['reopen']);
    expect(legalActions(task({ status: 'cancelled' }))).toEqual(['reopen']);
  });

  it('every move the board offers is accepted by the master, every one it refuses would be rejected', async () => {
    const statuses: TaskStatus[] = [
      'backlog',
      'ready',
      'in_progress',
      'review',
      'verified',
      'done',
      'blocked',
      'waiting',
      'cancelled',
    ];
    for (const from of statuses) {
      for (const to of statuses) {
        for (const owner_review of [false, true]) {
          const m = moveFor(task({ status: from, owner_review }), to);
          if (!m.ok) continue;
          const { client, tasks } = fakeMaster();
          tasks.push(task({ status: from, owner_review }));
          const moved = await moveTask(tasks[0]!, to, 'note', client);
          expect(moved.status, `${from} → ${to} (${m.action})`).toBe(to);
        }
      }
    }
  });
});

describe('cards, columns and filters (task 63)', () => {
  it('flags: blocked, waiting, rejected, owner review', () => {
    expect(taskFlags(task({ status: 'blocked' })).map((f) => f.label)).toEqual(['blocked']);
    expect(taskFlags(task({ status: 'waiting' })).map((f) => f.label)).toEqual(['waiting']);
    expect(taskFlags(task({ attempts: 1 })).map((f) => f.label)).toEqual(['rejected ×1']);
    expect(taskFlags(task({ attempts: 3, status: 'blocked' })).map((f) => f.label)).toContain('rejected (max)');
    expect(taskFlags(task({ owner_review: true })).map((f) => f.label)).toEqual(['owner review']);
    expect(taskFlags(task({ owner_review: true, attempts: 2, status: 'done' }))).toEqual([]);
    // Untrusted external content (VM-844): red until approved, then yellow.
    expect(taskFlags(task({ untrusted: true }))).toEqual([{ label: 'untrusted', tone: 'red' }]);
    expect(taskFlags(task({ untrusted: true, trust_approved_by: 'owner' }))).toEqual([
      { label: 'untrusted', tone: 'yellow' },
    ]);
  });

  it('groups by status, ordered by priority then key number', () => {
    const g = groupByStatus([
      task({ id: 'a', key: 'SH-10', priority: 2 }),
      task({ id: 'b', key: 'SH-9', priority: 2 }),
      task({ id: 'c', key: 'SH-11', priority: 0 }),
      task({ id: 'd', key: 'SH-1', status: 'done' }),
    ]);
    expect(g.get('ready')!.map((t) => t.key)).toEqual(['SH-11', 'SH-9', 'SH-10']);
    expect(g.get('done')!.map((t) => t.key)).toEqual(['SH-1']);
    expect(g.get('waiting')).toEqual([]);
  });

  it('URL filters: milestone, source kind, label, mode, text; cancelled hidden unless asked', () => {
    const f = parseFilter(new URLSearchParams('milestone=M1ID&source=project&label=ui&mode=dev&q=vat'));
    expect(f).toEqual({
      milestone: 'M1ID',
      source: 'project',
      label: 'ui',
      mode: 'dev',
      type: null,
      q: 'vat',
      stuck: false,
      showCancelled: false,
      cycle: null,
    });
    expect(parseFilter(new URLSearchParams('source=bogus&mode=x')).source).toBeNull();
    const t = task({
      milestone_id: 'M1ID',
      source: 'project:01JX',
      labels: ['ui'],
      mode: 'dev',
      title: 'Apply VAT per country',
    });
    expect(matchesFilter(t, f)).toBe(true);
    expect(matchesFilter({ ...t, labels: [] }, f)).toBe(false);
    expect(matchesFilter(task(), { ...NO_FILTER, milestone: 'none' })).toBe(true);
    expect(matchesFilter(t, { ...NO_FILTER, milestone: 'none' })).toBe(false);
    expect(matchesFilter(task({ status: 'cancelled' }), NO_FILTER)).toBe(false);
    expect(matchesFilter(task({ status: 'cancelled' }), { ...NO_FILTER, showCancelled: true })).toBe(true);
    expect(matchesFilter(task({ key: 'SH-42' }), { ...NO_FILTER, q: 'sh-42' })).toBe(true);
    // Task type (VM-224): research tasks only; an unknown type is ignored.
    const research = parseFilter(new URLSearchParams('type=research'));
    expect(research.type).toBe('research');
    expect(isFiltered(research)).toBe(true);
    expect(parseFilter(new URLSearchParams('type=nope')).type).toBeNull();
    expect(matchesFilter(task({ type: 'research' }), research)).toBe(true);
    expect(matchesFilter(task({ type: 'feature' }), research)).toBe(false);
    expect(clearedFilters(new URLSearchParams('type=research&view=list')).toString()).toBe('view=list');
    expect(sourceLabel('project:01JX', () => 'shop')).toBe('project:shop');
    expect(sourceLabel('agent')).toBe('agent');
  });
});

describe('clear filters (task 336)', () => {
  it('removes every filter at once and keeps view, open task and cancelled', () => {
    const params = new URLSearchParams(
      'view=list&milestone=m1&source=agent&label=ui&mode=dev&q=cart&cancelled=1&task=SH-1',
    );
    expect(isFiltered(parseFilter(params))).toBe(true);
    const next = clearedFilters(params);
    expect(isFiltered(parseFilter(next))).toBe(false);
    expect(next.toString()).toBe('view=list&cancelled=1&task=SH-1');
    expect(params.get('milestone')).toBe('m1');
  });
});

describe('task form (task 63)', () => {
  it('formDirty: any changed field counts, only spaces do not (VM-2529)', () => {
    expect(formDirty(EMPTY_FORM, { ...EMPTY_FORM })).toBe(false);
    expect(formDirty(EMPTY_FORM, { ...EMPTY_FORM, description: ' \n' })).toBe(false);
    expect(formDirty(EMPTY_FORM, { ...EMPTY_FORM, title: 'x' })).toBe(true);
    expect(formDirty(EMPTY_FORM, { ...EMPTY_FORM, priority: 1 })).toBe(true);
    const profile = { ...EMPTY_FORM.run_profile, model: 'm' };
    expect(formDirty(EMPTY_FORM, { ...EMPTY_FORM, run_profile: profile })).toBe(true);
    const edited = { ...EMPTY_FORM, title: 'Pay' };
    expect(formDirty(edited, { ...edited, title: '' })).toBe(true);
  });

  it('create body: trimmed title, acceptance lines, labels, keys; owner source', () => {
    const body = createBody({
      ...EMPTY_FORM,
      title: '  Ship it ',
      acceptance: 'one\n\n two \n',
      labels: 'ui, api, ui,',
      depends_on: 'SH-1, sh-2',
      status: 'backlog',
    });
    expect(body).toEqual({
      title: 'Ship it',
      type: 'feature',
      priority: 2,
      mode: 'any',
      status: 'backlog',
      source: 'owner',
      owner_review: false,
      acceptance: ['one', 'two'],
      labels: ['ui', 'api'],
      depends_on: ['SH-1', 'sh-2'],
    });
    expect(validateForm({ ...EMPTY_FORM, title: ' ' })).toContain('required');
    expect(validateForm({ ...EMPTY_FORM, title: 'x', labels: 'a'.repeat(51) })).toContain('50');
    expect(validateForm({ ...EMPTY_FORM, title: 'x', max_attempts: 0 })).toContain('Max attempts');
    expect(validateForm({ ...EMPTY_FORM, title: 'x' })).toBeNull();
    expect(formProblem({ ...EMPTY_FORM, title: '' })?.field).toBe('title');
    expect(formProblem({ ...EMPTY_FORM, title: 'x'.repeat(201) })?.field).toBe('title');
    expect(formProblem({ ...EMPTY_FORM, title: 'x', labels: 'a'.repeat(51) })?.field).toBe('labels');
    expect(formProblem({ ...EMPTY_FORM, title: 'x', max_attempts: 0 })?.field).toBe('max_attempts');
  });

  it('patch body carries only changed fields; milestone cleared as null', () => {
    const before = formOf(task({ milestone_id: 'M1', labels: ['a'], acceptance: ['x'] }));
    expect(patchBody(before, before)).toEqual({});
    expect(patchBody(before, { ...before, title: 'New', milestone_id: '', labels: 'a, b', priority: 0 })).toEqual({
      title: 'New',
      milestone_id: null,
      labels: ['a', 'b'],
      priority: 0,
    });
  });

  it('paths (VM-1643): one glob per line in the form; created and patched only when changed', () => {
    expect(createBody({ ...EMPTY_FORM, title: 'x', paths: ' packages/{web,cli}/** \n\ndocs/SPEC.md' }).paths).toEqual([
      'packages/{web,cli}/**',
      'docs/SPEC.md',
    ]);
    expect(createBody({ ...EMPTY_FORM, title: 'x' })).not.toHaveProperty('paths');
    const before = formOf(task({ paths: ['docs/SPEC.md'] }));
    expect(before.paths).toBe('docs/SPEC.md');
    expect(patchBody(before, { ...before, paths: 'docs/SPEC.md\n' })).toEqual({});
    expect(patchBody(before, { ...before, paths: '' })).toEqual({ paths: [] });
  });

  it('paths: commas separate globs too, but not inside braces (VM-2532)', () => {
    const of = (paths: string) => createBody({ ...EMPTY_FORM, title: 'x', paths }).paths;
    expect(of('src/**, docs/*.md')).toEqual(['src/**', 'docs/*.md']);
    expect(of('packages/{web,{cli,node}}/src/**,docs/*.md,\n')).toEqual([
      'packages/{web,{cli,node}}/src/**',
      'docs/*.md',
    ]);
    expect(of('a/{b,c\nd,e')).toEqual(['a/{b,c', 'd', 'e']);
    const before = formOf(task({ paths: ['packages/{web,cli}/**'] }));
    expect(patchBody(before, { ...before, title: 'New' })).toEqual({ title: 'New' });
    expect(patchBody(before, { ...before, paths: 'src/**, docs/*.md' })).toEqual({ paths: ['src/**', 'docs/*.md'] });
  });

  it('run profile (VM-1913): created when set, patched when changed, cleared with null', () => {
    const profile = { account: 'provider:claude', model: 'opus', effort: 'high' as const, allow_fallback: false };
    expect(createBody({ ...EMPTY_FORM, title: 'x' })).not.toHaveProperty('run_profile');
    expect(
      createBody({ ...EMPTY_FORM, title: 'x', run_profile: { ...EMPTY_FORM.run_profile, ...profile } }).run_profile,
    ).toEqual(profile);
    const before = formOf(task({ run_profile: profile }));
    expect(before.run_profile).toEqual(profile);
    expect(patchBody(before, { ...before, run_profile: { ...before.run_profile, model: ' opus ' } })).toEqual({});
    expect(patchBody(before, { ...before, run_profile: { ...before.run_profile, effort: '' } })).toEqual({
      run_profile: { account: 'provider:claude', model: 'opus', allow_fallback: false },
    });
    expect(patchBody(before, { ...before, run_profile: EMPTY_FORM.run_profile })).toEqual({ run_profile: null });
  });

  it('verification (VM-1746): created when given, patched when changed, cleared with null', () => {
    expect(createBody({ ...EMPTY_FORM, title: 'x', verification: ' run x.sh ' }).verification).toBe('run x.sh');
    expect(createBody({ ...EMPTY_FORM, title: 'x' })).not.toHaveProperty('verification');
    const before = formOf(task({ verification: 'run x.sh' }));
    expect(before.verification).toBe('run x.sh');
    expect(patchBody(before, { ...before, verification: 'run x.sh ' })).toEqual({});
    expect(patchBody(before, { ...before, verification: '' })).toEqual({ verification: null });
  });

  it('test run (VM-2736): by type sends nothing, a choice is created and patched, back to by type is null', () => {
    expect(createBody({ ...EMPTY_FORM, title: 'x' })).not.toHaveProperty('test_verification');
    expect(createBody({ ...EMPTY_FORM, title: 'x', test_run: 'if-needed' }).test_verification).toBe(false);
    expect(createBody({ ...EMPTY_FORM, title: 'x', test_run: 'always' }).test_verification).toBe(true);
    const before = formOf(task({ test_verification: false }));
    expect(before.test_run).toBe('if-needed');
    expect(patchBody(before, before)).toEqual({});
    expect(patchBody(before, { ...before, test_run: 'always' })).toEqual({ test_verification: true });
    expect(patchBody(before, { ...before, test_run: '' })).toEqual({ test_verification: null });
    expect(formOf(task({})).test_run).toBe('');
  });
});

describe('create / edit / move flows against a fake master (task 63)', () => {
  it('creates a task, edits it with If-Match, moves it across the board to done', async () => {
    const { client, tasks, calls } = fakeMaster();
    const dep = await createTask(P, { ...EMPTY_FORM, title: 'Schema' }, client);
    const created = await createTask(
      P,
      { ...EMPTY_FORM, title: 'Checkout: apply VAT', acceptance: 'VAT per country', depends_on: dep.key },
      client,
    );
    expect(created).toMatchObject({ key: 'SH-2', status: 'ready', source: 'owner', depends_on: [dep.id] });
    expect((await loadBoard(P, client)).map((t) => t.key)).toEqual(['SH-1', 'SH-2']);

    const before = formOf(created, (id) => tasks.find((t) => t.id === id)?.key);
    expect(before.depends_on).toBe('SH-1');
    const edited = await editTask(
      created,
      before,
      { ...before, title: 'Checkout: VAT per country', priority: 0 },
      client,
    );
    expect(edited).toMatchObject({ title: 'Checkout: VAT per country', priority: 0, version: 2 });
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch).toMatchObject({ ifMatch: '"1"', body: { title: 'Checkout: VAT per country', priority: 0 } });
    // Unchanged form: no request.
    const n = calls.length;
    expect(await editTask(edited, formOf(edited), formOf(edited), client)).toBe(edited);
    expect(calls.length).toBe(n);

    let t = await moveTask(edited, 'in_progress', undefined, client);
    t = await moveTask(t, 'review', undefined, client);
    t = await moveTask(t, 'done', undefined, client);
    expect(t.status).toBe('done');
    expect(calls.filter((c) => c.method === 'POST' && c.path.startsWith('/tasks/')).map((c) => c.path)).toEqual([
      `/tasks/${t.id}/start`,
      `/tasks/${t.id}/review`,
      `/tasks/${t.id}/done`,
    ]);
    expect(calls.at(-1)!.ifMatch).toBe(`"${t.version - 1}"`);
  });

  it('allow_duplicate is sent only for "Create anyway"; possible_duplicate candidates are read (VM-1021)', async () => {
    const { client, calls } = fakeMaster();
    await createTask(P, { ...EMPTY_FORM, title: 'One' }, client);
    await createTask(P, { ...EMPTY_FORM, title: 'Two' }, client, true);
    const bodies = calls.filter((c) => c.method === 'POST').map((c) => c.body as Record<string, unknown>);
    expect(bodies[0]).not.toHaveProperty('allow_duplicate');
    expect(bodies[1]).toMatchObject({ allow_duplicate: true });
    const candidates = [{ key: 'SH-1', title: 'One', status: 'ready', score: 1 }];
    expect(duplicateCandidates({ code: 'possible_duplicate', details: { candidates } })).toEqual(candidates);
    expect(duplicateCandidates({ code: 'version_conflict', details: {} })).toBeNull();
    expect(duplicateCandidates(null)).toBeNull();
  });

  it('an illegal move never reaches the master; a stale edit gets version_conflict with the current task', async () => {
    const { client, calls } = fakeMaster();
    const t = await createTask(P, { ...EMPTY_FORM, title: 'Idea', status: 'backlog' }, client);
    await expect(moveTask(t, 'in_progress', undefined, client)).rejects.toThrow('cannot go to in progress');
    expect(calls.filter((c) => c.path.endsWith('/start'))).toEqual([]);

    const ready = await moveTask(t, 'ready', undefined, client);
    expect(ready.status).toBe('ready');
    // `t` is the version before the reopen.
    const err = await editTask(t, formOf(t), { ...formOf(t), title: 'Changed' }, client).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 409, code: 'version_conflict', details: { current: { version: 2 } } });
  });

  it('block and reject carry the note; reject to ready counts an attempt', async () => {
    const { client, calls } = fakeMaster();
    let t = await createTask(P, { ...EMPTY_FORM, title: 'Flaky' }, client);
    t = await moveTask(t, 'in_progress', undefined, client);
    t = await moveTask(t, 'review', undefined, client);
    const r = await actOnTask(t, 'reject', ' tests fail ', client);
    expect(r).toMatchObject({ status: 'ready', attempts: 1, handoff: 'tests fail' });
    const b = await moveTask(r, 'blocked', 'need an API key', client);
    expect(b.status).toBe('blocked');
    expect(calls.at(-1)).toMatchObject({ path: `/tasks/${t.id}/block`, body: { note: 'need an API key' } });
  });
});

describe('board columns (task 535)', () => {
  const simple = boardColumns('simple', false);
  const zone = (id: string) => zonesOf(simple).find((z) => z.id === id)!;

  it('default set: To do (ready + backlog below the divider), In progress, Review, Done; cancelled on request', () => {
    expect(simple.map((c) => c.id)).toEqual(['todo', 'in_progress', 'review', 'done']);
    expect(zonesOf(simple).map((z) => z.id)).toEqual(['todo', 'todo:backlog', 'in_progress', 'review', 'done']);
    expect(
      boardColumns('simple', true)
        .map((c) => c.id)
        .at(-1),
    ).toBe('cancelled');
    // Every status has exactly one home column; blocked / waiting live in In progress, verified in Review.
    const home = (s: TaskStatus) => columnOfStatus(boardColumns('simple', true), s)?.id;
    expect(home('backlog')).toBe('todo');
    expect(home('ready')).toBe('todo');
    expect(home('blocked')).toBe('in_progress');
    expect(home('waiting')).toBe('in_progress');
    expect(home('verified')).toBe('review');
    expect(home('cancelled')).toBe('cancelled');
    expect(columnOfStatus(simple, 'cancelled')).toBeUndefined();
  });

  it('classic set: one column per status, cancelled on request', () => {
    expect(boardColumns('classic', false).map((c) => c.id)).toEqual([
      'backlog',
      'ready',
      'in_progress',
      'review',
      'verified',
      'done',
      'blocked',
      'waiting',
    ]);
    expect(boardColumns('classic', true)).toHaveLength(9);
    expect(boardColumns('classic', false).every((c) => !c.backlog && c.statuses.length === 1)).toBe(true);
  });

  it('column views: ready above, backlog below; counts both; Done newest first and cut until Show all', () => {
    const t = (n: number, over: Partial<Task>) => task({ id: `t${n}`, key: `SH-${n}`, ...over });
    const list = [
      t(1, { status: 'backlog', priority: 3 }),
      t(2, { status: 'ready', priority: 1 }),
      t(3, { status: 'backlog', priority: 0 }),
      t(4, { status: 'blocked' }),
      t(5, { status: 'verified' }),
      ...[6, 7, 8].map((n) => t(n, { status: 'done', done_at: `2026-11-2${n - 5}T00:00:00.000Z` })),
    ];
    const views = columnViews(list, simple, { doneLimit: 2 });
    const todo = views[0]!;
    expect(todo.tasks.map((x) => x.key)).toEqual(['SH-2']);
    expect(todo.backlog.map((x) => x.key)).toEqual(['SH-3', 'SH-1']);
    expect(todo.count).toBe(3);
    expect(views[1]!.tasks.map((x) => x.key)).toEqual(['SH-4']);
    expect(views[2]!.tasks.map((x) => x.key)).toEqual(['SH-5']);
    const done = views[3]!;
    expect(done.tasks.map((x) => x.key)).toEqual(['SH-8', 'SH-7']);
    expect(done.count).toBe(3);
    expect(done.hidden).toBe(1);
    expect(columnViews(list, simple, { doneLimit: 2, showAllDone: true })[3]!.tasks).toHaveLength(3);
    // VM-1441: a window by done time instead of a count; Show all still lifts it.
    const since = doneSince(Date.parse('2026-11-30T00:00:00.000Z'));
    expect(since).toBe('2026-11-23T00:00:00.000Z');
    const windowed = columnViews(list, simple, { since })[3]!;
    expect(windowed.tasks.map((x) => x.key)).toEqual(['SH-8']);
    expect(windowed.hidden).toBe(2);
    expect(columnViews(list, simple, { since, showAllDone: true })[3]!.tasks).toHaveLength(3);
  });

  it('waiting for the owner (VM-339): open inbox item → below the divider in In progress, with note and age', () => {
    const t = (n: number, over: Partial<Task>) => task({ id: `t${n}`, key: `SH-${n}`, ...over });
    const list = [
      t(1, { status: 'waiting', waiting_on: 'I1', priority: 2 }),
      t(2, { status: 'in_progress', priority: 3 }),
      t(3, { status: 'waiting', waiting_on: 'OTHER-TASK' }), // a cross-project request: not the owner
      t(4, { status: 'blocked' }),
      t(5, { status: 'waiting', waiting_on: 'I2', priority: 0 }),
      t(6, { status: 'waiting', waiting_on: 'I3' }), // its item was answered
    ];
    const item = (id: string, over: object = {}) => ({
      id,
      type: 'owner_task' as const,
      status: 'open' as const,
      title: `Owner check needed: SH-x title`,
      context: '## Steps for the owner\n1. Run scripts/host-it.sh on the host\n2. Look at the output',
      created_at: '2026-12-01T10:00:00.000Z',
      ...over,
    });
    const waits = ownerWaits(list, [item('I1'), item('I2', { context: '' }), item('I3', { status: 'answered' })]);
    expect([...waits.keys()]).toEqual(['t1', 't5']);
    expect(waits.get('t1')).toEqual({
      item_id: 'I1',
      note: 'Owner check: Run scripts/host-it.sh on the host',
      since: '2026-12-01T10:00:00.000Z',
    });
    expect(waits.get('t5')!.note).toBe('Owner check: SH-x title');
    const views = columnViews(list, simple, { ownerWait: (x) => waits.has(x.id) });
    expect(views[1]!.tasks.map((x) => x.key)).toEqual(['SH-3', 'SH-4', 'SH-6', 'SH-2']);
    expect(views[1]!.waiting.map((x) => x.key)).toEqual(['SH-5', 'SH-1']);
    expect(views[1]!.count).toBe(6);
    // Classic columns keep them in Waiting (the card shows the note); without the predicate nothing moves.
    const classic = columnViews(list, boardColumns('classic', false), { ownerWait: (x) => waits.has(x.id) });
    expect(classic.every((v) => v.waiting.length === 0)).toBe(true);
    expect(columnViews(list, simple)[1]!.waiting).toEqual([]);
    expect(ownerWaitNote({ type: 'question', title: 'Which?', context: '- pick one' })).toBe('Question: pick one');
    expect(waitingAge('2026-12-01T10:00:00.000Z', Date.parse('2026-12-02T00:00:00.000Z'))).toBe('waiting 14 h');
    expect(waitingAge('2026-12-01T10:00:00.000Z', Date.parse('2026-12-01T10:00:10.000Z'))).toBe(
      'waiting since just now',
    );
  });

  it('drops: across the divider backlog → ready reopens, ready → backlog unreadies (task 542); illegal moves refused', () => {
    expect(dropFor(task({ status: 'backlog' }), zone('todo'))).toMatchObject({ ok: true, action: 'reopen' });
    expect(dropFor(task({ status: 'ready' }), zone('todo:backlog'))).toMatchObject({ ok: true, action: 'unready' });
    expect(dropFor(task({ status: 'in_progress' }), zone('todo:backlog'))).toMatchObject({ ok: false });
    // Already there: no request, no complaint.
    expect(dropFor(task({ status: 'ready' }), zone('todo'))).toBeNull();
    expect(dropFor(task({ status: 'blocked' }), zone('in_progress'))).toBeNull();
    expect(dropFor(task({ status: 'verified' }), zone('review'))).toBeNull();
    expect(dropFor(task({ status: 'ready' }), zone('in_progress'))).toMatchObject({ ok: true, action: 'start' });
    expect(dropFor(task({ status: 'in_progress' }), zone('review'))).toMatchObject({ ok: true, action: 'review' });
    expect(dropFor(task({ status: 'review' }), zone('done'))).toMatchObject({ ok: true, action: 'done' });
    expect(dropFor(task({ status: 'backlog' }), zone('in_progress'))).toMatchObject({ ok: false });
  });

  it('keyboard moves: Alt+←/→ between columns, Alt+↑/↓ across the To do divider', () => {
    expect(neighbourZone(simple, 'ready', 'right')?.id).toBe('in_progress');
    expect(neighbourZone(simple, 'backlog', 'right')?.id).toBe('in_progress');
    expect(neighbourZone(simple, 'in_progress', 'left')?.id).toBe('todo');
    expect(neighbourZone(simple, 'blocked', 'right')?.id).toBe('review');
    expect(neighbourZone(simple, 'ready', 'left')).toBeNull();
    expect(neighbourZone(simple, 'done', 'right')).toBeNull();
    expect(neighbourZone(simple, 'backlog', 'up')?.id).toBe('todo');
    expect(neighbourZone(simple, 'ready', 'down')?.id).toBe('todo:backlog');
    expect(neighbourZone(simple, 'ready', 'up')).toBeNull();
    expect(neighbourZone(simple, 'review', 'down')).toBeNull();
    expect(neighbourZone(boardColumns('classic', false), 'review', 'right')?.id).toBe('verified');
  });

  it('"Move to…" lists exactly the legal destinations', () => {
    expect(moveTargets(task({ status: 'ready' }))).toEqual(['backlog', 'in_progress', 'done', 'blocked', 'cancelled']);
    expect(moveTargets(task({ status: 'review', owner_review: true }))).toEqual([
      'ready',
      'verified',
      'done',
      'blocked',
      'cancelled',
    ]);
    expect(moveTargets(task({ status: 'review' }))).not.toContain('verified');
  });

  it('phone switcher: the chosen column, else the first with cards, else the first', () => {
    const views = columnViews([task({ status: 'review' })], simple);
    expect(phoneColumn(views, null)).toBe('review');
    expect(phoneColumn(views, 'done')).toBe('done');
    expect(phoneColumn(views, 'bogus')).toBe('review');
    expect(phoneColumn(columnViews([], simple), null)).toBe('todo');
    expect(phoneColumn([], null)).toBeUndefined();
  });

  it('phone drawer bar (VM-1630): the run button, the primary actions, the rest in ⋯ with Cancel last', () => {
    expect(barActions(task({ status: 'ready' }), 'start')).toEqual({
      run: 'start',
      actions: ['start'],
      rest: ['done', 'unready', 'block', 'cancel'],
    });
    const held = barActions(task({ status: 'in_progress' }), 'held');
    expect(held.actions).toEqual(['review']);
    expect(held.rest.at(-1)).toBe('cancel');
    expect(barActions(task({ status: 'review', owner_review: true }), null).actions).toEqual(['verify', 'done']);
    expect(barActions(task({ status: 'review' }), null).actions).toEqual(['done', 'reject']);
    // Every legal action is reachable: bar + ⋯ = legalActions.
    for (const status of ['backlog', 'ready', 'in_progress', 'review', 'blocked', 'done'] as const) {
      const b = barActions(task({ status }), null);
      expect([...b.actions, ...b.rest].sort()).toEqual(legalActions(task({ status })).sort());
    }
  });

  it('phone groups (VM-1628): In progress and Review first, Done and Cancelled last', () => {
    const order = (cols: Parameters<typeof columnViews>[1]) =>
      phoneGroups(columnViews([], cols)).map((v) => v.column.id);
    expect(order(simple)).toEqual(['in_progress', 'review', 'todo', 'done']);
    const full = boardColumns('classic', true);
    const ids = order(full);
    expect(ids.slice(0, 2)).toEqual(['in_progress', 'review']);
    expect(ids.slice(-2)).toEqual(['done', 'cancelled']);
    expect(ids).toHaveLength(full.length);
  });

  it('board settings: parsed field by field, collapsed columns toggle', () => {
    expect(parsePrefs(null)).toEqual(DEFAULT_PREFS);
    expect(parsePrefs('not json')).toEqual(DEFAULT_PREFS);
    expect(parsePrefs('{"columns":"classic","density":"compact","collapsed":["done",3]}')).toEqual({
      columns: 'classic',
      density: 'compact',
      collapsed: ['done'],
    });
    expect(parsePrefs('{"columns":"odd","collapsed":"done"}')).toEqual(DEFAULT_PREFS);
    const one = toggleCollapsed(DEFAULT_PREFS.collapsed, 'done');
    expect(one).toEqual(['done']);
    expect(toggleCollapsed(one, 'done')).toEqual([]);
    expect(DEFAULT_PREFS.collapsed).toEqual([]);
  });

  it('stuck filter: only blocked / waiting; cleared with the other filters', () => {
    const f = parseFilter(new URLSearchParams('stuck=1'));
    expect(f.stuck).toBe(true);
    expect(isFiltered(f)).toBe(true);
    expect(matchesFilter(task({ status: 'blocked' }), f)).toBe(true);
    expect(matchesFilter(task({ status: 'waiting' }), f)).toBe(true);
    expect(matchesFilter(task({ status: 'ready' }), f)).toBe(false);
    expect(clearedFilters(new URLSearchParams('stuck=1&view=list')).toString()).toBe('view=list');
    expect(taskFlags(task({ status: 'verified' })).map((x) => x.label)).toEqual(['verified']);
  });
});

describe('landingIndex (task 544)', () => {
  const t = (key: string, priority: number) => task({ id: `id-${key}`, key, priority });
  it('the slot goes where the column sort puts the card, not under the pointer', () => {
    const ready = [t('SHO-2', 2), t('SHO-3', 2), t('SHO-4', 2)];
    // SHO-5 (same priority, higher key) lands last, wherever it was dropped.
    expect(landingIndex(t('SHO-5', 2), ready, 'ready')).toBe(3);
    // An urgent card lands first; a card between keys lands between them.
    expect(landingIndex(t('SHO-9', 0), ready, 'ready')).toBe(0);
    expect(landingIndex(t('SHO-1', 2), ready, 'ready')).toBe(0);
    expect(landingIndex(t('SHO-1', 3), ready, 'ready')).toBe(3);
    // Done is newest first: a card done now is at the top.
    expect(landingIndex(t('SHO-5', 2), ready, 'done')).toBe(0);
  });
});

describe('assumption states (VM-97)', () => {
  it('maps an assumption to its inbox item state', async () => {
    const { assumptionState } = await import('./model.js');
    const id = '01JITEM0000000000000000001';
    const text = `Used WAL (inbox ${id}; open until answered)`;
    const base = { id, default_option: 'ok', answer: null };
    const answer = (option: string | null, by = 'owner', t: string | null = null) => ({ option, text: t, by, at: '' });
    expect(assumptionState('no marker', [])).toBeNull();
    expect(assumptionState(text, [])).toBeNull();
    expect(assumptionState(text, [{ ...base, status: 'open' }])).toEqual({ id, state: 'open' });
    expect(assumptionState(text, [{ ...base, status: 'resolved', answer: answer('ok') }])?.state).toBe('ok');
    expect(assumptionState(text, [{ ...base, status: 'expired', answer: answer('ok', 'auto') }])?.state).toBe('auto');
    expect(
      assumptionState(text, [{ ...base, status: 'answered', answer: answer('change', 'owner', 'x') }])?.state,
    ).toBe('changed');
    expect(assumptionState(text, [{ ...base, status: 'resolved' }])?.state).toBe('dismissed');
    const { assumptionText } = await import('./model.js');
    expect(assumptionText(text)).toBe('Used WAL');
    expect(assumptionText(`Answered: Used WAL (inbox ${id}; auto-confirmed)`)).toBe('Used WAL');
    expect(assumptionText(`Answered: Used WAL (inbox ${id}; changed by the owner: no (WAL); revisit in X-2)`)).toBe(
      'Used WAL — changed by the owner: no (WAL); revisit in X-2',
    );
    expect(assumptionText('plain')).toBe('plain');
  });
});

describe('laneSaved (VM-1308)', () => {
  const lane = (key: string, version: number) => ({ key, version, ordered: true }) as unknown as LaneView;
  it('puts the PATCH answer into the lanes cache at once, so the next change sends its version', async () => {
    const client = new QueryClient();
    client.setQueryData(lanesKey('p1'), [lane('A', 3), lane('B', 1)]);
    const done = laneSaved(client, 'p1', lane('A', 4));
    expect(client.getQueryData<LaneView[]>(lanesKey('p1'))?.map((l) => [l.key, l.version])).toEqual([
      ['A', 4],
      ['B', 1],
    ]);
    await expect(done).resolves.toBeDefined();
  });
  it('withSavedLane leaves an unknown lane and an empty cache alone', () => {
    expect(withSavedLane(undefined, lane('A', 2))).toBeUndefined();
    expect(withSavedLane([lane('B', 1)], lane('A', 2))?.map((l) => l.key)).toEqual(['B']);
  });
});

describe('work cycle on the board (VM-1647)', () => {
  const rec = (sha: string, at: string) => ({ sha, at, run_id: null, base: 'b', paths: [] });

  it('review cards say merged with the short sha of the newest repo merge, and nothing before it', () => {
    expect(mergedFlag(task({ merged: null }))).toBeNull();
    expect(mergedFlag(task({ merged: { workspace: rec('0123456789abcdef', '2026-12-12T08:00:00Z') } }))).toEqual({
      label: 'merged 0123456',
      tone: 'green',
    });
    expect(
      mergedFlag(
        task({
          merged: {
            workspace: rec('aaaaaaaaaa', '2026-12-12T08:00:00Z'),
            internal: rec('bbbbbbbbbb', '2026-12-12T09:00:00Z'),
          },
        }),
      )?.label,
    ).toBe('merged bbbbbbb +1');
    const merged = { workspace: rec('0123456789abcdef', '2026-12-12T08:00:00Z') };
    expect(taskFlags(task({ status: 'review' }))).toEqual([]);
    expect(taskFlags(task({ status: 'review', merged })).map((f) => f.label)).toEqual(['merged 0123456']);
    expect(taskFlags(task({ status: 'in_progress', merged }))).toEqual([]);
  });

  it('filters by cycle from the URL, lists the cycles newest first, and the chip removes it', () => {
    const f = parseFilter(new URLSearchParams('cycle=14'));
    expect(f.cycle).toBe(14);
    expect(parseFilter(new URLSearchParams('cycle=x')).cycle).toBeNull();
    expect(matchesFilter(task({ cycle_seq: 14 }), f)).toBe(true);
    expect(matchesFilter(task({ cycle_seq: 13 }), f)).toBe(false);
    expect(matchesFilter(task({ cycle_seq: null }), f)).toBe(false);
    expect(isFiltered(f)).toBe(true);
    expect(activeFilters(f, new Map())).toContainEqual({ key: 'cycle', text: 'Cycle 14' });
    expect(clearedFilters(new URLSearchParams('cycle=14&view=list')).toString()).toBe('view=list');
    expect(allCycles([task({ cycle_seq: 3 }), task({ cycle_seq: 14 }), task({ cycle_seq: 3 }), task()])).toEqual([
      14, 3,
    ]);
  });
});
