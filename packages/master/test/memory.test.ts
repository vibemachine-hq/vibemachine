// Memory API (task 24, SPEC §4.10): entries with kinds, tags and task links, FTS5 search ranked best first,
// supersede chains, the project state document, scopes and events.
import type { Memory, Project, ProjectState, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { ftsQuery } from '../src/db/repositories/memory.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let ctl: string;
let otherCtl: string;
let project: Project;

beforeEach(async () => {
  // Facts age against the real clock (VM-1764): entries are stamped now, not on the fixed test date.
  mdb = memoryDb(Date.now());
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'sync-music', name: 'Sync Music' });
  ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
  const other = mdb.repos.projects.create({ slug: 'other', name: 'Other' });
  otherCtl = tokens.create({ scope: `controller:${other.id}` }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

function runToken(): string {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  return tokens.create({ scope: `run:${run.id}` }).secret;
}
type ErrorBody = { error: { code: string; message: string } };
async function call<T = Memory>(
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  payload?: object,
  bearer = owner,
  headers: Record<string, string> = {},
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}`, ...headers },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const add = async (body: object, bearer = owner) => {
  const res = await call('POST', '/projects/sync-music/memory', body, bearer);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
};
const list = async (qs = '', bearer = owner) =>
  (
    await call<{ items: Memory[]; next_cursor: string | null }>(
      'GET',
      `/projects/sync-music/memory${qs}`,
      undefined,
      bearer,
    )
  ).body;
const titles = async (qs = '', bearer = owner) => (await list(qs, bearer)).items.map((m) => m.title);

describe('entries', () => {
  it('creates entries with kinds, normalised tags, task links and a source from the token', async () => {
    const t = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'sync engine' })).body;
    const m = await add({
      kind: 'decision',
      title: 'Use SQLite for the index',
      body: 'Why: single file.\nAlternatives: LevelDB.',
      tags: ['Storage', 'storage', ' db '],
      task_ids: [t.key],
    });
    expect(m).toMatchObject({
      project_id: project.id,
      kind: 'decision',
      tags: ['storage', 'db'],
      task_ids: [t.id],
      source: 'owner',
      superseded_by: null,
      version: 1,
    });
    expect((await add({ kind: 'fact', title: 'f' }, ctl)).source).toBe('controller');
    expect((await add({ kind: 'fact', title: 'f', source: 'owner' }, runToken())).source).toBe('agent');
    expect(
      (await call<ErrorBody>('POST', '/projects/sync-music/memory', { kind: 'fact', title: 'x', source: 'owner' }, ctl))
        .status,
    ).toBe(400);
    const events = mdb.repos.events.list({ type: 'memory.created' } as never) as unknown[];
    expect(events.length).toBe(3);
  });

  it('validates kind, text, tags and task links', async () => {
    const otherTask = mdb.repos.tasks.create({ project_id: mdb.repos.projects.resolve('other')!.id, title: 'x' });
    const bad: object[] = [
      { kind: 'rumour', title: 'x' },
      { kind: 'fact', title: '' },
      { kind: 'fact', title: 'x\u001b[2J' },
      { kind: 'fact', title: 'x', body: 'nul\u0000' },
      { kind: 'fact', title: 'x', tags: ['a\nb'] },
      { kind: 'fact', title: 'x', tags: Array.from({ length: 51 }, (_, i) => `t${i}`) },
      { kind: 'fact', title: 'x', task_ids: [otherTask.id] },
      { kind: 'fact', title: 'x', supersedes: '01ARZ3NDEKTSV4RRFFQ69G5FAV' },
    ];
    for (const body of bad) {
      expect((await call('POST', '/projects/sync-music/memory', body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it('PATCH and DELETE: owner/controller of the project, If-Match, events; runs read and add only', async () => {
    const m = await add({ kind: 'note', title: 'old title', tags: ['a'] });
    const dev = runToken();
    expect((await call('PATCH', `/memory/${m.id}`, { title: 'x' }, dev)).status).toBe(403);
    expect((await call('PATCH', `/memory/${m.id}`, { title: 'x' }, otherCtl)).status).toBe(403);
    const stale = await call<ErrorBody>('PATCH', `/memory/${m.id}`, { title: 'x' }, ctl, { 'if-match': '"7"' });
    expect(stale.status).toBe(409);
    const ok = await call('PATCH', `/memory/${m.id}`, { title: 'new title', tags: ['B'] }, ctl, { 'if-match': '"1"' });
    expect(ok.body).toMatchObject({ title: 'new title', tags: ['b'], version: 2 });
    expect(await titles('?q=new')).toEqual(['new title']);
    expect(await titles('?q=old')).toEqual([]);
    expect((await call('DELETE', `/memory/${m.id}`, undefined, dev)).status).toBe(403);
    expect((await call('DELETE', `/memory/${m.id}`)).status).toBe(200);
    expect(await titles('?q=new')).toEqual([]);
    expect((await call('GET', `/projects/other/memory`, undefined, ctl)).status).toBe(403);
    expect(await titles('', dev)).toEqual([]);
  });
});

describe('search', () => {
  it('ranks full-text matches best first: title over tags over body; prefixes, Cyrillic, operators are inert', async () => {
    await add({ kind: 'note', title: 'Unrelated', body: 'conflict resolution is mentioned in passing' });
    await add({ kind: 'decision', title: 'Conflict resolution policy', body: 'last modified wins' });
    await add({ kind: 'fact', title: 'Tagged entry', tags: ['conflict'] });
    await add({ kind: 'fact', title: 'Синхронізація файлів', body: 'Конфлікти вирішує власник' });

    expect(await titles('?q=conflict')).toEqual(['Conflict resolution policy', 'Tagged entry', 'Unrelated']);
    expect(await titles('?q=confl')).toEqual(['Conflict resolution policy', 'Tagged entry', 'Unrelated']);
    expect(await titles('?q=conflict%20policy')).toEqual(['Conflict resolution policy']);
    expect(await titles(`?q=${encodeURIComponent('синхронізація')}`)).toEqual(['Синхронізація файлів']);
    expect(await titles(`?q=${encodeURIComponent('КОНФЛІКТИ')}`)).toEqual(['Синхронізація файлів']);
    // FTS syntax in the input is treated as words, never as an error.
    expect(
      (await call('GET', `/projects/sync-music/memory?q=${encodeURIComponent('"a" OR NEAR(b*) title:x -')}`)).status,
    ).toBe(200);
    expect(await titles(`?q=${encodeURIComponent('*** ---')}`)).toEqual([]);
    expect(ftsQuery('a "b" c*')).toBe('"a"* "b"* "c"*');
    // Combined with kind and tag filters and filter[…].
    expect(await titles('?q=conflict&kind=fact')).toEqual(['Tagged entry']);
    expect(await titles('?q=conflict&tag=Conflict')).toEqual(['Tagged entry']);
    expect(await titles('?q=conflict&filter[kind][eq]=decision')).toEqual(['Conflict resolution policy']);
  });

  it('finds a CJK word inside a title or body and emoji (VM-2061), title hits first', async () => {
    await add({ kind: 'note', title: 'Invoices', body: '发票使用哪种日期格式？ISO 8601。' });
    await add({ kind: 'decision', title: '日期格式统一 🗓️', body: 'dates', tags: ['i18n'] });
    await add({ kind: 'fact', title: 'Unrelated', body: 'nothing here' });
    expect(await titles(`?q=${encodeURIComponent('日期格式')}`)).toEqual(['日期格式统一 🗓️', 'Invoices']);
    expect(await titles(`?q=${encodeURIComponent('🗓')}`)).toEqual(['日期格式统一 🗓️']);
    expect(await titles(`?q=${encodeURIComponent('i18n 日期')}`)).toEqual(['日期格式统一 🗓️']);
    expect(await titles(`?q=${encodeURIComponent('不存在')}`)).toEqual([]);
  });

  it('pages ranked results and newest-first lists with cursors', async () => {
    for (let i = 0; i < 5; i++) await add({ kind: 'note', title: `alpha ${i}`, body: 'alpha '.repeat(i + 1) });
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await list(`?q=alpha&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      seen.push(...page.items.map((m) => m.title));
      cursor = page.next_cursor;
    } while (cursor);
    expect(seen.sort()).toEqual(['alpha 0', 'alpha 1', 'alpha 2', 'alpha 3', 'alpha 4']);
    const first = await list('?limit=2');
    expect(first.items.map((m) => m.title)).toEqual(['alpha 4', 'alpha 3']);
    const second = await list(`?limit=2&cursor=${encodeURIComponent(first.next_cursor!)}`);
    expect(second.items.map((m) => m.title)).toEqual(['alpha 2', 'alpha 1']);
  });

  it('filter[id] finds one entry however many newer entries exist, superseded too (VM-697)', async () => {
    const old = await add({ kind: 'fact', title: 'old fact' });
    const newer = await add({ kind: 'fact', title: 'newer fact', supersedes: old.id });
    for (let i = 0; i < 205; i++) await add({ kind: 'note', title: `note ${i}` });
    const byId = (id: string) => list(`?include_superseded=true&filter[id]=${id}&limit=1`);
    expect((await byId(old.id)).items.map((m) => m.title)).toEqual(['old fact']);
    expect((await byId(newer.id)).items.map((m) => m.title)).toEqual(['newer fact']);
    expect((await byId('01NOSUCHMEMORY000000000000')).items).toEqual([]);
    // The newest 200 (what the deep link read before) do not reach it.
    expect((await list('?include_superseded=true&limit=200')).items.some((m) => m.id === old.id)).toBe(false);
  });
});

