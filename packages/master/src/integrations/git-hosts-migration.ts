/**
 * Git providers move onto their integrations (VM-3179). Until then a Gitea, GitHub or GitLab lived twice: as a
 * `git_providers` record and as an integration row mirrored from it. The SQL migration 0189 set the table aside as
 * `legacy_git_providers`; this data migration converts what it holds and drops it:
 *
 * - every record's values (address, owner, token secret) go onto its row, which keeps its id, GitHub App login, extra
 *   secrets, settings, allowed projects and MCP toggle; a record without a row (a database from before VM-819) gets one;
 * - projects and repos name their host by the integration's name;
 * - the default record becomes the global `repo_host` role (`none` too), unless the role already names a host that
 *   never had a record (Forgejo, Bitbucket; VM-3178);
 * - a disabled integration that still hosts something is enabled: the record hosted on regardless of that switch.
 *   One notice names these.
 *
 * Secrets stay where they are, so nobody enters anything again. Idempotent: without the table it does nothing.
 */
import type { IntegrationAuth } from '@vibem/shared';
import { eq, like } from 'drizzle-orm';
import { newId } from '../db/ids.js';
import type { MasterDatabase } from '../db/index.js';
import { UNKNOWN_HEALTH, type IntegrationRow } from '../db/repositories/integrations.js';
import { integrationLegacyState } from '../db/schema.js';
import { NOTICE_OK } from '../inbox/notice.js';
import { gitHostName, NO_HOST } from './git-host.js';
import { keepGiteaMcpToggle, setGlobalRepoHost } from './legacy.js';

export const GIT_HOSTS_MIGRATION_ID = 'VM-3179-git-hosts';

const TABLE = 'legacy_git_providers';

/** A record of the retired table. */
export interface LegacyGitProvider {
  name: string;
  kind: string;
  url: string | null;
  owner: string | null;
  token_secret: string | null;
  is_default: boolean;
  env: boolean;
}

/** The records not converted yet; none once the migration ran. */
export function legacyGitProviders(db: Pick<MasterDatabase, 'sqlite'>): LegacyGitProvider[] {
  const { sqlite } = db;
  if (!sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(TABLE)) return [];
  const rows = sqlite.prepare(`SELECT * FROM ${TABLE} ORDER BY created_at, name`).all() as Record<string, unknown>[];
  const text = (v: unknown) => (typeof v === 'string' ? v : null);
  return rows.map((r) => ({
    name: String(r.name),
    kind: String(r.kind),
    url: text(r.url),
    owner: text(r.owner),
    token_secret: text(r.token_secret),
    is_default: !!r.is_default,
    env: !!r.env,
  }));
}

/** Whether there is anything worth a backup: a fresh install's table is empty. */
export const gitHostsNeeded = (db: MasterDatabase): boolean => legacyGitProviders(db).length > 0;

/** The record's auth on its row: the row keeps what the record had no column for (GitHub App, registry login, extras). */
function authOf(p: LegacyGitProvider, current: IntegrationAuth | undefined): IntegrationAuth {
  const kept = { username: current?.username ?? null, extra: { ...current?.extra } };
  if (!p.token_secret) return { method: 'none', secret: null, ...kept };
  return { method: current?.method === 'app' ? 'app' : 'token', secret: p.token_secret, ...kept };
}

