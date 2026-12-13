/**
 * Bug hunt 2026-12-13 (wave 2, pipelines): a `merge` trigger without `branch` should fire on `repo.pushed` to the
 * repo's `merge_to` (SPEC §17.45.3: "or `repo.pushed` on `merge_to` (the owner's or another client's pushes);
 * `branch` overrides `merge_to`"). `triggerMatches` compares with `data.merge_to`, which no `repo.pushed` publisher
 * sets (git/ref-events.ts, webhooks/git.ts, integrations/git-poll.ts), so only a push to `main` fires — a repo merging
 * into `develop` never fires on its own pushes to develop, and fires on pushes to main instead.
 */
import type { ActivityEvent, Pipeline } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { JobService } from '../../../../packages/master/src/jobs/index.js';
import { PipelineRunService } from '../../../../packages/master/src/pipelines/executor.js';
import { PipelineService, type PipelineCaller } from '../../../../packages/master/src/pipelines/service.js';
import { PipelineTriggers } from '../../../../packages/master/src/pipelines/triggers.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const NOW = Date.parse('2026-11-23T10:00:00.000Z');
const owner: PipelineCaller = { actor: 'owner', project: null, kind: 'owner' };
let db: MasterDatabase;
let triggers: PipelineTriggers;
let pipelines: PipelineService;
let projectId: string;
let seq = 5000;

beforeEach(() => {
  db = memoryDb(NOW);
  projectId = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  db.repos.repos.create({
    project_id: projectId,
    name: 'web',
    role: 'code',
    remote: 'http://git/web.git',
    default_branch: 'main',
    merge_to: 'develop',
  } as never);
  const jobs = new JobService({ db, kinds: { only: ['pipeline_run'] } });
  pipelines = new PipelineService({ repos: db.repos });
  const runs = new PipelineRunService({ repos: db.repos, pipelines, jobs, targets: {}, now: () => NOW });
  triggers = new PipelineTriggers({ repos: db.repos, runs, now: () => NOW });
});
afterEach(() => db.close());

// The data exactly as git/ref-events.ts publishes it (webhooks/git.ts and git-poll.ts carry the same fields).
const pushed = (branch: string, after: string): ActivityEvent =>
  ({
    id: '01JZZZZZZZZZZZZZZZZZZZZZZZ',
    seq: ++seq,
    ts: new Date(NOW).toISOString(),
    type: 'repo.pushed',
    project_id: projectId,
    actor: 'system',
    summary: 'push',
    data: { repo_id: 'r', repo: 'web', branch, before: 'a'.repeat(40), after },
  }) as ActivityEvent;

it('a merge trigger without branch fires on a push to the repo merge_to (develop), not on main', () => {
  const p: Pipeline = pipelines.create(
    {
      project: 'shop',
      yaml: `
name: on-merge
triggers: [{type: merge, repo: web}]
steps: [{name: s, target: {node: {}}, run: 'true'}]`,
    },
    owner,
  );
  const onDevelop = triggers.onEvent(pushed('develop', 'b'.repeat(40)));
  const onMain = triggers.onEvent(pushed('main', 'c'.repeat(40)));
  expect({ develop: onDevelop.length, main: onMain.length }).toEqual({ develop: 1, main: 0 });
  expect(db.repos.pipelineRuns.list(p.id)).toHaveLength(1);
});
