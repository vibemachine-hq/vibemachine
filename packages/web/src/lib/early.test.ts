// The page's early requests (VM-3078): `index.html` asks for what the app will ask for, by the same URLs, and the API client
// takes each answer once.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ME_KEY } from '../auth/AuthGate.js';
import { boardKey, type BoardData } from '../pages/board/boardData.js';
import { projectKey, projectRefQuery } from '../ui/projects.js';
import { api } from './api.js';
import { EARLY_MAX_AGE_MS, startedEarly, takeEarly } from './early.js';
import { seedEarly } from './seedEarly.js';

const ID = '01JZZZZZZZZZZZZZZZZZZZZZZZ';
const html = readFileSync(fileURLToPath(new URL('../../index.html', import.meta.url)), 'utf8');
const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;

const ANSWERS: Record<string, unknown> = {
  me: { authenticated: true, setup_required: false },
  projects: { items: [{ id: ID }], next_cursor: null },
  board: { items: [] },
};
const kind = (url: string) => (url.endsWith('/auth/me') ? 'me' : url.endsWith('/task-board') ? 'board' : 'projects');

/** Runs the inline script on `path`; the URLs it asked for, and what it left for the app. */
async function open(path: string, answers: Record<string, unknown> = {}) {
  const asked: string[] = [];
  const window: { __vibemEarly?: typeof globalThis.__vibemEarly } = {};
  const fetch = async (url: string) => {
    asked.push(url);
    return new Response(JSON.stringify({ ...ANSWERS, ...answers }[kind(url)]));
  };
  runInNewContext(script, { window, fetch, location: { pathname: path }, Date });
  await window.__vibemEarly!.done;
  return { asked, early: window.__vibemEarly };
}

afterEach(() => {
  globalThis.__vibemEarly = undefined;
  startedEarly();
  vi.unstubAllGlobals();
});

describe('early requests', () => {
  it('a board asks for the session, its project and its tasks by the URLs of the app', async () => {
    const { asked } = await open('/projects/big/board');
    expect(asked).toEqual([
      api.url('getAuthMe'),
      api.url('listProjects', { query: projectRefQuery('big') }),
      api.url('getTaskBoard', { params: { id: ID }, query: {} }),
    ]);
  });

  it('asks only for the session elsewhere and signed out, and for no board of an unknown project', async () => {
    expect((await open('/')).asked).toHaveLength(1);
    expect((await open('/projects/big/runs')).asked).toHaveLength(1);
    expect((await open('/projects/big/board', { me: { authenticated: false } })).asked).toHaveLength(1);
    expect((await open('/projects/nope/board', { projects: { items: [] } })).asked).toHaveLength(2);
  });

  it('the API client takes an answer once, then asks the master', async () => {
    globalThis.__vibemEarly = (await open('/projects/big/board')).early;
    const fetch = vi.fn(async () => new Response(JSON.stringify({ items: ['fresh'] })));
    vi.stubGlobal('fetch', fetch);
    const board = () => api.ops.getTaskBoard({ params: { id: ID }, query: {} });
    expect(await board()).toEqual({ items: [] });
    expect(fetch).not.toHaveBeenCalled();
    expect(startedEarly()).toBe(true);
    expect(startedEarly()).toBe(false);
    expect(await board()).toEqual({ items: ['fresh'] });
  });

  it('the first render has the session, the project and its board', async () => {
    const board = { delta: false, items: [], deleted: [], counts: { open: 0, done: 0, cancelled: 0 }, as_of: 'T' };
    globalThis.__vibemEarly = (await open('/projects/big/board', { board: { ...board, complete: true } })).early;
    const client = new QueryClient();
    await seedEarly(client);
    expect(client.getQueryData(ME_KEY)).toEqual(ANSWERS.me);
    expect(client.getQueryData(projectKey('big'))).toEqual({ id: ID });
    expect(client.getQueryData<BoardData>(boardKey(ID))).toMatchObject({ tasks: [], complete: true, asOf: 'T' });
    expect(globalThis.__vibemEarly!.answers).toEqual({});
    expect(startedEarly()).toBe(true);
  });

  it('starts without answers that take too long; the API client takes them later', async () => {
    const url = api.url('getAuthMe');
    const late = new Promise<Response>(() => {});
    globalThis.__vibemEarly = { answers: { [url]: { at: Date.now(), answer: late } }, done: late };
    const client = new QueryClient();
    await seedEarly(client, 1);
    expect(client.getQueryData(ME_KEY)).toBeUndefined();
    expect(Object.keys(globalThis.__vibemEarly.answers)).toEqual([url]);
  });

  it('leaves out an old, a failed and a refused answer, and other methods', async () => {
    const at = Date.now();
    const set = (answer: Promise<Response>) =>
      (globalThis.__vibemEarly = { answers: { '/x': { at, answer } }, done: Promise.resolve() });
    set(Promise.resolve(new Response('{}')));
    expect(await takeEarly('/x', 'POST')).toBeNull();
    expect(await takeEarly('/x', 'GET', at + EARLY_MAX_AGE_MS + 1)).toBeNull();
    set(Promise.reject(new TypeError('offline')));
    expect(await takeEarly('/x', 'GET')).toBeNull();
    set(Promise.resolve(new Response('{}', { status: 503 })));
    expect(await takeEarly('/x', 'GET')).toBeNull();
    expect(startedEarly()).toBe(false);
  });
});