describe('supersede', () => {
  it('a new entry supersedes an old one; superseded entries are hidden unless asked for', async () => {
    const v1 = await add({ kind: 'decision', title: 'Use REST v1' });
    const v2 = await add({ kind: 'decision', title: 'Use REST v2', supersedes: v1.id });
    expect((await call('GET', `/projects/sync-music/memory?include_superseded=1`)).status).toBe(200);
    expect(await titles('?kind=decision')).toEqual(['Use REST v2']);
    expect(await titles('?kind=decision&include_superseded=true')).toEqual(['Use REST v2', 'Use REST v1']);
    const old = (await list('?include_superseded=1')).items.find((m) => m.id === v1.id);
    expect(old?.superseded_by).toBe(v2.id);
    // Already superseded → 409; cycles and self-references → 400.
    expect(
      (await call('POST', '/projects/sync-music/memory', { kind: 'decision', title: 'x', supersedes: v1.id })).status,
    ).toBe(409);
    expect((await call('PATCH', `/memory/${v2.id}`, { superseded_by: v2.id })).status).toBe(400);
    expect((await call('PATCH', `/memory/${v2.id}`, { superseded_by: v1.id })).status).toBe(400);
    // Un-supersede by PATCH null; deleting the newer entry makes the older current again.
    expect((await call('PATCH', `/memory/${v1.id}`, { superseded_by: null })).body.superseded_by).toBeNull();
    const v3 = await add({ kind: 'decision', title: 'Use gRPC', supersedes: v1.id });
    expect((await call('DELETE', `/memory/${v3.id}`)).status).toBe(200);
    expect((await titles('?kind=decision')).sort()).toEqual(['Use REST v1', 'Use REST v2']);
  });
});

