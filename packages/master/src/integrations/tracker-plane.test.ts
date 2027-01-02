import type { IntegrationConfig, Project, Repo, TrackerSource } from '@vibem/shared';
import { NoGitProvider } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakePlane, PLANE_DEV, PLANE_GUEST, PLANE_ME } from '../../test/fake-plane.js';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import type { FetchLike } from '../git/fetch.js';
import { ProviderSync } from '../git/provider-sync.js';
import { InboxService } from '../inbox/service.js';
import { TaskService, type TaskActor } from '../tasks/service.js';
import { htmlText, PlaneIntegrationAdapter, textHtml } from './tracker-plane.js';

const OWNER: TaskActor = { kind: 'owner', actor: 'owner' };
const BASE = 'https://plane.example.com';

const config = (settings: Record<string, unknown> = {}): IntegrationConfig => ({
  id: 'int-plane',
  name: 'plane',
  provider: 'plane',
  kinds: ['tracker'],
  url: BASE,
  settings: { workspace: 'acme', project: 'SHOP', state_map: { 'In Review': 'review' }, ...settings },
  auth: { method: 'token', username: null, secret: 'not-a-real-key', extra: {} }, // secret-scan: allow (fake)
});

describe('Plane HTML (VM-847)', () => {
  it('reads paragraphs, breaks, lists and entities as plain text', () => {
    expect(
      htmlText('<h2>Steps</h2><p>Open &amp; press <b>Pay</b><br/>then wait</p><ul><li>one</li><li>two</li></ul>'),
    ).toBe('Steps\n\nOpen & press Pay\nthen wait\n\n- one\n\n- two');
    expect(htmlText('<p>&lt;script&gt; &#39;x&#39; &#x41;</p>')).toBe("<script> 'x' A");
    expect(htmlText(null)).toBe('');
  });

  it('writes plain text escaped, as paragraphs with breaks, and reads it back the same', () => {
    const text = 'First <line>\nsecond & last\n\nNext';
    expect(textHtml(text)).toBe('<p>First &lt;line&gt;<br>second &amp; last</p><p>Next</p>');
    expect(htmlText(textHtml(text))).toBe(text);
  });
});

describe('plane adapter (VM-847)', () => {
  it('tests the key and the project; a refused key is revoked; Plane Cloud links to the app', async () => {
    const plane = new FakePlane(BASE);
    const adapter = new PlaneIntegrationAdapter({ fetch: plane.fetch });
    const ok = await adapter.test(config());
    expect(ok).toMatchObject({ ok: true, identity: PLANE_ME.display_name });
    expect(ok.capabilities.find((c) => c.name === 'issues.read')).toMatchObject({ ok: true });
    const missing = await adapter.test(config({ project: 'NOPE' }));
    expect(missing.capabilities.find((c) => c.name === 'issues.read')).toMatchObject({ ok: false });
    expect(missing.capabilities[0]!.detail).toContain('no project NOPE');
    const refused = new PlaneIntegrationAdapter({
      fetch: () => Promise.resolve(Response.json({ detail: 'Invalid API key' }, { status: 401 })),
    });
    expect(await refused.health(config())).toMatchObject({ ok: false, revoked: true });

    const cloud = new FakePlane('https://api.plane.so');
    cloud.add(1, { name: 'x' });
    const t = new PlaneIntegrationAdapter({ fetch: cloud.fetch }).facets.tracker({
      ...config(),
      url: 'https://api.plane.so',
    });
    expect((await t.getIssue('SHOP', 1))!.url).toBe('https://app.plane.so/acme/browse/SHOP-1/');
    await expect(t.getIssue('shop; x', 1)).rejects.toThrow(/not a Plane project identifier/);
  });
});