export function migrateGitHosts(db: MasterDatabase): { converted: string[]; enabled: string[] } {
  const { repos, sqlite } = db;
  const report = { converted: [] as string[], enabled: [] as string[] };
  const records = legacyGitProviders(db);
  const hosts = (name: string) => repos.projects.onGitProvider(name).length > 0 || repos.repos.onHost(name).length > 0;
  /** What a record's name is called from now on. */
  const names = new Map<string, string>();
  const mirrored = (p: LegacyGitProvider): IntegrationRow | undefined =>
    repos.integrations.list().find((r) => r.migrated_table === 'git_providers' && r.migrated_key === p.name);

  const hadRows = records.some((p) => mirrored(p));
  for (const p of records) {
    if (p.kind === 'none' || p.kind === 'builtin') {
      names.set(p.name, p.name);
      continue;
    }
    const row = mirrored(p);
    const used = p.is_default || hosts(p.name);
    // Its integration was removed by the owner before removing one removed the record too (VM-819): it stays removed.
    if (!row && !used && mirroredOnce(db, p.name)) continue;
    const settings = { ...row?.settings };
    delete settings.owner;
    if (p.owner) settings.owner = p.owner;
    const values = {
      url: p.url,
      auth: authOf(p, row?.auth),
      settings,
      source: p.env ? ('env' as const) : ('migrated' as const),
      migrated_table: null,
      migrated_key: null,
    };
    let host: IntegrationRow;
    if (row) {
      if (!row.enabled && used) report.enabled.push(row.name);
      host = repos.integrations.update(row.id, {
        ...values,
        kinds: [...new Set(['git' as const, ...row.kinds])],
        enabled: row.enabled || used,
      })!;
    } else {
      host = repos.integrations.create({
        id: newId(),
        name: freeName(db, p.name),
        provider: p.kind === 'plugin' ? p.name : p.kind,
        kinds: ['git'],
        ...values,
        capabilities: [],
        allowed_projects: [],
        enabled: true,
        mcp: { enabled: false },
        health: UNKNOWN_HEALTH,
      });
    }
    names.set(p.name, host.name);
    report.converted.push(host.name);
  }

  renameHosts(db, names);

  // The default for new projects.
  const role = (repos.config.get()?.data as { integrations?: { roles?: { repo_host?: unknown } } } | undefined)
    ?.integrations?.roles?.repo_host;
  const converted = new Set(names.values());
  const own = typeof role === 'string' ? repos.integrations.byName(role) : undefined;
  const ownDefault = own && own.source !== 'builtin' && gitHostName(own) && !converted.has(own.name);
  const marked = records.find((p) => p.is_default);
  if (marked && !ownDefault) setGlobalRepoHost(db, names.get(marked.name) ?? NO_HOST);

  db.db.delete(integrationLegacyState).where(like(integrationLegacyState.key, 'row:git_providers:%')).run();
  db.db.delete(integrationLegacyState).where(eq(integrationLegacyState.key, 'role:global:repo_host')).run();
  // A database from before VM-819 carries no toggle yet: the mirror that follows sets it.
  if (hadRows) keepGiteaMcpToggle(db);
  sqlite.exec(`DROP TABLE IF EXISTS ${TABLE}`);

  if (report.enabled.length) {
    repos.inbox.create({
      project_id: null,
      type: 'notice',
      urgency: 'low',
      blocking: false,
      title: `Enabled again because projects are hosted there: ${report.enabled.join(', ')}`,
      context:
        'Git hosts are integrations only now. Before, a disabled git integration went on hosting its projects; now ' +
        'disabled means off, for clones, pushes and merges too. These were disabled but still in use, so they were ' +
        `enabled: ${report.enabled.map((n) => `\`${n}\``).join(', ')}. To turn one off, move its projects to another ` +
        'host first (Integrations › Git).',
      options: [{ key: NOTICE_OK, label: 'OK' }],
    });
  }
  return report;
}

const mirroredOnce = (db: MasterDatabase, name: string): boolean =>
  db.db
    .select()
    .from(integrationLegacyState)
    .where(eq(integrationLegacyState.key, `row:git_providers:${name}`))
    .all().length > 0;

function freeName(db: MasterDatabase, wanted: string): string {
  for (let i = 1; ; i++) {
    const name = i === 1 ? wanted : `${wanted.slice(0, 60)}-${i}`;
    if (!db.repos.integrations.byName(name)) return name;
  }
}

/**
 * Projects, repos and registry logins follow their host's name: a row had another one than its record after a name
 * clash. In two steps, as one record's old name may be another's new one.
 */
function renameHosts(db: MasterDatabase, names: ReadonlyMap<string, string>): void {
  const { repos } = db;
  const changed = [...names].filter(([from, to]) => from !== to);
  const move = (from: string, to: string) => {
    repos.projects.renameGitProvider(from, to);
    repos.repos.renameHost(from, to);
  };
  changed.forEach(([from], i) => move(from, `\u0000${i}`));
  changed.forEach(([, to], i) => move(`\u0000${i}`, to));
  for (const r of repos.integrations.list()) {
    const to = typeof r.settings.git_provider === 'string' ? names.get(r.settings.git_provider) : undefined;
    if (to && to !== r.settings.git_provider) {
      repos.integrations.update(r.id, { settings: { ...r.settings, git_provider: to } });
    }
  }
}
