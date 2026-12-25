// VM-2394: the poll behind `ci:` follow-ups and pipeline `ci` triggers on a busy repo. GitHub lists runs by creation, so
// a long run (a nightly) ends behind many younger ones: it must be found there, and a pinned run is read by its id.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project, Run } from '@vibem/shared';
import type { MasterDatabase } from '../src/db/index.js';
import { EventBus } from '../src/events/bus.js';
import { CiWorkflowRuns } from '../src/git/ci-workflow-runs.js';
import type { FetchLike } from '../src/git/fetch.js';
import { GitHubProvider } from '../src/git/github.js';
import { ChatFollowUps } from '../src/runs/chat-follow-ups.js';
import { ChatRequests } from '../src/runs/chat-requests.js';
import { memoryDb } from './db.js';

const T0 = Date.parse('2026-12-09T02:00:00.000Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
interface HostRun {
  id: number;
  name: string;
  created: number;
  completed: number;
  conclusion?: string;
}

let db: MasterDatabase;
let clock: number;
let hostRuns: HostRun[];
let calls: string[];
let delivered: string[];
let ci: CiWorkflowRuns;
let svc: ChatRequests;
let session: Run;

/** GitHub's REST API for one repo: `actions/runs` newest created first, `per_page` (at most 100) and `page`. */
const github: FetchLike = (url) => {
  const u = new URL(url);
  calls.push(u.pathname);
  const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status }));
  const raw = (r: HostRun) => ({
    id: r.id,
    name: r.name,
    path: `.github/workflows/${r.name.toLowerCase()}.yml`,
    event: 'push',
    status: 'completed',
    conclusion: r.conclusion ?? 'success',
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
  if (u.pathname.endsWith('/jobs')) return json(200, { jobs: [{ name: 'gate', conclusion: 'failure' }] });
  const list = /\/actions\/(?:workflows\/([^/]+)\/)?runs$/.exec(u.pathname);
  if (list?.[1] && !hostRuns.some((r) => `${r.name.toLowerCase()}.yml` === list[1])) return json(404, {});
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
  calls = [];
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

  // By its name, or a file name in another case (GitHub: 404), the runs of all workflows are read, page by page.
  for (const workflow of ['Nightly', 'Nightly.YML']) {
    it(`finds the run of ${workflow} behind 250 younger ones, without asking for the jobs of other failed runs`, async () => {
      hostRuns = [
        { id: 42, name: 'Nightly', created: -5, completed: 85, conclusion: 'failure' },
        ...Array.from({ length: 250 }, (_, i) => ({
          id: 1000 + i,
          name: 'Lint',
          created: i / 4,
          completed: 1 + i / 4,
          conclusion: 'failure',
        })),
      ];
      follow({ on: 'ci_finished', workflow });
      await twoHours();
      expect(delivered.join('\n')).toContain('Nightly on develop finished: failure');
      expect(delivered.join('\n')).toContain('failed jobs: gate');
      expect(calls.filter((c) => c.endsWith('/jobs'))).toEqual(['/repos/octo/code/actions/runs/42/jobs']);
    });
  }

  it('a run of days ago that is run again now fires the follow-up, without reading more pages (VM-2469)', async () => {
    const day = 24 * 60;
    hostRuns = [
      { id: 42, name: 'Nightly', created: -3 * day, completed: 10 },
      // Older than the pages that are read in full: 300 runs of four days ago.
      ...Array.from({ length: 300 }, (_, i) => ({
        id: 1000 + i,
        name: 'Lint',
        created: -4 * day - i,
        completed: -4 * day,
      })),
    ];
    follow({ on: 'ci_finished', workflow: 'Nightly' });
    clock = T0 + 15 * 60_000;
    await ci.poll();
    await svc.sweepFollowUps();
    expect(delivered.join('\n')).toContain('Nightly on develop finished: success');
    expect(calls.filter((c) => c.endsWith('/runs'))).toHaveLength(1);
  });

  it('a run recorded before many others is not recorded again, and a follow-up pinned to it still fires', async () => {
    const repo = db.repos.repos.list(session.project_id!)[0]!;
    const run = (id: number, name: string) => ({
      id: String(id),
      event: 'push',
      name,
      file: `${name.toLowerCase()}.yml`,
      branch: 'develop',
      sha: 'a'.repeat(40),
      conclusion: 'success',
      url: '',
      completed_at: at(4),
      failed_jobs: [],
    });
    expect(ci.record(repo, run(42, 'Nightly'), 'webhook')).toBe(true);
    for (let i = 0; i < 510; i++) ci.record(repo, run(1000 + i, 'Lint'), 'webhook');
    hostRuns = [{ id: 42, name: 'Nightly', created: 1, completed: 4 }];
    clock = T0 + 100 * 60_000;
    follow({ on: 'ci_finished', workflow: 'nightly.yml', ci_run: '42' });
    expect(await ci.poll()).toBe(0);
    expect(ci.record(repo, run(42, 'Nightly'), 'poll')).toBe(false);
    await svc.sweepFollowUps();
    expect(delivered.join('\n')).toContain('Nightly on develop finished: success');
  });

  for (const workflow of ['nightly.yml', 'Nightly']) {
    it(`an unpinned follow-up on ${workflow} fires behind 510 recorded runs of another workflow (VM-2884)`, async () => {
      const repo = db.repos.repos.list(session.project_id!)[0]!;
      const record = (id: number, name: string) =>
        ci.record(
          repo,
          {
            id: String(id),
            event: 'push',
            name,
            file: `${name.toLowerCase()}.yml`,
            branch: 'develop',
            sha: 'a'.repeat(40),
            conclusion: 'success',
            url: '',
            completed_at: new Date(clock).toISOString(),
            failed_jobs: [],
          },
          'webhook',
        );
      follow({ on: 'ci_finished', workflow });
      clock = T0 + 60_000;
      for (let i = 0; i < 510; i++) record(1000 + i, 'Lint');
      await svc.sweepFollowUps();
      expect(delivered).toEqual([]);
      // The next check reads only what was recorded since, not the 510 again.
      const list = vi.spyOn(db.repos.events, 'list');
      record(1600, 'Lint');
      list.mockClear();
      await svc.sweepFollowUps();
      const read = list.mock.results.flatMap((r) => r.value as { type: string }[]);
      expect(read.filter((e) => e.type === 'git.workflow_run')).toHaveLength(1);
      record(42, 'Nightly');
      await svc.sweepFollowUps();
      expect(delivered.join('\n')).toContain('Nightly on develop finished: success');
      expect(delivered).toHaveLength(1);
    });
  }

  it('finds a run already recorded behind 510 others at the first check, as after a restart (VM-2884)', async () => {
    follow({ on: 'ci_finished', workflow: 'nightly.yml' });
    clock = T0 + 60_000;
    const repo = db.repos.repos.list(session.project_id!)[0]!;
    for (let i = 0; i <= 510; i++) {
      const name = i === 510 ? 'Nightly' : 'Lint';
      ci.record(
        repo,
        {
          id: String(1000 + i),
          event: 'push',
          name,
          file: `${name.toLowerCase()}.yml`,
          branch: 'develop',
          sha: 'a'.repeat(40),
          conclusion: 'success',
          url: '',
          completed_at: at(1),
          failed_jobs: [],
        },
        'webhook',
      );
    }
    await svc.sweepFollowUps();
    expect(delivered.join('\n')).toContain('Nightly on develop finished: success');
  });
});
