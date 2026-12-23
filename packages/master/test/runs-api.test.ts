// Runs API (task 267): list/show/start/stop with scopes (run tokens read only their own run).
import type { Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let alpha: Project;
let beta: Project;

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  alpha = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  beta = mdb.repos.projects.create({ slug: 'beta', name: 'Beta' });
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

const mkRun = (project: Project, status: Run['status'] = 'running') =>
  mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status,
  }) as Run;

async function call<T = Run>(method: 'GET' | 'POST', url: string, bearer = owner, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

describe('/runs', () => {
  it('lists and shows runs; run tokens and controllers their project (VM-1773)', async () => {
    const a1 = mkRun(alpha);
    const a2 = mkRun(alpha, 'queued');
    const b1 = mkRun(beta);
    const list = await call<{ items: Run[] }>('GET', '/runs');
    expect(list.body.items.map((r) => r.id).sort()).toEqual([a1.id, a2.id, b1.id].sort());
    expect(
      (await call<{ items: Run[] }>('GET', '/runs?project=alpha&status=queued')).body.items.map((r) => r.id),
    ).toEqual([a2.id]);
    expect((await call('GET', `/runs/${a1.id}`)).body.id).toBe(a1.id);
    // filter[id] (VM-616): whether a run exists without a 404.
    const byId = (id: string) => call<{ items: Run[] }>('GET', `/runs?project=alpha&filter[id]=${id}&limit=1`);
    expect((await byId(a1.id)).body.items.map((r) => r.id)).toEqual([a1.id]);
    expect((await byId(b1.id)).body.items).toEqual([]);
    expect((await byId('01NOSUCHRUN0000000000000000')).status).toBe(200);
    expect((await byId('01NOSUCHRUN0000000000000000')).body.items).toEqual([]);

    const runTok = tokens.create({ scope: `run:${a1.id}` }).secret;
    expect((await call('GET', `/runs/${a1.id}`, runTok)).status).toBe(200);
    // VM-1773: a dev run reads every run of its project (show and system log), never another project's.
    expect((await call('GET', `/runs/${a2.id}`, runTok)).status).toBe(200);
    expect((await call('GET', `/runs/${a2.id}/log`, runTok)).status).toBe(200);
    expect((await call('GET', `/runs/${b1.id}`, runTok)).status).toBe(403);
    expect((await call('GET', `/runs/${b1.id}/log`, runTok)).status).toBe(403);
    const listed = await call<{ items: Run[] }>('GET', '/runs', runTok);
    expect(listed.body.items.map((r) => r.id).sort()).toEqual([a1.id, a2.id].sort());
    expect((await call('GET', '/runs?project=beta', runTok)).status).toBe(403);
    expect((await call('POST', `/runs/${a2.id}/stop`, runTok)).status).toBe(403);

    const ctl = tokens.create({ scope: `controller:${alpha.id}` }).secret;
    const mine = await call<{ items: Run[] }>('GET', '/runs', ctl);
    expect(mine.body.items.map((r) => r.id).sort()).toEqual([a1.id, a2.id].sort());
    expect((await call('GET', '/runs?project=beta', ctl)).status).toBe(403);
    expect((await call('GET', `/runs/${b1.id}`, ctl)).status).toBe(403);
  });

  it('titles a chat by its first text message, however many follow (VM-2695)', async () => {
    const chat = (project: Project) =>
      mdb.repos.runs.create({ project_id: project.id, mode: 'chat', provider: 'claude', model: 'm', effort: 'low' });
    const say = (run_id: string, text: string) =>
      mdb.repos.events.append({ type: 'run.input', actor: 'owner', project_id: alpha.id, run_id, data: { text } });
    const [long, empty, dev] = [chat(alpha), chat(alpha), mkRun(alpha)];
    say(long.id, '  \n');
    say(long.id, `\n Why does\n  checkout reload? ${'x'.repeat(300)}`);
    mdb.repos.events.append({ type: 'run.input.updated', actor: 'owner', run_id: empty.id, data: { text: 'edit' } });
    for (let i = 0; i < 600; i++) say(i % 2 ? long.id : dev.id, `later ${i}`);
    const { items } = (await call<{ items: Run[] }>('GET', '/runs?project=alpha')).body;
    const title = (id: string) => items.find((r) => r.id === id)!.title;
    expect(title(long.id)).toMatch(/^Why does checkout reload\? x+$/);
    expect(title(long.id)!.length).toBeLessThanOrEqual(200);
    expect(title(empty.id)).toBeNull();
    expect(items.find((r) => r.id === dev.id)).not.toHaveProperty('title');
    expect((await call('GET', `/runs/${long.id}`)).body.title).toBe(title(long.id));
    const picked = await call<{ items: Partial<Run>[] }>('GET', `/runs?mode=chat&fields=id`);
    expect(picked.body.items.map((r) => Object.keys(r))).toEqual([['id'], ['id']]);
  });

  it('stops a queued run and refuses an ended one; start without nodes is 409 no_placement', async () => {
    const q = mkRun(alpha, 'queued');
    const stopped = await call('POST', `/runs/${q.id}/stop`);
    expect(stopped.body).toMatchObject({ status: 'stopped', reason: 'stopped by owner' });
    expect((await call('POST', `/runs/${q.id}/stop`)).status).toBe(409);
    const start = await call<{ error: { code: string; details: { reason: string } } }>(
      'POST',
      '/projects/alpha/runs',
      owner,
      {
        mode: 'dev',
      },
    );
    expect(start.status).toBe(409);
    expect(start.body.error.details.reason).toBe('no_placement');
    expect((await call('POST', '/projects/nope/runs', owner, {})).status).toBe(404);
  });

  it('previews a start with the same refusals and scopes (task VM-499)', async () => {
    // The start's 409 is an expected state of the confirm: 200 with the refusal (VM-1256).
    const pre = await call<{ refused: { code: string; message: string; details: { reason: string } } }>(
      'POST',
      '/projects/alpha/runs/preview',
      owner,
      {},
    );
    expect([pre.status, pre.body.refused.code, pre.body.refused.details.reason]).toEqual([
      200,
      'conflict',
      'no_placement',
    ]);
    expect(pre.body.refused.message).toMatch(/no nodes have joined|no node can take the run/);
    const start = await call('POST', '/projects/alpha/runs', owner, {});
    expect(start.status).toBe(409);
    expect((await call('POST', '/projects/nope/runs/preview', owner, {})).status).toBe(404);
    const ctl = tokens.create({ scope: `controller:${beta.id}` }).secret;
    expect((await call('POST', '/projects/alpha/runs/preview', ctl, {})).status).toBe(403);
    expect(mdb.repos.runs.list({ project_id: alpha.id })).toHaveLength(0);
  });

  it('a repo without a remote (no git provider) refuses the start before placement (task 276)', async () => {
    mdb.repos.repos.create({ project_id: alpha.id, name: 'workspace', role: 'workspace' });
    const start = await call<{ error: { message: string; details: { reason: string; repos: string[] } } }>(
      'POST',
      '/projects/alpha/runs',
      owner,
      { mode: 'dev' },
    );
    expect(start.status).toBe(409);
    expect(start.body.error.details).toMatchObject({ reason: 'repo_without_remote', repos: ['workspace'] });
    expect(start.body.error.message).toContain('vibem repo set workspace --project alpha --remote <url>');
    expect(mdb.repos.runs.list({ project_id: alpha.id })).toHaveLength(0);
  });

  it('a repo still holding a provider ref (saved before VM-48) refuses the start with a clear message', async () => {
    mdb.repos.repos.create({ project_id: alpha.id, name: 'workspace', role: 'workspace', remote: 'gitea:agent/app' });
    const start = await call<{ error: { message: string; details: { reason: string; repos: string[] } } }>(
      'POST',
      '/projects/alpha/runs',
      owner,
      { mode: 'dev' },
    );
    expect(start.status).toBe(409);
    expect(start.body.error.details).toMatchObject({ reason: 'repo_unresolved_ref', repos: ['workspace'] });
    expect(start.body.error.message).toContain('vibem repo set workspace --project alpha --remote gitea:agent/app');
    expect(mdb.repos.runs.list({ project_id: alpha.id })).toHaveLength(0);
  });
});
