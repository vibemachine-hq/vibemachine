// Registry cleanup and usage (task VM-317) against a fake registry: the policy keeps current + previous per image,
// platform images and other namespaces are never touched, keeping fewer asks for confirmation first.
import type { Job, Project } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { JobContext, JobService } from '../jobs/index.js';
import { Redactor } from '../redact.js';
import { SecretVault } from '../secrets/index.js';
import { memoryDb } from '../../test/db.js';
import { CatalogError, type CatalogTarget, type ManifestInfo, type RegistryCatalog } from './catalog.js';
import { cleanupDue, nodeImagePlan, RegistryCleanup, REGISTRY_CLEANUP_JOB, sortVersions } from './cleanup.js';
import { RegistryService } from './service.js';
import { setRegistry, type RegistryInput } from '../../test/registry-setting.js';

/** repository → tag → manifest; deletes remove every tag of a digest. */
class FakeRegistry implements RegistryCatalog {
  repos = new Map<string, Map<string, ManifestInfo>>();
  removed: string[] = [];
  seen: CatalogTarget[] = [];
  canDelete = true;
  add(repo: string, tag: string, digest: string, created: string | null, size = 100, manifests?: string[]) {
    const r = this.repos.get(repo) ?? new Map<string, ManifestInfo>();
    r.set(tag, { digest, created, size_bytes: size, ...(manifests ? { manifests } : {}) });
    this.repos.set(repo, r);
  }
  repositories(t: CatalogTarget, prefix: string) {
    this.seen.push(t);
    return Promise.resolve([...this.repos.keys()].filter((r) => r.startsWith(prefix)).sort());
  }
  tags(_t: CatalogTarget, name: string) {
    return Promise.resolve([...(this.repos.get(name)?.keys() ?? [])]);
  }
  manifest(_t: CatalogTarget, name: string, tag: string) {
    return Promise.resolve(this.repos.get(name)?.get(tag) ?? null);
  }
  remove(_t: CatalogTarget, name: string, digest: string) {
    if (!this.canDelete)
      return Promise.reject(new CatalogError('unsupported', 'the registry does not allow deleting images (405)'));
    const r = this.repos.get(name);
    for (const [tag, m] of r ?? []) if (m.digest === digest) r!.delete(tag);
    this.removed.push(`${name}@${digest}`);
    return Promise.resolve();
  }
}

let db: MasterDatabase;
let vault: SecretVault;
let fake: FakeRegistry;
let shop: Project;
let shopApi: Project;
const day = (d: number) => `2026-11-${String(d).padStart(2, '0')}T10:00:00Z`;

beforeEach(() => {
  db = memoryDb();
  vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 5), redactor: new Redactor() });
  vault.put({ name: 'REG', value: 'reg-pass' });
  setRegistry(db, {
    kind: 'external',
    url: 'https://registry.example.com',
    namespace: 'team',
    username: 'ci',
    secret: 'REG',
  } as RegistryInput);
  shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  shopApi = db.repos.projects.create({ slug: 'shop-api', name: 'Магазин API' });
  fake = new FakeRegistry();
  // shop's run image: 4 versions (one with two tags), its deploy image: 1.
  fake.add('team/shop-run', 'k1', 'sha256:a1', day(1));
  fake.add('team/shop-run', 'k2', 'sha256:a2', day(2));
  fake.add('team/shop-run', 'k3', 'sha256:a3', day(3));
  fake.add('team/shop-run', 'k4', 'sha256:a4', day(4), 300);
  fake.add('team/shop-run', 'latest', 'sha256:a4', day(4), 300);
  fake.add('team/shop-web', 'v1', 'sha256:w1', day(1));
  // shop-api (a longer slug sharing the prefix): 3 versions.
  fake.add('team/shop-api-run', 'k1', 'sha256:b1', day(5));
  fake.add('team/shop-api-run', 'k2', 'sha256:b2', day(6));
  fake.add('team/shop-api-run', 'k3', 'sha256:b3', null);
  // Platform images and another namespace: never a project's.
  fake.add('team/vibemachine-run', 'prod-1', 'sha256:p1', day(1));
  fake.add('team/vibemachine-run', 'prod-2', 'sha256:p2', day(2));
  fake.add('team/vibemachine-run', 'prod-3', 'sha256:p3', day(3));
  fake.add('other/shop-run', 'x', 'sha256:o1', day(1));
});
afterEach(() => db.close());