describe('similar decisions (VM-1765)', () => {
  type Created = Memory & { similar?: { id: string; title: string; source: string; created_at: string }[] };
  it('a new decision answers with up to 5 similar current decisions, best first; others get none', async () => {
    const exclusive = await add({
      kind: 'decision',
      title: 'Test runs back to exclusive: threshold 15, test every 2 h',
    });
    const gemini = await add({ kind: 'decision', title: 'Gemini on Vertex AI deferred; API-key Gemini only' });
    for (let i = 0; i < 6; i++) await add({ kind: 'decision', title: `Test runs on node ${i}` });
    const replaced = await add({ kind: 'decision', title: 'Test runs exclusive on Sundays' });
    await add({ kind: 'decision', title: 'Test runs nightly', supersedes: replaced.id });
    await add({ kind: 'fact', title: 'Test runs take 12 minutes' });
    const stale = await add({ kind: 'decision', title: 'Test runs exclusive until the move' });
    await call('PATCH', `/memory/${stale.id}`, { stale: true });

    const created = (await add({
      kind: 'decision',
      title: 'Test runs beside dev runs (parallel.tests beside_dev), no exclusive threshold',
    })) as Created;
    expect(created.similar).toHaveLength(5);
    // The title shares most words with the 'exclusive … threshold' decision: it ranks first.
    expect(created.similar![0]).toMatchObject({ id: exclusive.id, source: 'owner' });
    const ids = created.similar!.map((s) => s.id);
    // Never itself, a superseded or stale decision, a fact or an unrelated decision.
    expect(ids).not.toContain(created.id);
    expect(ids).not.toContain(replaced.id);
    expect(ids).not.toContain(stale.id);
    expect(ids).not.toContain(gemini.id);
    expect(((await add({ kind: 'fact', title: 'Test runs exclusive threshold' })) as Created).similar).toBeUndefined();
    // Nothing alike: an empty list.
    expect(((await add({ kind: 'decision', title: 'Dark mode default' })) as Created).similar).toEqual([]);

    // The same list before saving: GET /memory/similar (the UI's draft), runs may ask too.
    const draft = await call<{ items: { id: string }[] }>(
      'GET',
      `/projects/sync-music/memory/similar?title=${encodeURIComponent('Gemini removed')}`,
      undefined,
      runToken(),
    );
    expect(draft.status).toBe(200);
    expect(draft.body.items.map((s) => s.id)).toEqual([gemini.id]);
    expect((await call('GET', '/projects/sync-music/memory/similar?title=x', undefined, otherCtl)).status).toBe(403);
  });

  it('choosing some marks them superseded by the new decision; the decision lists what it superseded', async () => {
    const a = await add({ kind: 'decision', title: 'Gemini on Vertex AI deferred; API-key Gemini only' });
    const b = await add({ kind: 'decision', title: 'Gemini API key in the vault' });
    const c = await add({ kind: 'decision', title: 'Gemini default model flash' });
    const created = (await add(
      { kind: 'decision', title: 'Gemini removed from the providers', supersedes: [a.id, b.id] },
      runToken(),
    )) as Created;
    expect(created.similar!.map((s) => s.id)).toEqual([c.id]);
    const all = (await list('?include_superseded=1&kind=decision')).items;
    expect(all.find((m) => m.id === a.id)?.superseded_by).toBe(created.id);
    expect(all.find((m) => m.id === b.id)?.superseded_by).toBe(created.id);
    expect(all.find((m) => m.id === c.id)?.superseded_by).toBeNull();
    // What it superseded: filter[superseded_by].
    const replaced = await list(`?include_superseded=1&filter[superseded_by]=${created.id}`);
    expect(replaced.items.map((m) => m.id).sort()).toEqual([a.id, b.id].sort());
    // One already superseded in the list → 409, nothing written.
    const res = await call('POST', '/projects/sync-music/memory', {
      kind: 'decision',
      title: 'Gemini back',
      supersedes: [c.id, a.id],
    });
    expect(res.status).toBe(409);
    expect((await list('?kind=decision')).items.map((m) => m.id).sort()).toEqual([c.id, created.id].sort());
  });
});

