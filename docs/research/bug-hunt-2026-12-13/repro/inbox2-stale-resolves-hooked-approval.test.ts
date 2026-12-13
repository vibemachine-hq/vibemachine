// Bug hunt 2026-12-13 (wave 2, inbox2): a run's `vibem approve-request publish` approval (no linked task) whose gate
// has a `gate_hooks.publish` webhook. When the run ends, GateHooks notes on the item "Approving still calls the publish
// hook" (task 314) — but the stale sweep marks the same item "the run that asked ended without the answer" and, with
// the default `inbox.stale: auto`, resolves it 60 min later. The owner can then no longer approve (409), so the hook
// the note promised never runs.
import type { InboxItem, Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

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
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  mdb.repos.config.put({ gate_hooks: { publish: { webhook: 'https://ci.example.com/hooks/publish' } } } as never);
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

async function call<T = InboxItem>(method: 'GET' | 'POST', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

describe('stale sweep vs gate hooks (inbox2)', () => {
  it('an approval whose gate has a hook stays approvable after its run ended', async () => {
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    const bearer = tokens.create({ scope: `run:${run.id}` }).secret;
    const created = await call(
      'POST',
      '/inbox',
      {
        type: 'approval',
        gate: 'publish',
        title: 'Publish v1.2 to the store',
        options: [
          { key: 'approve', label: 'Approve' },
          { key: 'reject', label: 'Reject' },
        ],
      },
      bearer,
    );
    expect(created.status).toBe(201);
    const id = created.body.id;
    mdb.repos.runs.update(run.id, { status: 'succeeded', ended_at: new Date(clock).toISOString() } as never);
    app.inbox!.sweepStale();
    clock += 61 * MIN;
    app.inbox!.sweepStale();
    const item = (await call('GET', `/inbox/${id}`)).body;
    expect.soft(item.status).toBe('open');
    const approved = await call('POST', `/inbox/${id}/answer`, { option: 'approve' });
    expect(approved.status).toBe(200);
  });
});
