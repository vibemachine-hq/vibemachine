// `vibem pr ls|show`, `vibem issue ls|show|comment` (task VM-1056) and `vibem ci ls|run|wait` (VM-1470) against a real test master: an integration
// whose git facet is a fake git provider, named by the project's repo_host role; the commands name the role, not the
// integration, and the master runs the generic git ops with the integration's credential.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CiArtifactInfo, IntegrationFacets } from '@vibem/shared';
import { FakeIntegrationAdapter } from '@vibem/shared/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeGitProvider } from '../../master/src/git/index.js';
import { zip } from '../../master/test/folder-archives.js';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

/** The fake adapter without its own ops, with a git facet: the generic git ops apply. */
class GitHubLike extends FakeIntegrationAdapter {
  override readonly ops = [];
  readonly facets: IntegrationFacets;
  constructor(readonly git: FakeGitProvider) {
    super('forgehub', ['git']);
    this.facets = { git: () => git };
  }
}

const git = new FakeGitProvider('acme');
/** The provider hosts exactly the project repo's remote (VM-2270). */
const hosted = { name: 'shop-app', cloneUrl: 'https://forge.example.com/acme/shop-app.git' };
let m: TestMaster;
let runToken: string;

beforeAll(async () => {
  m = await startTestMaster({ adapters: [new GitHubLike(git)] });
  const shop = m.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  m.db.repos.repos.create({
    provider_access: true,
    project_id: shop.id,
    name: 'app',
    role: 'code',
    remote: 'https://forge.example.com/acme/shop-app.git',
  });
  git.repos.set('shop-app', hosted as never);
  await git.openPullRequest({ repo: 'shop-app', head: 'feat/cart', base: 'main', title: 'Add cart', body: '' });
  await git.openPullRequest({ repo: 'shop-app', head: 'fix/old', base: 'main', title: 'Old fix', body: '' });
  await git.commentIssue('shop-app', 2, '', { close: true });
  git.comments.set('shop-app#1', [
    {
      id: 1,
      kind: 'review',
      author: 'rev',
      body: 'Looks good',
      path: null,
      state: 'APPROVED',
      url: null,
      createdAt: '2026-12-01T10:00:00Z',
    },
  ]);
  git.issues.set('shop-app', [
    {
      number: 5,
      title: 'Checkout breaks',
      body: 'Steps: open the cart',
      state: 'open',
      labels: ['bug'],
      url: 'https://forge.example.com/acme/shop-app/issues/5',
      author: 'ann',
      updatedAt: '2026-12-02T09:00:00Z',
    },
    {
      number: 3,
      title: 'Done thing',
      body: '',
      state: 'closed',
      labels: [],
      url: 'https://forge.example.com/acme/shop-app/issues/3',
      author: 'bob',
      updatedAt: '2026-11-02T09:00:00Z',
    },
  ]);
  const owner = async (argv: string[], stdin?: string) => (await run(m.owner, argv, stdin)).code;
  expect(
    await owner(
      ['integration', 'add', 'forge', '--provider', 'forgehub', '--url', 'https://forge.example.com', '--token', '-'],
      'forge-credential-value-4711\n',
    ),
  ).toBe(0);
  expect(await owner(['integration', 'use', 'forge', '--role', 'repo_host', '-p', 'shop'])).toBe(0);
  const r = m.db.repos.runs.create({
    project_id: shop.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never);
  runToken = m.tokens.create({ scope: `run:${r.id}` }).secret;
});
afterAll(async () => {
  await m.close();
});

async function run(token: string, argv: string[], stdin?: string) {
  const io = fakeIO({
    env: { VIBEM_API: m.url, VIBEM_TOKEN: token, VIBEM_PROJECT: 'shop' },
    ...(stdin !== undefined ? { stdin } : {}),
  });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
}

describe('vibem pr / vibem issue (VM-1056)', () => {
  it('a run lists and shows pull requests of its repo host without naming the integration or the repo', async () => {
    const ls = await run(runToken, ['pr', 'ls']);
    expect(ls, ls.err).toMatchObject({ code: 0 });
    expect(ls.out.split('\n')).toEqual([expect.stringMatching(/^# untrusted/), '#1  open  feat/cart → main  Add cart']);
    const all = await run(runToken, ['pr', 'ls', '--state', 'all', '--repo', 'app']);
    expect(all.out).toMatch(/#2 {2}closed {2}fix\/old → main {2}Old fix/);
    expect((await run(runToken, ['pr', 'ls', '--state', 'merged'])).code).toBe(2);

    const show = await run(runToken, ['pr', 'show', '1']);
    expect(show.code).toBe(0);
    expect(show.out).toMatch(/^#1 open {2}feat\/cart → main$/m);
    expect(show.out).toMatch(/title: Add cart/);
    expect(show.out).toMatch(/comments: 1\n {2}2026-12-01T10:00 {2}rev {2}review APPROVED {2}Looks good/);
    const missing = await run(runToken, ['pr', 'show', '#9']);
    expect(missing).toMatchObject({ code: 1, err: 'pull request #9 not found (forge)' });
  });

  it('lists and shows issues; comments only with ops_write (owner yes, a dev run by default no)', async () => {
    const ls = await run(runToken, ['issue', 'ls']);
    expect(ls.code, ls.err).toBe(0);
    expect(ls.out).toMatch(/#5 {2}open {2}2026-12-02 {2}\[bug\] {2}Checkout breaks/);
    expect(ls.out).not.toMatch(/Done thing/);
    expect((await run(runToken, ['issue', 'ls', '--state', 'all'])).out).toMatch(/#3 {2}closed/);

    const show = await run(runToken, ['issue', 'show', '5', '--json']);
    expect(JSON.parse(show.out)).toMatchObject({
      integration: 'forge',
      op: 'issue.get',
      untrusted: true,
      result: { number: 5, labels: ['bug'], comments: [] },
    });

    const denied = await run(runToken, ['issue', 'comment', '5', 'Fixed']);
    expect(denied.code).toBe(1);
    expect(denied.err).toMatch(/permission|denied|not allowed/i);
    const ok = await run(m.owner, ['issue', 'comment', '5', '-'], 'Fixed in VM-1\n');
    expect(ok).toMatchObject({ code: 0, out: 'commented on issue #5 (forge)' });
    expect(git.posted).toContainEqual({ repo: 'shop-app', number: 5, body: 'Fixed in VM-1', close: false });
  });
});

describe('vibem ci (VM-1470)', () => {
  it('lists runs; a dev run may not start one; the owner starts a workflow and waits for it', async () => {
    git.ciRunList.set('shop-app', [
      {
        id: '7',
        workflow: 'Nightly',
        path: '.github/workflows/nightly.yml',
        title: 'Nightly',
        branch: 'develop',
        sha: 'c'.repeat(40),
        event: 'schedule',
        status: 'completed',
        conclusion: 'failure',
        url: 'https://forge.example.com/acme/shop-app/actions/runs/7',
        created_at: '2026-12-10T01:00:00Z',
        started_at: '2026-12-10T01:00:10Z',
        updated_at: '2026-12-10T01:43:13Z',
        duration_s: 2583,
        attempt: 1,
        failed_jobs: [],
      },
    ]);
    const ls = await run(runToken, ['ci', 'ls', '--workflow', 'nightly.yml']);
    expect(ls, ls.err).toMatchObject({
      code: 0,
      out: '7  Nightly  develop  failure  43m 3s  schedule  2026-12-10T01:00',
    });

    const denied = await run(runToken, ['ci', 'run', 'nightly.yml']);
    expect(denied.code).toBe(1);
    expect(denied.err).toMatch(/permission|denied|not allowed/i);
    expect(git.dispatched).toEqual([]);

    // The owner starts it on the repo's default branch with an input, then waits: queued → in_progress → success.
    git.repos.set('shop-app', { ...hosted, defaultBranch: 'develop' } as never);
    const started = await run(m.owner, ['ci', 'run', 'nightly.yml', '--input', 'force=true']);
    expect(started, started.err).toMatchObject({ code: 0 });
    expect(started.out).toBe(
      'started nightly.yml on develop: run 1001 (queued)\nurl: https://forge.example.com/acme/shop-app/actions/runs/1001',
    );
    expect(git.dispatched).toEqual([
      { repo: 'shop-app', workflow: 'nightly.yml', ref: 'develop', inputs: { force: 'true' } },
    ]);
    let reads = 0;
    git.onCiRead = (r) => {
      reads++;
      if (reads === 2) r.status = 'in_progress';
      if (reads === 3) Object.assign(r, { status: 'completed', conclusion: 'success', duration_s: 75 });
    };
    const waited = await run(m.owner, ['ci', 'wait', '1001']);
    expect(waited, waited.err).toMatchObject({ code: 0 });
    expect(waited.out).toBe(
      'nightly on develop: success after 1m 15s\nurl: https://forge.example.com/acme/shop-app/actions/runs/1001',
    );
    expect(waited.err).toBe('nightly on develop: queued\nnightly on develop: in_progress');

    // A failed run: exit 1 with its failed jobs; a timeout: exit 1 with the state.
    git.onCiRead = (r) =>
      Object.assign(r, { status: 'completed', conclusion: 'failure', failed_jobs: ['Nightly gate'] });
    const failed = await run(m.owner, ['ci', 'run', 'nightly.yml', '--ref', 'main', '--wait']);
    expect(failed.code).toBe(1);
    expect(failed.out).toMatch(/: failure after -\n.*\nfailed jobs: Nightly gate$/);
    git.onCiRead = undefined;
    git.ciRunList.get('shop-app')![0]!.status = 'in_progress';
    const late = await run(m.owner, ['ci', 'wait', '1002', '--timeout', '60']);
    expect(late.code).toBe(1);
    expect(late.err).toMatch(/still in_progress after 60s/);
    expect((await run(m.owner, ['ci', 'wait', '99'])).err).toMatch(/CI run 99 not found/);

    // Running it again is a write too (VM-3073).
    expect((await run(runToken, ['ci', 'rerun', '7'])).code).toBe(1);
    expect(git.reruns).toEqual([]);
    const again = await run(m.owner, ['ci', 'rerun', '7', '--failed']);
    expect(again, again.err).toMatchObject({ code: 0 });
    expect(again.out).toBe(
      'running the failed jobs of CI run 7 again: vibem ci wait 7\nurl: https://forge.example.com/acme/shop-app/actions/runs/7',
    );
    expect(git.reruns).toEqual([{ repo: 'shop-app', id: '7', failed: true }]);
  });

  it('ci logs: the newest run with a matching job, its highlights and tail (VM-1382)', async () => {
    git.ciRunList.set('shop-app', [
      {
        id: '8',
        workflow: 'Nightly',
        path: '.github/workflows/nightly.yml',
        title: 'Nightly',
        branch: 'develop',
        sha: 'd'.repeat(40),
        event: 'schedule',
        status: 'completed',
        conclusion: 'failure',
        url: 'https://forge.example.com/acme/shop-app/actions/runs/8',
        created_at: '2026-12-10T01:00:00Z',
        started_at: '2026-12-10T01:00:10Z',
        updated_at: '2026-12-10T01:43:13Z',
        duration_s: 2583,
        attempt: 1,
        failed_jobs: [],
      },
    ]);
    git.ciJobList.set('8', [
      {
        id: '81',
        name: 'Nightly gate',
        status: 'completed',
        conclusion: 'failure',
        url: '',
        started_at: null,
        completed_at: null,
        failed_step: 'Gate (e2e all, perf off)',
      },
    ]);
    git.ciLogs.set(
      '81',
      [
        '2026-12-10T01:40:00.0000000Z   1 failed',
        '2026-12-10T01:40:00.0000000Z     [desktop] › a.spec.ts:1:1 › a ',
        '2026-12-10T01:40:00.0000000Z   9 passed (1.0m)',
        '2026-12-10T01:43:00.0000000Z gate: FAILED',
        '',
      ].join('\n'),
    );
    const logs = await run(runToken, ['ci', 'logs', '--ref', 'develop', '--job', 'Gate', '--tail', '2']);
    expect(logs, logs.err).toMatchObject({ code: 0 });
    expect(logs.out.split('\n')).toEqual([
      expect.stringMatching(/^# untrusted/),
      `Nightly #8 on develop at ${'d'.repeat(12)}: failure after 43m 3s`,
      'url: https://forge.example.com/acme/shop-app/actions/runs/8',
      '',
      '━━ Nightly gate: failure (step: Gate (e2e all, perf off))',
      'highlights:',
      '    1 failed',
      '      [desktop] › a.spec.ts:1:1 › a ',
      '    9 passed (1.0m)',
      'last 2 of 4 lines:',
      '  9 passed (1.0m)',
      'gate: FAILED',
    ]);
    const none = await run(runToken, ['ci', 'logs', '--job', 'Deploy']);
    expect(none).toMatchObject({ code: 1, err: 'vibem: no CI run found (forge)' });
  });
});

describe('vibem ci artifacts / ci artifact get (VM-3094)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'vibem-forge-artifacts-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  const artifact = (id: string, name: string, over: Partial<CiArtifactInfo> = {}): CiArtifactInfo => ({
    id,
    name,
    size: 2048,
    expired: false,
    created_at: '2026-12-10T01:40:00Z',
    expires_at: '2026-12-24T01:40:00Z',
    ...over,
  });

  beforeAll(() => {
    git.ciRunList.set('shop-app', [
      {
        id: '30',
        workflow: 'Nightly',
        path: '.github/workflows/nightly.yml',
        title: 'Nightly',
        branch: 'main',
        sha: 'f'.repeat(40),
        event: 'schedule',
        status: 'completed',
        conclusion: 'failure',
        url: 'https://forge.example.com/acme/shop-app/actions/runs/30',
        created_at: '2026-12-10T01:00:00Z',
        started_at: null,
        updated_at: '2026-12-10T01:43:13Z',
        duration_s: 1,
        attempt: 2,
        failed_jobs: [],
      },
    ]);
    git.ciArtifactList.set('30', [
      artifact('300', 'e2e', { created_at: '2026-12-10T01:10:00Z' }),
      artifact('301', 'e2e'),
      artifact('302', 'old', { expired: true }),
    ]);
    git.ciArtifactZips.set(
      '301',
      zip([
        { path: 'results/a/error-context.md', data: '# Error' },
        { path: 'results/a/shot.png', data: 'png' },
        { path: 'results/link.md', link: '/etc/passwd' },
      ]),
    );
  });

  it('lists name, size and expiry; an unknown run → exit 1', async () => {
    const ls = await run(runToken, ['ci', 'artifacts', '30']);
    expect(ls, ls.err).toMatchObject({ code: 0 });
    expect(ls.out.split('\n')).toEqual([
      `Nightly #30 on main at ${'f'.repeat(12)}: failure`,
      expect.stringMatching(/^e2e {2}2(\.0)? Ki?B {2}expires 2026-12-24T01:40$/),
      expect.stringMatching(/^e2e {2}/),
      expect.stringMatching(/^old {2}2(\.0)? Ki?B {2}expired 2026-12-24T01:40$/),
    ]);
    expect(await run(runToken, ['ci', 'artifacts', '99'])).toMatchObject({
      code: 1,
      err: 'vibem: CI run 99 not found (forge)',
    });
  });

  it('saves the matching files of the newest artifact of that name', async () => {
    const dir = join(tmp, 'got');
    const got = await run(runToken, ['ci', 'artifact', 'get', '30', 'e2e', '--path', '*.md', '-o', dir]);
    expect(got, got.err).toMatchObject({ code: 0 });
    expect(got.out).toContain(`${dir}/results/a/error-context.md`);
    expect(got.out).toContain('left out results/link.md: not a regular file');
    expect(got.out).toContain('1 of 3 files saved');
    expect(readFileSync(join(dir, 'results/a/error-context.md'), 'utf8')).toBe('# Error');
    expect(readdirSync(join(dir, 'results'))).toEqual(['a']);
    expect(readdirSync(join(dir, 'results/a'))).toEqual(['error-context.md']);
  });

  it('says what is wrong: no match, no such name, expired, no target', async () => {
    const get = (...args: string[]) => run(runToken, ['ci', 'artifact', 'get', '30', ...args]);
    const dir = join(tmp, 'none');
    const none = await get('e2e', '--path', '*.log', '-o', dir);
    expect(none.code).toBe(1);
    expect(none.err).toMatch(/no file of e2e matches \*\.log \(3 files, e\.g\. results\/a\/error-context\.md/);
    expect((await get('nope', '-o', dir)).err).toBe('vibem: CI run 30 has no artifact nope (it has e2e, old)');
    expect((await get('old', '-o', dir)).err).toMatch(/artifact old of CI run 30 expired on 2026-12-24T01:40/);
    expect((await get('e2e')).err).toMatch(/-o <dir>/);
    expect(existsSync(dir)).toBe(false);
  });
});

describe('vibem ci jobs / ci checks / repo rulesets (VM-1769)', () => {
  it("ci jobs: a run's jobs with state, duration and failed step; --failed; an unknown run → exit 1", async () => {
    git.ciRunList.set('shop-app', [
      {
        id: '9',
        workflow: 'CI',
        path: '.github/workflows/ci.yml',
        title: 'feat: x',
        branch: 'main',
        sha: 'e'.repeat(40),
        event: 'push',
        status: 'completed',
        conclusion: 'failure',
        url: 'https://forge.example.com/acme/shop-app/actions/runs/9',
        created_at: '2026-12-10T01:00:00Z',
        started_at: '2026-12-10T01:00:10Z',
        updated_at: '2026-12-10T01:10:10Z',
        duration_s: 600,
        attempt: 1,
        failed_jobs: [],
      },
    ]);
    const job = (id: string, name: string, conclusion: string | null, failed_step: string | null = null) => ({
      id,
      name,
      status: conclusion ? 'completed' : 'in_progress',
      conclusion,
      url: '',
      started_at: '2026-12-10T01:00:10Z',
      completed_at: conclusion ? '2026-12-10T01:02:15Z' : null,
      failed_step,
    });
    git.ciJobList.set('9', [
      job('91', 'Static checks', 'success'),
      job('92', 'Unit tests', 'failure', 'pnpm test'),
      job('93', 'Build', null),
    ]);
    const jobs = await run(runToken, ['ci', 'jobs', '9']);
    expect(jobs, jobs.err).toMatchObject({ code: 0 });
    expect(jobs.out.split('\n')).toEqual([
      `CI #9 on main at ${'e'.repeat(12)}: failure after 10m 0s`,
      'url: https://forge.example.com/acme/shop-app/actions/runs/9',
      'success  Static checks  2m 5s',
      'failure  Unit tests  2m 5s  step: pnpm test',
      'in_progress  Build  -',
    ]);
    const failed = await run(runToken, ['ci', 'jobs', '9', '--failed', '--json']);
    expect(JSON.parse(failed.out)).toMatchObject({
      op: 'ci.jobs',
      untrusted: false,
      result: { run: { id: '9' }, jobs: [{ name: 'Unit tests' }] },
    });
    expect(await run(runToken, ['ci', 'jobs', '404'])).toMatchObject({
      code: 1,
      err: 'vibem: CI run 404 not found (forge)',
    });
  });

  it('ci checks: the checks of a branch, tag or sha, failing first; an unknown ref → exit 1', async () => {
    const sha = 'f'.repeat(40);
    git.heads.set('shop-app:main', sha);
    git.checks.set(`shop-app:${sha}`, [
      { name: 'Gate', state: 'success', url: 'https://ci/1', description: '' },
      { name: 'e2e', state: 'failure', url: 'https://ci/2', description: '2 failed' },
      { name: 'Images', state: 'pending', url: null, description: '' },
    ]);
    const checks = await run(runToken, ['ci', 'checks', 'main']);
    expect(checks, checks.err).toMatchObject({ code: 0 });
    expect(checks.out.split('\n')).toEqual([
      `main at ${'f'.repeat(12)}: 3 checks — 1 success, 1 failure, 1 pending`,
      'failure  e2e  2 failed  https://ci/2',
      'pending  Images',
      'success  Gate  https://ci/1',
    ]);
    // A ref that is not protected: its check texts are untrusted.
    git.heads.set('shop-app:feat/x', sha);
    const other = await run(runToken, ['ci', 'checks', 'feat/x', '--json']);
    expect(JSON.parse(other.out)).toMatchObject({ untrusted: true, result: { ref: 'feat/x', sha } });
    expect(await run(runToken, ['ci', 'checks', 'nope'])).toMatchObject({
      code: 1,
      err: 'vibem: no branch, tag or commit nope (forge)',
    });
  });

  it('repo rulesets: rules with their settings and bypass actors, by branch', async () => {
    git.rulesetList.set('shop-app', [
      {
        id: '1',
        name: 'develop',
        target: 'branch',
        enforcement: 'active',
        source: 'Repository acme/shop-app',
        include: ['refs/heads/develop'],
        exclude: [],
        rules: [
          { type: 'deletion' },
          {
            type: 'required_status_checks',
            parameters: {
              strict_required_status_checks_policy: false,
              required_status_checks: [{ context: 'Gate' }, { context: 'e2e' }],
            },
          },
        ],
        bypass: ['Integration 42 (always)'],
        branches: ['develop'],
      },
      {
        id: '2',
        name: 'tags',
        target: 'tag',
        enforcement: 'evaluate',
        source: 'Organization acme',
        include: ['~ALL'],
        exclude: ['refs/tags/tmp-*'],
        rules: [{ type: 'non_fast_forward' }],
        bypass: [],
        branches: [],
      },
    ]);
    const all = await run(runToken, ['repo', 'rulesets']);
    expect(all, all.err).toMatchObject({ code: 0 });
    expect(all.out.split('\n')).toEqual([
      'develop  active  branch  on: refs/heads/develop  Repository acme/shop-app',
      '  - deletion',
      '  - required_status_checks: strict_required_status_checks_policy=false required_status_checks=Gate,e2e',
      '  bypass: Integration 42 (always)',
      'tags  evaluate  tag  on: ~ALL  not: refs/tags/tmp-*  Organization acme',
      '  - non_fast_forward',
    ]);
    const dev = await run(runToken, ['repo', 'rulesets', 'app', '--branch', 'develop', '--json']);
    expect(JSON.parse(dev.out)).toMatchObject({ op: 'repo.rulesets', result: [{ id: '1' }] });
    expect((await run(runToken, ['repo', 'rulesets', '--branch', 'main'])).out).toBe('no rulesets for main (forge)');
  });
});
