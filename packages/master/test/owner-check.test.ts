// Owner checks (task VM-113): a run that cannot verify an acceptance criterion hands it to the owner — an
// `owner_task` inbox item linked to the task, the task waits on it; Done → done, Failed → ready with the note; test
// runs do not pick a waiting task.
import type { InboxItem, Project, Task, TaskNext } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { TAKEN_NOTE, takeMessage } from '../src/inbox/service.js';
import { memoryDb } from './db.js';

/** Run evidence every owner check carries (task VM-1662). */
const EV = { verified_in: 'docker', evidence: 'run log: Tests 3 passed', left_for_owner: 'real Pi' } as const;
/** A check only a person can do (task VM-3124). */
const person = (what: string) => ({
  owner_steps: [{ do: what, look_for: 'it works', minutes: 2 }],
  place: 'Test board',
});

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;

beforeEach(async () => {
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
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

function runToken(mode: 'dev' | 'test'): string {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  return tokens.create({ scope: `run:${run.id}` }).secret;
}
async function call<T>(method: 'GET' | 'POST', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T & { error?: { code: string } } };
}

async function inReview(title: string): Promise<Task> {
  const t = (await call<Task>('POST', '/projects/sync-music/tasks', { title, acceptance: ['works on the Pi'] })).body;
  mdb.repos.tasks.update(t.id, { status: 'review' });
  return mdb.repos.tasks.get(t.id) as Task;
}

describe('owner checks (task VM-113)', () => {
  it('a test run hands the check to the owner; Done finishes the task, the item resolves', async () => {
    const t = await inReview('host integration test');
    const test = runToken('test');
    const res = await call<Task>(
      'POST',
      `/tasks/${t.key}/wait-owner`,
      {
        run_steps: ['Run `scripts/gitea-it.sh` on the host; it must end with "1 passed".'],
        run_cannot: 'the run has no access to the host',
        verified: 'Unit tests pass; docker is not available in the run (`docker ps`: command not found).',
        verified_in: 'test_machine',
        evidence: 'artifact 01M9TESTARTIFACT (the IT log of the test machine)',
        left_for_owner: 'the real Gitea on the host',
      },
      test,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'waiting' });
    const item = mdb.repos.inbox.get(res.body.waiting_on!) as InboxItem;
    expect(item).toMatchObject({
      type: 'owner_task',
      status: 'open',
      task_ids: [t.id],
      title: `Owner check needed: ${t.key} host integration test`,
    });
    expect(item.options.map((o) => o.key)).toEqual(['done', 'failed']);
    expect(item.context).toContain('scripts/gitea-it.sh');
    expect(item.context).toContain('docker is not available in the run');
    // Run evidence (task VM-1662): its own section, read by the inbox card; the event carries the place.
    expect(item.context).toContain(
      '## Evidence\n- Verified in: test_machine\n- Reference: artifact 01M9TESTARTIFACT (the IT log of the test machine)\n- Left for the owner: the real Gitea on the host',
    );
    const moved = mdb.repos.events
      .list({ type: 'task.updated', task_id: t.id, limit: 10 })
      .find((e) => (e.data as { action?: string }).action === 'wait_owner');
    expect(moved?.data).toMatchObject({ verified_in: 'test_machine', left_for_owner: 'the real Gitea on the host' });
    // From a running run the master tried to push its branch (task VM-276): no node here, so the item says so.
    expect(item.context).toMatch(/## How to get this build\nThe run's work could not be pushed: /);
    expect(item.context.trimEnd()).toMatch(/Answer \*\*Done\*\*[^\n]*$/);

    // Test runs do not pick it up again while it waits.
    const next = (await call<TaskNext>('GET', '/projects/sync-music/tasks/next?mode=test', undefined, test)).body;
    expect(next.task?.key ?? null).not.toBe(t.key);
    // The run cannot answer for the owner.
    expect((await call('POST', `/inbox/${item.id}/answer`, { option: 'done' }, test)).status).toBe(403);

    expect((await call('POST', `/inbox/${item.id}/answer`, { option: 'done', text: 'all green' })).status).toBe(200);
    expect(mdb.repos.tasks.get(t.id)).toMatchObject({ status: 'done', waiting_on: null });
    expect(mdb.repos.inbox.get(item.id)!.status).toBe('resolved');
  });

  it('Failed sends the task back to ready with the note (attempts + 1); only in_progress/review tasks can wait', async () => {
    const t = await inReview('flash the board');
    const waiting = (
      await call<Task>(
        'POST',
        `/tasks/${t.key}/wait-owner`,
        { ...person('Flash it and watch the LED'), ...EV },
        runToken('dev'),
      )
    ).body;
    await call('POST', `/inbox/${waiting.waiting_on}/answer`, { option: 'failed', text: 'LED stays dark' });
    const back = mdb.repos.tasks.get(t.id)!;
    expect(back).toMatchObject({ status: 'ready', waiting_on: null, attempts: t.attempts + 1 });
    expect(back.handoff).toContain('Owner check failed: LED stays dark');

    const ready = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'not started' })).body;
    const refused = await call('POST', `/tasks/${ready.key}/wait-owner`, { ...person('x'), ...EV });
    expect([refused.status, refused.body.error?.code]).toEqual([409, 'invalid_transition']);
    expect((await call('POST', `/tasks/${t.key}/wait-owner`, { ...person('  '), ...EV })).status).toBe(400);
  });
});

