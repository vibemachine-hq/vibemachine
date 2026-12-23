/**
 * Issue ops and the issue sync act on the tracker project of the caller's own repo (SPEC §17.44.6 "Scope", VM-2272):
 * two projects share one Jira integration whose `projects` setting names a repo of each.
 */
import { ExtensionRegistry } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PermissionService } from '../auth/permissions.js';
import type { Grant } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { IntegrationOpsService } from './ops.js';
import { IntegrationService } from './service.js';
import { JiraIntegrationAdapter } from './tracker-jira.js';
import { PlaneIntegrationAdapter } from './tracker-plane.js';
import { trackerScope } from './tracker-scope.js';
import { InlineSecrets, SecretVault } from '../secrets/index.js';
import { memoryDb } from '../../test/db.js';
import { ProviderSync } from '../git/provider-sync.js';
import { NoGitProvider } from '../git/index.js';
import { TaskService } from '../tasks/service.js';
import { FakeJira } from '../../test/fake-jira.js';

let db: MasterDatabase;
let ops: IntegrationOpsService;
let integrations: IntegrationService;
let shopRun: Grant;
let shopController: Grant;
let otherController: Grant;
let otherJira: FakeJira;
let events: EventBus;
let ids: Record<string, string>;

beforeEach(() => {
  db = memoryDb();
  // One Jira site with the project SHOP (repo shop-app of project shop) and OTH (repo other-app of project other).
  const shopJira = new FakeJira('https://example.atlassian.net', 'SHOP');
  otherJira = new FakeJira('https://example.atlassian.net', 'OTH');
  shopJira.add(1, { summary: 'Cart is empty' });
  otherJira.add(1, { summary: 'Secret plans of other' });
  events = new EventBus({ repos: db.repos, transaction: db.transaction });
  const vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 5) });
  integrations = new IntegrationService({
    repos: db.repos,
    registry: new ExtensionRegistry().register(
      'adapter',
      new JiraIntegrationAdapter({
        fetch: (url, init) => (/OTH/.test(decodeURIComponent(url)) ? otherJira : shopJira).fetch(url, init),
      }),
    ),
    vault,
    inline: new InlineSecrets(vault, events),
    events,
  });
  ops = new IntegrationOpsService({
    integrations,
    repos: db.repos,
    permissions: new PermissionService(db.repos),
    events,
  });
  ids = {};
  for (const slug of ['shop', 'other']) {
    ids[slug] = db.repos.projects.create({
      slug,
      name: slug,
      config_overrides: { integrations: { roles: { issue_sources: ['jira'] } } },
    } as never).id;
    const remote = `https://git.example.com/acme/${slug}-app.git`;
    db.repos.repos.create({ project_id: ids[slug]!, name: `${slug}-app`, role: 'code', remote, name_trusted: true });
  }
  integrations.create(
    {
      name: 'jira',
      provider: 'jira',
      url: 'https://example.atlassian.net',
      settings: { projects: { 'shop-app': 'SHOP', 'other-app': 'OTH' } },
      auth: { method: 'basic', username: 'bot@example.com', secret: { value: 'fake-jira-token-value-1' } }, // secret-scan: allow (fake)
    },
    'owner',
  );
  const run = db.repos.runs.create({
    project_id: ids.shop!,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never);
  shopRun = { kind: 'run', run: run.id, project: ids.shop! };
  shopController = { kind: 'controller', project: ids.shop! };
  otherController = { kind: 'controller', project: ids.other! };
});
afterEach(() => db.close());

const call = async (op: string, args: Record<string, string | number>, grant: Grant) => {
  try {
    const res = await ops.call('jira', op, { args }, { grant }, 'test');
    return JSON.stringify(res.result);
  } catch (err) {
    const e = err as { message: string; details?: { reason?: string } };
    return `refused: ${e.message} ${JSON.stringify(e.details ?? null)}`;
  }
};

it('control: a run lists the issues of its own project’s repo', async () => {
  expect(await call('issue.list', { repo: 'shop-app' }, shopRun)).toContain('Cart is empty');
});

it('a run does not read the issues of another project’s repo', async () => {
  expect(await call('issue.list', { repo: 'other-app' }, shopRun)).not.toContain('Secret plans');
});

it('a project controller does not comment on another project’s issue', async () => {
  await call('issue.comment', { repo: 'other-app', number: 1, body: 'by order of shop' }, shopController);
  expect(otherJira.issues.get('OTH-1')!.comments).toEqual([]);
});

// Siblings: checking that the project has a repo of that name is not enough, and a call without `repo` goes astray too.
it('a project controller does not get there with a repo of its own that it names like the other project’s', async () => {
  // What POST /projects/shop/repos leaves when a controller adds any remote (repos.edit is allowed by default).
  const remote = 'https://git.example.com/anyone/anything.git';
  const project_id = (shopController as { project: string }).project;
  db.repos.repos.create({ project_id, name: 'other-app', role: 'code', remote, provider_access: false });
  expect(await call('issue.list', { repo: 'other-app' }, shopController)).not.toContain('Secret plans');
});

it('without `repo` a project gets the issues of its own repo, not of the integration’s default project', async () => {
  // SHOP for every repo, OTH for the repo of project other: `vibem issue ls` and `vibem issue comment 1` there.
  integrations.patch('jira', { settings: { project: 'SHOP', projects: { 'other-app': 'OTH' } } }, undefined, 'owner');
  expect(await call('issue.list', {}, otherController)).not.toContain('Cart is empty');
  expect(await call('issue.list', {}, otherController)).toContain('Secret plans of other');
});