const service = () =>
  new RegistryCleanup({
    repos: db.repos,
    registry: new RegistryService({ repos: db.repos, gitProviders: { list: () => [] }, vault, catalog: fake }),
    vault,
    now: () => Date.parse('2026-12-01T12:00:00Z'),
  });

function ctxFor(params: Record<string, unknown>) {
  const logs: string[] = [];
  const ctx = {
    job: { id: '01JJOB0000000000000000000C' } as Job,
    params,
    attempt: 1,
    signal: new AbortController().signal,
    progress: () => undefined,
    log: (l: string) => logs.push(l),
  } as unknown as JobContext;
  return { ctx, logs };
}

describe('registry cleanup (task VM-317)', () => {
  it('keeps current + previous per image; platform images, other namespaces and longer slugs stay', async () => {
    const { ctx, logs } = ctxFor({ keep: 2, dry_run: false, project_id: null });
    const result = (await service().runner()(ctx)) as unknown as { deleted: { digest: string }[]; freed_bytes: number };
    expect(fake.removed.sort()).toEqual(['team/shop-run@sha256:a1', 'team/shop-run@sha256:a2']);
    expect(result.deleted.map((d) => d.digest).sort()).toEqual(['sha256:a1', 'sha256:a2']);
    expect(result.freed_bytes).toBe(200);
    // Current (two tags on one digest) and previous stay.
    expect([...fake.repos.get('team/shop-run')!.keys()].sort()).toEqual(['k3', 'k4', 'latest']);
    expect([...fake.repos.get('team/shop-api-run')!.keys()].sort()).toEqual(['k1', 'k2', 'k3']);
    expect(fake.repos.get('team/vibemachine-run')!.size).toBe(3);
    expect(fake.repos.get('other/shop-run')!.size).toBe(1);
    expect(fake.repos.get('team/shop-web')!.size).toBe(1);
    expect(logs[0]).toBe('2 version(s) beyond 2 per image; 6 kept');
    // Nothing says that k3 is old: it is named, never deleted (VM-2262).
    expect(logs[1]).toBe('team/shop-api-run: 1 version(s) without a creation date are never deleted (k3)');
    // The credential reaches the registry client only.
    expect(fake.seen[0]).toEqual({ origin: 'https://registry.example.com', username: 'ci', password: 'reg-pass' });
    expect(logs.join('\n')).not.toContain('reg-pass');
    // A second run finds nothing more.
    const again = ctxFor({ keep: 2, dry_run: false, project_id: null });
    await service().runner()(again.ctx);
    expect(fake.removed).toHaveLength(2);
  });

  it('what a kept index points to stays and takes no place of its own; it goes with its last index (VM-2262)', async () => {
    const release = (v: number) => {
      const parts = [`sha256:${v}-amd`, `sha256:${v}-arm`];
      fake.add('team/shop-multi', `1.${v}`, `sha256:${v}-index`, day(v), 100, parts);
      fake.add('team/shop-multi', `1.${v}-amd64`, parts[0]!, day(v));
      fake.add('team/shop-multi', `1.${v}-arm64`, parts[1]!, day(v));
    };
    for (const v of [1, 2, 3]) release(v);
    // Pushed again for one platform since: newer than what is kept, so its old index does not take it along.
    fake.add('team/shop-multi', 'edge', 'sha256:edge', day(9));
    fake.add('team/shop-multi', '1.0', 'sha256:0-index', day(1), 100, ['sha256:edge']);
    const { ctx } = ctxFor({ keep: 2, dry_run: false, project_id: shop.id });
    const result = (await service().runner()(ctx)) as unknown as { deleted: object[] };
    expect([...fake.repos.get('team/shop-multi')!.keys()].sort()).toEqual([
      '1.2',
      '1.2-amd64',
      '1.2-arm64',
      '1.3',
      '1.3-amd64',
      '1.3-arm64',
      'edge',
    ]);
    // An index goes before the images it points to; the result shows versions as the API does.
    const removed = fake.removed.filter((r) => r.startsWith('team/shop-multi@'));
    expect(removed.indexOf('team/shop-multi@sha256:1-index')).toBeLessThan(
      removed.indexOf('team/shop-multi@sha256:1-amd'),
    );
    expect(result.deleted.some((d) => 'manifests' in d)).toBe(false);
  });

  describe('one project named, another one with a longer slug (VM-2403)', () => {
    const left = (repo: string) => [...fake.repos.get(repo)!.keys()].sort();
    const cleanShop = () => service().runner()(ctxFor({ keep: 0, dry_run: false, project_id: shop.id }).ctx);
    beforeEach(() => fake.add('team/shop-api-run', 'k3', 'sha256:b3', day(7)));

    it('deletes only the images of the named one', async () => {
      await cleanShop();
      expect(left('team/shop-run')).toEqual([]);
      expect(left('team/shop-web')).toEqual([]);
      expect(left('team/shop-api-run')).toEqual(['k1', 'k2', 'k3']);
    });

    it('the preview to confirm names only its images', async () => {
      const err = (await service()
        .request({} as JobService, { project: 'shop', keep: 1 }, 'owner')
        .catch((e: unknown) => e)) as HttpError;
      const { preview } = err.details as { preview: { repository: string }[] };
      expect([...new Set(preview.map((v) => v.repository))]).toEqual(['team/shop-run']);
    });

    it('the other one in the trash keeps its images, in a cleanup of all projects too', async () => {
      db.repos.projects.update(shopApi.id, { deleted_at: day(8) });
      await cleanShop();
      await service().runner()(ctxFor({ keep: 0, dry_run: false, project_id: null }).ctx);
      expect(left('team/shop-api-run')).toEqual(['k1', 'k2', 'k3']);
    });

    it('the other one with credentials of its own for the same namespace keeps its images', async () => {
      const real = new RegistryService({ repos: db.repos, gitProviders: { list: () => [] }, vault, catalog: fake });
      const registry = {
        locate: (p?: Project) => ({
          ...real.locate(p),
          ...(p?.id === shopApi.id ? { username: 'api', namespace: 'Team' } : {}),
        }),
        facet: (p?: Project) => real.facet(p),
      };
      const svc = new RegistryCleanup({ repos: db.repos, registry, vault });
      expect((await svc.usage()).projects.map((p) => [p.slug, p.images])).toEqual([
        ['shop', 2],
        ['shop-api', 1],
      ]);
      await svc.runner()(ctxFor({ keep: 0, dry_run: false, project_id: shop.id }).ctx);
      expect(left('team/shop-api-run')).toEqual(['k1', 'k2', 'k3']);
    });
  });

  it('a dry run deletes nothing; one project only; an unsupported registry deletes nothing and says so', async () => {
    const dry = ctxFor({ keep: 1, dry_run: true, project_id: shopApi.id });
    const r = (await service().runner()(dry.ctx)) as unknown as { deleted: { repository: string }[] };
    expect(r.deleted.map((d) => d.repository)).toEqual(['team/shop-api-run']);
    expect(fake.removed).toEqual([]);
    fake.canDelete = false;
    const real = ctxFor({ keep: 2, dry_run: false, project_id: null });
    const res = (await service().runner()(real.ctx)) as unknown as { unsupported: boolean; deleted: unknown[] };
    expect(res).toMatchObject({ unsupported: true, deleted: [] });
    expect(real.logs.at(-1)).toBe(
      'the registry does not allow deleting images (405): nothing deleted (the registry keeps every version)',
    );
  });

  it('keeping fewer than the policy answers 409 with the preview unless confirmed; the policy itself just queues', async () => {
    const queued: unknown[] = [];
    const jobs = {
      enqueue: (input: { params: unknown }) => {
        queued.push(input.params);
        return { job: { id: 'J1', kind: REGISTRY_CLEANUP_JOB } as Job, created: true };
      },
    } as unknown as JobService;
    const err = await service()
      .request(jobs, { keep: 1 }, 'owner')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).details).toMatchObject({
      reason: 'confirmation_required',
      keep: 1,
      versions: 4,
      bytes: 400,
    });
    expect(((err as HttpError).details as { preview: unknown[] }).preview).toHaveLength(4);
    expect(queued).toEqual([]);
    await service().request(jobs, { keep: 1, confirm_prune: true }, 'owner');
    await service().request(jobs, { keep: 0, dry_run: true }, 'owner');
    await service().request(jobs, {}, 'owner');
    expect(queued).toEqual([
      { keep: 1, dry_run: false, project_id: null },
      { keep: 0, dry_run: true, project_id: null },
      { keep: 2, dry_run: false, project_id: null },
    ]);
  });

  it('usage per project: images, versions, bytes, beyond the policy; kind none says not configured', async () => {
    const u = await service().usage();
    expect(u).toMatchObject({ configured: true, reason: null, keep: 2, error: null, last_cleanup: null });
    expect(u.projects).toEqual([
      {
        project_id: shop.id,
        slug: 'shop',
        name: 'Shop',
        registry: 'registry.example.com',
        images: 2,
        versions: 5,
        size_bytes: 700,
        beyond_policy: 2,
        beyond_policy_bytes: 200,
      },
      expect.objectContaining({ slug: 'shop-api', name: 'Магазин API', images: 1, versions: 3, beyond_policy: 0 }),
    ]);
    expect(u.total_bytes).toBe(1000);
    setRegistry(db, { kind: 'none' } as RegistryInput);
    const none = await service().usage(true);
    expect(none).toMatchObject({ configured: false, reason: 'not_configured', projects: [], total_bytes: 0 });
  });

  it('the usage cache holds for one setting: another registry measures again (VM-292)', async () => {
    const svc = service();
    expect((await svc.usage()).configured).toBe(true);
    setRegistry(db, { kind: 'none' } as RegistryInput);
    expect(await svc.usage()).toMatchObject({ configured: false, reason: 'not_configured' });
  });

  it('a slow measurement of the previous registry that ends after the switch never answers for the new one (VM-335)', async () => {
    // The e2e flake: a page load under an unreachable registry (VM-291's 10.0.1.5) measured for up to 15 s and cached
    // its "configured" result after the next test had switched to kind none, which then got no "No usable registry".
    const svc = service();
    let release!: () => void;
    const slow = fake.repositories.bind(fake);
    fake.repositories = (t, prefix) => new Promise((r) => (release = () => r(slow(t, prefix))));
    const old = svc.usage();
    await Promise.resolve();
    setRegistry(db, { kind: 'none' } as RegistryInput);
    expect(await svc.usage()).toMatchObject({ configured: false, reason: 'not_configured' });
    release();
    expect((await old).configured).toBe(true);
    // The late result is cached for its own setting only.
    expect(await svc.usage()).toMatchObject({ configured: false, reason: 'not_configured' });
  });

  it('a cleanup on the built-in registry ends with a garbage collection of its store (VM-292)', async () => {
    let collected = 0;
    const svc = new RegistryCleanup({
      repos: db.repos,
      registry: new RegistryService({ repos: db.repos, gitProviders: { list: () => [] }, vault, catalog: fake }),
      vault,
      now: () => Date.parse('2026-12-01T12:00:00Z'),
      builtinStore: {
        usage: () => Promise.resolve({ bytes: 4096, blobs: 3 }),
        collect: () => {
          collected++;
          return Promise.resolve({ blobs: 2, bytes: 1234 });
        },
      },
    });
    // The platform registry here is external: the store's leftover data is named as not in use (VM-388).
    expect((await svc.usage()).builtin).toEqual({ bytes: 4096, blobs: 3, in_use: false });
    const { ctx, logs } = ctxFor({ keep: 2, dry_run: false });
    const result = (await svc.runner()(ctx)) as { gc_bytes?: number };
    expect(collected).toBe(1);
    expect(result.gc_bytes).toBe(1234);
    expect(logs.join('\n')).toContain('2 unreferenced blob(s) removed');
    const dry = ctxFor({ keep: 2, dry_run: true });
    await svc.runner()(dry.ctx);
    expect(collected).toBe(1);
  });

  it('the built-in store in the usage only for the built-in registry, or when it still holds data (VM-388)', async () => {
    const real = new RegistryService({ repos: db.repos, gitProviders: { list: () => [] }, vault, catalog: fake });
    const make = (kind: string, bytes: number) =>
      new RegistryCleanup({
        repos: db.repos,
        registry: {
          locate: (p?: Parameters<RegistryService['locate']>[0]) => ({ ...real.locate(p), kind }) as never,
          facet: (p?: Parameters<RegistryService['facet']>[0]) => real.facet(p),
        },
        vault,
        now: () => Date.parse('2026-12-01T12:00:00Z'),
        builtinStore: {
          usage: () => Promise.resolve({ bytes, blobs: 0 }),
          collect: () => Promise.resolve({ blobs: 0, bytes: 0 }),
        },
      });
    // External with an empty store: not mentioned (the card showed 'built-in registry on disk: 0 MB').
    expect((await make('external', 0).usage()).builtin).toBeNull();
    expect((await make('builtin', 0).usage()).builtin).toEqual({ bytes: 0, blobs: 0, in_use: true });
  });

  it('an unreachable registry is an error in the usage, not a crash', async () => {
    fake.repositories = () => Promise.reject(new CatalogError('unreachable', 'registry.example.com is not reachable'));
    const u = await service().usage(true);
    expect(u.error).toBe('registry.example.com: registry.example.com is not reachable');
    expect(u.projects).toEqual([]);
  });

  it('node images (VM-533): per arch the master commit and the previous build stay, plus what an alias names', async () => {
    const add = (tag: string, digest: string, d: number) =>
      fake.add('team/vibemachine', tag, `sha256:${digest}`, day(d));
    // amd64: four builds; the master runs cccccccc (not the newest pushed: dddddddd came from another master).
    add('0.4.0-aaaaaaaa-amd64', 'a-amd', 1);
    add('0.4.0-bbbbbbbb-amd64', 'b-amd', 2);
    add('0.4.0-cccccccc-amd64', 'c-amd', 3);
    add('0.4.0-dddddddd-amd64', 'd-amd', 4);
    add('0.4.0-amd64', 'd-amd', 4);
    add('latest-amd64', 'd-amd', 4);
    // arm64: two old builds and the master's.
    add('0.4.0-aaaaaaaa-arm64', 'a-arm', 1);
    add('0.4.0-bbbbbbbb-arm64', 'b-arm', 2);
    add('0.4.0-cccccccc-arm64', 'c-arm', 5);
    // Multi-arch manifests of a and c; a legacy version alias pushed by hand.
    fake.add('team/vibemachine', '0.4.0-aaaaaaaa', 'sha256:a-list', null);
    fake.add('team/vibemachine', '0.4.0-cccccccc', 'sha256:c-list', null);
    add('0.3.9-amd64', 'legacy', 1);
    const svc = new RegistryCleanup({
      repos: db.repos,
      registry: new RegistryService({ repos: db.repos, gitProviders: { list: () => [] }, vault, catalog: fake }),
      vault,
      now: () => Date.parse('2026-12-01T12:00:00Z'),
      build: () => ({ version: '0.4.0', commit: 'cccccccc'.padEnd(40, '1') }),
    });
    const { ctx, logs } = ctxFor({ keep: 2, dry_run: false, project_id: null });
    await svc.runner()(ctx);
    const removed = fake.removed.filter((r) => r.startsWith('team/vibemachine@'));
    // The list of a goes before its images; amd64 keeps c (master) + d (newest other, also the aliases' target).
    expect(removed[0]).toBe('team/vibemachine@sha256:a-list');
    expect(removed.slice(1).sort()).toEqual([
      'team/vibemachine@sha256:a-amd',
      'team/vibemachine@sha256:a-arm',
      'team/vibemachine@sha256:b-amd',
    ]);
    expect([...fake.repos.get('team/vibemachine')!.keys()].sort()).toEqual([
      '0.3.9-amd64',
      '0.4.0-amd64',
      '0.4.0-bbbbbbbb-arm64',
      '0.4.0-cccccccc',
      '0.4.0-cccccccc-amd64',
      '0.4.0-cccccccc-arm64',
      '0.4.0-dddddddd-amd64',
      'latest-amd64',
    ]);
    expect(logs.some((l) => l.startsWith('node image: 4 older build(s) to delete'))).toBe(true);
    // Project cleanups and masters without a commit never touch the node image.
    expect(
      nodeImagePlan(
        [{ repository: 'r', digest: 'x', tags: ['0.4.0-aaaaaaaa-amd64'], size_bytes: 1, created: null }],
        null,
      ).remove,
    ).toEqual([]);
  });

  it('sortVersions: newest created first, unknown last; cleanupDue once a day after 03:30 owner time', () => {
    const v = (digest: string, created: string | null, tags = ['t']) => ({
      repository: 'r',
      digest,
      tags,
      size_bytes: 1,
      created,
    });
    expect(sortVersions([v('a', day(1)), v('b', null), v('c', day(3))]).map((x) => x.digest)).toEqual(['c', 'a', 'b']);
    const at = (iso: string) => Date.parse(iso);
    expect(cleanupDue(at('2026-12-01T03:00:00Z'), 'UTC', null)).toBe(false);
    expect(cleanupDue(at('2026-12-01T03:31:00Z'), 'UTC', null)).toBe(true);
    expect(cleanupDue(at('2026-12-01T09:00:00Z'), 'UTC', '2026-12-01T03:35:00Z')).toBe(false);
    expect(cleanupDue(at('2026-12-02T03:40:00Z'), 'UTC', '2026-12-01T03:35:00Z')).toBe(true);
    // 03:30 in Berlin is 02:30 UTC in winter.
    expect(cleanupDue(at('2026-12-01T02:45:00Z'), 'Europe/Berlin', null)).toBe(true);
  });
});
