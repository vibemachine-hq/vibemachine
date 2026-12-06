// One question per card and question groups (task VM-927): POST /inbox refuses a question/decision that packs several
// questions (Q1/Q2, numbered questions, options keyed per question) with a message to split it; related questions
// share a `group`, are listed together, answered and auto-resolved one by one, and a task blocked by a group goes
// back to ready only when every question of it is answered.
import type { InboxItem, Project, Task } from '@vibem/shared';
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
let project: Project;
let clock: number;
const MIN = 60_000;

beforeEach(async () => {
  clock = Date.parse('2026-11-25T12:00:00Z');
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'sync-music', name: 'Sync Music' });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
    now: () => clock,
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
async function call<T = InboxItem>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const getTask = async (key: string) => (await call<Task>('GET', `/tasks/${key}`)).body;
const getItem = async (id: string) => (await call('GET', `/inbox/${id}`)).body;
const sweep = () => app.inbox!.expireDue();
const options = [
  { key: 'a', label: 'Last modified wins' },
  { key: 'b', label: 'Ask every time' },
];

const ask = (body: object, bearer = owner) => call('POST', '/inbox', body, bearer);
const list = async (qs: string) =>
  (await call<{ items: InboxItem[] }>('GET', `/inbox?${qs}`)).body.items.map((i) => i.title).sort();

describe('one question per card', () => {
  it('refuses Q1/Q2 items with a message to split them', async () => {
    const dev = runToken();
    const res = await call<{ error: { code: string; message: string; details: { questions: string[] } } }>(
      'POST',
      '/inbox',
      {
        type: 'question',
        title: 'Integrations: open points',
        context: 'Q1: Gemini auth?\nQ2: Ollama host?\nQ3: trials?',
        options,
        default: 'a',
      },
      dev,
    );
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_failed');
    expect(res.body.error.message).toContain('one question/decision item per question');
    expect(res.body.error.message).toContain('--group');
    expect(res.body.error.details.questions).toEqual(['Q1', 'Q2', 'Q3']);
    expect(mdb.repos.inbox.list({})).toHaveLength(0);
  });

  it('refuses numbered questions and options of several questions, also from controllers and decisions', async () => {
    const numbered = await ask({
      type: 'decision',
      title: 'Run rights',
      context: '1. Should presets be global?\n2. Who may grant everything?',
    });
    expect(numbered.status).toBe(400);
    const keyed = await ask({
      type: 'question',
      title: 'Integrations',
      options: [
        { key: 'q1a', label: 'API key' },
        { key: 'q2a', label: 'Local' },
      ],
    });
    expect(keyed.status).toBe(400);
  });

  it('lets single questions and other item types pass', async () => {
    expect(
      (
        await ask({
          type: 'question',
          title: 'Gemini: API key or OAuth?',
          context: 'Background: docs/proposals/VM-823.md. Q1 of the set.',
          options,
          default: 'a',
        })
      ).status,
    ).toBe(201);
    // A proposal may list open points.
    expect((await ask({ type: 'proposal', title: 'Plan', context: 'Q1: x\nQ2: y' })).status).toBe(201);
  });
});

describe('question groups', () => {
  it('stores the group and the recommendation and lists a group', async () => {
    const dev = runToken();
    const a = await ask(
      { type: 'question', title: 'Gemini auth?', options, default: 'a', recommended: 'b', group: 'VM-823-ai' },
      dev,
    );
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ group_key: 'VM-823-ai', recommended_option: 'b', default_option: 'a' });
    await ask({ type: 'question', title: 'Ollama host?', options, group: 'VM-823-ai' }, dev);
    await ask({ type: 'question', title: 'Unrelated?', options }, dev);
    expect(await list('group=VM-823-ai')).toEqual(['Gemini auth?', 'Ollama host?']);
    expect(await list('filter[group_key]=VM-823-ai')).toEqual(['Gemini auth?', 'Ollama host?']);
    expect((await ask({ type: 'question', title: 'x?', options, recommended: 'z' })).status).toBe(400);
    expect((await ask({ type: 'question', title: 'x?', options, group: 'has space' })).status).toBe(400);
  });

  it('answers and auto-resolves each question on its own; a blocked task waits for the whole group', async () => {
    const dev = runToken();
    const t = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'work' })).body;
    expect((await call('POST', `/tasks/${t.key}/start`, undefined, dev)).status).toBe(200);
    const common = { type: 'question', options, default: 'a', blocking: true, task_ids: [t.key], group: 'rights' };
    const q1 = (await ask({ ...common, title: 'Presets global?', auto_resolve_after: 60 }, dev)).body;
    const q2 = (await ask({ ...common, title: 'Who grants everything?', auto_resolve_after: 120 }, dev)).body;
    const q3 = (await ask({ ...common, title: 'Audit log?', auto_resolve_after: 240 }, dev)).body;
    expect((await getTask(t.key)).status).toBe('blocked');

    // The owner answers one; the task still waits for the others.
    expect((await call('POST', `/inbox/${q2.id}/answer`, { option: 'b' })).status).toBe(200);
    expect((await getItem(q2.id)).status).toBe('answered');
    expect((await getItem(q1.id)).status).toBe('open');
    expect((await getTask(t.key)).status).toBe('blocked');

    // The first default applies on its own deadline, only to its own question.
    clock += 60 * MIN;
    expect(sweep()).toBe(1);
    expect(await getItem(q1.id)).toMatchObject({ status: 'expired', answer: { option: 'a', by: 'auto' } });
    expect((await getItem(q3.id)).status).toBe('open');
    expect((await getTask(t.key)).status).toBe('blocked');

    // The last answer lets the task (and the run waiting on the group) continue.
    expect((await call('POST', `/inbox/${q3.id}/answer`, { option: 'a' })).status).toBe(200);
    expect((await getTask(t.key)).status).toBe('ready');
    const statuses = (await call<{ items: InboxItem[] }>('GET', '/inbox?group=rights')).body.items.map((i) => i.status);
    expect(statuses.sort()).toEqual(['answered', 'answered', 'expired']);
  });
});