describe('stale (VM-1595)', () => {
  it('decisions of finished tasks go stale: hidden by default, listed with include_stale, searchable; un-stale keeps', async () => {
    const done = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'ship the sync' })).body;
    const open = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'keep syncing' })).body;
    const old = await add({ kind: 'decision', title: 'Sync over websockets', task_ids: [done.key] });
    const live = await add({ kind: 'decision', title: 'Sync retries forever', task_ids: [open.key] });
    expect(await titles('?kind=decision')).toEqual(['Sync retries forever', 'Sync over websockets']);
    expect((await call('POST', `/tasks/${done.id}/cancel`, {})).status).toBe(200);
    // Settling the task swept the project: the decision is stale, the one linked to the open task current.
    expect(await titles('?kind=decision')).toEqual(['Sync retries forever']);
    const all = (await list('?kind=decision&include_stale=1')).items;
    expect(all.map((m) => m.title)).toEqual(['Sync retries forever', 'Sync over websockets']);
    expect(all.find((m) => m.id === old.id)).toMatchObject({
      stale_reason: `linked tasks finished: ${done.key} cancelled`,
      keep: false,
    });
    expect((await list('?retired=1')).items.map((m) => m.id)).toEqual([old.id]);
    expect(await titles('?q=websockets')).toEqual(['Sync over websockets']); // search still finds it
    const events = mdb.repos.events.list({ types: ['memory.updated'], limit: 10 });
    expect(events.some((e) => (e.data as { fields: string[] }).fields.includes('stale_at'))).toBe(true);

    // Runs cannot change staleness; the controller un-stales it and it stays current (keep).
    expect((await call('PATCH', `/memory/${old.id}`, { stale: false }, runToken())).status).toBe(403);
    const back = await call('PATCH', `/memory/${old.id}`, { stale: false }, ctl);
    expect(back.body).toMatchObject({ stale_at: null, stale_reason: null, keep: true });
    expect(await titles('?kind=decision')).toEqual(['Sync retries forever', 'Sync over websockets']);
    // By hand: stale with a reason, keep cleared; current again.
    const marked = await call('PATCH', `/memory/${live.id}`, { stale: true });
    expect(marked.body).toMatchObject({ stale_reason: 'marked stale by hand', keep: false });
    expect(marked.body.stale_at).not.toBeNull();
    expect(await titles('?kind=decision')).toEqual(['Sync over websockets']);
  });

  it('until (a date or a task) and lane links are validated and expire the entry', async () => {
    const t = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'release 0.5.0' })).body;
    const past = await add({ kind: 'decision', title: 'Release v0.5.0 re-tagged', until: '2020-01-31' });
    expect(past.until).toBe('2020-01-31T23:59:59.999Z');
    const byTask = await add({ kind: 'note', title: 'Hold merges', until: t.key });
    expect(byTask.until_task_id).toBe(t.id);
    const later = await add({ kind: 'decision', title: 'Freeze', until: '2999-01-01T10:00:00Z' });
    expect(later.until).toBe('2999-01-01T10:00:00.000Z');
    expect(await titles()).toEqual(['Freeze', 'Hold merges']); // the past expiry went stale at listing
    await call('POST', `/tasks/${t.id}/done`, {});
    expect(await titles()).toEqual(['Freeze']);
    for (const until of ['tomorrow', 'NOPE-1', '2026-13-45']) {
      const res = await call<ErrorBody>('POST', '/projects/sync-music/memory', { kind: 'note', title: 'x', until });
      expect(res.status, until).toBe(400);
    }
    const res = await call<ErrorBody>('POST', '/projects/sync-music/memory', { kind: 'note', title: 'x', lane: 'Z' });
    expect(res.status).toBe(400);
    expect((await call('PATCH', `/memory/${later.id}`, { until: null })).body).toMatchObject({ until: null });
  });
});

