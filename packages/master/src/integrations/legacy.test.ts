// The integrations migration (task VM-819, SPEC §17.44.8) on a database shaped like production: every git provider,
// the registry setting (global + a project override), notification channels, accounts (one named like a git provider)
// and the built-in gitea MCP entry become integrations; roles are pinned; a rerun is a no-op; the dry run on a copy
// shows the change and leaves the source alone; legacy writes after the migration are mirrored.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig, type JsonObject } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyDataMigrations,
  DATA_MIGRATIONS,
  dataMigrationRecords,
  dryRunDataMigrations,
  formatDryRun,
} from '../db/data-migrations.js';
import { createMasterDatabase, type MasterDatabase } from '../db/index.js';
import { seedMcpCatalog } from '../mcp/catalog.js';
import { hasLegacyRecords, INTEGRATIONS_MIGRATION_ID, registryProviderFor, syncLegacyIntegrations } from './legacy.js';

/** The shape of a production database before VM-819 (names as on a real install, values fictional). */
function seedProdShape(db: MasterDatabase): { web: string; tools: string; plain: string } {
  const r = db.repos;
  r.gitProviders.create({ name: 'none', kind: 'none', env: true });
  r.gitProviders.create({ name: 'builtin', kind: 'builtin', env: true });
  r.gitProviders.create({
    name: 'gitea',
    kind: 'gitea',
    env: true,
    url: 'https://gitea.example.com',
    owner: 'vibem',
    token_secret: 'GITEA_TOKEN',
  });
  r.gitProviders.create({
    name: 'gitea-lab',
    kind: 'gitea',
    url: 'https://lab.example.com/',
    owner: null,
    token_secret: 'GITEA_LAB_TOKEN',
  });
  r.gitProviders.create({ name: 'hub', kind: 'github', url: 'https://api.github.com', token_secret: 'GH_TOKEN' });
  r.gitProviders.setDefault('gitea');
  const web = r.projects.create({ slug: 'web', name: 'Web', git_provider: 'gitea' }).id;
  const tools = r.projects.create({
    slug: 'tools',
    name: 'Tools',
    git_provider: 'builtin',
    config_overrides: {
      registry: { kind: 'external', url: 'https://ghcr.io', namespace: 'acme', username: 'bot', secret: 'GHCR_TOKEN' },
      notifications: { channels: ['webpush', 'telegram'] },
      mcp: { dev: ['gitea'] },
    },
  }).id;
  const plain = r.projects.create({ slug: 'plain', name: 'Plain', git_provider: 'none' }).id;
  r.accounts.create({ provider: 'claude', name: 'max-1', kind: 'subscription', nodes: ['n1'] });
  r.accounts.create({
    provider: 'codex',
    name: 'hub', // clashes with the git provider `hub`
    kind: 'api_key',
    secret: 'OPENAI_KEY',
    allowed_projects: [web],
  });
  r.config.put({
    registry: { kind: 'gitea', provider: 'gitea', namespace: 'images', pull_secret: 'PULL_TOKEN' },
    notifications: {
      channels: ['webpush', 'ntfy'],
      ntfy: { server: 'https://ntfy.example.com/', topic: 'vibem-alerts', token_secret: 'NTFY_TOKEN' },
      telegram: { bot_token_secret: 'TG_BOT', chat_id: '12345' },
      routes: { run_failed: ['ntfy', 'webpush'] },
    },
    mcp: { dev: ['context7'], test: ['playwright'] },
  });
  seedMcpCatalog(r);
  return { web, tools, plain };
}

const byName = (db: MasterDatabase) => new Map(db.repos.integrations.list().map((i) => [i.name, i]));
const roles = (db: MasterDatabase, projectId?: string) => {
  const global = (db.repos.config.get()?.data ?? {}) as JsonObject;
  const project = projectId ? db.repos.projects.get(projectId)!.config_overrides : undefined;
  return resolveConfig({ global, ...(project ? { project } : {}) } as Parameters<typeof resolveConfig>[0]).config
    .integrations.roles;
};

