import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { FakeGitProvider, GitProviderError } from '../git/index.js';
import { providerAccessNoticeKey, repairProviderAccess } from './provider-access.js';

let mdb: MasterDatabase;
let bus: EventBus;
let git: FakeGitProvider;
let down: FakeGitProvider;

beforeEach(async () => {
  mdb = memoryDb();
  bus = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  git = new FakeGitProvider();
  down = new FakeGitProvider();
  await git.createRepo({ name: 'shop-code' });
  await git.createRepo({ name: 'shop-docs' });
});
afterEach(() => mdb.close());

describe('provider access repair (VM-1369)', () => {
  it('clears it where the provider does not host the remote, keeps hosted rows and those it cannot ask', async () => {
    const shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const other = mdb.repos.projects.create({ slug: 'other', name: 'Other' });
    const add = (project: string, name: string, remote: string, provider_access = true) =>
      mdb.repos.repos.create({ project_id: project, name, remote, provider_access });
    add(shop.id, 'code', 'http://git.fake/vibem/shop-code.git');
    add(shop.id, 'docs', 'ssh://git@git.fake:2222/vibem/shop-docs.git');
    add(shop.id, 'moved', 'https://github.com/vibem/shop-code.git');
    add(shop.id, 'gone', 'http://git.fake/vibem/shop-old.git');
    add(shop.id, 'plain', 'https://example.org/up.git', false);
    add(other.id, 'ext', 'https://github.com/x/y.git');
    down.failWith = new GitProviderError('unavailable', 'down');

    const r = await repairProviderAccess({
      db: mdb,
      gitFor: ({ project_id: id }) => (id === other.id ? down : git),
      events: bus,
      now: () => Date.parse('2026-12-09T00:00:00Z'),
    });
    expect({ ...r, cleared: [...r.cleared].sort() }).toEqual({
      cleared: ['shop/gone', 'shop/moved'],
      unknown: ['other/ext'],
    });
    const access = (project: string) =>
      Object.fromEntries(mdb.repos.repos.list(project).map((x) => [x.name, x.provider_access]));
    expect(access(shop.id)).toEqual({ code: true, docs: true, moved: false, gone: false, plain: false });
    // A provider that cannot answer keeps the flag.
    expect(access(other.id)).toEqual({ ext: true });

    const events = mdb.repos.events.list({ types: ['repo.updated'] });
    expect(events.map((e) => e.summary).sort()).toEqual([
      'repo gone of Shop: provider access removed (the git provider does not host http://git.fake/vibem/shop-old.git)',
      'repo moved of Shop: provider access removed (the git provider does not host https://github.com/vibem/shop-code.git)',
    ]);
    const notices = mdb.repos.inbox.list({ type: 'notice' });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      project_id: shop.id,
      title: 'Shop: provider access removed from 2 repos',
      dedup_key: providerAccessNoticeKey(shop.id),
      urgency: 'low',
      blocking: false,
      auto_resolve_at: '2026-12-16T00:00:00.000Z',
    });
    expect(notices[0]!.context).toContain('- moved: https://github.com/vibem/shop-code.git');
    expect(notices[0]!.context).toContain("set it to the provider's clone URL");
    expect(notices[0]!.context).toContain('vibem repo set <repo> --project shop --remote <url>');

    // A second start finds nothing more and raises nothing.
    expect(
      await repairProviderAccess({
        db: mdb,
        gitFor: ({ project_id: id }) => (id === other.id ? down : git),
        events: bus,
      }),
    ).toEqual({
      cleared: [],
      unknown: ['other/ext'],
    });
    expect(mdb.repos.inbox.list({ type: 'notice' })).toHaveLength(1);
  });

  it('skips archived projects and providers without repos', async () => {
    const archived = mdb.repos.projects.create({ slug: 'old', name: 'Old' });
    mdb.repos.projects.update(archived.id, { status: 'archived' });
    const none = mdb.repos.projects.create({ slug: 'none', name: 'None' });
    for (const p of [archived, none]) {
      mdb.repos.repos.create({
        project_id: p.id,
        name: 'x',
        remote: 'https://github.com/x/y.git',
        provider_access: true,
      });
    }
    const noRepos = { capabilities: { repos: false, scopedTokens: false, pullRequests: false }, getRepo: git.getRepo };
    const r = await repairProviderAccess({ db: mdb, gitFor: ({ project_id: id }) => (id === none.id ? noRepos : git) });
    expect(r).toEqual({ cleared: [], unknown: [] });
    expect(mdb.repos.repos.list(archived.id)[0]!.provider_access).toBe(true);
    expect(mdb.repos.repos.list(none.id)[0]!.provider_access).toBe(true);
  });
});
