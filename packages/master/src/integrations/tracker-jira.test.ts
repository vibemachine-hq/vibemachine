import type { IntegrationConfig, Project, Repo, TrackerSource } from '@vibem/shared';
import { NoGitProvider } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeJira, JIRA_CUSTOMER, JIRA_DEV, JIRA_GUEST, JIRA_ME } from '../../test/fake-jira.js';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { ProviderSync } from '../git/provider-sync.js';
import { InboxService } from '../inbox/service.js';
import { TaskService, type TaskActor } from '../tasks/service.js';
import { adfText, JiraIntegrationAdapter, textAdf } from './tracker-jira.js';

const OWNER: TaskActor = { kind: 'owner', actor: 'owner' };
const SITE = 'https://example.atlassian.net';

const config = (settings: Record<string, unknown> = {}): IntegrationConfig => ({
  id: 'int-jira',
  name: 'jira',
  provider: 'jira',
  kinds: ['tracker'],
  url: SITE,
  settings: {
    project: 'SHOP',
    status_map: { 'Selected for Development': 'ready', 'In Review': 'review', "Won't Do": 'cancelled' },
    ...settings,
  },
  auth: { method: 'basic', username: 'bot@example.com', secret: 'not-a-real-token', extra: {} }, // secret-scan: allow (fake)
});

describe('Atlassian Document Format (VM-846)', () => {
  it('reads paragraphs, breaks, lists, code, mentions and links as plain text', () => {
    const doc = {
      type: 'doc',
      version: 1,
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Steps' }] },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Ask ' },
            { type: 'mention', attrs: { id: 'x', text: '@Alice Dev' } },
            { type: 'hardBreak' },
            { type: 'inlineCard', attrs: { url: 'https://example.com/a' } },
          ],
        },
        {
          type: 'bulletList',
          content: [
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }] },
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'two' }] }] },
          ],
        },
        { type: 'codeBlock', content: [{ type: 'text', text: 'pnpm test' }] },
      ],
    };
    expect(adfText(doc)).toBe(
      'Steps\n\nAsk @Alice Dev\nhttps://example.com/a\n\n- one\n\n- two\n\n```\npnpm test\n```',
    );
    expect(adfText('plain (Data Center)')).toBe('plain (Data Center)');
    expect(adfText(null)).toBe('');
  });

  it('writes plain text as paragraphs with line breaks, and reads it back the same', () => {
    const text = 'First line\nsecond line\n\nNext paragraph';
    const doc = textAdf(text);
    expect(doc).toMatchObject({ type: 'doc', version: 1 });
    expect((doc.content as unknown[]).length).toBe(2);
    expect(adfText(doc)).toBe(text);
  });
});

describe('jira adapter (VM-846)', () => {
  it('tests the site and the credential, and reports a refused one as revoked', async () => {
    const jira = new FakeJira(SITE);
    const adapter = new JiraIntegrationAdapter({ fetch: jira.fetch });
    const ok = await adapter.test(config());
    expect(ok).toMatchObject({ ok: true, identity: JIRA_ME.displayName, version: '1001.0.0-SNAPSHOT' });
    expect(ok.capabilities.find((c) => c.name === 'issues.write')).toMatchObject({ ok: true });
    const none = await adapter.test({ ...config(), auth: { ...config().auth, secret: null } });
    expect(none).toMatchObject({ ok: false, reachable: true });
    const refused = new JiraIntegrationAdapter({
      fetch: (url, init) =>
        url.endsWith('/myself') ? Promise.resolve(new Response('{}', { status: 401 })) : jira.fetch(url, init),
    });
    expect(await refused.health(config())).toMatchObject({ ok: false, revoked: true });
    expect((await adapter.test(config({ project: undefined }))).capabilities[0]).toMatchObject({
      name: 'issues.read',
      ok: false,
    });
  });

  it('maps issue types and per-repo projects, filters with extra JQL and refuses a bad key', async () => {
    const jira = new FakeJira(SITE);
    jira.add(1, { summary: 'Spike: payments', type: 'Spike', priority: 'Lowest' });
    const seen: string[] = [];
    const t = new JiraIntegrationAdapter({
      fetch: (url, init) => {
        seen.push(decodeURIComponent(url).replace(/\+/g, ' '));
        return jira.fetch(url, init);
      },
    }).facets.tracker(config({ projects: { app: 'APP' }, jql: 'issuetype != Epic' }));
    const own = { remote: '', project: 'shop', name_trusted: true };
    expect(t.scope({ name: 'app', ...own }).scope).toBe('APP');
    expect(t.scope({ name: 'shop', ...own }).scope).toBe('SHOP');
    const [issue] = await t.listIssues('SHOP', { since: '2026-12-08T06:00:00Z' });
    expect(issue!.labels).toEqual(['type:research', 'priority:low']);
    expect(seen[0]).toContain('project = "SHOP" AND (issuetype != Epic) AND updated >= "2026/12/07 06:00"');
    await expect(t.getIssue('shop"; DROP', 1)).rejects.toThrow(/not a Jira project key/);
  });
});

