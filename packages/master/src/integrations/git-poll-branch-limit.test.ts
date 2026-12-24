// VM-2461 (found by VM-2222): the poller reads at most 10 pages of branches and takes what it read for all of them. In a repo with more
// branches one new branch pushes another off the last page: that one is reported as deleted, and as created again when it
// slides back. If it is the merge branch, the second event starts the pipelines with a `merge` trigger for a push that
// never happened.
// Expected: SPEC §17.44.3 "Events": "the branch list (paged, at most 10 pages)" and "Moved, new or deleted branches
// become repo.pushed": a branch the list no longer reaches is neither.
import { ExtensionRegistry } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { IntegrationPoller } from './git-poll.js';
import { IntegrationService } from './service.js';
import { Redactor } from '../redact.js';
import { InlineSecrets, SecretVault } from '../secrets/index.js';
import { memoryDb } from '../../test/db.js';

const BASE = 'https://api.github.com/repos/acme/app';
const sha = 'a'.repeat(40);
let clock: number;
let mdb: MasterDatabase;
let branches: string[];
/** Heads other than `sha`. */
let heads: Record<string, string>;
/** Branches asked for by name. */
let asked: string[];
/** A branch the list misses: another one was deleted between the reads of two pages. */
let hidden: string | null;
/** Reads by name fail. */
let failing: boolean;
let poller: IntegrationPoller;

beforeEach(() => {
  clock = Date.parse('2026-11-24T12:00:00Z');
  mdb = memoryDb(clock);
  heads = {};
  asked = [];
  hidden = null;
  failing = false;
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction, now: () => clock });
  const vault = new SecretVault({ repos: mdb.repos, key: Buffer.alloc(32, 7), redactor: new Redactor() });
  const inline = new InlineSecrets(vault, events);
  const integrations = new IntegrationService({
    repos: mdb.repos,
    registry: new ExtensionRegistry(),
    vault,
    inline,
    events,
  });
  const secret = { value: 'ghp_fakepolltoken000000000000000000000' }; // secret-scan: allow (fake)
  integrations.create(
    {
      name: 'gh',
      provider: 'github',
      url: 'https://github.com',
      auth: { method: 'token', secret },
      settings: { owner: 'acme' },
    },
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
      const name = /\/branches\/(.+)$/.exec(u.pathname)?.[1];
      if (name) {
        asked.push(name);
        if (failing) return new Response('{}', { status: 500 });
        return branches.includes(name)
          ? new Response(JSON.stringify({ name, commit: { sha: heads[name] ?? sha } }))
          : new Response('{}', { status: 404 });
      }
      if (!u.pathname.endsWith('/branches')) return new Response('[]');
      const page = Number(u.searchParams.get('page') ?? 1);
      const rest = branches.length > page * 100;
      return new Response(
        JSON.stringify(
          branches
            .slice((page - 1) * 100, page * 100)
            .filter((n) => n !== hidden)
            .map((n) => ({ name: n, commit: { sha: heads[n] ?? sha } })),
        ),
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

async function pass(next: string[]): Promise<void> {
  branches = next;
  await poller.tick();
  clock += 3600_000;
}
const pushed = () =>
  mdb.repos.events
    .list({ type: 'repo.pushed', order: 'asc' })
    .map((e) => e.data as { branch: string; before: string | null; after: string | null })
    .map((d) => `${d.branch} ${d.before?.[0] ?? '-'}→${d.after?.[0] ?? '-'}`);
const cut = () => poller.view(mdb.repos.integrations.byName('gh')!)!.branch_lists_cut;

it('past the limit: a push to the merge branch and its deletion are seen, other branches coming and going are not', async () => {
  await pass(list(1001));
  expect(cut()).toEqual(['p/app']);
  heads.main = 'b'.repeat(40);
  await pass(['a-first', ...list(1001)]);
  expect(pushed()).toEqual(['main a→b']);
  await pass(list(1001).slice(0, -1));
  expect(pushed()).toEqual(['main a→b', 'main b→-']);
  await pass(list(1001)); // back: it was known to be gone, so this is a push
  expect(pushed()).toEqual(['main a→b', 'main b→-', 'main -→b']);
  expect(new Set(asked)).toEqual(new Set(['main']));
});

it('back under the limit: nothing shows up as new, what is really gone is deleted', async () => {
  await pass(list(1000));
  await pass([...list(1000).slice(1, 900), 'main']);
  expect(cut()).toEqual([]);
  expect(pushed().slice(0, 2)).toEqual(['feature/1000 a→-', 'feature/1900 a→-']);
  expect(pushed().every((p) => p.endsWith('→-'))).toBe(true);
  await pass([...list(1000).slice(1, 900), 'new', 'main']);
  expect(pushed().at(-1)).toBe('new -→a');
});

it('a branch missed between two pages is asked for by name, not reported as deleted', async () => {
  await pass(list(150));
  hidden = 'feature/1120';
  await pass(list(150));
  expect(asked).toEqual(['feature/1120']);
  hidden = 'main';
  failing = true; // no answer about it either: the old head stays
  await pass(list(150));
  hidden = null;
  failing = false;
  await pass(list(150));
  expect(pushed()).toEqual([]);
  await pass(list(149));
  expect(pushed()).toEqual(['feature/1149 a→-']);
});
