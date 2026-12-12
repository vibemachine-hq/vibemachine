// Settings v2 (VM-1695): the stored registry.* of every layer moves onto the rows the registry role names and the role;
// the mirrored registry rows leave the legacy mirror; the config sweep then drops the keys with one notice per layer;
// a rerun changes nothing.
import type { JsonObject } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sweepConfigLayers } from '../config/migrate.js';
import { applyDataMigrations, DATA_MIGRATIONS } from '../db/data-migrations.js';
import { createMasterDatabase, type MasterDatabase } from '../db/index.js';
import { UNKNOWN_HEALTH, type IntegrationRow } from '../db/repositories/integrations.js';
import { registryOfRow } from '../registry/of-row.js';
import { RegistryService } from '../registry/service.js';
import { syncLegacyIntegrations } from './legacy.js';
import { migrateRegistry, REGISTRY_MIGRATION_ID, registryMigrationNeeded } from './registry-migration.js';

describe('registry setting → the registry role and its rows (VM-1695)', () => {
  let db: MasterDatabase;
  let shop: string;
  beforeEach(() => {
    db = createMasterDatabase({ path: ':memory:' });
    shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  });
  afterEach(() => db.close());

  const row = (name: string) => db.repos.integrations.byName(name)!;
  const globalDoc = () => (db.repos.config.get()?.data ?? {}) as JsonObject;
  const projectDoc = (id = shop) => db.repos.projects.get(id)!.config_overrides as JsonObject;
  const roleOf = (doc: JsonObject) =>
    (doc.integrations as { roles?: { registry?: unknown } } | undefined)?.roles?.registry;
  const setProject = (doc: JsonObject, id = shop) => db.repos.projects.update(id, { config_overrides: doc });
  /** The row the mirror made for an external registry before VM-1695. */
  const mirrored = (name: string, key: string, values: Partial<IntegrationRow> = {}) =>
    db.repos.integrations.create({
      name,
      provider: 'ghcr',
      kinds: ['registry'],
      url: 'https://ghcr.io',
      auth: { method: 'basic', username: 'bot', secret: 'GHCR_TOKEN', extra: {} },
      settings: { namespace: 'vibemachine-hq' },
      capabilities: [],
      allowed_projects: [],
      enabled: true,
      mcp: { enabled: false },
      health: UNKNOWN_HEALTH,
      source: 'migrated',
      migrated_table: 'config',
      migrated_key: key,
      ...values,
    });
  const snapshot = () => ({
    rows: db.repos.integrations
      .list()
      .map(({ updated_at: _u, version: _v, ...r }) => r)
      .sort((a, b) => a.name.localeCompare(b.name)),
    global: globalDoc(),
    project: projectDoc(),
  });

  it('external: values onto the mirrored row (pull token too), detached; a project of its own gets its row; rerun no-op', () => {
    db.repos.config.put({
      registry: {
        kind: 'external',
        url: 'https://ghcr.io/',
        namespace: 'vibemachine-hq',
        username: 'bot',
        secret: 'GHCR_TOKEN',
        pull_secret: 'GHCR_PULL',
        prebuild_node_images: false,
      },
      integrations: { roles: { registry: 'registry' } },
    });
    setProject({ registry: { url: 'https://registry.example.com', namespace: 'shop', secret: 'SHOP_TOKEN' } });
    mirrored('registry', 'registry');
    expect(registryMigrationNeeded(db)).toBe(true);

    const report = migrateRegistry(db);
    expect(report).toMatchObject({ updated: ['registry'], created: ['registry-shop'], roles: ['shop'] });
    expect(row('registry')).toMatchObject({
      url: 'https://ghcr.io',
      auth: { method: 'basic', username: 'bot', secret: 'GHCR_TOKEN', extra: { pull_secret: 'GHCR_PULL' } },
      migrated_table: null,
      migrated_key: null,
    });
    expect(roleOf(globalDoc())).toBe('registry');
    // The project's layer inherits the kind, login and pull token of the global one, as config layers merged.
    expect(row('registry-shop')).toMatchObject({
      provider: 'oci',
      url: 'https://registry.example.com',
      allowed_projects: [shop],
      auth: { username: 'bot', secret: 'SHOP_TOKEN', extra: { pull_secret: 'GHCR_PULL' } },
      settings: { namespace: 'shop' },
    });
    expect(roleOf(projectDoc())).toBe('registry-shop');

    const before = snapshot();
    expect(migrateRegistry(db)).toMatchObject({ created: [], roles: [], detached: [] });
    expect(snapshot()).toEqual(before);
    // The legacy mirror leaves the detached rows alone (it would have deleted a mirrored row it no longer derives).
    syncLegacyIntegrations(db);
    expect(row('registry').migrated_table).toBeNull();
    expect(row('registry-shop')).toBeDefined();
  });

  it('builtin: the address and namespace onto the built-in row; a project with its own gets a built-in row of its own', () => {
    syncLegacyIntegrations(db);
    db.repos.config.put({ registry: { kind: 'builtin', url: 'https://vm.example.com:3100', namespace: 'team' } });
    const other = db.repos.projects.create({ slug: 'blog', name: 'Blog' }).id;
    setProject({ registry: { kind: 'builtin' } });
    setProject({ registry: { namespace: 'blog' } }, other);
    migrateRegistry(db);
    expect(registryOfRow(row('builtin'))).toMatchObject({
      kind: 'builtin',
      url: 'https://vm.example.com:3100',
      namespace: 'team',
    });
    expect(roleOf(globalDoc())).toBe('builtin');
    expect(roleOf(projectDoc())).toBe('builtin');
    expect(roleOf(projectDoc(other))).toBe('registry-blog');
    expect(registryOfRow(row('registry-blog'))).toMatchObject({
      kind: 'builtin',
      url: 'https://vm.example.com:3100',
      namespace: 'blog',
    });
    // The mirror keeps the built-in row's address from now on.
    syncLegacyIntegrations(db);
    expect(row('builtin').url).toBe('https://vm.example.com:3100');
  });

  it("gitea: the registry values onto the Gitea's git row; a project with its own login gets a Gitea registry row", () => {
    db.repos.gitProviders.create({
      name: 'home',
      kind: 'gitea',
      url: 'https://gitea.example.com',
      owner: 'org',
      token_secret: 'GITEA_TOKEN',
      is_default: true,
    } as never);
    syncLegacyIntegrations(db);
    db.repos.config.put({
      registry: { kind: 'gitea', namespace: 'images', username: 'bot', secret: 'PKG', pull_secret: 'PULL' },
    });
    setProject({ registry: { username: 'shop-bot', secret: 'SHOP_PKG' } });
    migrateRegistry(db);
    expect(roleOf(globalDoc())).toBe('home');
    expect(row('home')).toMatchObject({
      kinds: expect.arrayContaining(['git', 'registry']),
      settings: { owner: 'org', registry_namespace: 'images' },
      auth: { username: 'bot', secret: 'GITEA_TOKEN', extra: { registry: 'PKG', pull_secret: 'PULL' } },
    });
    expect(registryOfRow(row('home'))).toEqual({
      kind: 'gitea',
      provider: 'home',
      url: null,
      namespace: 'images',
      username: 'bot',
      secret: 'PKG',
      pull_secret: 'PULL',
    });
    expect(roleOf(projectDoc())).toBe('registry-shop');
    expect(registryOfRow(row('registry-shop'))).toEqual({
      kind: 'gitea',
      provider: 'home',
      url: null,
      namespace: 'images',
      username: 'shop-bot',
      secret: 'SHOP_PKG',
      pull_secret: 'PULL',
    });
    // A later change of the git provider keeps the row's registry values (the record has none of them).
    db.repos.gitProviders.update('home', { token_secret: 'GITEA_TOKEN_2' } as never);
    syncLegacyIntegrations(db);
    expect(registryOfRow(row('home'))).toMatchObject({ namespace: 'images', username: 'bot', secret: 'PKG' });
  });

  it('none is a null role; an external setting that means the GitLab row the role names keeps that role', () => {
    db.repos.integrations.create({
      name: 'gl',
      provider: 'gitlab',
      kinds: ['git', 'registry'],
      url: 'https://gitlab.com',
      auth: { method: 'token', username: null, secret: 'GL_TOKEN', extra: {} },
      settings: { owner: 'my-group' },
      capabilities: [],
      allowed_projects: [],
      enabled: true,
      mcp: { enabled: false },
      health: UNKNOWN_HEALTH,
      source: 'owner',
      migrated_table: null,
      migrated_key: null,
    });
    db.repos.config.put({
      registry: {
        kind: 'external',
        url: 'https://registry.gitlab.com',
        namespace: 'my-group/vibemachine-images',
        username: 'vibemachine',
        secret: 'GL_TOKEN',
      },
      integrations: { roles: { registry: 'gl' } },
    });
    setProject({ registry: { kind: 'none' } });
    const report = migrateRegistry(db);
    expect(report.created).toEqual([]);
    expect(roleOf(globalDoc())).toBe('gl');
    expect(roleOf(projectDoc())).toBeNull();
    expect(projectDoc()).toMatchObject({ integrations: { roles: { registry: null } } });
    // What the registry service reads: the GitLab row globally, none for the project.
    const svc = new RegistryService({ repos: db.repos, gitProviders: { list: () => [] } });
    expect(svc.effective().registry).toMatchObject({ kind: 'external', url: 'https://registry.gitlab.com' });
    expect(svc.effective(db.repos.projects.get(shop)!)).toMatchObject({
      registry: { kind: 'none' },
      source: 'project',
    });
  });

  it('a mirrored row no layer names any more is detached, not deleted', () => {
    mirrored('registry-old', `registry:${shop}`, { allowed_projects: [shop] });
    expect(registryMigrationNeeded(db)).toBe(true);
    expect(migrateRegistry(db).detached).toEqual(['registry-old']);
    expect(row('registry-old').migrated_table).toBeNull();
    expect(registryMigrationNeeded(db)).toBe(false);
  });

  it('as a data migration at start: values on the row, role set, then each layer loses registry.* with one notice', async () => {
    db.repos.config.put({
      registry: { kind: 'external', url: 'https://ghcr.io', namespace: 'vibemachine-hq', secret: 'GHCR_TOKEN' },
    });
    setProject({ registry: { kind: 'none' }, modes: { dev: { max_run_minutes: 90 } } });
    await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true });
    expect(
      db.sqlite.prepare('SELECT status FROM data_migrations WHERE id = ?').get(REGISTRY_MIGRATION_ID),
    ).toMatchObject({ status: 'applied' });
    expect(roleOf(globalDoc())).toBe('registry');
    expect(registryOfRow(row('registry'))).toMatchObject({ kind: 'external', url: 'https://ghcr.io' });

    const swept = sweepConfigLayers({
      repos: db.repos,
      transaction: (fn) => fn(),
      now: () => Date.parse('2026-12-12T21:00:00Z'),
    });
    expect(swept.map((l) => [l.layer, l.changes.map((c) => c.key)])).toEqual([
      ['global', ['registry']],
      ['project', ['registry']],
    ]);
    expect(globalDoc()).not.toHaveProperty('registry');
    expect(projectDoc()).toEqual({
      modes: { dev: { max_run_minutes: 90 } },
      integrations: { roles: { registry: null } },
    });
    const notices = db.repos.inbox.list({ limit: 10 } as never) as unknown as { items?: { body?: string }[] };
    const bodies = JSON.stringify(notices);
    expect(bodies).toContain('`registry` dropped');
    expect(bodies).not.toContain('GHCR_TOKEN');
    // Nothing is left to move, and a second sweep changes nothing.
    expect(registryMigrationNeeded(db)).toBe(false);
    expect(sweepConfigLayers({ repos: db.repos, transaction: (fn) => fn(), now: () => 0 })).toEqual([]);
  });
});
