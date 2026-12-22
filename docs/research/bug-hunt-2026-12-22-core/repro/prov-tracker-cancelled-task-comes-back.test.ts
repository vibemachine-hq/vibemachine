// VM-2222: a task cancelled in VibeMachine comes back by itself when its Jira issue cannot be moved to Done directly
// (a workflow To Do -> In Progress -> Done). `commentIssue` ignores that no transition leads there and the sync records
// the link as closed; the next pass finds the issue open, takes that for "reopened in Jira" and reopens the task.
// Expected: the task stays cancelled. SPEC §17.13: only reopening the issue reopens a cancelled task; "none leading
// there = no move".
import type { IntegrationConfig, Project, Repo } from '../../../../packages/shared/src/index.js';
import { NoGitProvider } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { FakeJira, JIRA_ME } from '../../../../packages/master/test/fake-jira.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import type { FetchLike } from '../../../../packages/master/src/git/fetch.js';
import { ProviderSync } from '../../../../packages/master/src/git/provider-sync.js';
import { InboxService } from '../../../../packages/master/src/inbox/service.js';
import { JiraIntegrationAdapter } from '../../../../packages/master/src/integrations/tracker-jira.js';
import { TaskService, type TaskActor } from '../../../../packages/master/src/tasks/service.js';

const OWNER: TaskActor = { kind: 'owner', actor: 'owner' };
const SITE = 'https://example.atlassian.net';
const config: IntegrationConfig = {
  id: 'int-jira',
  name: 'jira',
  provider: 'jira',
  kinds: ['tracker'],
  url: SITE,
  settings: { project: 'SHOP' },
  auth: { method: 'basic', username: 'bot@example.com', secret: 'not-a-real-token', extra: {} }, // secret-scan: allow (fake)
};

let mdb: MasterDatabase;
let project: Project;
let repo: Repo;
let jira: FakeJira;
let tasks: TaskService;
let sync: ProviderSync;
/** The workflow under test: may answer a call before the scripted site does. */
let workflow: (method: string, path: string, body: string) => Response | undefined;

beforeEach(() => {
  workflow = () => undefined;
  mdb = memoryDb();
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  repo = mdb.repos.repos.create({
    project_id: project.id,
    name: 'shop',
    role: 'code',
    remote: 'https://git.example.com/acme/shop.git',
    issue_sync: true,
  } as never);
  jira = new FakeJira(SITE);
  const fetch: FetchLike = (url, init) => {
    const early = workflow(init.method ?? 'GET', new URL(url).pathname, typeof init.body === 'string' ? init.body : '');
    return early ? Promise.resolve(early) : jira.fetch(url, init);
  };
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  tasks = new TaskService({ db: mdb, events });
  const inbox = new InboxService({ db: mdb, tasks, events });
  const tracker = new JiraIntegrationAdapter({ fetch }).facets.tracker(config);
  sync = new ProviderSync({
    repos: mdb.repos,
    gitFor: { forProject: () => new NoGitProvider() },
    trackerFor: () => tracker,
    tasks,
    events,
    inbox: () => inbox,
  });
});
afterEach(() => mdb.close());

const taskOf = (n: number) => mdb.repos.tasks.get(mdb.repos.gitLinks.find(repo.id, 'issue', n)!.task_ids[0]!)!;
const pass = () => sync.syncProject(project.id);

/** Jira's classic workflow: every step only leads to its neighbours. */
const NEXT: Record<string, { id: string; name: string; category: string }[]> = {
  'To Do': [{ id: '31', name: 'In Progress', category: 'indeterminate' }],
  'In Progress': [{ id: '100021', name: 'Done', category: 'done' }],
};

const stepwise = (method: string, path: string): Response | undefined => {
  if (method !== 'GET' || !path.endsWith('/transitions')) return undefined;
  const next = NEXT[jira.issues.get('SHOP-1')!.status] ?? [];
  return Response.json({
    transitions: next.map((t) => ({
      id: t.id,
      name: t.name,
      to: { name: t.name, statusCategory: { key: t.category } },
    })),
  });
};

describe('a task finished by hand whose Jira issue has no transition to Done', () => {
  const finish = async () => {
    jira.add(1, { summary: 'Own idea', reporter: JIRA_ME });
    await pass();
    tasks.act(taskOf(1), 'done', OWNER);
    for (let i = 0; i < 4; i++) await pass();
    return taskOf(1).status;
  };

  it('stays done', async () => {
    workflow = stepwise;
    expect(await finish()).toBe('done');
  });

  it('control: with a direct transition it stays done', async () => {
    expect(await finish()).toBe('done');
  });
});

describe('a cancelled task whose Jira issue has no transition to Done', () => {
  const start = async () => {
    jira.add(1, { summary: 'Own idea', reporter: JIRA_ME });
    await pass();
    tasks.update(taskOf(1), { status: 'ready', reason: 'approved by the owner' }, OWNER);
    await pass();
    expect(taskOf(1).status).toBe('ready');
    tasks.act(taskOf(1), 'cancel', OWNER);
    const errors: string[] = [];
    for (let i = 0; i < 3; i++) errors.push(...(await pass()).errors);
    return errors;
  };

  it('stays cancelled', async () => {
    workflow = stepwise;
    expect(await start()).toEqual([]);
    expect(taskOf(1).status).toBe('cancelled');
  });

  it('control: with a direct transition the issue is moved and the task stays cancelled', async () => {
    expect(await start()).toEqual([]);
    expect(jira.issues.get('SHOP-1')!.status).toBe('Done');
    expect(taskOf(1).status).toBe('cancelled');
  });
});