describe('Plane issues in the provider sync: intake and status both ways (VM-847)', () => {
  let mdb: MasterDatabase;
  let project: Project;
  let repo: Repo;
  let plane: FakePlane;
  let fetchPlane: FetchLike;
  let adapter: PlaneIntegrationAdapter;
  let tracker: TrackerSource;
  let tasks: TaskService;
  let sync: ProviderSync;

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
    plane = new FakePlane(BASE);
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    tasks = new TaskService({ db: mdb, events });
    const inbox = new InboxService({ db: mdb, tasks, events });
    fetchPlane = plane.fetch;
    adapter = new PlaneIntegrationAdapter({ fetch: (url, init) => fetchPlane(url, init) });
    tracker = adapter.facets.tracker(config());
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

  const link = (n: number) => mdb.repos.gitLinks.find(repo.id, 'issue', n)!;
  const taskOf = (n: number) => mdb.repos.tasks.get(link(n).task_ids[0]!)!;
  const pass = async () => {
    const report = await sync.syncProject(project.id);
    expect(report.errors).toEqual([]);
    return report;
  };

  it('trusts the creator’s account, not the display name (VM-2271)', async () => {
    plane.add(1, { name: 'Own idea', by: PLANE_ME });
    plane.add(2, { name: 'Another wish', by: PLANE_GUEST });
    const members = [
      { member: PLANE_ME, role: 20 },
      { member: { ...PLANE_GUEST, display_name: PLANE_ME.display_name }, role: 5 },
    ];
    fetchPlane = (url, init) =>
      new URL(url).pathname.endsWith('/members/') ? Promise.resolve(Response.json(members)) : plane.fetch(url, init);
    expect(await pass()).toMatchObject({ tasks_created: 1, issues_pending: 1 });
    expect(taskOf(1)).toMatchObject({ untrusted: false });
    expect(link(2)).toMatchObject({
      intake: 'pending',
      task_ids: [],
      author: PLANE_ME.display_name,
      author_id: PLANE_GUEST.id,
    });
  });

  it('the owner is the user of the current API key (VM-2860)', async () => {
    const keys: Record<string, { id: string }> = { 'key-a': PLANE_ME, 'key-b': PLANE_DEV };
    fetchPlane = (url, init) =>
      new URL(url).pathname === '/api/v1/users/me/'
        ? Promise.resolve(Response.json(keys[(init.headers as Record<string, string>)['x-api-key']!]))
        : plane.fetch(url, init);
    const use = (secret: string) => {
      tracker = adapter.facets.tracker({ ...config(), auth: { ...config().auth, secret } });
    };
    use('key-a');
    plane.add(1, { name: 'By the first account', by: PLANE_ME });
    await pass();
    expect(taskOf(1)).toMatchObject({ untrusted: false });
    use('key-b');
    plane.add(2, { name: 'Checkout is slow', by: PLANE_ME });
    plane.add(3, { name: 'Add a dark mode', by: PLANE_DEV });
    await pass();
    expect(taskOf(2)).toMatchObject({ untrusted: true });
    expect(taskOf(3)).toMatchObject({ untrusted: false });
  });

  it('a member’s issue becomes a task, a guest’s waits; statuses follow both ways', async () => {
    plane.add(1, { name: 'Checkout crashes', priority: 'urgent', labels: ['bug'], by: PLANE_DEV });
    plane.add(2, { name: 'Dark mode', by: PLANE_GUEST });
    plane.add(3, { name: 'Own idea', by: PLANE_ME });
    const r = await pass();
    expect(r).toMatchObject({ tasks_created: 2, issues_pending: 1 });
    expect(taskOf(1)).toMatchObject({ type: 'bug', priority: 0, untrusted: true, source: 'external:plane' });
    expect(taskOf(3)).toMatchObject({ untrusted: false, status: 'backlog' });
    expect(link(2)).toMatchObject({ intake: 'pending' });
    expect(plane.issues.get(1)!.comments).toMatchObject([{ external_source: 'vibemachine' }]);

    // Todo in Plane: the trusted task follows to ready; the untrusted one is held and its issue moved back.
    plane.move(1, 'Todo');
    plane.move(3, 'Todo');
    await pass();
    expect(taskOf(3).status).toBe('ready');
    expect(taskOf(1).status).toBe('backlog');
    await pass();
    expect(plane.stateName(1)).toBe('Backlog');

    // VibeMachine → Plane: start, review, done (closes with a comment).
    tasks.act(taskOf(3), 'start', OWNER);
    await pass();
    expect(plane.stateName(3)).toBe('In Progress');
    mdb.repos.tasks.update(taskOf(3).id, { status: 'review' });
    await pass();
    expect(plane.stateName(3)).toBe('In Review');
    tasks.act(taskOf(3), 'done', OWNER);
    await pass();
    expect(plane.stateName(3)).toBe('Done');
    expect(plane.issues.get(3)!.comments.at(-1)!.comment_html).toContain('is done in VibeMachine');

    // Cancelled in Plane: the untrusted task nobody started is cancelled.
    plane.move(1, 'Cancelled');
    await pass();
    expect(taskOf(1).status).toBe('cancelled');
  });

  it('a blocked task whose issue nobody moves stays blocked (VM-2426)', async () => {
    // Filed in Todo (ready): the trusted task follows, as before.
    plane.add(1, { name: 'Own idea', state: 'Todo', by: PLANE_ME });
    await pass();
    await pass();
    expect(taskOf(1).status).toBe('ready');
    tasks.act(taskOf(1), 'block', OWNER, 'waits for the design');
    for (let i = 0; i < 4; i++) {
      await pass();
      expect(taskOf(1).status).toBe('blocked');
    }
    // Moved in Plane: the task follows.
    plane.move(1, 'Backlog');
    await pass();
    expect(taskOf(1).status).toBe('backlog');
  });
});
