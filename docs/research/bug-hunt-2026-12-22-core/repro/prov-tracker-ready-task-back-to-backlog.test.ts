// VM-2222: with the default status mapping of Jira a task cannot stay ready. "To Do" stands for backlog and ready alike:
// the first pass after the task became ready finds the issue where it belongs and records "ready" as agreed; the next
// pass reads the untouched issue as "backlog", takes that for a move made in Jira and puts the task back. The same for a
// blocked task. Expected: a task moves only when the issue was moved. SPEC §17.13 (trackers): "an issue moved to a
// status mapped to backlog, ready, done or cancelled moves the task".
import type { IntegrationConfig, Project, Repo, TrackerSource } from '../../../../packages/shared/src/index.js';
import { NoGitProvider } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { FakeJira, JIRA_ME } from '../../../../packages/master/test/fake-jira.js';
import { FakePlane, PLANE_ME } from '../../../../packages/master/test/fake-plane.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { ProviderSync } from '../../../../packages/master/src/git/provider-sync.js';
import { InboxService } from '../../../../packages/master/src/inbox/service.js';
import { JiraIntegrationAdapter } from '../../../../packages/master/src/integrations/tracker-jira.js';
import { PlaneIntegrationAdapter } from '../../../../packages/master/src/integrations/tracker-plane.js';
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
let syncWith: (trackerFor: () => TrackerSource) => void;
/** Extra settings of the integration (none = the default status mapping). */
let settings: object;

beforeEach(() => {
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
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  tasks = new TaskService({ db: mdb, events });
  const inbox = new InboxService({ db: mdb, tasks, events });
  settings = {};
  const tracker = () =>
    new JiraIntegrationAdapter({ fetch: jira.fetch }).facets.tracker({
      ...config,
      settings: { ...config.settings, ...settings },
    });
  syncWith = (trackerFor) =>
    (sync = new ProviderSync({
      repos: mdb.repos,
      gitFor: { forProject: () => new NoGitProvider() },
      trackerFor,
      tasks,
      events,
      inbox: () => inbox,
    }));
  syncWith(tracker);
});
afterEach(() => mdb.close());

const taskOf = (n: number) => mdb.repos.tasks.get(mdb.repos.gitLinks.find(repo.id, 'issue', n)!.task_ids[0]!)!;
const pass = () => sync.syncProject(project.id);



/** The task's status after each of four passes in which nobody touches the issue. */
const later = async () => {
  const seen: string[] = [];
  for (let i = 0; i < 4; i++) {
    await pass();
    seen.push(taskOf(1).status);
  }
  return seen;
};

describe('a task whose Jira issue nobody moves', () => {
  beforeEach(async () => {
    jira.add(1, { summary: 'Own idea', reporter: JIRA_ME });
  });
  const ready = async () => {
    await pass();
    tasks.update(taskOf(1), { status: 'ready', reason: 'approved by the owner' }, OWNER);
  };

  it('stays ready with the default status mapping', async () => {
    await ready();
    expect(await later()).toEqual(['ready', 'ready', 'ready', 'ready']);
    expect(jira.issues.get('SHOP-1')!.status).toBe('To Do');
  });

  it('stays blocked with the default status mapping', async () => {
    await ready();
    tasks.act(taskOf(1), 'block', OWNER, 'waits for the design');
    expect(await later()).toEqual(['blocked', 'blocked', 'blocked', 'blocked']);
  });

  it('control: stays ready when a Jira status is mapped to ready', async () => {
    settings = { status_map: { 'Selected for Development': 'ready' } };
    await ready();
    expect(await later()).toEqual(['ready', 'ready', 'ready', 'ready']);
    expect(jira.issues.get('SHOP-1')!.status).toBe('Selected for Development');
  });
});

describe('a blocked task whose Plane issue nobody moves', () => {
  it('stays blocked', async () => {
    const plane = new FakePlane('https://plane.example.com');
    plane.add(1, { name: 'Own idea', state: 'Todo', by: PLANE_ME });
    const adapter = new PlaneIntegrationAdapter({ fetch: plane.fetch });
    syncWith(() =>
      adapter.facets.tracker({
        ...config,
        name: 'plane',
        provider: 'plane',
        url: 'https://plane.example.com',
        settings: { workspace: 'acme', project: 'SHOP' },
        auth: { method: 'token', username: null, secret: 'not-a-real-key', extra: {} }, // secret-scan: allow (fake)
      }),
    );
    await pass();
    tasks.update(taskOf(1), { status: 'ready', reason: 'approved by the owner' }, OWNER);
    await pass();
    tasks.act(taskOf(1), 'block', OWNER, 'waits for the design');
    expect(await later()).toEqual(['blocked', 'blocked', 'blocked', 'blocked']);
  });
});
