// VM-2222: the poller reads at most 10 pages of branches and takes what it read for all of them. In a repo with more
// branches one new branch pushes another off the last page: that one is reported as deleted, and as created again when it
// slides back. If it is the merge branch, the second event starts the pipelines with a `merge` trigger for a push that
// never happened.
// Expected: SPEC §17.44.3 "Events": "the branch list (paged, at most 10 pages)" and "Moved, new or deleted branches
// become repo.pushed": a branch the list no longer reaches is neither.
import { ExtensionRegistry } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { IntegrationPoller } from '../../../../packages/master/src/integrations/git-poll.js';
import { IntegrationService } from '../../../../packages/master/src/integrations/service.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { InlineSecrets, SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const BASE = 'https://api.github.com/repos/acme/app';
const sha = 'a'.repeat(40);
let clock: number;
let mdb: MasterDatabase;
let branches: string[];
let poller: IntegrationPoller;

beforeEach(() => {
  clock = Date.parse('2026-11-24T12:00:00Z');
  mdb = memoryDb(clock);
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction, now: () => clock });
  const vault = new SecretVault({ repos: mdb.repos, key: Buffer.alloc(32, 7), redactor: new Redactor() });
  const inline = new InlineSecrets(vault, events);
  const integrations = new IntegrationService({ repos: mdb.repos, registry: new ExtensionRegistry(), vault, inline, events });
  const secret = { value: 'ghp_fakepolltoken000000000000000000000' }; // secret-scan: allow (fake)
  integrations.create(
    { name: 'gh', provider: 'github', url: 'https://github.com', auth: { method: 'token', secret }, settings: { owner: 'acme' } },
    'owner',
  );
  const project_id = mdb.repos.projects.create({ slug: 'p', name: 'P', git_provider: 'gh' }).id;
  const remote = 'https://github.com/acme/app.git';
  mdb.repos.repos.create({ provider_access: true, project_id, name: 'app', role: 'code', remote });
  poller = new IntegrationPoller({
    repos: mdb.repos,
    integrations,
    events,
    now: () => clock,
    fetch: async (url) => {
      const u = new URL(url);
      if (!u.pathname.endsWith('/branches')) return new Response('[]');
      const page = Number(u.searchParams.get('page') ?? 1);
      const rest = branches.length > page * 100;
      return new Response(
        JSON.stringify(branches.slice((page - 1) * 100, page * 100).map((name) => ({ name, commit: { sha } }))),
        { headers: rest ? { link: `<${BASE}/branches?per_page=100&page=${page + 1}>; rel="next"` } : {} },
      );
    },
  });
});
afterEach(() => mdb.close());

/** `feature/…` branches before `main`, in the order of the list. */
const list = (features: number) => [...Array.from({ length: features }, (_, i) => `feature/${1000 + i}`), 'main'];

/** One feature branch comes and goes again; what is reported about `main`, which nobody touched. */
async function oneMoreAndBack(features: number) {
  for (const n of [features, features + 1, features]) {
    branches = list(n);
    await poller.tick();
    clock += 3600_000;
  }
  return mdb.repos.events
    .list({ type: 'repo.pushed', order: 'asc' })
    .map((e) => e.data as { branch: string; before: string | null; after: string | null })
    .filter((d) => d.branch === 'main')
    .map((d) => (d.after === null ? 'deleted' : d.before === null ? 'created' : 'moved'));
}

it('control: 900 branches', async () => {
  expect(await oneMoreAndBack(899)).toEqual([]);
});

it('1000 branches and one more: main is not reported as deleted and created again', async () => {
  expect(await oneMoreAndBack(999)).toEqual([]);
});