describe('project state', () => {
  it('is one document: PUT replaces it (history kept as superseded entries), runs read it', async () => {
    const empty = await call<ProjectState>('GET', '/projects/sync-music/state');
    expect(empty.body).toEqual({ body: '', updated_at: null, version: 1 });
    const put = await call<ProjectState>('PUT', '/projects/sync-music/state', { body: '# State\nM1 in progress' }, ctl);
    expect(put.status).toBe(200);
    expect(put.body.body).toBe('# State\nM1 in progress');
    expect(put.body.updated_at).not.toBeNull();
    await call('PUT', '/projects/sync-music/state', { body: '# State\nM2 started' });
    const dev = runToken();
    expect((await call<ProjectState>('GET', '/projects/sync-music/state', undefined, dev)).body.body).toBe(
      '# State\nM2 started',
    );
    expect((await call('PUT', '/projects/sync-music/state', { body: 'x' }, dev)).status).toBe(403);
    expect(await titles('?kind=state')).toEqual(['Project state']);
    expect((await list('?kind=state&include_superseded=1')).items).toHaveLength(2);
    // A state entry created through POST also replaces the current one.
    await add({ kind: 'state', title: 'State via POST', body: 'posted' }, ctl);
    expect((await call<ProjectState>('GET', '/projects/sync-music/state')).body.body).toBe('posted');
    // Capped size.
    expect((await call('PUT', '/projects/sync-music/state', { body: 'x'.repeat(16_385) })).status).toBe(400);
  });

  it('If-Match refuses to replace a state somebody else wrote meanwhile and answers with it (VM-2576)', async () => {
    const url = '/projects/sync-music/state';
    const put = (body: string, version?: number) =>
      call<ProjectState>('PUT', url, { body }, owner, version ? { 'if-match': `"${version}"` } : {});
    const empty = (await call<ProjectState>('GET', url)).body;
    const first = await put('one', empty.version);
    expect(first.status).toBe(200);
    // The same text again is still another write.
    const second = await put('one', first.body.version);
    expect(second.body.version).not.toBe(first.body.version);
    const stale = await call<ErrorBody>('PUT', url, { body: 'mine' }, owner, { 'if-match': `"${first.body.version}"` });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({ code: 'version_conflict', details: { current: second.body } });
    expect((await call<ProjectState>('GET', url)).body).toEqual(second.body);
    // An edited entry is a changed state too.
    const entry = (await list('?kind=state')).items[0]!;
    await call('PATCH', `/memory/${entry.id}`, { body: 'edited' });
    expect((await put('mine', second.body.version)).status).toBe(409);
    // Without If-Match the write applies.
    expect((await put('mine')).status).toBe(200);
  });

  // Bug 198 (testing session 2026-11-25 #10): POST …/memory with kind `state` is a second way to set the state
  // document that skips the 16 384-character cap and lets runs replace the state (PUT /state is O C only).
  it('POST memory kind=state honours the state cap and the run read-only rule (task 198)', async () => {
    const big = await call('POST', '/projects/sync-music/memory', {
      kind: 'state',
      title: 's',
      body: 'y'.repeat(20_000),
    });
    expect(big.status).toBe(400);
    const dev = runToken();
    const byRun = await call('POST', '/projects/sync-music/memory', { kind: 'state', title: 's', body: 'run' }, dev);
    expect(byRun.status).toBe(403);
    // PATCH of a state entry's body is capped too.
    const state = await call<Memory>('POST', '/projects/sync-music/memory', { kind: 'state', title: 's', body: 'ok' });
    expect(state.status).toBe(201);
    const patched = await call('PATCH', `/memory/${state.body.id}`, { body: 'z'.repeat(16_385) });
    expect(patched.status).toBe(400);
  });

  it('only a new state replaces the state: every supersede path refuses another entry (VM-2340)', async () => {
    await call('PUT', '/projects/sync-music/state', { body: 'Phase 2: the checkout.' }, ctl);
    const stateId = (await list('?kind=state')).items[0]!.id;
    const fact = await add({ kind: 'fact', title: 't', body: 'b' });
    const other = await add({ kind: 'fact', title: 'replaced', body: 'b' });
    for (const bearer of [runToken(), ctl, owner]) {
      const created = await call<ErrorBody>(
        'POST',
        '/projects/sync-music/memory',
        { kind: 'fact', title: 'not saved', body: 'b', supersedes: [other.id, stateId] },
        bearer,
      );
      expect(created.status).toBe(400);
      expect(created.body.error.message).toContain('replaced only by a new state');
      // All or none: the other entry of the list stays current too.
      const later = await call('POST', `/memory/${fact.id}/supersede`, { ids: [other.id, stateId] }, bearer);
      expect(later.status).toBe(400);
    }
    expect((await call('PATCH', `/memory/${stateId}`, { superseded_by: fact.id }, ctl)).status).toBe(400);
    expect(mdb.repos.memory.get(other.id)!.superseded_by).toBeNull();
    expect(await titles('?kind=fact')).not.toContain('not saved');
    const read = () => call<ProjectState>('GET', '/projects/sync-music/state');
    expect((await read()).body.body).toBe('Phase 2: the checkout.');
    // A new state may name the one it replaces.
    await add({ kind: 'state', title: 's', body: 'Phase 3', supersedes: stateId }, ctl);
    expect((await read()).body.body).toBe('Phase 3');
    expect(mdb.repos.memory.get(stateId)!.superseded_by).not.toBeNull();
  });
});

