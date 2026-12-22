// VM-2222 bug hunt: a merge the provider refuses (branch protection, rulesets, missing approval) is not recognised as
// refused when the merge goes through the provider's own merge API. GitHub answers 409 for a conflict AND for a rule
// violation, and `GitHubProvider.mergeBranch` reports every 409 as a conflict: a `ready` priority-0 merge task, whose
// merge run is refused again and files the next one. GitLab's "not approved" and Gitea's 405 end in an error text
// `mergeRefusedByRemote` does not know: no merge task, no inbox item, and test runs are offered the unmerged task.
// Expected: SPEC §6.5 "A merge the remote refuses (VM-2183: branch protection, rulesets, ...) files the same merge task
// in `backlog` with label `merge-blocked`, the run's review tasks depend on it, one `health` inbox item per repo".
// The provider answers are scripted, not recorded by this repo. Sources: GitHub 409 with the rule text on POST /merges:
// github.com/devmasx/merge-branch issue 26 (the PROTECTED text), and the text runs/merge-refused.test.ts expects of
// GitHub (RULESET); GitLab: docs.gitlab.com/api/merge_requests (405 "cannot be merged", status `not_approved`);
// Gitea: MergePullRequest in routers/api/v1/repo/pull.go, release/v1.22 (405 "User not allowed to merge PR").
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Run } from '../../../../packages/shared/src/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import type { FetchLike } from '../../../../packages/master/src/git/fetch.js';
import { GiteaProvider } from '../../../../packages/master/src/git/gitea.js';
import { GitHubProvider } from '../../../../packages/master/src/git/github.js';
import { GitLabProvider } from '../../../../packages/master/src/git/gitlab.js';
import type { GitProvider } from '../../../../packages/master/src/git/provider.js';
import { MergeService } from '../../../../packages/master/src/runs/merge.js';
import { RunLogService } from '../../../../packages/master/src/runs/run-log.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
beforeEach(() => {
  mdb = memoryDb(Date.now());
});
afterEach(() => {
  vi.useRealTimers();
  mdb.close();
});

type Answer = [number, unknown?];
type Api = (path: string, method: string) => Answer | undefined;

/** A scripted REST API; an unknown request is a 404. */
const scripted =
  (api: Api): FetchLike =>
  async (url, init) => {
    const [status, body] = api(new URL(url).pathname, init.method ?? 'GET') ?? [404, { message: 'Not Found' }];
    return new Response(body === undefined ? null : JSON.stringify(body), { status });
  };

/** A project whose repo merges through `git`; `end` ends a run with one task in review and one commit on its branch. */
function world(remote: string, git: GitProvider) {
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const tasks = new TaskService({ db: mdb, events });
  const project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
  mdb.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'app',
    role: 'workspace',
    remote,
  } as never);
  const merges = new MergeService({
    repos: mdb.repos,
    git,
    tasks,
    events,
    runLog: new RunLogService({ repos: mdb.repos, events }),
  });
  const mergeTasks = () => mdb.repos.tasks.list(project.id).filter((t) => t.type === 'merge');
  const branch = (id: string) => ({ branches: { app: `vibem/run-${id}` } });
  return {
    mergeTasks,
    /** `vibem task review` inside a dev run: the master merges the task's commit now (VM-1603). */
    async review() {
      const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Add a README' } as never);
      const r = mdb.repos.runs.create({
        project_id: project.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        task_ids: [task.id],
      } as never);
      const run = mdb.repos.runs.update(r.id, { status: 'running', ...branch(r.id) } as never) as Run;
      return merges.integrateTask(run, mdb.repos.tasks.get(task.id) as never, [{ repo: 'app', sha: 'head1' }]);
    },
    async end(mode: 'dev' | 'merge', taskId?: string) {
      const id = taskId ?? mdb.repos.tasks.create({ project_id: project.id, title: 'Add a README' } as never).id;
      mdb.repos.tasks.update(id, { status: 'review', handoff: 'done' } as never);
      const r = mdb.repos.runs.create({
        project_id: project.id,
        mode,
        provider: 'claude',
        model: 'm',
        effort: 'low',
        task_ids: [id],
      } as never);
      const run = mdb.repos.runs.update(r.id, {
        status: 'succeeded',
        ended_at: new Date().toISOString(),
        ...branch(r.id),
        commits: [{ repo: 'app', sha: 'head1', message: 'docs: README' }],
      } as never) as Run;
      await merges.afterRun(run);
    },
    state: () => ({
      merge: mergeTasks().map((t) => ({ status: t.status, blocked: t.labels.includes('merge-blocked') })),
      inbox: mdb.repos.inbox.list({ project_id: project.id }).map((i) => i.title),
      // Tasks a test run would be offered now although their work is not on `main`.
      testable: tasks.testableCount(project.id),
    }),
  };
}

const REFUSED = {
  merge: [{ status: 'backlog', blocked: true }],
  inbox: ['P: the remote refuses merges into main of app'],
  testable: 0,
};