describe('integrations migration (VM-819)', () => {
  let db: MasterDatabase;
  let ids: ReturnType<typeof seedProdShape>;
  beforeEach(() => {
    db = createMasterDatabase({ path: ':memory:' });
    ids = seedProdShape(db);
  });
  afterEach(() => db.close());

  it('converts every git provider, the registry setting, channels, accounts and the gitea MCP entry', async () => {
    await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true });
    expect(dataMigrationRecords(db.sqlite).map((r) => r.id)).toContain(INTEGRATIONS_MIGRATION_ID);
    const rows = byName(db);
    // `none` is not an integration; builtin = provider vibemachine (git + registry); webpush built in.
    expect([...rows.keys()].sort()).toEqual(
      [
        'builtin',
        'gitea',
        'gitea-lab',
        'hub',
        'hub-2',
        'max-1',
        'ntfy',
        'registry-tools',
        'telegram',
        'webpush',
      ].sort(),
    );
    expect(rows.get('builtin')).toMatchObject({
      provider: 'vibemachine',
      kinds: ['git', 'registry'],
      source: 'builtin',
    });
    expect(rows.get('webpush')).toMatchObject({ provider: 'webpush', kinds: ['notify'], source: 'builtin' });
    // The env Gitea stays env-managed; it is the global registry (kind gitea) and carries the gitea MCP toggle.
    expect(rows.get('gitea')).toMatchObject({
      provider: 'gitea',
      kinds: ['git', 'registry'],
      url: 'https://gitea.example.com',
      source: 'env',
      settings: { owner: 'vibem', registry_namespace: 'images' },
      auth: { method: 'token', secret: 'GITEA_TOKEN', extra: { pull_secret: 'PULL_TOKEN' } },
      mcp: { enabled: true, catalog: 'gitea' },
      migrated_table: 'git_providers',
      migrated_key: 'gitea',
    });
    expect(rows.get('gitea-lab')).toMatchObject({
      source: 'migrated',
      url: 'https://lab.example.com/',
      kinds: ['git'],
    });
    expect(rows.get('hub')).toMatchObject({ provider: 'github', auth: { method: 'token', secret: 'GH_TOKEN' } });
    // Accounts keep their id; the clash gets -2, recorded as a rename.
    const codex = db.repos.accounts.getByName('hub')!;
    expect(rows.get('hub-2')).toMatchObject({
      id: codex.id,
      provider: 'codex',
      kinds: ['ai'],
      auth: { method: 'token', secret: 'OPENAI_KEY' },
      allowed_projects: [ids.web],
    });
    const claude = db.repos.accounts.getByName('max-1')!;
    expect(rows.get('max-1')).toMatchObject({ id: claude.id, provider: 'claude', auth: { method: 'device_login' } });
    const renames = db.repos.events.list({ type: 'integration.renamed' });
    expect(renames.map((e) => e.data)).toEqual([expect.objectContaining({ id: codex.id, from: 'hub', name: 'hub-2' })]);
    // Channels keep their names (routes stay valid); the project's external registry gets its own allowed row.
    expect(rows.get('ntfy')).toMatchObject({
      url: 'https://ntfy.example.com',
      settings: { topic: 'vibem-alerts' },
      auth: { method: 'token', secret: 'NTFY_TOKEN' },
    });
    expect(rows.get('telegram')).toMatchObject({ settings: { chat_id: '12345' }, auth: { secret: 'TG_BOT' } });
    expect(rows.get('registry-tools')).toMatchObject({
      provider: 'ghcr',
      url: 'https://ghcr.io',
      allowed_projects: [ids.tools],
      settings: { namespace: 'acme' },
      auth: { method: 'basic', username: 'bot', secret: 'GHCR_TOKEN' },
    });
    // Roles: global from the defaults, projects pinned; `none` = null. Legacy keys stay.
    expect(roles(db)).toMatchObject({ repo_host: 'gitea', registry: 'gitea', notify: ['webpush', 'ntfy'] });
    expect(roles(db, ids.web)).toMatchObject({ repo_host: 'gitea', registry: 'gitea' });
    // The project's own channel list routed nothing to Telegram, and a channel is on where the notification table
    // ticks it (VM-1734): the project pins no notify role of its own.
    expect(roles(db, ids.tools)).toMatchObject({ repo_host: 'builtin', registry: 'registry-tools' });
    expect(roles(db, ids.tools).notify).toEqual(['webpush', 'ntfy']);
    expect(roles(db, ids.plain).repo_host).toBeNull();
    expect(db.repos.config.get()!.data).toMatchObject({
      registry: { kind: 'gitea' },
      notifications: { channels: ['webpush', 'ntfy'] },
    });
    expect(db.repos.gitProviders.list()).toHaveLength(5);
    expect(db.repos.mcpCatalog.get('gitea')).toBeDefined();
    // No secret value anywhere: refs only.
    expect(JSON.stringify(db.repos.integrations.list())).not.toMatch(/"value"/);
  });

  it('a rerun is a no-op', async () => {
    await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true });
    const before = JSON.stringify(db.repos.integrations.list());
    const configVersion = db.repos.config.get()!.version;
    const report = syncLegacyIntegrations(db);
    expect(report).toEqual({ created: [], updated: [], deleted: [], renamed: [], roles: [] });
    expect(JSON.stringify(db.repos.integrations.list())).toBe(before);
    expect(db.repos.config.get()!.version).toBe(configVersion);
    // And the recorded migration is not applied again.
    expect(await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true })).toEqual([]);
  });

  it('mirrors later legacy writes, keeps integration-side edits and does not recreate what the owner removed', () => {
    syncLegacyIntegrations(db);
    const r = db.repos;
    // An owner edit through the integrations API (a role and a setting) survives a sync with unchanged legacy data.
    const lab = r.integrations.byName('gitea-lab')!;
    r.integrations.update(lab.id, { settings: { ...lab.settings, note: 'kept' } });
    r.config.put({ ...r.config.get()!.data, integrations: { roles: { notify: ['webpush'] } } });
    expect(syncLegacyIntegrations(db).updated).toEqual([]);
    expect(roles(db).notify).toEqual(['webpush']);
    // Legacy changes: a new account, a token rotation, a renamed provider, a removed one, a new default.
    const acc = r.accounts.create({ provider: 'claude', name: 'max-2', kind: 'subscription' });
    r.gitProviders.update('gitea-lab', { token_secret: 'GITEA_LAB_TOKEN_2' });
    r.gitProviders.rename('hub', 'github');
    r.events.append({ type: 'git_provider.renamed', actor: 'owner', data: { from: 'hub', name: 'github' } });
    const hubId = r.integrations.byName('hub')!.id;
    const git = (integration: string) => ({
      name: integration,
      target: { git: { action: 'check_ci', integration, ref: 'main' } },
    });
    const pipeline = r.pipelines.create({
      project_id: null,
      name: 'ci',
      created_by: 'owner',
      triggers: [],
      rules: {},
      vars: {},
      secrets: [],
      rollback_steps: [],
      steps: [git('hub'), git('gitea-lab')],
    } as never);
    r.accounts.delete(r.accounts.getByName('max-1')!.id);
    r.gitProviders.setDefault('gitea-lab');
    const report = syncLegacyIntegrations(db);
    expect(report.created).toEqual(['max-2']);
    expect(report.deleted).toEqual(['max-1']);
    expect(r.integrations.get(acc.id)!.name).toBe('max-2');
    expect(r.integrations.byName('gitea-lab')).toMatchObject({
      auth: { secret: 'GITEA_LAB_TOKEN_2' },
      settings: { note: 'kept' },
    });
    expect(r.integrations.byName('github')!.id).toBe(hubId);
    expect(r.pipelines.get(pipeline.id)!.steps.map((s) => s.target.git?.integration)).toEqual(['github', 'gitea-lab']);
    expect(roles(db).repo_host).toBe('gitea-lab');
    expect(roles(db).notify).toEqual(['webpush']); // channels unchanged: the owner's role stays
    // Removed by the owner: not recreated while the legacy record is unchanged.
    r.integrations.delete(r.integrations.byName('max-2')!.id);
    expect(syncLegacyIntegrations(db).created).toEqual([]);
    // An owner cleared on the legacy record leaves the row too; the row's own settings stay (VM-1176).
    r.gitProviders.update('gitea-lab', { owner: 'team' });
    syncLegacyIntegrations(db);
    expect(r.integrations.byName('gitea-lab')!.settings).toEqual({ note: 'kept', owner: 'team' });
    r.gitProviders.update('gitea-lab', { owner: null });
    syncLegacyIntegrations(db);
    expect(r.integrations.byName('gitea-lab')!.settings).toEqual({ note: 'kept' });
  });

  describe('safety (VM-858)', () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'vibem-vm819-'));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('dry-runs on a copy of a prod-shaped database without touching it, and needs a backup for real', async () => {
      const file = join(dir, 'prod.db');
      const prod = createMasterDatabase({ path: file });
      seedProdShape(prod);
      const dry = await dryRunDataMigrations(prod.sqlite);
      prod.close();
      const text = formatDryRun(dry).join('\n');
      expect(text).toContain(`pending data migrations: ${INTEGRATIONS_MIGRATION_ID}`);
      expect(text).toContain('integrations: 10 added, 0 removed, 0 changed');
      expect(text).toMatch(/projects: 0 added, 0 removed, 3 changed/);
      expect(text).not.toMatch(/GITEA_TOKEN_VALUE/);
      const after = createMasterDatabase({ path: file });
      expect(after.repos.integrations.list()).toEqual([]);
      await expect(applyDataMigrations(after, DATA_MIGRATIONS, {})).rejects.toMatchObject({ code: 'backup_required' });
      let backedUp = 0;
      await applyDataMigrations(after, DATA_MIGRATIONS, {
        backup: () => {
          backedUp++;
          return Promise.resolve(join(dir, 'backup.tar'));
        },
      });
      expect(backedUp).toBe(1);
      expect(dataMigrationRecords(after.sqlite)[0]).toMatchObject({ backup: join(dir, 'backup.tar') });
      after.close();
    });

    it('a fresh install has nothing to convert: applied without a backup', async () => {
      const fresh = createMasterDatabase({ path: join(dir, 'fresh.db') });
      fresh.repos.gitProviders.create({ name: 'builtin', kind: 'builtin', env: true });
      expect(hasLegacyRecords(fresh)).toBe(false);
      const applied = await applyDataMigrations(fresh, DATA_MIGRATIONS, {});
      // The later data migrations (VM-1595, not infrastructure) need no backup either.
      expect(applied.map((r) => [r.id, r.backup])).toContainEqual([INTEGRATIONS_MIGRATION_ID, null]);
      expect(applied.every((r) => r.backup === null)).toBe(true);
      expect(fresh.repos.integrations.list().map((i) => i.name)).toContain('builtin');
      fresh.close();
    });
  });

  it('guesses the registry provider from the host', () => {
    expect(registryProviderFor('https://ghcr.io')).toBe('ghcr');
    expect(registryProviderFor('https://registry-1.docker.io')).toBe('dockerhub');
    expect(registryProviderFor('https://harbor.example.com')).toBe('harbor');
    expect(registryProviderFor('https://registry.example.com')).toBe('oci');
    expect(registryProviderFor(null)).toBe('oci');
  });
});

