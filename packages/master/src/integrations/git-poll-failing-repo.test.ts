// One repo the git server answers an error for (deleted, renamed, no access, no pull request list) does not end the
// integration's poll pass (VM-2290, from the core bug hunt VM-2222; SPEC §17.44.3 "Events").
import { ExtensionRegistry } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { IntegrationPoller } from './git-poll.js';
import { IntegrationService } from './service.js';
import { Redactor } from '../redact.js';
import { InlineSecrets, SecretVault } from '../secrets/index.js';
import { memoryDb } from '../../test/db.js';

const sha = (c: string) => c.repeat(40);
let clock: number;
let mdb: MasterDatabase;
let events: EventBus;
let poller: IntegrationPoller;
let syncs: string[];
/** Repo path at the provider → branch heads. */
let heads: Record<string, Record<string, string>>;
let issues: Record<string, string>;
let pulls: Record<string, string>;
/** Repos without a pull request list (Gitea: empty repo, mirror, pull requests off). */
let noPulls: Set<string>;
let gone: Set<string>;
/** The git server is down: no answer at all. */
let down: boolean;
let calls: number;
let first: string;
let integrations: IntegrationService;

beforeEach(() => {
  clock = Date.parse('2026-11-24T12:00:00Z');
  mdb = memoryDb(clock);
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction, now: () => clock });
  const vault = new SecretVault({ repos: mdb.repos, key: Buffer.alloc(32, 7), redactor: new Redactor() });
  integrations = new IntegrationService({
    repos: mdb.repos,
    registry: new ExtensionRegistry(),
    vault,
    inline: new InlineSecrets(vault, events),
    events,
  });
  integrations.create(
    {
      name: 'git',
      provider: 'gitea',
      url: 'https://gitea.example.com',
      auth: { method: 'token', secret: { value: 'fakepolltoken0000000000000000000000000' } }, // secret-scan: allow (fake)
      settings: { owner: 'acme' },
    },
    'owner',
  );
  const project = (slug: string, repos: string[]) => {
    const id = mdb.repos.projects.create({ slug, name: slug, git_provider: 'git' }).id;
    for (const name of repos) {
      mdb.repos.repos.create({
        provider_access: true,
        project_id: id,
        name,
        role: 'code',
        remote: `https://gitea.example.com/acme/${name}.git`,
      });
    }
    return id;
  };
  first = project('first', ['a-app', 'b-new']);
  project('second', ['shop', 'z-last']);
  heads = { 'a-app': { main: sha('a') }, 'b-new': {}, shop: { main: sha('1') }, 'z-last': {} };
  down = false;
  calls = 0;
  issues = {};
  pulls = {};
  noPulls = new Set();
  gone = new Set();
  syncs = [];
  poller = new IntegrationPoller({
    repos: mdb.repos,
    integrations,
    events,
    sync: { soon: (id) => (syncs.push(id), Promise.resolve({} as never)) },
    now: () => clock,
    fetch: (url) => {
      calls++;
      if (down) return Promise.reject(new Error('connect ECONNREFUSED'));
      const m = /\/repos\/acme\/([^/]+)\/(branches|pulls|issues)$/.exec(new URL(url).pathname)!;
      const [, name, what] = m as unknown as [string, string, string];
      const json = (body: unknown, status = 200) =>
        Promise.resolve(
          new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
        );
      if (gone.has(name)) return json({ message: 'not found' }, 404);
      if (what === 'branches') {
        const list = Object.entries(heads[name]!).map(([n, s]) => ({ name: n, commit: { id: s } }));
        return json(list.length ? list : null); // as Gitea and Forgejo answer for an empty repo
      }
      if (what === 'pulls') {
        if (noPulls.has(name)) return json({ message: 'not found' }, 404);
        return json(pulls[name] ? [{ id: 1, updated_at: pulls[name] }] : []);
      }
      return json(issues[name] && url.includes('since=') ? [{ id: 1, updated_at: issues[name] }] : []);
    },
  });
});
afterEach(() => mdb.close());