describe('Jira issues in the provider sync: intake and status both ways (VM-846)', () => {
  let mdb: MasterDatabase;
  let project: Project;
  let repo: Repo;
  let jira: FakeJira;
  let tasks: TaskService;
  let inbox: InboxService;
  let tracker: TrackerSource | null;
  let sync: ProviderSync;

  beforeEach(() => {
    mdb = memoryDb();
    project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    // A repo the git provider knows nothing about: its issues come from Jira only.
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
    inbox = new InboxService({ db: mdb, tasks, events });
    tracker = new JiraIntegrationAdapter({ fetch: jira.fetch }).facets.tracker(config());
    sync = new ProviderSync({
      repos: mdb.repos,
      gitFor: { forProject: () => new NoGitProvider() },
      trackerFor: () => tracker,
      tasks,
      events,
      inbox: () => inbox,
      now: () => mdb.clock!(),
    });
  });
  afterEach(() => mdb.close());

  const link = (n: number) => mdb.repos.gitLinks.find(repo.id, 'issue', n)!;
  const taskOf = (n: number) => mdb.repos.tasks.get(link(n).task_ids[0]!)!;
  const pass = async () => {
    const report = await sync.syncProject(project.id);
    expect(report.errors).toEqual([]);
    return report;
  };

  it('takes new issues in through the intake rules: a project editor’s becomes a task, a customer’s waits', async () => {
    jira.add(1, { summary: 'Checkout crashes', type: 'Bug', priority: 'High', reporter: JIRA_DEV });
    jira.add(2, { summary: 'Dark mode please', reporter: JIRA_CUSTOMER });
    jira.add(3, { summary: 'Already done', status: 'Done' });
    const report = await pass();
    expect(report).toMatchObject({ tasks_created: 1, issues_pending: 1 });
    expect(taskOf(1)).toMatchObject({
      status: 'backlog',
      type: 'bug',
      priority: 1,
      untrusted: true,
      external_url: `${SITE}/browse/SHOP-1`,
      source: 'external:jira',
    });
    expect(link(2)).toMatchObject({ intake: 'pending', author: JIRA_CUSTOMER.displayName });
    expect(mdb.repos.gitLinks.find(repo.id, 'issue', 3)).toBeUndefined();
    // The task key on the issue, marked as VibeMachine's own (never read back as a note).
    expect(jira.issues.get('SHOP-1')!.comments).toMatchObject([{ ours: true }]);
    expect(jira.issues.get('SHOP-1')!.comments[0]!.text).toContain(taskOf(1).key);
    // An issue by the integration's own account is the owner's: trusted.
    jira.add(4, { summary: 'Own idea', reporter: JIRA_ME });
    await pass();
    expect(taskOf(4)).toMatchObject({ untrusted: false });
  });

  it('trusts the reporter’s account, not the display name (VM-2271)', async () => {
    // The accounts the names belong to have the oldest issues: listed last.
    jira.add(1, { summary: 'Own idea', reporter: JIRA_ME });
    jira.add(2, { summary: 'A colleague’s idea', reporter: JIRA_DEV });
    const labels = ['ready'];
    jira.add(3, { summary: 'One', labels, reporter: { ...JIRA_GUEST, displayName: JIRA_ME.displayName } });
    jira.add(4, { summary: 'Two', reporter: { ...JIRA_CUSTOMER, displayName: JIRA_ME.displayName } });
    jira.add(5, { summary: 'Three', labels, reporter: { ...JIRA_GUEST, displayName: JIRA_DEV.displayName } });
    expect(await pass()).toMatchObject({ tasks_created: 2, issues_pending: 3 });
    for (const n of [3, 4, 5]) expect(link(n)).toMatchObject({ intake: 'pending', task_ids: [] });
    expect(link(3)).toMatchObject({ author: JIRA_ME.displayName, author_id: JIRA_GUEST.accountId });
    expect(taskOf(1)).toMatchObject({ untrusted: false });
    expect(taskOf(2)).toMatchObject({ untrusted: true });
    // The owner’s account under any other name stays the owner.
    jira.add(6, { summary: 'Renamed', reporter: { ...JIRA_ME, displayName: JIRA_GUEST.displayName } });
    await pass();
    expect(taskOf(6)).toMatchObject({ untrusted: false });
  });

  it('an issue filed by another account than its reporter has the weaker trust of both (VM-2861)', async () => {
    jira.add(1, { summary: 'Checkout is slow', reporter: JIRA_ME, creator: JIRA_DEV });
    jira.add(2, { summary: 'Add a dark mode', reporter: JIRA_ME, creator: JIRA_GUEST });
    jira.add(3, { summary: 'Print the invoice', reporter: JIRA_DEV, creator: JIRA_CUSTOMER });
    jira.add(4, { summary: 'Forwarded by mail', reporter: JIRA_GUEST, creator: JIRA_ME });
    expect(await pass()).toMatchObject({ tasks_created: 1, issues_pending: 3 });
    expect(taskOf(1)).toMatchObject({ untrusted: true });
    for (const n of [2, 3, 4]) expect(link(n)).toMatchObject({ intake: 'pending', task_ids: [] });
  });

  it('the owner is the account of the current credential (VM-2860)', async () => {
    const keys: Record<string, { accountId: string }> = { 'key-a': JIRA_ME, 'key-b': JIRA_GUEST };
    const adapter = new JiraIntegrationAdapter({
      fetch: (url, init) => {
        if (!url.endsWith('/rest/api/3/myself')) return jira.fetch(url, init);
        const { authorization } = init.headers as Record<string, string>;
        const key = Buffer.from(authorization!.replace('Basic ', ''), 'base64').toString().split(':')[1]!;
        return Promise.resolve(Response.json(keys[key]));
      },
    });
    const use = (secret: string) => {
      tracker = adapter.facets.tracker({ ...config(), auth: { ...config().auth, secret } });
    };
    use('key-a');
    jira.add(1, { summary: 'By the first account', reporter: JIRA_ME });
    await pass();
    expect(taskOf(1)).toMatchObject({ untrusted: false });
    use('key-b');
    jira.add(2, { summary: 'Checkout is slow', reporter: JIRA_ME });
    jira.add(3, { summary: 'Add a dark mode', reporter: JIRA_GUEST });
    await pass();
    expect(taskOf(2)).toMatchObject({ untrusted: true });
    expect(taskOf(3)).toMatchObject({ untrusted: false });
  });

  it('counts the daily limit per account: a new name does not reset it, a shared name does not use it up', async () => {
    for (let n = 1; n <= 5; n++) {
      jira.add(n, { summary: `Wish number ${n}`, reporter: { ...JIRA_GUEST, displayName: `Name ${n}` } });
    }
    await pass();
    jira.add(6, { summary: 'One more', reporter: { ...JIRA_GUEST, displayName: 'Name 6' } });
    jira.add(7, { summary: 'Unrelated question', reporter: { ...JIRA_CUSTOMER, displayName: 'Name 1' } });
    await pass();
    expect(link(6)).toMatchObject({ intake: 'ignored' });
    expect(link(7)).toMatchObject({ intake: 'pending' });
  });

  it('moves the issue with the task and the task with the issue, within the trust gate', async () => {
    jira.add(1, { summary: 'Checkout crashes', reporter: JIRA_DEV });
    await pass();
    await pass(); // agrees on backlog: nothing to move
    expect(jira.writes.filter((w) => w.path.endsWith('/transitions'))).toEqual([]);

    // The issue moved to ready in Jira: the untrusted task cannot follow without the owner's approval.
    jira.move('SHOP-1', 'Selected for Development');
    let r = await pass();
    expect(r.statuses_synced).toBe(0);
    expect(taskOf(1).status).toBe('backlog');
    expect(taskOf(1).handoff ?? '').toBe('');
    const notes = mdb.repos.events.list({ task_id: taskOf(1).id }).filter((e) => e.type === 'task.note');
    expect(JSON.stringify(notes.at(-1)?.data)).toMatch(/moved back/);
    // …so the issue is moved back to the task's status on the next pass.
    r = await pass();
    expect(jira.issues.get('SHOP-1')!.status).toBe('To Do');
    expect(r.statuses_synced).toBe(1);

    // The owner approves (ready): the issue follows.
    tasks.update(taskOf(1), { status: 'ready', reason: 'approved by the owner' }, OWNER);
    await pass();
    expect(jira.issues.get('SHOP-1')!.status).toBe('Selected for Development');
    // A run starts it: In Progress.
    tasks.act(taskOf(1), 'start', OWNER);
    await pass();
    expect(jira.issues.get('SHOP-1')!.status).toBe('In Progress');
    // In review in VibeMachine, done in Jira: done.
    mdb.repos.tasks.update(taskOf(1).id, { status: 'review' });
    await pass();
    expect(jira.issues.get('SHOP-1')!.status).toBe('In Review');
    jira.move('SHOP-1', 'Done');
    r = await pass();
    expect(taskOf(1).status).toBe('done');
    expect(r.tasks_done).toBe(1);
    expect(link(1).state).toBe('closed');
  });

  it('a trusted task follows ready from Jira; Won’t Do cancels it; a finished task closes its issue', async () => {
    jira.add(1, { summary: 'Own idea', reporter: JIRA_ME });
    jira.add(2, { summary: 'Another', reporter: JIRA_ME });
    await pass();
    jira.move('SHOP-1', 'Selected for Development');
    let r = await pass();
    expect(taskOf(1).status).toBe('ready');
    expect(r.statuses_synced).toBe(1);
    // Cancelled in Jira (a done-category status): an open task nobody started is cancelled.
    jira.move('SHOP-1', "Won't Do");
    await pass();
    expect(taskOf(1).status).toBe('cancelled');

    // Done in VibeMachine: reported on the issue, which moves to Done.
    tasks.update(taskOf(2), { status: 'ready', reason: 'approved by the owner' }, OWNER);
    tasks.act(taskOf(2), 'start', OWNER);
    mdb.repos.tasks.update(taskOf(2).id, { status: 'review' });
    tasks.act(taskOf(2), 'done', OWNER);
    r = await pass();
    expect(jira.issues.get('SHOP-2')!.status).toBe('Done');
    expect(jira.issues.get('SHOP-2')!.comments.at(-1)!.text).toContain('is done in VibeMachine');
    expect(r.issues_closed).toBe(1);
  });

  describe('the default status mapping: To Do stands for backlog and ready, nothing for blocked (VM-2426)', () => {
    const add = async (settings: object = {}) => {
      const cfg = config();
      tracker = new JiraIntegrationAdapter({ fetch: jira.fetch }).facets.tracker({
        ...cfg,
        settings: { project: 'SHOP', ...settings },
      });
      jira.add(1, { summary: 'Own idea', reporter: JIRA_ME });
      await pass();
    };
    const ready = () => tasks.update(taskOf(1), { status: 'ready', reason: 'approved by the owner' }, OWNER);
    /** The task's status after each of four passes in which nobody touches the issue. */
    const later = async () => {
      const seen: string[] = [];
      for (let i = 0; i < 4; i++) {
        await pass();
        seen.push(taskOf(1).status);
      }
      return seen;
    };

    it('a ready task stays ready, and still follows an issue somebody moves', async () => {
      await add();
      ready();
      expect(await later()).toEqual(['ready', 'ready', 'ready', 'ready']);
      expect(jira.issues.get('SHOP-1')!.status).toBe('To Do');
      expect(link(1)).toMatchObject({ reported: 'ready', remote_status: 'backlog' });
      jira.move('SHOP-1', 'In Progress');
      await pass();
      expect(taskOf(1).status).toBe('ready'); // runs own in progress
      jira.move('SHOP-1', 'To Do');
      await pass();
      expect(taskOf(1).status).toBe('backlog');
    });

    it('a blocked task stays blocked', async () => {
      await add();
      ready();
      tasks.act(taskOf(1), 'block', OWNER, 'waits for the design');
      expect(await later()).toEqual(['blocked', 'blocked', 'blocked', 'blocked']);
    });

    it('a task that went back to ready after a start moves its issue to To Do and stays ready', async () => {
      await add();
      ready();
      tasks.act(taskOf(1), 'start', OWNER);
      await pass();
      expect(jira.issues.get('SHOP-1')!.status).toBe('In Progress');
      mdb.repos.tasks.update(taskOf(1).id, { status: 'ready' });
      expect(await later()).toEqual(['ready', 'ready', 'ready', 'ready']);
      expect(jira.issues.get('SHOP-1')!.status).toBe('To Do');
    });

    it('a link from before the update only notes the status of its issue', async () => {
      await add();
      ready();
      await pass();
      mdb.repos.gitLinks.update(link(1).id, { remote_status: null });
      expect(await later()).toEqual(['ready', 'ready', 'ready', 'ready']);
    });

    it('with a Jira status mapped to ready the issue moves there', async () => {
      await add({ status_map: { 'Selected for Development': 'ready' } });
      ready();
      expect(await later()).toEqual(['ready', 'ready', 'ready', 'ready']);
      expect(jira.issues.get('SHOP-1')!.status).toBe('Selected for Development');
    });
  });

  describe('a workflow without a step from the issue’s status to Done (VM-2425)', () => {
    /** Jira's classic workflow: every step only leads to its neighbours. */
    const NEXT: Record<string, string[]> = { 'To Do': ['In Progress'], 'In Progress': ['To Do', 'Done'] };
    const add = async (settings: object = {}, next = NEXT) => {
      const fetch: typeof jira.fetch = async (url, init) => {
        const res = await jira.fetch(url, init);
        if ((init.method ?? 'GET') !== 'GET' || !url.endsWith('/transitions')) return res;
        const { transitions } = (await res.json()) as { transitions: { name: string }[] };
        const steps = next[jira.issues.get('SHOP-1')!.status] ?? [];
        return Response.json({ transitions: transitions.filter((t) => steps.includes(t.name)) });
      };
      tracker = new JiraIntegrationAdapter({ fetch }).facets.tracker({
        ...config(),
        settings: { project: 'SHOP', ...settings },
      });
      jira.add(1, { summary: 'Own idea', reporter: JIRA_ME });
      await pass();
    };
    const later = async () => {
      const seen: string[] = [];
      for (let i = 0; i < 4; i++) {
        await pass();
        seen.push(taskOf(1).status);
      }
      return seen;
    };
    const told = () => jira.issues.get('SHOP-1')!.comments.filter((c) => c.text.includes('in VibeMachine')).length;

    it.each(['done', 'cancelled'] as const)('a %s task stays so, is reported once and says why', async (status) => {
      await add();
      tasks.update(taskOf(1), { status: 'ready', reason: 'approved by the owner' }, OWNER);
      await pass();
      const before = told();
      tasks.act(taskOf(1), status === 'done' ? 'done' : 'cancel', OWNER);
      const r = await pass();
      expect(r.issues_closed).toBe(0);
      expect(await later()).toEqual([status, status, status, status]);
      expect(told()).toBe(before + 1);
      expect(jira.issues.get('SHOP-1')!.status).toBe('To Do');
      expect(link(1)).toMatchObject({ state: 'open', reported: status, remote_status: 'backlog' });
      const notes = JSON.stringify(tasks.notes(taskOf(1)).items);
      expect(notes.split('stays open in jira').length - 1).toBe(1);
      // Somebody closes it by hand: that is all there is to do.
      jira.move('SHOP-1', 'In Progress');
      await pass();
      jira.move('SHOP-1', 'Done');
      expect(await later()).toEqual([status, status, status, status]);
      expect(link(1).state).toBe('closed');
      // Reopened there: a cancelled task comes back, as for any issue.
      jira.move('SHOP-1', 'To Do');
      await pass();
      expect(taskOf(1).status).toBe(status === 'cancelled' ? 'ready' : 'done');
    });

    it('an open status mapped to done does not count as closed', async () => {
      await add({ status_map: { 'In Review': 'done' } }, { 'To Do': ['In Review'] });
      tasks.act(taskOf(1), 'done', OWNER);
      expect(await later()).toEqual(['done', 'done', 'done', 'done']);
      expect(jira.issues.get('SHOP-1')!.status).toBe('In Review');
    });
  });

  it('a refused transition: reported once, noted, tried again; the other issues go on (VM-2427)', async () => {
    let refuse = true;
    const fetch: typeof jira.fetch = (url, init) =>
      refuse && init.method === 'POST' && url.endsWith('/SHOP-2/transitions')
        ? Promise.resolve(Response.json({ errors: { resolution: 'Resolution is required.' } }, { status: 400 }))
        : jira.fetch(url, init);
    tracker = new JiraIntegrationAdapter({ fetch }).facets.tracker(config());
    // Newest update first: SHOP-2 leads.
    jira.add(1, { summary: 'Older', reporter: JIRA_ME });
    jira.add(2, { summary: 'Newer', reporter: JIRA_ME });
    await pass();
    for (const n of [2, 1]) tasks.act(taskOf(n), 'done', OWNER);
    const reports = (key: string) =>
      jira.issues.get(key)!.comments.filter((c) => c.text.includes('is done in VibeMachine')).length;
    for (let i = 0; i < 4; i++) {
      const report = await sync.syncProject(project.id);
      expect(report.errors).toEqual([expect.stringMatching(/#2 could not be closed: .*Resolution is required/)]);
    }
    expect([reports('SHOP-1'), reports('SHOP-2')]).toEqual([1, 1]);
    expect(jira.issues.get('SHOP-1')!.status).toBe('Done');
    expect(taskOf(2).status).toBe('done');
    expect(link(2)).toMatchObject({ state: 'open', reported: 'done' });
    expect(JSON.stringify(tasks.notes(taskOf(2)).items).split('could not be closed').length - 1).toBe(1);

    refuse = false;
    expect((await pass()).issues_closed).toBe(1);
    expect(jira.issues.get('SHOP-2')!.status).toBe('Done');
    expect(reports('SHOP-2')).toBe(1);
  });

  it('a tracker that cannot be used holds the issues back instead of reading the repo host', async () => {
    sync = new ProviderSync({
      repos: mdb.repos,
      gitFor: { forProject: () => new NoGitProvider() },
      trackerFor: () => {
        throw new Error('the secret JIRA_TOKEN is missing');
      },
      tasks,
    });
    const report = await sync.syncProject(project.id);
    expect(report.errors).toEqual([expect.stringContaining('JIRA_TOKEN is missing')]);
  });
});