describe('Slack and Matrix channels in the mirror (VM-840)', () => {
  it('become slack and matrix integrations with their secrets, settings and the app token as an extra', async () => {
    const db = createMasterDatabase({ path: ':memory:' });
    try {
      db.repos.config.put({
        notifications: {
          channels: ['webpush', 'slack', 'matrix'],
          slack: { secret: 'SLACK_BOT', channel_id: 'C0VIBEMACH', app_token_secret: 'SLACK_APP' },
          matrix: {
            homeserver: 'https://matrix.example.com/',
            token_secret: 'MATRIX_TOKEN',
            room: '#vibem:example.com',
          },
        },
      });
      await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true });
      const rows = byName(db);
      expect(rows.get('slack')).toMatchObject({
        provider: 'slack',
        kinds: ['notify'],
        url: null,
        settings: { channel_id: 'C0VIBEMACH' },
        auth: { method: 'token', secret: 'SLACK_BOT', extra: { app_token: 'SLACK_APP' } },
        source: 'migrated',
      });
      expect(rows.get('matrix')).toMatchObject({
        provider: 'matrix',
        url: 'https://matrix.example.com',
        settings: { room: '#vibem:example.com' },
        auth: { method: 'token', secret: 'MATRIX_TOKEN' },
      });
    } finally {
      db.close();
    }
  });
});

