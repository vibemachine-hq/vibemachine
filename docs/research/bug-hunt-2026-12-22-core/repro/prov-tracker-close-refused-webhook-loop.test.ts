// VM-2222: second file of prov-tracker-close-refused-comments-every-pass, on a git host with webhooks. Gitea takes the
// comment and refuses to close an issue with open dependencies (412). The comment itself comes back as an
// `issue_comment` delivery, which asks for the next pass two seconds later, which comments again: an endless loop.
// Expected: SPEC §17.13 "a synced task that is done or cancelled is reported once on its issue with a comment".
import { createHmac } from 'node:crypto';
import type { Project, Repo } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import type { FetchLike } from '../../../../packages/master/src/git/fetch.js';
import { GiteaProvider } from '../../../../packages/master/src/git/gitea.js';
import { ProviderSync } from '../../../../packages/master/src/git/provider-sync.js';
import { InboxService } from '../../../../packages/master/src/inbox/service.js';
import { TaskService, type TaskActor } from '../../../../packages/master/src/tasks/service.js';
import { GitWebhooks, webhookSecretName } from '../../../../packages/master/src/webhooks/git.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const OWNER: TaskActor = { kind: 'owner', actor: 'owner' };
const SECRET = 'hook-secret'; // secret-scan: allow (fake)
const GITEA = 'https://gitea.example.com';

let mdb: MasterDatabase;
let project: Project;
let repo: Repo;
let sync: ProviderSync;
let tasks: TaskService;
let comments: string[];
let state: 'open' | 'closed';
/** Whether Gitea refuses to close the issue. */
let blocked: boolean;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-22T10:00:00Z') });
  [comments, state, blocked] = [[], 'open', true];
  mdb = memoryDb();
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const created = mdb.repos.repos.create({
    project_id: project.id,
    name: 'shop',
    role: 'code',
    remote: `${GITEA}/acme/shop.git`,
    issue_sync: true,
  } as never);
  repo = mdb.repos.repos.update(created.id, { provider_access: true } as never) as Repo;
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  tasks = new TaskService({ db: mdb, events });
  const inbox = new InboxService({ db: mdb, tasks, events });

  const issue = () => ({
    number: 1,
    title: 'Own idea',
    body: '',
    state,
    labels: [],
    html_url: `${GITEA}/acme/shop/issues/1`,
    user: { login: 'acme' },
    updated_at: '2026-12-22T09:00:00Z',
    pull_request: null,
  });
  // Gitea with one issue; every comment is delivered to the master's webhook, as the real one does.
  const fetch: FetchLike = (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const method = init.method ?? 'GET';
    const reply = (status: number, body: unknown) => Promise.resolve(Response.json(body, { status }));
    if (pathname === '/api/v1/user') return reply(200, { login: 'acme', id: 1, is_admin: true });
    if (pathname === '/api/v1/version') return reply(200, { version: '1.22.6' });
    if (pathname === '/api/v1/repos/acme/shop') {
      return reply(200, { name: 'shop', full_name: 'acme/shop', owner: { login: 'acme' }, default_branch: 'main' });
    }
    const first = (searchParams.get('page') ?? '1') === '1';
    if (pathname.endsWith('/issues') && method === 'GET') {
      return reply(200, first && searchParams.get('type') !== 'pulls' ? [issue()] : []);
    }
    if (pathname.endsWith('/issues/1/comments') && method === 'POST') {
      comments.push((JSON.parse(String(init.body)) as { body: string }).body);
      const raw = JSON.stringify({ action: 'created', repository: { name: 'shop' }, issue: { number: 1 } });
      const signature = createHmac('sha256', SECRET).update(raw).digest('hex');
      const delivery = `d-${comments.length}`;
      void hooks.receive('shop', raw, { event: 'issue_comment', signature, delivery }, 'gitea');
      return reply(201, { id: comments.length });
    }
    if (pathname.endsWith('/issues/1/comments')) return reply(200, []);
    if (pathname.endsWith('/issues/1') && method === 'PATCH') {
      if (blocked) return reply(412, { message: 'cannot close this issue because it still has open dependencies' });
      state = 'closed';
      return reply(201, issue());
    }
    return reply(404, { message: 'not found' });
  };
  const git = new GiteaProvider({ url: GITEA, token: () => 'x', fetch });
  sync = new ProviderSync({
    repos: mdb.repos,
    gitFor: { forProject: () => git },
    tasks,
    events,
    inbox: () => inbox,
  });
  const hooks = new GitWebhooks({
    repos: mdb.repos,
    vault: { get: (n) => (n === webhookSecretName(project.id) ? {} : undefined), reveal: () => SECRET },
    tasks: { create: vi.fn(), handoff: vi.fn() } as never,
    events,
    sync,
  });
});
afterEach(() => {
  vi.useRealTimers();
  mdb.close();
});

/** The reports on the issue one minute after the task was finished and one ordinary pass ran. */
async function reportsAfterOneMinute(): Promise<number> {
  const task = tasks.create(project.id, { title: 'Own idea' } as never, OWNER);
  mdb.repos.gitLinks.create({
    project_id: project.id,
    repo_id: repo.id,
    kind: 'issue',
    number: 1,
    url: `${GITEA}/acme/shop/issues/1`,
    title: 'Own idea',
    author: 'acme',
    intake_reason: '',
    task_ids: [task.id],
    intake: 'task',
  } as never);
  tasks.act(task, 'done', OWNER);
  await sync.syncProject(project.id);
  await vi.advanceTimersByTimeAsync(60_000);
  return comments.filter((c) => c.includes('is done in VibeMachine')).length;
}

describe('a finished task whose Gitea issue has open dependencies, with webhooks', () => {
  it('is reported once', async () => {
    expect(await reportsAfterOneMinute()).toBe(1);
  });

  it('control: when Gitea closes the issue it is reported once', async () => {
    blocked = false;
    expect(await reportsAfterOneMinute()).toBe(1);
    expect(state).toBe('closed');
  });
});
