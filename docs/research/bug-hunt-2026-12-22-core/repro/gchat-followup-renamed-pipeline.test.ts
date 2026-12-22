/**
 * VM-2222: a follow-up `deployed:<KEY>@<pipeline>` keeps the pipeline's name. When the pipeline is renamed or deleted
 * afterwards the follow-up waits for ever: it neither fires at the next deploy nor is it cancelled with a note.
 * Expected: SPEC §4.3 Follow-ups (VM-887, VM-1792/1793): "a follow-up that can no longer be acted on is `cancelled` … its
 * trigger can never hold"; a renamed pipeline is still the pipeline that was named. The chat follow-up of the same kind
 * answers "pipeline X is gone", also when it was only renamed (last test): it ends although the pipeline is there.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { ChatFollowUps } from '../../../../packages/master/src/runs/chat-follow-ups.js';
import { FollowupService } from '../../../../packages/master/src/tasks/followups.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let service: FollowupService;
let projectId: string;
let pipeline: { id: string; name: string };
let followup: string;
const owner = { kind: 'owner', actor: 'owner' } as const;

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const tasks = new TaskService({ db: mdb, events });
  projectId = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  service = new FollowupService({ db: mdb, tasks, events, sendController: () => Promise.resolve() } as never);
  pipeline = mdb.repos.pipelines.create({
    project_id: projectId,
    name: 'deploy-prod',
    triggers: [{ type: 'manual' }],
    rules: {},
    vars: {},
    secrets: [],
    steps: [{ name: 's', target: { http: { url: 'https://example.com/' } } }],
    rollback_steps: [],
    created_by: 'owner',
  } as never);
  const cart = tasks.create(projectId, { title: 'Cart' } as never, owner);
  followup = service.create(
    projectId,
    { title: 'Announce the cart', when: `deployed:${cart.key}@deploy-prod` } as never,
    owner,
  ).followup.id;
  mdb.repos.tasks.update(cart.id, { status: 'done', done_at: '2026-12-22T10:00:00.000Z' } as never);
});
afterEach(() => {
  service.stop();
  mdb.close();
});

/** A run of the pipeline after the task was done, then the 5-minute sweep. */
function deployed(): string {
  const p = mdb.repos.pipelines.get(pipeline.id);
  if (p) {
    mdb.repos.pipelineRuns.create({
      pipeline_id: p.id,
      pipeline_name: p.name,
      pipeline_version: 1,
      project_id: projectId,
      trigger: { type: 'manual', event_seq: null, ref: null, sha: null, data: {} },
      vars: {},
      status: 'succeeded',
      steps: [],
      rerun_of: null,
      from_step: null,
      created_by: 'owner',
      started_at: '2026-12-22T11:00:00.000Z',
      ended_at: '2026-12-22T11:05:00.000Z',
    } as never);
  }
  service.check(projectId);
  return mdb.repos.followups.get(followup)!.status;
}

describe('a follow-up that waits for a deploy by a pipeline', () => {
  it('control: fires when the pipeline succeeded', () => {
    expect(deployed()).toBe('fired');
  });

  it('fires also when the pipeline was renamed meanwhile', () => {
    mdb.repos.pipelines.update(pipeline.id, { name: 'release-prod' } as never);
    expect(deployed()).toBe('fired');
  });

  it('is cancelled when the pipeline was deleted', () => {
    mdb.repos.pipelines.delete(pipeline.id);
    expect(deployed()).toBe('cancelled');
  });
});

describe('a chat follow-up that waits for a deploy by a pipeline', () => {
  /** What the follow-up says after `change`, with no deploy since it was registered. */
  function outcomeAfter(change: () => void) {
    const chat = new ChatFollowUps({ repos: mdb.repos, now: () => Date.parse('2026-12-22T12:00:00.000Z') });
    const project = mdb.repos.projects.get(projectId)!;
    const run = { id: 'RUN', project_id: projectId, mode: 'controller' };
    const spec = chat.checkSpec(
      { title: 'Announce', instruction: 'x', when: { on: 'deployed', pipeline: 'deploy-prod' } } as never,
      run as never,
      project as never,
    );
    change();
    return chat.outcome(spec, '2026-12-22T10:00:00.000Z', projectId);
  }

  it('control: waits for the next deploy', () => {
    expect(outcomeAfter(() => {})).toBeNull();
  });

  it('goes on waiting when the pipeline is renamed', () => {
    expect(outcomeAfter(() => mdb.repos.pipelines.update(pipeline.id, { name: 'release-prod' } as never))).toBeNull();
  });
});