const pushed = () =>
  mdb.repos.events
    .list({ type: 'repo.pushed', order: 'asc' })
    .map((e) => e.data as { repo: string; branch: string })
    .map((d) => `${d.repo}/${d.branch}`);

async function outsidePush(): Promise<void> {
  await poller.tick(); // baseline
  heads.shop = { main: sha('2') };
  for (let i = 0; i < 6; i++) {
    clock += 3600_000; // past every backoff
    await poller.tick();
  }
}

it('control: an outside push of the second project is reported', async () => {
  await outsidePush();
  expect(pushed()).toEqual(['shop/main']);
});

it('an empty new repo (no pull request list yet) does not stop the poll of another project', async () => {
  noPulls.add('b-new');
  await outsidePush();
  expect(pushed()).toEqual(['shop/main']);
});

it('a repo deleted on the git server does not stop the poll of another project', async () => {
  gone.add('b-new');
  await outsidePush();
  expect(pushed()).toEqual(['shop/main']);
});

it('an issue change of a repo is synced although a later repo of the project fails', async () => {
  await poller.tick();
  issues['a-app'] = '2026-11-24T12:30:00Z';
  gone.add('b-new');
  clock += 3600_000;
  await poller.tick();
  expect(syncs).toEqual([first]);
});

const view = () => integrations.get('git').events!;

it('the last error names the repos that failed; the interval grows only when none could be read', async () => {
  integrations.setEventsView((row) => poller.view(row));
  gone.add('b-new');
  await poller.tick();
  expect(view()).toMatchObject({
    failures: 0,
    last_error: 'first/b-new: gitea answered 404 on GET /api/v1/repos/acme/b-new/branches',
  });
  expect(Date.parse(view().next_poll_at!) - clock).toBe(300_000);
  // Only the pull request list is missing: the branches were read, so this is no failed pass either.
  gone.clear();
  for (const name of Object.keys(heads)) {
    noPulls.add(name);
    heads[name] = { main: sha('c') };
  }
  clock += 300_000;
  await poller.tick();
  expect(view().failures).toBe(0);
  expect(view().last_error).toMatch(/^4 repos failed, first first\/a-app: gitea answered 404 on GET .*\/a-app\/pulls$/);
  for (const name of Object.keys(heads)) gone.add(name);
  clock += 300_000;
  await poller.tick();
  expect(view().failures).toBe(1);
  expect(Date.parse(view().next_poll_at!) - clock).toBe(600_000);
  gone.clear();
  noPulls.clear();
  clock += 600_000;
  await poller.tick();
  expect(view()).toMatchObject({ failures: 0, last_error: null });
});

it.each(['gitea', 'forgejo'])(
  'a new empty repo on %s is no poll error, its first pull request is seen',
  async (provider) => {
    mdb.repos.integrations.update(integrations.get('git').id, { provider });
    integrations.setEventsView((row) => poller.view(row));
    noPulls.add('b-new');
    await poller.tick();
    expect(calls).toBeGreaterThan(0);
    expect(view()).toMatchObject({ failures: 0, last_error: null });
    // The first push brings the pull request list; without one it is an error again (pull requests are off).
    heads['b-new'] = { main: sha('b') };
    clock += 300_000;
    await poller.tick();
    expect(view().last_error).toMatch(/^first\/b-new: .* answered 404 on GET .*\/b-new\/pulls$/);
    noPulls.clear();
    pulls['b-new'] = '2026-11-24T12:30:00Z';
    clock += 300_000;
    await poller.tick();
    expect(view().last_error).toBeNull();
    expect(syncs).toEqual([first]);
  },
);

it('a git server that is down is not asked for every repo', async () => {
  integrations.setEventsView((row) => poller.view(row));
  down = true;
  await poller.tick();
  expect(calls).toBe(3);
  expect(view().failures).toBe(1);
  expect(view().last_error).toMatch(/^3 repos failed, first first\/a-app: gitea unreachable/);
});