describe('Email and webhook channels in the mirror (VM-841)', () => {
  it('become smtp and webhook integrations with login, envelope and the signing secret', async () => {
    const db = createMasterDatabase({ path: ':memory:' });
    try {
      db.repos.config.put({
        notifications: {
          channels: ['webpush', 'smtp', 'webhook'],
          smtp: {
            server: 'smtps://mail.example.com/',
            username: 'mailer',
            password_secret: 'SMTP_PASSWORD',
            from: 'vibem@mail.example.com',
            to: ['owner@mail.example.com'],
          },
          webhook: { url: 'https://hooks.example.com/vibem', secret: 'HOOK_SECRET' },
        },
      });
      await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true });
      const rows = byName(db);
      expect(rows.get('smtp')).toMatchObject({
        provider: 'smtp',
        url: 'smtps://mail.example.com',
        settings: { from: 'vibem@mail.example.com', to: ['owner@mail.example.com'] },
        auth: { method: 'basic', username: 'mailer', secret: 'SMTP_PASSWORD' },
      });
      expect(rows.get('webhook')).toMatchObject({
        provider: 'webhook',
        url: 'https://hooks.example.com/vibem',
        auth: { method: 'token', secret: 'HOOK_SECRET' },
      });
    } finally {
      db.close();
    }
  });
});
