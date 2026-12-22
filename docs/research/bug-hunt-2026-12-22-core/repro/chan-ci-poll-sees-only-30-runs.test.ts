// VM-2222: the poll behind `ci:` follow-ups and pipeline `ci` triggers reads one page of the 30 last created workflow
// runs of the repo (`GitHubProvider.workflowRuns`). A long run (a nightly) that 30 younger runs have overtaken is not
// in it, so its end is never seen. Expected: SPEC §10 `ci:<workflow>` fires on the first run "that completed after it
// was registered, also one that was queued or running then"; `:<run id>` "also when it completed before".
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Project, Run } from '../../../../packages/shared/src/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { CiWorkflowRuns } from '../../../../packages/master/src/git/ci-workflow-runs.js';
import type { FetchLike } from '../../../../packages/master/src/git/fetch.js';
import { GitHubProvider } from '../../../../packages/master/src/git/github.js';
import { ChatFollowUps } from '../../../../packages/master/src/runs/chat-follow-ups.js';
import { ChatRequests } from '../../../../packages/master/src/runs/chat-requests.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const T0 = Date.parse('2026-12-09T02:00:00.000Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
interface HostRun {
  id: number;
  name: string;
  created: number;
  completed: number;
}

let db: MasterDatabase;
let clock: number;
let hostRuns: HostRun[];
let delivered: string[];
let ci: CiWorkflowRuns;
let svc: ChatRequests;
let session: Run;

/** GitHub's REST API for one repo: `actions/runs` newest created first, `per_page` (at most 100) and `page`. */
const github: FetchLike = (url) => {
  const u = new URL(url);
  const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status }));
  const raw = (r: HostRun) => ({
    id: r.id,
    name: r.name,
    path: `.github/workflows/${r.name.toLowerCase()}.yml`,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    head_branch: 'develop',
    head_sha: 'a'.repeat(40),
    html_url: `https://github.com/octo/code/actions/runs/${r.id}`,
    created_at: at(r.created),
    updated_at: at(r.completed),
    head_repository: { full_name: 'octo/code' },
    repository: { full_name: 'octo/code' },
  });
  const done = hostRuns.filter((r) => T0 + r.completed * 60_000 <= clock);
  const one = /\/actions\/runs\/(\d+)$/.exec(u.pathname);
  if (one) {
    const r = done.find((x) => String(x.id) === one[1]);
    return r ? json(200, raw(r)) : json(404, { message: 'Not Found' });
  }
  const list = /\/actions\/(?:workflows\/([^/]+)\/)?runs$/.exec(u.pathname);
  if (!list) return u.pathname === '/user' ? json(200, { login: 'octo' }) : json(404, { message: 'Not Found' });
  const from = Date.parse((u.searchParams.get('created') ?? '').replace(/^>=/, '')) || 0;
  const per = Math.min(Number(u.searchParams.get('per_page') ?? 30), 100);
  const page = Number(u.searchParams.get('page') ?? 1);
  const all = done
    .filter((r) => T0 + r.created * 60_000 >= from && (!list[1] || list[1] === `${r.name.toLowerCase()}.yml`))
    .sort((a, b) => b.created - a.created);
  return json(200, { total_count: all.length, workflow_runs: all.slice((page - 1) * per, page * per).map(raw) });
};

beforeEach(() => {
  db = memoryDb(T0);
  clock = T0;
  hostRuns = [];
  delivered = [];
  const project = db.repos.projects.create({ name: 'Shop', slug: 'shop' } as never) as Project;
  db.repos.repos.create({
    project_id: project.id,
    name: 'code',
    role: 'code',
    remote: 'https://github.com/octo/code.git',
    default_branch: 'develop',
    provider_access: true,
  });
  const now = () => clock;
  const git = new GitHubProvider({ token: () => 'fake-token-not-real', fetch: github }); // secret-scan: allow (fake)
  ci = new CiWorkflowRuns({
    repos: db.repos,
    events: new EventBus({ repos: db.repos, now }),
    gitFor: { forProject: () => git },
    now,
  });
  svc = new ChatRequests({
    repos: db.repos,
    followUps: new ChatFollowUps({ repos: db.repos, now, ciProblem: (id) => ci.problem(id) }),
    now,
    deliver: async (run, _project, text) => {
      delivered.push(text);
      return run;
    },
  });
  session = db.repos.runs.create({
    project_id: project.id,
    mode: 'controller',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never) as Run;
});
afterEach(() => db.close());

const follow = (when: Record<string, unknown>) =>
  svc.create(
    session.id,
    { kind: 'follow_up', spec: { when, instruction: 'Check the nightly.' } } as never,
    { kind: 'run', run: session.id, project: session.project_id },
    `run:${session.id}`,
  );
/** `n` short runs of another workflow, one every two minutes from minute 6 on. */
const pushes = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: 1000 + i, name: 'Lint', created: 6 + i * 2, completed: 7 + i * 2 }));

/** The poller every 2.5 minutes for two hours, with the follow-ups' own check after each pass. */
async function twoHours() {
  for (let min = 0; min <= 120; min += 2.5) {
    clock = T0 + min * 60_000;
    await ci.poll();
    await svc.sweepFollowUps();
  }
}

describe('polling for a workflow run on a busy repo', () => {
  for (const n of [10, 40]) {
    it(`a nightly of 90 minutes fires its follow-up with ${n} younger runs beside it`, async () => {
      hostRuns = [{ id: 42, name: 'Nightly', created: -5, completed: 85 }, ...pushes(n)];
      follow({ on: 'ci_finished', workflow: 'nightly.yml', branch: 'develop' });
      await twoHours();
      expect(delivered.join('\n')).toContain('Nightly on develop finished: success');
    });
  }

  for (const n of [10, 40]) {
    it(`a follow-up on one run id fires for a run that already ended, with ${n} runs since`, async () => {
      hostRuns = [{ id: 42, name: 'Nightly', created: 1, completed: 4 }, ...pushes(n)];
      clock = T0 + 100 * 60_000;
      follow({ on: 'ci_finished', workflow: 'nightly.yml', ci_run: '42' });
      await ci.poll();
      await svc.sweepFollowUps();
      expect(delivered.join('\n')).toContain('Nightly on develop finished: success');
    });
  }
});
