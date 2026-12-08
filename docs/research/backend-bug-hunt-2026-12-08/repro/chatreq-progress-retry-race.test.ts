// VM-1223 backend bug hunt, chat requests: two overlapping Retry clicks on a failed progress card start two runs.
// ChatRequests.retry() checks `answered` + can_retry, then awaits the owner's call (POST /projects/:id/runs), and only
// then reopens the card (WHERE state = 'answered'). A second Retry while the first call is in flight passes the same
// checks and starts a second run; its reopen fails with 409, so that run is started but followed by nothing.
// Unlike applyOwnerAction/startLogin, retry() takes no per-request `applying` guard.
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import type { OwnerCall } from '../../../../packages/master/src/runs/chat-owner-actions.js';
import { ChatProgress } from '../../../../packages/master/src/runs/chat-progress.js';
import { ChatRequests } from '../../../../packages/master/src/runs/chat-requests.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let project: Project;

beforeEach(() => {
  mdb = memoryDb();
  project = mdb.repos.projects.create({ name: 'Prog', slug: 'prog' } as never) as Project;
});
afterEach(() => mdb.close());

const tick = () => new Promise((r) => setTimeout(r, 0));

function run(mode: string, status: string): Run {
  return mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status,
    task_ids: ['01M96Z0000000000000000TASK'],
  } as never) as Run;
}

describe('progress card retry race (VM-1223 repro)', () => {
  it('two overlapping retries of one failed card start one run, not two', async () => {
    const svc = new ChatRequests({
      repos: mdb.repos,
      progress: new ChatProgress({ repos: mdb.repos }),
      deliver: async (r) => r,
    });
    const chat = run('controller', 'running');
    const dev = run('dev', 'failed');
    mdb.repos.runs.update(dev.id, { reason: 'exit 1' } as never);
    const grant = { kind: 'run' as const, run: chat.id, project: project.id };
    const card = svc.create(chat.id, { kind: 'progress', spec: { ref: { type: 'run', id: dev.id } } }, grant, 'x');
    await tick();
    expect(svc.get(card.id, undefined).state).toBe('answered');

    // The owner's POST /projects/:id/runs: a new queued run each time, answered after a moment (the real call goes
    // through the API, placement and the scheduler).
    const started: string[] = [];
    const ownerCall: OwnerCall = async () => {
      const next = run('dev', 'queued');
      started.push(next.id);
      await new Promise((r) => setTimeout(r, 20));
      return { status: 201, body: next };
    };
    const results = await Promise.allSettled([
      svc.retry(card.id, 'owner', ownerCall),
      svc.retry(card.id, 'owner', ownerCall),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    // Only one retry may make the owner's call: the second must be refused before it starts a run.
    expect(started).toHaveLength(1);
  });
});