describe('prune (VM-1926)', () => {
  it('dry run by default; a controller real delete asks the owner once; runs cannot prune; the owner deletes', async () => {
    const note = await add({ kind: 'note', title: 'old note' });
    const url = '/projects/sync-music/memory/prune';
    const dry = await call<{ dry_run: boolean; count: number }>('POST', url, { kind: 'note' }, ctl);
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    expect(dry.body).toMatchObject({ dry_run: true, count: 1 });
    const asked = await call<ErrorBody>('POST', url, { kind: 'note', dry_run: false }, ctl);
    expect(asked.status).toBe(409);
    expect(asked.body.error.code).toBe('confirmation_required');
    expect(mdb.repos.memory.get(note.id)).toBeDefined();
    expect((await call('POST', url, { kind: 'note' }, runToken())).status).toBe(403);
    expect((await call('POST', url, { kind: 'note' }, otherCtl)).status).toBe(403);
    const real = await call<{ dry_run: boolean; count: number }>('POST', url, { kind: 'note', dry_run: false });
    expect(real.body).toMatchObject({ dry_run: false, count: 1 });
    expect(mdb.repos.memory.get(note.id)).toBeUndefined();
  });
});

describe('supersede after adding (VM-1938)', () => {
  it('a run marks the similar decisions its new one replaces; all or none; checks', async () => {
    const run = runToken();
    const a = await add({ kind: 'decision', title: 'Test runs exclusive: threshold 15' }, run);
    const b = await add({ kind: 'decision', title: 'Test runs every 2 h' }, run);
    const c = await add({ kind: 'decision', title: 'Test runs nightly only' }, run);
    const created = (await add({ kind: 'decision', title: 'Test runs beside dev' }, run)) as Memory & {
      similar: { id: string }[];
    };
    expect(created.similar.map((s) => s.id).sort()).toEqual([a.id, b.id, c.id].sort());
    const url = `/memory/${created.id}/supersede`;
    const res = await call<{ items: Memory[] }>('POST', url, { ids: [a.id, b.id] }, run);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.items.map((m) => [m.id, m.superseded_by])).toEqual([
      [a.id, created.id],
      [b.id, created.id],
    ]);
    // All or none: one already superseded → 409, c stays current.
    expect((await call('POST', url, { ids: [c.id, a.id] }, run)).status).toBe(409);
    expect(mdb.repos.memory.get(c.id)?.superseded_by).toBeNull();
    expect((await call('POST', url, { ids: [created.id] }, run)).status).toBe(400);
    expect((await call('POST', url, { ids: ['01ARZ3NDEKTSV4RRFFQ69G5FAV'] }, run)).status).toBe(400);
    // A superseded entry cannot supersede others; another project's controller cannot reach it.
    expect((await call('POST', `/memory/${a.id}/supersede`, { ids: [c.id] }, run)).status).toBe(409);
    expect((await call('POST', url, { ids: [c.id] }, otherCtl)).status).toBe(403);
  });
});