describe('GitHub', () => {
  const RULESET = 'Repository rule violations found\n\nChanges must be made through a pull request.\n\n';
  const PROTECTED =
    "protected branch 'main' check failed: 3 of 3 required status checks are expected. At least 1 approving review is " +
    'required by reviewers with write access.';
  /** github.com with `main` and one run branch ahead of it; a ruleset refuses a ref move with 422, a merge with 409. */
  const github = (state: 'ahead' | 'diverged', message: string) =>
    world(
      'https://github.com/octo/app.git',
      new GitHubProvider({
        token: () => 'tok',
        owner: 'octo',
        fetch: scripted((path, method) => {
          if (path === '/user') return [200, { login: 'octo' }];
          if (path === '/users/octo') return [200, { login: 'octo', type: 'User' }];
          if (path === '/repos/octo/app/git/ref/heads/main') return [200, { object: { sha: 'base1' } }];
          if (path === '/repos/octo/app/commits/head1') return [200, { sha: 'head1' }];
          if (path.startsWith('/repos/octo/app/git/ref/heads/vibem/run-')) return [200, { object: { sha: 'head1' } }];
          if (path.startsWith('/repos/octo/app/compare/main...'))
            return [200, { status: state, ahead_by: 1, files: [{ filename: 'README.md' }] }];
          if (method === 'PATCH') return [422, { message }];
          if (path === '/repos/octo/app/merges') return [409, { message }];
          return undefined;
        }),
      }),
    );

  for (const [name, state, message] of [
    ['a ruleset, fast-forward possible', 'ahead', RULESET],
    ['a ruleset, diverged', 'diverged', RULESET],
    ['required checks and reviews', 'diverged', PROTECTED],
  ] as const) {
    it(`${name}: a refused merge is blocked, not a conflict for a merge run`, async () => {
      const w = github(state, message);
      await w.end('dev');
      expect(w.state()).toEqual(REFUSED);
    });
  }

  it('merge runs do not file one ready merge task after another for a branch the rules refuse', async () => {
    const w = github('diverged', RULESET);
    await w.end('dev');
    // Each merge run does what its task asks and ends; the scheduler starts the next one for every ready merge task.
    for (let i = 0; i < 3; i++) {
      const next = w.mergeTasks().find((t) => t.status === 'ready');
      if (next) await w.end('merge', next.id);
    }
    expect(w.mergeTasks().filter((t) => t.status !== 'backlog')).toHaveLength(0);
  });

  it('the merge on review names the refusal, not a conflict', async () => {
    const [merge] = await github('diverged', RULESET).review();
    expect(merge).toMatchObject({ status: 'error', message: expect.stringContaining('rule violations') });
  });

  it('control: a real conflict (409 Merge conflict) files a ready merge task', async () => {
    const w = github('diverged', 'Merge conflict');
    await w.end('dev');
    expect(w.state()).toEqual({ merge: [{ status: 'ready', blocked: false }], inbox: [], testable: 0 });
  });
});

it('GitLab: a merge request that lacks an approval is a refused merge', async () => {
  const P = '/api/v4/projects/acme%2Fapp';
  const mr = { iid: 1, sha: 'head1', state: 'opened', detailed_merge_status: 'not_approved' };
  const w = world(
    'https://gitlab.example.com/acme/app.git',
    new GitLabProvider({
      url: 'https://gitlab.example.com',
      owner: 'acme',
      token: () => 'tok',
      mergeCheckMs: 0,
      fetch: scripted((path, method) => {
        if (path === '/api/v4/namespaces/acme') return [200, { id: 7, full_path: 'acme', kind: 'group' }];
        if (path === `${P}/repository/branches/main`) return [200, { name: 'main', commit: { id: 'base1' } }];
        if (path.startsWith(`${P}/repository/branches/`)) return [200, { commit: { id: 'head1' } }];
        if (path === `${P}/repository/compare`)
          return [200, { commits: [{ id: 'head1' }], diffs: [{ new_path: 'README.md' }] }];
        if (path === `${P}/merge_requests` && method === 'POST') return [201, mr];
        if (path === `${P}/merge_requests/1/merge`) return [405, { message: '405 Method Not Allowed' }];
        if (path === `${P}/merge_requests/1`) return [200, mr];
        return undefined;
      }),
    }),
  );
  await w.end('dev');
  expect(w.state()).toEqual(REFUSED);
});

it('Gitea: a pull request its branch protection refuses is a refused merge', async () => {
  vi.useFakeTimers();
  const P = '/api/v1/repos/acme/app';
  const w = world(
    'https://gitea.example.com/acme/app.git',
    new GiteaProvider({
      url: 'https://gitea.example.com',
      owner: 'acme',
      token: () => 'tok',
      mergeCheckMs: 0,
      fetch: scripted((path, method) => {
        if (path === '/api/v1/user') return [200, { login: 'bot', is_admin: false }];
        if (path === '/api/v1/users/acme') return [200, { login: 'acme' }];
        if (path === '/api/v1/orgs/acme') return [200, { username: 'acme' }];
        if (path === `${P}/branches/main`) return [200, { name: 'main', commit: { id: 'base1' } }];
        if (path.startsWith(`${P}/branches/`)) return [200, { commit: { id: 'head1' } }];
        if (path.startsWith(`${P}/compare/`)) return [200, { total_commits: 0, commits: [] }];
        if (path === `${P}/pulls` && method === 'POST') return [201, { number: 1 }];
        if (path === `${P}/pulls/1/commits`) return [200, [{ sha: 'head1' }]];
        if (path === `${P}/pulls/1/merge`) return [405, { message: 'User not allowed to merge PR' }];
        if (path === `${P}/pulls/1`) return [200, { number: 1, mergeable: true, merged: false }];
        return undefined;
      }),
    } as never),
  );
  const done = w.end('dev');
  await vi.advanceTimersByTimeAsync(30_000);
  await done;
  expect(w.state()).toEqual(REFUSED);
});