it('refuses a repo the project does not have with not_project_resource, for every issue op', async () => {
  for (const op of ['issue.list', 'issue.get', 'issue.comments']) {
    const args = { repo: 'other-app', ...(op === 'issue.list' ? {} : { number: 1 }) };
    expect(await call(op, args, shopRun)).toMatch(/other-app is not a repo of the project.*not_project_resource/);
  }
});

it('an unconfirmed name is refused with what the owner does about it, also without `repo`', async () => {
  integrations.patch('jira', { settings: { project: 'SHOP', projects: { 'other-app': 'OTH' } } }, undefined, 'owner');
  const repo = db.repos.repos.getByName(ids.other!, 'other-app')!;
  db.repos.repos.update(repo.id, { name_trusted: false });
  for (const args of [{ repo: 'other-app' }, {}] as Record<string, string>[]) {
    expect(await call('issue.list', args, otherController)).toMatch(/not set by the owner.*not_project_resource/);
  }
  // An entry that names the project too needs no confirmation.
  integrations.patch(
    'jira',
    { settings: { project: 'SHOP', projects: { 'other/other-app': 'OTH' } } },
    undefined,
    'owner',
  );
  expect(await call('issue.list', {}, otherController)).toContain('Secret plans of other');
});

it('without `repo`: the synced repo decides, a workspace repo does not lead to the default project', async () => {
  integrations.patch('jira', { settings: { project: 'SHOP', projects: { 'other-app': 'OTH' } } }, undefined, 'owner');
  const project_id = ids.other!;
  const remote = 'https://git.example.com/acme/other.git';
  const workspace = db.repos.repos.create({ project_id, name: 'workspace', role: 'workspace', remote });
  expect(await call('issue.list', {}, otherController)).toContain('Secret plans of other');
  db.repos.repos.update(workspace.id, { issue_sync: true });
  expect(await call('issue.list', {}, otherController)).toContain('Cart is empty');
  // Two synced repos with different projects: the caller has to say which.
  db.repos.repos.update(db.repos.repos.getByName(project_id, 'other-app')!.id, { issue_sync: true });
  expect(await call('issue.list', {}, otherController)).toMatch(/needs arg repo: one of workspace, other-app/);
});

it('the owner outside a project still names an entry of the map', async () => {
  const res = await ops.call(
    'jira',
    'issue.list',
    { args: { repo: 'other-app' } },
    { grant: { kind: 'owner' } },
    'owner',
  );
  expect(JSON.stringify(res.result)).toContain('Secret plans of other');
});

it('the issue sync takes no issues for an unconfirmed name and says so', async () => {
  const remote = 'https://git.example.com/anyone/anything.git';
  const repo = db.repos.repos.create({
    project_id: ids.shop!,
    name: 'other-app',
    role: 'code',
    remote,
    issue_sync: true,
  });
  const sync = new ProviderSync({
    repos: db.repos,
    gitFor: { forProject: () => new NoGitProvider() },
    trackerFor: (id) => integrations.trackerFor(id),
    tasks: new TaskService({ db, events }),
    events,
    now: () => db.clock!(),
  });
  const report = await sync.syncProject(ids.shop!);
  expect(report.errors).toEqual([expect.stringMatching(/other-app was not set by the owner.*shop\/other-app/)]);
  expect(db.repos.gitLinks.list({ repo_id: repo.id })).toEqual([]);
  db.repos.repos.update(repo.id, { name_trusted: true });
  expect((await sync.syncProject(ids.shop!)).errors).toEqual([]);
  expect(db.repos.gitLinks.list({ repo_id: repo.id })).toHaveLength(1);
});

describe('trackerScope', () => {
  const settings = { project: 'DEF', projects: { app: 'APP', 'shop/app': 'SHOP' } };
  const repo = { name: 'app', remote: '', project: 'other', name_trusted: true };
  it('project/repo before the bare name, the bare name only when the owner set it, else the default', () => {
    expect(trackerScope(settings, { ...repo, project: 'shop', name_trusted: false }).scope).toBe('SHOP');
    expect(trackerScope(settings, repo)).toEqual({ scope: 'APP', mapped: true, unconfirmed: false });
    expect(trackerScope(settings, { ...repo, name_trusted: false })).toEqual({
      scope: null,
      mapped: true,
      unconfirmed: true,
    });
    expect(trackerScope(settings, { ...repo, name: 'constructor' })).toEqual({
      scope: 'DEF',
      mapped: false,
      unconfirmed: false,
    });
    expect(trackerScope({}, repo).scope).toBeNull();
  });
  it('Plane looks its projects up the same way, and its ops never read the repo argument', async () => {
    const adapter = new PlaneIntegrationAdapter({ fetch: () => Promise.reject(new Error('no call expected')) });
    const cfg = {
      id: 'I1',
      name: 'plane',
      url: 'https://plane.example.com',
      settings: { workspace: 'acme', ...settings },
    };
    const t = adapter.facets.tracker(cfg as never);
    expect(t.scope({ ...repo, name_trusted: false }).unconfirmed).toBe(true);
    const list = adapter.ops.find((o) => o.name === 'issue.list')!;
    await expect(async () => list.run(cfg as never, { repo: 'app' }, {})).rejects.toThrow(/has no project/);
  });
});
