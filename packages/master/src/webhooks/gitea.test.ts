// Gitea webhooks (task VM-14): installation, signature check, issue events → sync at once, CI failures → tasks/notes.
import { createHmac, randomUUID } from 'node:crypto';
import type { GitWebhookInstallResult, Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/fake.js';
import { MergeService } from '../runs/merge.js';
import { TaskService } from '../tasks/service.js';
import { ciFailureOf, ciTaskTitle, validSignature, webhookSecretName } from './git.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let git: FakeGitProvider;
let owner: string;
let project: Project;
let remote: string;

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  git = new FakeGitProvider();
  // Issues by a collaborator: the intake defaults make them tasks at once (VM-1227).
  git.setIssueAuthor('alice', { trust: 'collaborator', merged_prs: 0 });
  git.capabilities.pullRequests = true;
  app = await buildApp({
    env: loadEnv({
      VIBEM_ROLE: 'master',
      VIBEM_MASTER_KEY: 'k'.repeat(64),
      VIBEM_GIT_BASE_URL: 'http://10.0.1.5:3100',
    }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git,
  });
  const res = await call<Project>('POST', '/projects', {
    name: 'Shop',
    repos: [
      { name: 'ws', role: 'workspace' },
      { name: 'code', role: 'code', issue_sync: true },
    ],
  });
  expect(res.status).toBe(201);
  project = res.body;
  const code = mdb.repos.repos.getByName(project.id, 'code')!;
  remote = code.remote
    .split('/')
    .pop()!
    .replace(/\.git$/, '');
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T = Record<string, unknown>>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

/** A delivery as Gitea sends it: no bearer token, the body signed with the secret. */
async function deliver(event: string, payload: object, secret: string | null, slug = 'shop') {
  const body = JSON.stringify(payload);
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/webhooks/gitea/${slug}`,
    headers: {
      'content-type': 'application/json',
      'x-gitea-event': event,
      'x-gitea-delivery': randomUUID(), // a new id per delivery (a repeat is a redelivery, VM-1273)
      ...(secret ? { 'x-gitea-signature': createHmac('sha256', secret).update(body).digest('hex') } : {}),
    },
    payload: body,
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
}

async function install(): Promise<string> {
  const res = await call<GitWebhookInstallResult>('POST', '/projects/shop/git/webhooks', {});
  expect(res.status).toBe(200);
  return git.webhooks.get(remote)![0]!.secret;
}

describe('webhook installation (task VM-14)', () => {
  it('installs one signed hook per provider repo at the master URL; again = update', async () => {
    const res = await call<GitWebhookInstallResult>('POST', '/projects/shop/git/webhooks', {});
    expect(res.body.url).toBe('http://10.0.1.5:3100/api/v1/webhooks/gitea/shop');
    expect(res.body.repos.map((r) => [r.repo, r.status])).toEqual([
      ['ws', 'created'],
      ['code', 'created'],
    ]);
    const hook = git.webhooks.get(remote)![0]!;
    expect(hook.events).toContain('issues');
    expect(hook.events).toContain('status');
    expect(hook.secret).toMatch(/^[0-9a-f]{64}$/);
    // The secret lives in the vault, not scoped to the project (runs never get it).
    const meta = mdb.repos.secrets.get(webhookSecretName(project.id));
    expect(meta?.project_ids).toEqual([]);
    const again = await call<GitWebhookInstallResult>('POST', '/projects/shop/git/webhooks', {
      base_url: 'https://vm.example.com/',
    });
    expect(again.body.url).toBe('https://vm.example.com/api/v1/webhooks/gitea/shop');
    expect(git.webhooks.get(remote)!.map((h) => h.secret)).toEqual([hook.secret, hook.secret]);
  });
});

describe('the test delivery after an install (VM-2195)', () => {
  it('pings the installed hooks and waits for the delivery; one that never comes says so', async () => {
    const url = 'http://10.0.1.5:3100/api/v1/webhooks/gitea/shop';
    // Gitea's test delivery: a push of the head with before = after (reported as no push).
    const head = 'a'.repeat(40);
    git.onPing = ({ repo }) =>
      void deliver(
        'push',
        { ref: 'refs/heads/main', before: head, after: head, repository: { name: repo } },
        git.webhooks.get(repo)![0]!.secret,
      );
    const got = await call<GitWebhookInstallResult>('POST', '/projects/shop/git/webhooks', { wait_s: 10 });
    expect(got.body.ping).toBe('received');
    // Every installed hook (ws and code).
    expect(git.pings).toHaveLength(2);
    expect(git.pings).toContain(`${remote} ${url}`);
    // Not waited for: sent.
    git.onPing = undefined;
    expect((await call<GitWebhookInstallResult>('POST', '/projects/shop/git/webhooks', {})).body.ping).toBe('sent');
    // A git server that cannot reach the master: nothing within the wait.
    const lost = await call<GitWebhookInstallResult>('POST', '/projects/shop/git/webhooks', { wait_s: 1 });
    expect(lost.body.ping).toBe('not_received');
  });

  it('a provider without a harmless test event pings nothing', async () => {
    (git as { pingWebhook?: unknown }).pingWebhook = undefined;
    const res = await call<GitWebhookInstallResult>('POST', '/projects/shop/git/webhooks', { wait_s: 5 });
    expect(res.body.ping).toBe('not_sent');
  });
});

describe('deliveries (task VM-14)', () => {
  it('refuses unsigned, wrongly signed and unknown-project deliveries', async () => {
    const secret = await install();
    const payload = { action: 'opened', repository: { name: remote } };
    expect((await deliver('issues', payload, null)).status).toBe(401);
    expect((await deliver('issues', payload, 'wrong')).status).toBe(401);
    expect((await deliver('issues', payload, secret, 'nope')).status).toBe(404);
    expect((await deliver('issues', { repository: { name: 'other-repo' } }, secret)).body).toMatchObject({
      accepted: false,
    });
  });

  it('an issue event syncs at once: the new issue becomes a task', async () => {
    const secret = await install();
    git.addIssue(remote, { title: 'Checkout broken', labels: ['bug'] });
    const res = await deliver('issues', { action: 'opened', repository: { name: remote } }, secret);
    expect(res).toMatchObject({ status: 202, body: { accepted: true, action: 'sync' } });
    await vi.waitFor(
      () => expect(mdb.repos.tasks.list(project.id).find((t) => t.title === 'Checkout broken')?.type).toBe('bug'),
      { timeout: 8_000, interval: 100 },
    );
  });

  it('a CI failure on the merge branch files one bug task; again → a note', async () => {
    const secret = await install();
    const status = {
      state: 'failure',
      context: 'ci/test',
      sha: 'a'.repeat(40),
      target_url: 'https://ci.example.com/1',
      description: '3 tests failed',
      branches: [{ name: 'main' }],
      repository: { name: remote },
    };
    expect((await deliver('status', status, secret)).body).toMatchObject({ action: 'task_created' });
    const title = ciTaskTitle({ context: 'ci/test', branch: 'main' }, 'code');
    const task = mdb.repos.tasks.list(project.id).find((t) => t.title === title)!;
    expect(task).toMatchObject({ type: 'bug', priority: 1, labels: ['ci'], source: 'external:gitea' });
    expect(task.description).toContain('3 tests failed (https://ci.example.com/1)');
    expect((await deliver('status', status, secret)).body).toMatchObject({ action: 'task_noted' });
    expect(mdb.repos.tasks.list(project.id).filter((t) => t.title === title)).toHaveLength(1);
    expect(mdb.repos.tasks.get(task.id)?.handoff).toContain('## CI failed again');
    // Success and other branches are ignored.
    expect((await deliver('status', { ...status, state: 'success' }, secret)).body).toMatchObject({ accepted: false });
    expect((await deliver('status', { ...status, branches: [{ name: 'feature' }] }, secret)).body).toMatchObject({
      action: 'ignored',
    });
    expect(mdb.repos.events.list({ type: 'git.ci_failed' })).toHaveLength(2);
  });

  it('the same failure after its CI task was cancelled or done files nothing; a new sha files again (VM-1402)', async () => {
    const secret = await install();
    const status = {
      state: 'failure',
      context: 'ci/test',
      sha: 'a'.repeat(40),
      description: 'smoke failed',
      branches: [{ name: 'main' }],
      repository: { name: remote },
    };
    const title = ciTaskTitle({ context: 'ci/test', branch: 'main' }, 'code');
    const ciTasks = () => mdb.repos.tasks.list(project.id).filter((t) => t.title === title);
    expect((await deliver('status', status, secret)).body).toMatchObject({ action: 'task_created' });
    const first = ciTasks()[0]!;
    for (const closed of ['cancelled', 'done'] as const) {
      mdb.repos.tasks.update(first.id, { status: closed });
      expect((await deliver('status', status, secret)).body).toMatchObject({ action: 'ignored' });
      expect(ciTasks()).toHaveLength(1);
    }
    // A new commit on the branch is a new failure.
    expect((await deliver('status', { ...status, sha: 'b'.repeat(40) }, secret)).body).toMatchObject({
      action: 'task_created',
    });
    expect(ciTasks()).toHaveLength(2);
    expect(ciTasks().find((t) => t.id !== first.id)!.description).toContain(`at ${'b'.repeat(12)}`);
  });

  it('a failure of a check whose CI task was cancelled as a duplicate of an open task notes that task (VM-1402)', async () => {
    const secret = await install();
    const status = {
      state: 'failure',
      context: 'ci/image',
      sha: 'e'.repeat(40),
      branches: [{ name: 'main' }],
      repository: { name: remote },
    };
    expect((await deliver('status', status, secret)).body).toMatchObject({ action: 'task_created' });
    const title = ciTaskTitle({ context: 'ci/image', branch: 'main' }, 'code');
    const ci = mdb.repos.tasks.list(project.id).find((t) => t.title === title)!;
    const fix = await call<{ id: string; key: string }>('POST', '/projects/shop/tasks', {
      title: 'Fix the image smoke',
    });
    expect(fix.status).toBe(201);
    // A run cancelled the CI task as a duplicate of the fix: the duplicate notice links both (VM-885).
    mdb.repos.tasks.update(ci.id, { status: 'cancelled' });
    mdb.repos.inbox.create({
      project_id: project.id,
      type: 'proposal',
      title: `${ci.key} cancelled as a duplicate of ${fix.body.key}`,
      task_ids: [ci.id, fix.body.id],
      dedup_key: `cancelled-duplicate:ready:${ci.id}`,
    });
    // The same failure again, then a new sha: both go to the fix as notes (once per sha); no new CI task.
    expect((await deliver('status', status, secret)).body).toMatchObject({ action: 'task_noted' });
    expect((await deliver('status', status, secret)).body).toMatchObject({ action: 'task_noted' });
    expect((await deliver('status', { ...status, sha: 'f'.repeat(40) }, secret)).body).toMatchObject({
      action: 'task_noted',
    });
    const handoff = mdb.repos.tasks.get(fix.body.id)!.handoff ?? '';
    expect(handoff.match(new RegExp(`at ${'e'.repeat(12)}`, 'g'))).toHaveLength(1);
    expect(handoff).toContain(`at ${'f'.repeat(12)}`);
    expect(handoff).toContain(`${ci.key} was cancelled as a duplicate of this task`);
    expect(mdb.repos.tasks.list(project.id).filter((t) => t.title === title)).toHaveLength(1);
    // Once the fix is done, a failure at a new sha files a new CI task again.
    mdb.repos.tasks.update(fix.body.id, { status: 'done' });
    expect((await deliver('status', { ...status, sha: '9'.repeat(40) }, secret)).body).toMatchObject({
      action: 'task_created',
    });
  });

  it('a Gitea status (no branches) is matched to the branch whose head is its sha', async () => {
    const secret = await install();
    git.heads.set(`${remote}:main`, 'c'.repeat(40));
    const status = { state: 'error', context: 'lint', sha: 'c'.repeat(40), repository: { name: remote } };
    expect((await deliver('status', status, secret)).body).toMatchObject({ action: 'task_created' });
    expect(mdb.repos.tasks.list(project.id).some((t) => t.title === 'CI failed: lint on main (code)')).toBe(true);
    expect((await deliver('status', { ...status, sha: 'd'.repeat(40) }, secret)).body).toMatchObject({
      accepted: false,
      reason: 'commit is no branch head we watch',
    });
  });

  it("a CI failure on a pull request's branch is a note on its tasks", async () => {
    const secret = await install();
    const code = mdb.repos.repos.getByName(project.id, 'code')!;
    mdb.repos.repos.update(code.id, { integration: 'pull_request' });
    const created = mdb.repos.tasks.create({ project_id: project.id, title: 'Cart' } as never);
    const task = mdb.repos.tasks.update(created.id, { status: 'review' })!;
    const r = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: [task.id],
    } as never);
    const branch = `vibem/run-${r.id}`;
    const run = mdb.repos.runs.update(r.id, {
      status: 'succeeded',
      branches: { code: branch },
      commits: [{ repo: 'code', sha: 'c', message: 'w' }],
    } as never) as Run;
    await new MergeService({ repos: mdb.repos, git, tasks: new TaskService({ db: mdb }) }).afterRun(run);
    const job = {
      action: 'completed',
      workflow_job: { name: 'test', conclusion: 'failure', head_branch: branch, head_sha: 'b'.repeat(40) },
      repository: { name: remote },
    };
    // VM-1538: Gitea's run cannot be read, so only a failure at the branch's head is ours (not a fork's same-named one).
    expect((await deliver('workflow_job', job, secret)).body).toMatchObject({
      accepted: false,
      reason: `untrusted CI run: ${'b'.repeat(12)} is not the head of ${branch} and its run cannot be read`,
    });
    git.heads.set(`${remote}:${branch}`, 'b'.repeat(40));
    expect((await deliver('workflow_job', job, secret)).body).toMatchObject({ action: 'noted' });
    expect(mdb.repos.tasks.get(task.id)?.handoff).toContain('## CI failed on pull request #1');
  });
});

describe('helpers', () => {
  it('validSignature accepts hex with or without sha256=', () => {
    const sig = createHmac('sha256', 's').update('body').digest('hex');
    expect(validSignature('body', 's', sig)).toBe(true);
    expect(validSignature('body', 's', `sha256=${sig}`)).toBe(true);
    expect(validSignature('body!', 's', sig)).toBe(false);
    expect(validSignature('body', 's', 'zz')).toBe(false);
  });

  it('ciFailureOf reads status, workflow_job and workflow_run', () => {
    expect(ciFailureOf('status', { state: 'error', context: 'c', branches: [{ name: 'main' }] })).toMatchObject({
      branch: 'main',
      context: 'c',
    });
    expect(ciFailureOf('status', { state: 'failure', branches: [] })).toBeNull();
    expect(ciFailureOf('status', { state: 'failure', sha: 'abc' })).toMatchObject({ branch: '', sha: 'abc' });
    expect(
      ciFailureOf('workflow_run', {
        action: 'completed',
        workflow_run: { display_title: 'Build', conclusion: 'failure', head_branch: 'dev' },
      }),
    ).toMatchObject({ branch: 'dev', context: 'Build', run: null });
    // The workflow run a job or run belongs to (VM-1897: one task per run).
    expect(
      ciFailureOf('workflow_job', {
        action: 'completed',
        workflow_job: { name: 'e2e', conclusion: 'failure', head_branch: 'dev', run_id: 4848 },
      }),
    ).toMatchObject({ context: 'e2e', run: '4848' });
    expect(
      ciFailureOf('workflow_run', {
        action: 'completed',
        workflow_run: { name: 'Nightly', id: 4848, conclusion: 'failure', head_branch: 'dev' },
      }),
    ).toMatchObject({ context: 'Nightly', run: '4848' });
    expect(
      ciFailureOf('workflow_job', { action: 'completed', workflow_job: { conclusion: 'success', head_branch: 'x' } }),
    ).toBeNull();
  });
});
