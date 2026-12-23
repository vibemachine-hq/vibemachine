// VM-2222: `registry cleanup --project shop` also deletes the images of project `shop-api`: with one project asked for,
// the inventory knows only that project's slug, so nobody claims `shop-api-*` before `shop-*` does. Expected: SPEC
// §17.40 "A project owns the repositories `<ns>/<slug>-*` (the longest matching slug wins …)".
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Job, Project } from '../../../../packages/shared/src/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import type { HttpError } from '../../../../packages/master/src/errors.js';
import type { JobContext, JobService } from '../../../../packages/master/src/jobs/index.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import type { ManifestInfo, RegistryCatalog } from '../../../../packages/master/src/registry/catalog.js';
import { RegistryCleanup } from '../../../../packages/master/src/registry/cleanup.js';
import { RegistryService } from '../../../../packages/master/src/registry/service.js';
import { SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { setRegistry } from '../../../../packages/master/test/registry-setting.js';

let db: MasterDatabase;
let shop: Project;
let cleanup: RegistryCleanup;
const images = new Map<string, Map<string, ManifestInfo>>();
const catalog: RegistryCatalog = {
  repositories: (_t, prefix) => Promise.resolve([...images.keys()].filter((r) => r.startsWith(prefix)).sort()),
  tags: (_t, name) => Promise.resolve([...(images.get(name)?.keys() ?? [])]),
  manifest: (_t, name, tag) => Promise.resolve(images.get(name)?.get(tag) ?? null),
  remove(_t, name, digest) {
    for (const [tag, m] of images.get(name) ?? []) if (m.digest === digest) images.get(name)!.delete(tag);
    return Promise.resolve();
  },
};
const left = (repo: string) => [...(images.get(repo)?.keys() ?? [])];

beforeEach(() => {
  db = memoryDb();
  const vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 5), redactor: new Redactor() });
  vault.put({ name: 'REG', value: 'fake-pass-not-real' }); // secret-scan: allow (fake)
  setRegistry(db, {
    kind: 'external',
    url: 'https://registry.example.com',
    namespace: 'team',
    username: 'ci',
    secret: 'REG',
  });
  shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  db.repos.projects.create({ slug: 'shop-api', name: 'Shop API' });
  images.clear();
  for (const repo of ['team/shop-web', 'team/shop-api-server']) {
    images.set(
      repo,
      new Map(
        [1, 2, 3].map((n) => [
          `v${n}`,
          { digest: `sha256:${repo}-${n}`, size_bytes: 100, created: `2026-12-0${n}T10:00:00Z` },
        ]),
      ),
    );
  }
  cleanup = new RegistryCleanup({
    repos: db.repos,
    registry: new RegistryService({ repos: db.repos, gitProviders: { list: () => [] }, vault, catalog }),
    vault,
  });
});
afterEach(() => db.close());

async function run(params: Record<string, unknown>) {
  await cleanup.runner()({
    job: { id: '01JJOB0000000000000000000C' } as Job,
    params,
    attempt: 1,
    signal: new AbortController().signal,
    progress: () => undefined,
    log: () => undefined,
  } as unknown as JobContext);
}

describe('a cleanup of one project', () => {
  it('leaves the images of a project whose slug starts with its slug', async () => {
    await run({ keep: 0, dry_run: false, project_id: shop.id });
    expect({ shop: left('team/shop-web'), shopApi: left('team/shop-api-server') }).toEqual({
      shop: [],
      shopApi: ['v1', 'v2', 'v3'],
    });
  });

  it('names only its own images in the preview the owner confirms', async () => {
    const err = (await cleanup
      .request({} as JobService, { project: 'shop', keep: 1 }, 'owner')
      .catch((e: unknown) => e)) as HttpError;
    const preview = (err.details as { preview: { repository: string }[] }).preview;
    expect([...new Set(preview.map((v) => v.repository))]).toEqual(['team/shop-web']);
  });

  it('control: a cleanup of all projects assigns the images to the right project', async () => {
    const usage = await cleanup.usage(true);
    expect(usage.projects.map((p) => [p.slug, p.versions]).sort()).toEqual([
      ['shop', 3],
      ['shop-api', 3],
    ]);
  });
});
