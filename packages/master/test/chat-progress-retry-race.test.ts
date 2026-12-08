// VM-1281 (found by the VM-1223 backend bug hunt): two overlapping Retry clicks on a failed progress card.
// retry() checks `answered` + can_retry, awaits the owner's call (POST /projects/:id/runs) and only then reopens the
// card. Before the fix a second Retry during the first call passed the same checks and started a second run; now the
// card is reserved for the whole retry and the second click gets 409 not_retryable before any call.
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import type { OwnerCall } from '../src/runs/chat-owner-actions.js';
import { ChatProgress } from '../src/runs/chat-progress.js';
import { ChatRequests } from '../src/runs/chat-requests.js';
import { memoryDb } from './db.js';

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

describe('progress card retry race (VM-1281)', () => {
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
    expect(results[1]).toMatchObject({
      status: 'rejected',
      reason: { statusCode: 409, details: { reason: 'not_retryable' } },
    });
    // Only one retry may make the owner's call: the second must be refused before it starts a run.
    expect(started).toHaveLength(1);
  });
});