describe('owner checks need run evidence (task VM-1662)', () => {
  it('refuses a check without verified_in, its evidence or reason, or left_for_owner (400 with a hint)', async () => {
    const t = await inReview('evidence first');
    const dev = runToken('dev');
    const refuse = async (body: Record<string, unknown>, hint: RegExp) => {
      const res = await call('POST', `/tasks/${t.key}/wait-owner`, { steps: 'Plug in the Pi', ...body }, dev);
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(res.body.error?.code).toBe('validation_failed');
      expect(JSON.stringify(res.body)).toMatch(hint);
    };
    await refuse({ left_for_owner: 'real Pi' }, /verified_in is required: where the run checked it first/);
    await refuse({ verified_in: 'vibes', left_for_owner: 'real Pi' }, /docker, test_machine, fixtures or none/);
    await refuse({ verified_in: 'docker', left_for_owner: 'real Pi' }, /needs evidence: an artifact or run-log/);
    await refuse({ verified_in: 'none', left_for_owner: 'real Pi' }, /none needs a reason/);
    await refuse({ verified_in: 'fixtures', evidence: 'fixtures/x.json' }, /left_for_owner is required/);
    await refuse({ verified_in: 'fixtures', evidence: 'fixtures/x.json', left_for_owner: ' ' }, /left_for_owner/);
    expect(mdb.repos.tasks.get(t.id)!.status).toBe('review');

    // none with a reason is a check the card flags as not verified in a run.
    const ok = await call<Task>(
      'POST',
      `/tasks/${t.key}/wait-owner`,
      {
        ...person('Plug in the Pi'),
        verified_in: 'none',
        reason: 'needs the USB camera',
        left_for_owner: 'the camera',
      },
      dev,
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(mdb.repos.inbox.get(ok.body.waiting_on!)!.context).toContain(
      '## Evidence\n- Verified in: none\n- Why not: needs the USB camera\n- Left for the owner: the camera',
    );
  });
});

describe('owner checks answered by controllers (task VM-460)', () => {
  it('a controller answers an owner check only with evidence; the owner may answer without', async () => {
    const t = await inReview('host check');
    const waiting = (
      await call<Task>('POST', `/tasks/${t.key}/wait-owner`, { ...person('Run it'), ...EV }, runToken('dev'))
    ).body;
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    const bare = await call('POST', `/inbox/${waiting.waiting_on}/answer`, { option: 'done' }, ctl);
    expect(bare.status).toBe(400);
    expect(bare.body.error?.code).toBe('validation_failed');
    expect(
      (await call('POST', `/inbox/${waiting.waiting_on}/answer`, { option: 'done', text: 'ok' }, ctl)).status,
    ).toBe(400);
    const evidence = 'Ran scripts/host-it.sh on the host -> Tests 3 passed (3). Not checked: nothing.';
    const ok = await call<InboxItem>(
      'POST',
      `/inbox/${waiting.waiting_on}/answer`,
      { option: 'done', text: evidence },
      ctl,
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(mdb.repos.tasks.get(t.id)).toMatchObject({ status: 'done' });

    // The owner's own answer needs no text (unchanged).
    const t2 = await inReview('second');
    const w2 = (await call<Task>('POST', `/tasks/${t2.key}/wait-owner`, { ...person('Look'), ...EV }, runToken('dev')))
      .body;
    expect((await call('POST', `/inbox/${w2.waiting_on}/answer`, { option: 'done' })).status).toBe(200);
  });

  it('take: only in danger mode, only owner checks, owner scope', async () => {
    const t = await inReview('take me');
    const w = (await call<Task>('POST', `/tasks/${t.key}/wait-owner`, { ...person('Run it'), ...EV }, runToken('dev')))
      .body;
    const off = await call('POST', `/inbox/${w.waiting_on}/take`);
    expect(off.status).toBe(409);
    expect(off.body.error?.code).toBe('conflict');
    // Runs and project controllers cannot take checks.
    expect((await call('POST', `/inbox/${w.waiting_on}/take`, undefined, runToken('dev'))).status).toBe(403);
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    expect((await call('POST', `/inbox/${w.waiting_on}/take`, undefined, ctl)).status).toBe(403);
    const q = (await call<InboxItem>('POST', '/inbox', { type: 'question', title: 'Colour?' })).body;
    mdb.repos.config.put({
      controllers: { danger_mode: true, danger_mode_until: new Date(Date.now() + 3_600_000).toISOString() },
    } as never);
    expect((await call('POST', `/inbox/${q.id}/take`)).status).toBe(400);
  });

  it('the take message carries the steps, the build, the task, the run branches and how to answer', () => {
    const item = {
      id: '01ITEM',
      type: 'owner_task',
      title: 'Owner check needed: SYN-4 host check',
      context:
        '## Steps for the owner\nRun `scripts/host-it.sh`\n\n## How to get this build\n- `ws`: branch `vibem/run-1` at `abc`',
      thread: [
        { by: 'owner', text: 'Please use the Deck', at: '2026-12-03T10:00:00Z' },
        { by: 'owner', text: TAKEN_NOTE, at: '2026-12-03T10:01:00Z' },
      ],
    } as unknown as InboxItem;
    const msg = takeMessage(item, {
      project: 'sync-music',
      tasks: [{ key: 'SYN-4', title: 'host check', status: 'waiting' }],
      run: { id: '01RUN', branches: { ws: 'vibem/run-1' } },
    });
    expect(msg).toMatch(/^Take this check: the owner handed you owner check 01ITEM/);
    expect(msg).toContain('skill `owner-checks`');
    expect(msg).toContain('Project: sync-music');
    expect(msg).toContain('Task: SYN-4 host check (waiting)');
    expect(msg).toContain('Run branches: ws → vibem/run-1');
    expect(msg).toContain('Run `scripts/host-it.sh`');
    expect(msg).toContain('## How to get this build');
    expect(msg).toContain('- owner: Please use the Deck');
    expect(msg).not.toContain(TAKEN_NOTE);
    expect(msg).toContain('vibem inbox answer 01ITEM done -m "<evidence>"');
    expect(msg).toContain('vibem inbox say 01ITEM "needs the owner:');
  });
});
