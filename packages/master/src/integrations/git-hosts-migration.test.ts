// Git providers move onto their integrations (VM-3179): the owner enters nothing again, projects keep their host.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedGitProviders } from '../../test/legacy-git-providers.js';
import { newId } from '../db/ids.js';
import { createMasterDatabase, type MasterDatabase } from '../db/index.js';
import { UNKNOWN_HEALTH, type IntegrationRow } from '../db/repositories/integrations.js';
import { integrationLegacyState } from '../db/schema.js';
import { gitHostsNeeded, legacyGitProviders, migrateGitHosts } from './git-hosts-migration.js';
import { syncLegacyIntegrations } from './legacy.js';

describe('git providers → integrations (VM-3179)', () => {
  let db: MasterDatabase;
  beforeEach(() => {
    db = createMasterDatabase({ path: ':memory:' });
  });
  afterEach(() => db.close());

  /** A row as VM-819 mirrored it from the record `key`. */
  const mirror = (key: string, over: Partial<IntegrationRow> = {}): IntegrationRow =>
    db.repos.integrations.create({
      id: newId(),
      name: key,
      provider: 'gitea',
      kinds: ['git'],
      url: 'https://old.example.com',
      auth: { method: 'token', secret: 'OLD', username: null, extra: {} },
      settings: {},
      capabilities: [],
      allowed_projects: [],
      enabled: true,
      mcp: { enabled: false },
      health: UNKNOWN_HEALTH,
      source: 'migrated',
      migrated_table: 'git_providers',
      migrated_key: key,
      ...over,
    });
  const project = (slug: string, git_provider: string) =>
    db.repos.projects.create({ slug, name: slug, git_provider, key_prefix: slug.slice(0, 4).toUpperCase() });
  const row = (name: string) => db.repos.integrations.byName(name);
  const defaultHost = () =>
    (db.repos.config.get()?.data as { integrations?: { roles?: { repo_host?: unknown } } } | undefined)?.integrations
      ?.roles?.repo_host;
  const remembered = (name: string) =>
    db.db
      .insert(integrationLegacyState)
      .values({ key: `row:git_providers:${name}`, hash: 'x', updated_at: '2026-12-01T00:00:00.000Z' })
      .run();

  it('converts the env Gitea, an added one, a GitHub App and GitLab; ids, App login and extras stay', () => {
    seedGitProviders(db, [
      { name: 'none', kind: 'none', env: true },
      { name: 'builtin', kind: 'builtin', env: true },
      { name: 'gitea', kind: 'gitea', env: true, url: 'https://git.example.com', owner: 'team', token_secret: 'ENV_T' },
      { name: 'home', kind: 'gitea', url: 'https://home.example.com', token_secret: 'HOME_T', is_default: true },
      { name: 'hub', kind: 'github', url: 'https://github.com', owner: 'acme', token_secret: 'PEM' },
      { name: 'lab', kind: 'gitlab', url: 'https://gitlab.com', token_secret: 'LAB_T' },
    ]);
    const shop = project('shop', 'hub');
    const env = mirror('gitea', { source: 'env' });
    const hub = mirror('hub', {
      provider: 'github',
      kinds: ['git', 'registry'],
      auth: { method: 'app', secret: 'OLD', username: 'bot', extra: { webhook: 'HOOK' } },
      settings: { owner: 'stale', app_id: '12', events: 'poll' },
      allowed_projects: [shop.id],
      mcp: { enabled: true },
    });
    mirror('lab', { provider: 'gitlab', settings: { owner: 'cleared-since' } });

    expect(gitHostsNeeded(db)).toBe(true);
    // `home` was never mirrored.
    expect(migrateGitHosts(db).converted.sort()).toEqual(['gitea', 'home', 'hub', 'lab']);

    expect(row('gitea')).toMatchObject({
      id: env.id,
      source: 'env',
      url: 'https://git.example.com',
      settings: { owner: 'team' },
      auth: { method: 'token', secret: 'ENV_T' },
      migrated_table: null,
      migrated_key: null,
    });
    expect(row('home')).toMatchObject({
      provider: 'gitea',
      kinds: ['git'],
      url: 'https://home.example.com',
      auth: { method: 'token', secret: 'HOME_T' },
      enabled: true,
    });
    expect(row('hub')).toMatchObject({
      id: hub.id,
      provider: 'github',
      kinds: ['git', 'registry'],
      auth: { method: 'app', secret: 'PEM', username: 'bot', extra: { webhook: 'HOOK' } },
      settings: { owner: 'acme', app_id: '12', events: 'poll' },
      allowed_projects: [shop.id],
      mcp: { enabled: true },
      migrated_table: null,
    });
    expect(row('lab')).toMatchObject({ provider: 'gitlab', url: 'https://gitlab.com', settings: {} });
    expect(defaultHost()).toBe('home');
    expect(db.repos.projects.get(shop.id)?.git_provider).toBe('hub');
    expect(db.repos.inbox.list({}).filter((i) => i.type === 'notice')).toEqual([]);

    // The table is gone; a rerun finds nothing.
    expect(gitHostsNeeded(db)).toBe(false);
    const before = JSON.stringify([db.repos.integrations.list(), db.repos.config.get()]);
    expect(migrateGitHosts(db)).toEqual({ converted: [], enabled: [] });
    expect(JSON.stringify([db.repos.integrations.list(), db.repos.config.get()])).toBe(before);
  });

  it('none and the built-in server as the default become the repo_host role', () => {
    seedGitProviders(db, [{ name: 'none', kind: 'none', env: true, is_default: true }]);
    migrateGitHosts(db);
    expect(defaultHost()).toBe('none');

    const other = createMasterDatabase({ path: ':memory:' });
    try {
      seedGitProviders(other, [{ name: 'builtin', kind: 'builtin', env: true, is_default: true }]);
      migrateGitHosts(other);
      expect(other.repos.config.get()?.data).toMatchObject({ integrations: { roles: { repo_host: 'builtin' } } });
      expect(other.repos.integrations.list()).toEqual([]);
    } finally {
      other.close();
    }
  });

  it('a default that never had a record (Forgejo) stays the default', () => {
    seedGitProviders(db, [{ name: 'builtin', kind: 'builtin', env: true, is_default: true }]);
    mirror('forge', { provider: 'forgejo', source: 'owner', migrated_table: null, migrated_key: null });
    db.repos.config.put({ integrations: { roles: { repo_host: 'forge' } } });
    migrateGitHosts(db);
    expect(defaultHost()).toBe('forge');
  });

  it('projects, repos and registry logins follow a host whose row had another name', () => {
    // The record `hub` clashed with an account's row once: its own row is `hub-2`.
    mirror('hub', { provider: 'codex', kinds: ['ai'], migrated_table: 'accounts', migrated_key: 'acc' });
    const host = mirror('hub', { name: 'hub-2' });
    mirror('images', {
      kinds: ['registry'],
      settings: { git_provider: 'hub' },
      migrated_table: null,
      migrated_key: null,
    });
    seedGitProviders(db, [{ name: 'hub', kind: 'gitea', url: 'https://g.example.com', token_secret: 'T' }]);
    const shop = project('shop', 'hub');
    const other = project('other', 'builtin');
    const lib = db.repos.repos.create({ project_id: other.id, name: 'lib', host: 'hub' });

    migrateGitHosts(db);
    expect(db.repos.projects.get(shop.id)?.git_provider).toBe('hub-2');
    expect(db.repos.repos.get(lib.id)?.host).toBe('hub-2');
    expect(row('hub-2')).toMatchObject({ id: host.id, url: 'https://g.example.com' });
    expect(row('images')?.settings.git_provider).toBe('hub-2');
  });

  it('a disabled host still in use is enabled with one notice; an unused one stays off', () => {
    seedGitProviders(db, [
      { name: 'used', kind: 'gitea', url: 'https://used.example.com', token_secret: 'T' },
      { name: 'idle', kind: 'gitea', url: 'https://idle.example.com', token_secret: 'T' },
    ]);
    mirror('used', { enabled: false });
    mirror('idle', { enabled: false });
    project('shop', 'used');
    expect(migrateGitHosts(db).enabled).toEqual(['used']);
    expect(row('used')?.enabled).toBe(true);
    expect(row('idle')?.enabled).toBe(false);
    const notices = db.repos.inbox.list({}).filter((i) => i.type === 'notice');
    expect(notices.map((n) => n.title)).toEqual(['Enabled again because projects are hosted there: used']);
  });

  it('a host whose integration the owner removed stays removed, unless a project still uses it', () => {
    seedGitProviders(db, [
      { name: 'gone', kind: 'gitea', url: 'https://gone.example.com', token_secret: 'T' },
      { name: 'needed', kind: 'gitea', url: 'https://needed.example.com', token_secret: 'T' },
    ]);
    remembered('gone');
    remembered('needed');
    project('shop', 'needed');
    expect(migrateGitHosts(db).converted).toEqual(['needed']);
    expect(row('gone')).toBeUndefined();
    expect(db.db.select().from(integrationLegacyState).all()).toEqual([]);
  });

  it('runs before the accounts are mirrored on a database from before VM-819', () => {
    seedGitProviders(db, [{ name: 'hub', kind: 'github', url: 'https://github.com', token_secret: 'T' }]);
    db.repos.accounts.create({ provider: 'codex', name: 'hub', kind: 'api_key', secret: 'K' });
    const shop = project('shop', 'hub');
    migrateGitHosts(db);
    syncLegacyIntegrations(db);
    // The host keeps its name, the account gets the suffix.
    expect(row('hub')).toMatchObject({ provider: 'github' });
    expect(row('hub-2')).toMatchObject({ provider: 'codex' });
    expect(db.repos.projects.get(shop.id)?.git_provider).toBe('hub');
    expect(legacyGitProviders(db)).toEqual([]);
  });
});
