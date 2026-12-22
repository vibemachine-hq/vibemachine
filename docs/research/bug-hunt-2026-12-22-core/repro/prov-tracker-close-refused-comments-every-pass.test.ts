// VM-2222: when the issue of a finished task can be commented on but not closed (Jira: the transition to Done needs a
// field such as the resolution; Gitea: open dependencies), every sync pass posts the whole report again, because the
// comment goes first and "reported" is only stored after the close. The error also ends the pass for the other issues.
// Expected: SPEC §17.13 "a synced task that is done or cancelled is reported once on its issue with a comment"; one
// issue's failure does not hold back the others.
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

const finish = (n: number) => {
  tasks.update(taskOf(n), { status: 'ready', reason: 'approved by the owner' }, OWNER);
  tasks.act(taskOf(n), 'start', OWNER);
  mdb.repos.tasks.update(taskOf(n).id, { status: 'review' });
  tasks.act(taskOf(n), 'done', OWNER);
};
const reports = (key: string) =>
  jira.issues.get(key)!.comments.filter((c) => c.text.includes('is done in VibeMachine')).length;

describe('a finished task whose issue cannot be closed', () => {
  beforeEach(async () => {
    jira.add(1, { summary: 'Older', reporter: JIRA_ME });
    jira.add(2, { summary: 'Newer', reporter: JIRA_ME });
    await pass();
    // Newest update first, as the JQL asks: SHOP-2 leads.
    finish(2);
    finish(1);
    workflow = (method, path) =>
      method === 'POST' && path.endsWith('/SHOP-2/transitions')
        ? Response.json({ errorMessages: [], errors: { resolution: 'Resolution is required.' } }, { status: 400 })
        : undefined;
  });

  it('is reported on the issue once, not on every pass', async () => {
    for (let i = 0; i < 4; i++) await pass();
    expect(reports('SHOP-2')).toBe(1);
  });

  it('does not keep the other finished tasks from being reported', async () => {
    await pass();
    await pass();
    expect({ reported: reports('SHOP-1'), status: jira.issues.get('SHOP-1')!.status }).toEqual({
      reported: 1,
      status: 'Done',
    });
  });

  it('control: when Jira accepts the transition both are reported once and closed', async () => {
    workflow = () => undefined;
    for (let i = 0; i < 4; i++) await pass();
    expect([reports('SHOP-1'), reports('SHOP-2')]).toEqual([1, 1]);
    expect(jira.issues.get('SHOP-2')!.status).toBe('Done');
  });
});
