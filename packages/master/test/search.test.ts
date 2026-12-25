// Global search (task 28): typed full-text results over tasks, inbox items and memory, best first, scoped to the
// caller's project for project controllers; a task key finds that task first.
import type { Project, SearchResult, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let ctl: string;
let music: Project;
let other: Project;

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  music = mdb.repos.projects.create({ slug: 'sync-music', name: 'Sync Music' });
  other = mdb.repos.projects.create({ slug: 'other', name: 'Other' });
  ctl = tokens.create({ scope: `controller:${music.id}` }).secret;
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

async function call<T = SearchResult>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const search = async (qs: string, bearer = owner) => (await call('GET', `/search?${qs}`, undefined, bearer)).body.items;

async function seed(): Promise<Task> {
  const t = (
    await call<Task>('POST', '/projects/sync-music/tasks', {
      title: 'Conflict resolution for playlists',
      description: 'Two devices edit the same playlist.',
      labels: ['sync'],
    })
  ).body;
  await call('POST', '/projects/sync-music/tasks', { title: 'Unrelated', description: 'mentions conflict once' });
  await call('POST', '/projects/other/tasks', { title: 'Conflict in other project' });
  await call('POST', '/inbox', {
    type: 'question',
    title: 'Which conflict policy?',
    project_id: music.id,
    options: [
      { key: 'a', label: 'Last write wins' },
      { key: 'b', label: 'Ask' },
    ],
  });
  await call('POST', '/projects/sync-music/memory', { kind: 'decision', title: 'Conflict policy: last write wins' });
  return t;
}

describe('GET /search', () => {
  it('returns mixed typed results, best match first, with snippets', async () => {
    const t = await seed();
    const items = await search('q=conflict');
    expect(new Set(items.map((i) => i.type))).toEqual(new Set(['task', 'inbox', 'memory']));
    expect(items).toHaveLength(5);
    expect(items.map((i) => i.rank)).toEqual([...items.map((i) => i.rank)].sort((a, b) => a - b));
    // Title matches outrank a body mention.
    const titles = items.map((i) => i.title);
    expect(titles.indexOf('Unrelated')).toBe(titles.length - 1);
    const task = items.find((i) => i.id === t.id);
    expect(task).toMatchObject({ type: 'task', key: t.key, project_id: music.id, status: 'ready' });
    expect(task?.snippet).toContain('\uE000Conflict\uE001');
    expect(items.find((i) => i.type === 'memory')?.status).toBe('decision');
    expect(items.find((i) => i.type === 'inbox')?.status).toBe('open');
  });

  it('marks only the hits with private-use delimiters, never Markdown bold of the content (VM-359)', async () => {
    await call('POST', '/projects/sync-music/memory', {
      kind: 'state',
      title: 'Project state',
      body: 'Checkout with VAT per country **in progress** (SH-12)\n- Next: cart badge bug',
    });
    const [hit] = await search('q=cart&types=memory');
    expect(hit!.snippet).toContain('**in progress**');
    expect(hit!.snippet).toContain('\uE000cart\uE001');
    expect(hit!.snippet.match(/\uE000/g)).toHaveLength(1);
    expect(hit!.snippet.match(/\uE001/g)).toHaveLength(1);
  });

  it('filters by types, project and limit; inbox options and labels are searchable', async () => {
    await seed();
    expect((await search('q=conflict&types=memory')).map((i) => i.type)).toEqual(['memory']);
    expect(new Set((await search('q=conflict&types=task,inbox')).map((i) => i.type))).toEqual(
      new Set(['task', 'inbox']),
    );
    expect((await search('q=conflict&project=other')).map((i) => i.title)).toEqual(['Conflict in other project']);
    expect(await search('q=conflict&limit=2')).toHaveLength(2);
    // Date filter (task 385): nothing changed in the future, everything since 2000.
    expect(await search('q=conflict&since=2999-01-01T00:00:00.000Z')).toEqual([]);
    expect((await search('q=conflict&since=2000-01-01T00:00:00.000Z')).length).toBeGreaterThan(2);
    expect((await search('q=write%20wins')).map((i) => i.type).sort()).toEqual(['inbox', 'memory']);
    expect((await search('q=sync&types=task')).map((i) => i.title)).toEqual(['Conflict resolution for playlists']);
    expect((await call('GET', '/search?q=x&types=transcript')).status).toBe(400);
    expect((await call('GET', '/search?q=')).status).toBe(400);
    expect((await call('GET', '/search?q=x&project=nope')).status).toBe(404);
    expect(await search(`q=${encodeURIComponent('"* OR NEAR(')}`)).toEqual([]);
  });

  it('never shows stored JSON: matching labels and tags as a list, option texts as the snippet (VM-2765)', async () => {
    const add = (path: string, body: object) => call('POST', path, { allow_duplicate: true, ...body });
    await add('/projects/sync-music/tasks', {
      title: 'Prices',
      labels: ['checkout', 'vat', 'checkout-b2b', '结账流程'],
    });
    await add('/projects/sync-music/tasks', {
      title: 'Checkout rounding',
      description: 'The checkout total is off.',
      labels: ['checkout'],
    });
    await call('POST', '/projects/sync-music/memory', {
      kind: 'fact',
      title: 'Rates',
      body: 'By country',
      tags: ['vat'],
    });
    await call('POST', '/inbox', {
      type: 'question',
      title: 'Which one?',
      project_id: music.id,
      options: [
        { key: 'a', label: 'Keep "gross" prices', description: 'Rounds the voucher first' },
        { key: 'b', label: 'Ask' },
      ],
    });
    const tasks = await search('q=checkout&types=task');
    expect(tasks.find((i) => i.title === 'Prices')).toMatchObject({
      snippet: '',
      labels: ['checkout', 'checkout-b2b'],
    });
    // The body says more than the title the hit already shows.
    expect(tasks.find((i) => i.title === 'Checkout rounding')).toMatchObject({
      snippet: 'The \uE000checkout\uE001 total is off.',
      labels: ['checkout'],
    });
    expect((await search('q=rounding'))[0]).not.toHaveProperty('labels');
    expect((await search('q=vat&types=memory'))[0]).toMatchObject({ snippet: '', labels: ['vat'] });
    expect((await search('q=gross'))[0]!.snippet).toBe('Keep "\uE000gross\uE001" prices');
    expect((await search('q=voucher'))[0]!.snippet).toBe('Rounds the \uE000voucher\uE001 first');
    // Substring queries (CJK) and any-words mode go the same way.
    expect((await search(`q=${encodeURIComponent('结账')}`))[0]).toMatchObject({ snippet: '', labels: ['结账流程'] });
    expect((await search('q=vat%20nothing&match=any&types=task'))[0]).toMatchObject({ snippet: '', labels: ['vat'] });
  });

  it('finds a CJK word inside a title and emoji: substrings the tokenizer never keeps as tokens (VM-2061)', async () => {
    for (let n = 1; n <= 3; n++) {
      await call('POST', '/projects/sync-music/tasks', {
        title: `修复购物车在切换语言后显示错误的价格和运费 #${n}`,
        allow_duplicate: true,
      });
    }
    await call('POST', '/projects/sync-music/tasks', { title: 'Emoji in product names 🛒🎁🔥 break the index' });
    await call('POST', '/projects/sync-music/tasks', {
      title: 'Checkout copy',
      description: '購入ボタンの文言を変更する。カートの説明',
    });
    await call('POST', '/inbox', { type: 'question', title: '发票使用哪种日期格式？ (1)', project_id: music.id });
    await call('POST', '/projects/sync-music/memory', { kind: 'decision', title: '日期格式 is ISO 8601' });
    const q = async (text: string, extra = '') => {
      const { status, body } = await call('GET', `/search?q=${encodeURIComponent(text)}${extra}`);
      expect(status).toBe(200);
      return body;
    };

    const cart = await q('购物车');
    expect(cart.items.map((i) => i.title).sort()).toEqual(
      [1, 2, 3].map((n) => `修复购物车在切换语言后显示错误的价格和运费 #${n}`),
    );
    expect(cart.counts).toMatchObject({ task: 3, inbox: 0, memory: 0 });
    expect(cart.items[0]!.snippet).toContain('修复购物车在切换');
    // Inbox and memory too, title hits first; a word in a description is found as well.
    const date = await q('日期格式');
    expect(date.items.map((i) => i.type).sort()).toEqual(['inbox', 'memory']);
    expect(date.items.every((i) => i.rank < -1)).toBe(true);
    const kana = (await q('カート')).items;
    expect(kana.map((i) => i.title)).toEqual(['Checkout copy']);
    expect(kana[0]!.rank).toBe(-1);
    expect(kana[0]!.snippet).toContain('カートの説明');
    // Emoji, each on its own, with or without a variation selector.
    for (const e of ['🛒', '🎁', '🔥', '🔥\uFE0F']) {
      expect((await q(e)).items.map((i) => i.title)).toEqual(['Emoji in product names 🛒🎁🔥 break the index']);
    }
    // Mixed with Latin words: both must match (FTS for the word, a substring for the rest).
    expect((await q('emoji 🎁')).items).toHaveLength(1);
    expect((await q('product 购物车')).items).toEqual([]);
    expect((await q('修复 #2')).items.map((i) => i.title)).toEqual(['修复购物车在切换语言后显示错误的价格和运费 #2']);
    expect((await q('Emoji 🎁')).items[0]!.snippet).toMatch(/Emoji.*🎁/);
    // Filters and paging hold for substring queries.
    expect((await q('购物车', '&types=inbox')).items).toEqual([]);
    expect((await q('购物车', '&project=other')).items).toEqual([]);
    expect((await q('购物车', '&limit=2')).items).toHaveLength(2);
    expect((await q('购物车', '&limit=2&offset=2')).items).toHaveLength(1);
    expect((await q('不存在的词')).items).toEqual([]);
  });

  it('a project controller sees only its project; runs search their project without what they may not read', async () => {
    await seed();
    const items = await search('q=conflict', ctl);
    expect(items.every((i) => i.project_id === music.id)).toBe(true);
    expect(items.some((i) => i.title === 'Conflict in other project')).toBe(false);
    expect((await call('GET', '/search?q=conflict&project=other', undefined, ctl)).status).toBe(403);
    const run = mdb.repos.runs.create({
      project_id: music.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    const dev = tokens.create({ scope: `run:${run.id}` }).secret;
    // VM-883: confined to its project; inbox and run hits only for runs that read the whole project.
    const devHits = await search('q=conflict', dev);
    expect(devHits.length).toBeGreaterThan(0);
    expect(devHits.every((i) => i.project_id === music.id && (i.type === 'task' || i.type === 'memory'))).toBe(true);
    expect((await call('GET', '/search?q=conflict&project=other', undefined, dev)).status).toBe(403);
    // A chat reads the project inbox (research runs did until VM-1890: they have the dev role).
    const chat = mdb.repos.runs.create({
      project_id: music.id,
      mode: 'chat',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    const chatHits = await search('q=conflict', tokens.create({ scope: `run:${chat.id}` }).secret);
    expect(chatHits.some((i) => i.type === 'inbox')).toBe(true);
    expect(chatHits.every((i) => i.project_id === music.id)).toBe(true);
    expect(other.slug).toBe('other');
  });

  it('a task key finds the task first; edits and deletes keep the index in sync', async () => {
    const t = await seed();
    const byKey = await search(`q=${t.key.toLowerCase()}`);
    expect(byKey[0]).toMatchObject({ id: t.id, key: t.key });
    await call('PATCH', `/tasks/${t.key}`, { title: 'Merge strategy for playlists' });
    expect((await search('q=merge&types=task')).map((i) => i.id)).toEqual([t.id]);
    expect((await search('q=conflict&types=task')).some((i) => i.id === t.id)).toBe(false);
    await app.inject({
      method: 'DELETE',
      url: `/api/v1/tasks/${t.key}`,
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(await search('q=merge&types=task')).toEqual([]);
  });

  it('open=true and status filter tasks and inbox items; memory stays; open with status is refused (VM-891)', async () => {
    const t = await seed();
    mdb.repos.tasks.update(t.id, { status: 'done' });
    const open = await search('q=conflict&open=true');
    expect(open.find((i) => i.id === t.id)).toBeUndefined();
    expect(open.map((i) => i.type)).toEqual(expect.arrayContaining(['task', 'inbox', 'memory']));
    expect(open.filter((i) => i.type !== 'memory').every((i) => !['done', 'cancelled'].includes(i.status))).toBe(true);
    // Its key does not pin a done task into open results either.
    expect((await search(`q=${t.key}&open=true&types=task`)).map((i) => i.id)).not.toContain(t.id);
    const done = await search('q=conflict&status=done,cancelled&types=task');
    expect(done.map((i) => i.id)).toEqual([t.id]);
    expect(await search('q=conflict&status=answered&types=inbox')).toEqual([]);
    const counts = (await call('GET', '/search?q=conflict&open=true&types=task')).body.counts;
    expect(counts.task).toBe(2);
    expect((await call('GET', '/search?q=conflict&open=true&status=ready')).status).toBe(400);
    expect((await call('GET', '/search?q=conflict&min_match=2')).status).toBe(400);
  });

  it('match=any finds tasks sharing most words of a draft title, more shared words first (VM-891)', async () => {
    const add = async (title: string, description = '') =>
      (await call<Task>('POST', '/projects/sync-music/tasks', { title, description })).body;
    const close = await add('Playlist sync drops tracks after a conflict', 'Two phones edit the same playlist.');
    const partial = await add('Playlist cover art is blurry');
    const far = await add('Tracks list scrolls slowly');
    await add('Login page typo');
    const draft = 'When playlists conflict the sync silently drops tracks';
    // Every word: nothing has them all.
    expect(await search(`q=${encodeURIComponent(draft)}&types=task`)).toEqual([]);
    const any = await search(`q=${encodeURIComponent(draft)}&types=task&match=any`);
    // Six meaningful words (when/the dropped): at least three shared.
    expect(any.map((i) => i.id)).toEqual([close.id]);
    expect(any[0]).toMatchObject({ matched: 5, words: 6 }); // "playlists" finds "Playlist"
    const loose = await search(`q=${encodeURIComponent(draft)}&types=task&match=any&min_match=1`);
    expect(loose.map((i) => i.id)).toEqual(expect.arrayContaining([close.id, partial.id, far.id]));
    expect(loose[0]!.id).toBe(close.id);
    const matched = loose.map((i) => i.matched!);
    expect([...matched].sort((a, b) => b - a)).toEqual(matched);
    expect(loose.find((i) => i.title === 'Login page typo')).toBeUndefined();
    // Combined with open: a done duplicate is left out.
    mdb.repos.tasks.update(close.id, { status: 'done' });
    const openAny = await search(`q=${encodeURIComponent(draft)}&types=task&match=any&open=true`);
    expect(openAny).toEqual([]);
    // Without match=any hits carry no matched/words.
    expect((await search('q=playlist&types=task'))[0]).not.toHaveProperty('matched');
  });

  it('counts hits per type over the whole match and pages past the limit (VM-699)', async () => {
    for (let i = 0; i < 7; i++) await call('POST', '/projects/sync-music/tasks', { title: `Bulk task ${i}` });
    for (let i = 0; i < 4; i++) await call('POST', '/projects/sync-music/memory', { kind: 'fact', title: `bulk ${i}` });
    const first = (await call('GET', '/search?q=bulk&limit=5')).body;
    expect(first.items).toHaveLength(5);
    expect(first.counts).toEqual({ task: 7, inbox: 0, memory: 4, run: 0 });
    // Pages cut one merged list: no overlap, nothing lost.
    const second = (await call('GET', '/search?q=bulk&limit=5&offset=5')).body;
    const third = (await call('GET', '/search?q=bulk&limit=5&offset=10')).body;
    expect(second.counts).toEqual(first.counts);
    const ids = [...first.items, ...second.items, ...third.items].map((i) => i.id);
    expect(ids).toHaveLength(11);
    expect(new Set(ids).size).toBe(11);
    expect((await call('GET', '/search?q=bulk&limit=20')).body.items.map((i) => i.id)).toEqual(ids);
    // Only the requested types are counted; filters apply to the counts too.
    expect((await call('GET', '/search?q=bulk&types=task&limit=1')).body.counts).toEqual({ task: 7 });
    expect((await call('GET', `/search?q=bulk&project=${other.slug}`)).body.counts).toEqual({
      task: 0,
      inbox: 0,
      memory: 0,
      run: 0,
    });
    expect((await call('GET', '/search?q=bulk&offset=901')).status).toBe(400);
  });

  it.each([
    ['a word of a script without spaces', '发票导出', '发票', { labels: ['web'] }],
    ['plain words of equal length', 'invoice page', 'invoice', undefined],
  ])('pages list every hit once after some were edited: %s (VM-2473)', async (_name, word, q, patch) => {
    const keys: string[] = [];
    for (let i = 0; i < 12; i++) {
      const title = `${word} ${String.fromCharCode(97 + i)}`;
      const { body } = await call<Task>('POST', '/projects/sync-music/tasks', { title, allow_duplicate: true });
      keys.push(body.key);
    }
    // An edit moves a row to the end of the index.
    for (const key of keys.slice(0, 5)) {
      const res = await call('PATCH', `/tasks/${key}`, patch ?? { title: `Invoice page ${key.slice(-1)}` });
      expect(res.status).toBe(200);
    }
    const seen: (string | null)[] = [];
    for (let offset = 0; offset < 12; offset += 4) {
      const hits = await search(`types=task&q=${encodeURIComponent(q)}&limit=4&offset=${offset}`);
      seen.push(...hits.map((h) => h.key));
    }
    expect(seen.sort()).toEqual(keys.sort());
  });

  it('a task found by its key counts once and stays first on page one only (VM-699)', async () => {
    const t = await seed();
    const byKey = (await call('GET', `/search?q=${t.key}&types=task`)).body;
    expect(byKey.counts).toEqual({ task: 1 });
    expect(byKey.items.map((i) => i.id)).toEqual([t.id]);
    expect((await call('GET', `/search?q=${t.key}&types=task&offset=1`)).body.items).toEqual([]);
  });
});

describe('transcript search (task VM-9)', () => {
  const at = '2026-12-01T10:00:00.000Z';
  function runWith(project: Project, task: Task | null, texts: string[]) {
    const node = mdb.repos.nodes.getByName('pi') ?? mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never);
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      node_id: node.id,
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: task ? [task.id] : [],
    });
    app.transcripts!.ingest(
      node.id,
      run.id,
      texts.map((text, i) => ({
        seq: i + 1,
        at,
        line: `{"raw":${i}}`,
        events: i === 0 ? [{ kind: 'tool', name: 'Bash', input: { command: text } }] : [{ kind: 'text', text }],
      })) as never,
    );
    return run;
  }

  it('finds text from a run: one hit per run, its best entry, titled with its task; tool calls are not indexed', async () => {
    const task = await seed();
    const run = runWith(music, task, [
      'grep quokkaspecial in the tool input only',
      'I fixed the flaky turnstile reconciliation.',
      'The turnstile check now waits for the lock.',
    ]);
    const hits = await search('q=turnstile');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      type: 'run',
      id: run.id,
      project_id: music.id,
      status: 'queued',
      title: `dev run · ${task.key} ${task.title}`,
    });
    expect(hits[0]!.seq).toBeGreaterThanOrEqual(2);
    expect(hits[0]!.snippet).toContain('\uE000turnstile\uE001');
    expect(await search('q=quokkaspecial')).toEqual([]);
    expect(await search('q=turnstile&types=task,memory')).toEqual([]);
    // Project scoping: the other project's controller does not see it, this one's does.
    expect(await search(`q=turnstile&project=${other.slug}`)).toEqual([]);
    expect((await search('q=turnstile', ctl)).map((h) => h.id)).toEqual([run.id]);
    // Runs count once per run, however many entries match (VM-699).
    expect((await call('GET', '/search?q=turnstile&types=run')).body.counts).toEqual({ run: 1 });
    // A CJK word inside a transcript line (VM-2061).
    runWith(music, task, ['', '我修复了购物车的运费计算。']);
    const cjk = await search(`q=${encodeURIComponent('运费')}&types=run`);
    expect(cjk).toHaveLength(1);
    expect(cjk[0]!.snippet).toBe('我修复了购物车的\uE000运费\uE001计算。');
  });

  it('a run that says the word many times hides no other run, on one page or over several (VM-2473)', async () => {
    const node = mdb.repos.nodes.create({ name: 'pi-many', arch: 'arm64' } as never).id;
    const run = (lines: string[]) => {
      const { id } = mdb.repos.runs.create({
        project_id: music.id,
        mode: 'dev',
        node_id: node,
        provider: 'claude',
        model: 'm',
        effort: 'low',
        task_ids: [],
      });
      const entries = lines.map((text, i) => ({ seq: i + 1, text }));
      mdb.repos.transcriptIndex.add(id, entries, lines.length);
      return id;
    };
    const long = 'The checkout page was slow, so I looked at the invoice job and what it reads from the database.';
    const talker = run(Array.from({ length: 120 }, (_, i) => `Invoice step ${i + 1}.`));
    const runs = [talker, ...Array.from({ length: 5 }, () => run(['Nothing here.', long]))].sort();
    for (const q of ['q=invoice', 'q=invoice%20checkout&match=any']) {
      const { body } = await call('GET', `/search?types=run&${q}&limit=20`);
      expect(body.counts.run).toBe(6);
      expect(body.items.map((h) => h.id).sort()).toEqual(runs);
      // The best entry of each run, with its snippet.
      for (const h of body.items) {
        expect(h.seq).toBe(h.id === talker ? 1 : 2);
        expect(h.snippet).toMatch(/invoice/i);
      }
      const paged: string[] = [];
      for (let offset = 0; offset < 6; offset += 2) {
        paged.push(...(await search(`types=run&${q}&limit=2&offset=${offset}`)).map((h) => h.id));
      }
      expect(paged).toEqual(body.items.map((h) => h.id));
    }
  });

  it('backfills runs indexed before (gc) and drops a run from the index when retention removes its transcript', async () => {
    const run = runWith(other, null, ['', 'walrus migration plan']);
    // As if the run predates the index: forget it, then let the gc job's retention backfill it.
    mdb.repos.transcriptIndex.remove(run.id);
    expect(await search('q=walrus')).toEqual([]);
    expect(mdb.repos.transcriptIndex.unindexed(10)).toEqual([run.id]);
    const { job } = app.jobs!.enqueue({ kind: 'gc', scope: 'global', key: null, max_attempts: 1, created_by: 'test' });
    for (let i = 0; i < 100 && app.jobs!.load(job.id).status !== 'succeeded'; i++) {
      app.jobs!.tick();
      await new Promise((r) => setTimeout(r, 20));
    }
    expect((await search('q=walrus')).map((h) => [h.id, h.title])).toEqual([[run.id, 'dev run']]);
    // Retention: keep 1 per mode; a newer run of the same project and mode pushes this one out.
    mdb.repos.runs.update(run.id, { status: 'succeeded' });
    const newer = runWith(other, null, ['', 'newer']);
    mdb.repos.runs.update(newer.id, { status: 'succeeded' });
    mdb.repos.config.put({ transcripts: { keep_per_mode: 1 } });
    const r = await new (await import('../src/transcripts/index.js')).TranscriptRetention({
      repos: mdb.repos,
      store: { remove: () => {}, finalize: () => false } as never,
    }).gc(1);
    expect(r.removed).toBe(1);
    expect(await search('q=walrus')).toEqual([]);
  });
});
