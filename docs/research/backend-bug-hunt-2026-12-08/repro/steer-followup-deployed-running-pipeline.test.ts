// VM-1223 bug hunt (steer/follow-ups): a `deployed` follow-up registered while the deploy is already running never
// fires when that deploy succeeds. SPEC §10 Follow-ups: "a run of that pipeline ... succeeded after it was
// registered"; succeededSince() compares the pipeline run's *start* with the registration time instead.
import type { ChatRequest, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { ChatFollowUps } from '../../../../packages/master/src/runs/chat-follow-ups.js';
import { ChatRequests } from '../../../../packages/master/src/runs/chat-requests.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let project: Project;
let clock: number;

beforeEach(() => {
  mdb = memoryDb(Date.parse('2026-12-07T02:00:00.000Z'));
  project = mdb.repos.projects.create({ name: 'Follow', slug: 'follow' } as never) as Project;
  clock = Date.parse('2026-12-07T02:00:00.000Z');
});
afterEach(() => mdb.close());

it('a deploy that is running when the follow-up is registered and succeeds afterwards fires it', async () => {
  const now = () => clock;
  const delivered: string[] = [];
  const svc = new ChatRequests({
    repos: mdb.repos,
    followUps: new ChatFollowUps({ repos: mdb.repos, now }),
    now,
    deliver: async (run, _p, text) => {
      delivered.push(text);
      return run;
    },
  });
  const chat = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'chat',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never) as Run;
  const prod = mdb.repos.pipelines.create({
    project_id: project.id,
    name: 'prod',
    triggers: [{ type: 'manual' }],
    rules: {},
    vars: {},
    secrets: [],
    steps: [{ name: 's', target: { http: { url: 'https://example.com/' } } }],
    rollback_steps: [],
    created_by: 'owner',
  });
  // The deploy started a minute ago and is still running.
  const deploy = mdb.repos.pipelineRuns.create({
    pipeline_id: prod.id,
    pipeline_name: prod.name,
    pipeline_version: 1,
    project_id: project.id,
    trigger: { type: 'manual', event_seq: null, ref: null, sha: null, data: {} },
    vars: {},
    status: 'running',
    steps: [],
    rerun_of: null,
    from_step: null,
    created_by: 'owner',
    started_at: new Date(clock - 60_000).toISOString(),
  });
  // "Tell me when the running deploy is done."
  const req: ChatRequest = svc.create(
    chat.id,
    { kind: 'follow_up', spec: { when: { on: 'deployed', pipeline: 'prod' }, instruction: 'Smoke-test prod.' } },
    { kind: 'run', run: chat.id, project: project.id },
    `run:${chat.id}`,
  );
  clock += 5 * 60_000;
  mdb.repos.pipelineRuns.update(deploy.id, { status: 'succeeded', ended_at: new Date(clock).toISOString() });
  svc.onEvent({ type: 'pipeline.succeeded', data: {} } as never);
  await svc.sweepFollowUps();
  expect(svc.get(req.id, undefined)).toMatchObject({ state: 'answered', answer: { met: true } });
  expect(delivered).toHaveLength(1);
});
