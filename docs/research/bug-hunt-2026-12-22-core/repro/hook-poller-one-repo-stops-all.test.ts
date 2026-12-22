// VM-2222: one repo the provider answers an error for (deleted or renamed on the git server, no access, on Gitea an
// empty repo or a mirror, whose pull request list is a 404) ends the integration's whole poll pass: no repo after it is
// looked at, in any project, the pass backs off up to 1 h, and an issue change seen before it in the project is lost.
// Expected (SPEC §17.44.3 "Events", VM-859): "one pass per integration over the repos of the projects whose git provider
// it is": a failing repo must not stop the others.
import { ExtensionRegistry } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { IntegrationPoller } from '../../../../packages/master/src/integrations/git-poll.js';
import { IntegrationService } from '../../../../packages/master/src/integrations/service.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { InlineSecrets, SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const sha = (c: string) => c.repeat(40);
let clock: number;
let mdb: MasterDatabase;
let events: EventBus;
let poller: IntegrationPoller;
let syncs: string[];
/** Repo path at the provider → branch heads. */
let heads: Record<string, Record<string, string>>;
let issues: Record<string, string>;
/** Repos without a pull request list (Gitea: empty repo, mirror, pull requests off). */
let noPulls: Set<string>;
let gone: Set<string>;
let first: string;
let second: string;

beforeEach(() => {
  clock = Date.parse('2026-11-24T12:00:00Z');
  mdb = memoryDb(clock);
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction, now: () => clock });
  const vault = new SecretVault({ repos: mdb.repos, key: Buffer.alloc(32, 7), redactor: new Redactor() });
  const integrations = new IntegrationService({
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
  second = project('second', ['shop']);
  heads = { 'a-app': { main: sha('a') }, 'b-new': {}, shop: { main: sha('1') } };
  issues = {};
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
      const m = /\/repos\/acme\/([^/]+)\/(branches|pulls|issues)$/.exec(new URL(url).pathname)!;
      const [, name, what] = m as unknown as [string, string, string];
      const json = (body: unknown, status = 200) =>
        Promise.resolve(
          new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
        );
      if (gone.has(name)) return json({ message: 'not found' }, 404);
      if (what === 'branches') return json(Object.entries(heads[name]!).map(([n, s]) => ({ name: n, commit: { id: s } })));
      if (what === 'pulls') return noPulls.has(name) ? json({ message: 'not found' }, 404) : json([]);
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
  expect(syncs).toContain(first);
  expect(second).toBeTruthy();
});
