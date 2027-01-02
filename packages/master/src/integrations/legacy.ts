/**
 * The integrations migration and its mirror (task VM-819, SPEC §17.44.8).
 *
 * Accounts become integration rows (`source` migrated, `migrated_from {table, key}`) beside the built-in ones, and
 * projects pin their `repo_host` and `notify` roles. Accounts keep their own table (state, usage, priority), so this
 * module also keeps their rows in step: the master calls {@link syncLegacyIntegrations} at start and after every write
 * that changes what it reads (`/accounts*`, config, projects). Everything else left the mirror and lives on its row
 * only: notification channels (VM-1693), the registry (VM-1695) and git hosts (VM-3179, `git-hosts-migration.ts`).
 *
 * Idempotent: rows are matched by `migrated_from`; each record's (and each pinned role's) fingerprint is kept in
 * `integration_legacy_state`, and a value is re-applied only when its source changed. So a rerun is a no-op, edits made
 * through the integrations API stay, and a migrated row the owner deleted is not recreated while its record stays the
 * same.
 */
import { createHash } from 'node:crypto';
import {
  type IntegrationAuth,
  type IntegrationKind,
  type JsonObject,
  notifyChannelsOn,
  resolveConfig,
} from '@vibem/shared';
import { eq, sql } from 'drizzle-orm';
import type { MasterDatabase } from '../db/index.js';
import { newId } from '../db/ids.js';
import { UNKNOWN_HEALTH, type IntegrationRow } from '../db/repositories/integrations.js';
import { integrationLegacyState, integrations, projects } from '../db/schema.js';
import { legacyGitProviders } from './git-hosts-migration.js';
import { BUILTIN_HOST, gitHostName, NO_HOST } from './git-host.js';
import { swapRoleNames } from './role-names.js';
import { renameStepIntegration } from '../pipelines/integration-names.js';

/** Id of the data migration (`vibem-master migrate status`). */
export const INTEGRATIONS_MIGRATION_ID = 'VM-819-integrations';

/** `migrated_from.table` values this mirror owns. */
export const LEGACY_TABLES = ['builtin', 'accounts', 'config'] as const;

/** One integration as the legacy records describe it. */
interface Derived {
  table: (typeof LEGACY_TABLES)[number];
  key: string;
  /** Fixed id (accounts keep theirs). */
  id?: string;
  name: string;
  provider: string;
  kinds: IntegrationKind[];
  url: string | null;
  auth: IntegrationAuth;
  settings: Record<string, unknown>;
  allowed_projects: string[];
  enabled: boolean;
  source: IntegrationRow['source'];
}

export interface LegacySyncReport {
  created: string[];
  updated: string[];
  deleted: string[];
  /** Name clashes resolved with a suffix (§17.44.1), recorded as `integration.renamed`. */
  renamed: { id: string; from: string; to: string }[];
  /** Roles written: `global:repo_host`, `<project slug>:notify`, … */
  roles: string[];
}

export interface LegacySyncOptions {
  now?: () => number;
  /** One summary line when something changed. */
  log?: (line: string) => void;
}

const auth = (method: IntegrationAuth['method'], secret: string | null = null, extra = {}): IntegrationAuth => ({
  method,
  secret,
  username: null,
  extra,
});

export const fingerprint = (v: unknown): string =>
  createHash('sha256')
    .update(JSON.stringify(v ?? null))
    .digest('hex')
    .slice(0, 32);

/** Registry provider guessed from an external registry's host (§17.44.8). */
export function registryProviderFor(url: string | null): string {
  let host = '';
  try {
    host = url ? new URL(url).hostname.toLowerCase() : '';
  } catch {
    // not a URL: oci
  }
  if (host === 'ghcr.io') return 'ghcr';
  if (['docker.io', 'registry-1.docker.io', 'index.docker.io', 'hub.docker.com'].includes(host)) return 'dockerhub';
  if (host.includes('harbor')) return 'harbor';
  return 'oci';
}

type Effective = ReturnType<typeof resolveConfig>['config'];

interface ProjectView {
  id: string;
  slug: string;
  git_provider: string | null;
  overrides: JsonObject;
}

function effective(global: JsonObject, project?: JsonObject): Effective | null {
  try {
    return resolveConfig({ global, ...(project ? { project } : {}) } as Parameters<typeof resolveConfig>[0]).config;
  } catch {
    return null; // an invalid stored layer: leave its part alone
  }
}

const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

function hasPath(doc: JsonObject, path: string[]): boolean {
  let cur: unknown = doc;
  for (const p of path) {
    if (!isObj(cur) || !(p in cur)) return false;
    cur = cur[p];
  }
  return true;
}

function setPath(doc: JsonObject, path: string[], value: unknown): JsonObject {
  const out = structuredClone(doc);
  let cur: JsonObject = out;
  for (const p of path.slice(0, -1)) {
    if (!isObj(cur[p])) cur[p] = {};
    cur = cur[p] as JsonObject;
  }
  cur[path[path.length - 1]!] = value as JsonObject[string];
  return out;
}

/**
 * Whether the database holds records the migration converts: a project, an account, an added git provider or saved
 * global settings. A fresh install has none (env-made hosts are re-derived from the environment), so the migration needs
 * no backup before it there.
 */
export function hasLegacyRecords(db: MasterDatabase): boolean {
  const { repos } = db;
  const data = repos.config.get()?.data ?? {};
  return (
    db.db.select({ id: projects.id }).from(projects).limit(1).all().length > 0 ||
    repos.accounts.list().length > 0 ||
    legacyGitProviders(db).some((p) => !p.env) ||
    Object.keys(data).length > 0
  );
}

/** The account's own setting follows its record; the row's other settings stay (VM-1176). */
function withoutLegacyKeys(settings: Record<string, unknown>, table: string): Record<string, unknown> {
  const next = { ...settings };
  if (table === 'accounts') delete next.account_kind;
  return next;
}

/**
 * Mirrors the legacy records into integrations and pins the roles; idempotent. Runs synchronously; callers wrap it in
 * a transaction (the data migration does).
 */
export function syncLegacyIntegrations(db: MasterDatabase, opts: LegacySyncOptions = {}): LegacySyncReport {
  const nowIso = () => new Date((opts.now ?? Date.now)()).toISOString();
  const report: LegacySyncReport = { created: [], updated: [], deleted: [], renamed: [], roles: [] };
  const { repos } = db;
  const d = db.db;

  const state = new Map(
    d
      .select()
      .from(integrationLegacyState)
      .all()
      .map((r) => [r.key, r.hash]),
  );
  const setState = (key: string, hash: string) => {
    state.set(key, hash);
    d.insert(integrationLegacyState)
      .values({ key, hash, updated_at: nowIso() })
      .onConflictDoUpdate({ target: integrationLegacyState.key, set: { hash, updated_at: nowIso() } })
      .run();
  };
  const dropState = (key: string) => {
    state.delete(key);
    d.delete(integrationLegacyState).where(eq(integrationLegacyState.key, key)).run();
  };

  const globalData = repos.config.get()?.data ?? {};
  const global = effective(globalData);
  const projectList: ProjectView[] = d
    .select({
      id: projects.id,
      slug: projects.slug,
      git_provider: projects.git_provider,
      overrides: projects.config_overrides,
    })
    .from(projects)
    .all();

  // ── derive the integrations the legacy records describe ──────────────────────
  const derived: Derived[] = [];
  derived.push({
    table: 'builtin',
    key: 'builtin',
    name: 'builtin',
    provider: 'vibemachine',
    kinds: ['git', 'registry'],
    url: null,
    auth: auth('none'),
    settings: {},
    allowed_projects: [],
    enabled: true,
    source: 'builtin',
  });
  derived.push({
    table: 'builtin',
    key: 'webpush',
    name: 'webpush',
    provider: 'webpush',
    kinds: ['notify'],
    url: null,
    auth: auth('none'),
    settings: {},
    allowed_projects: [],
    enabled: true,
    source: 'builtin',
  });

  /** The integration a project's git host is; null = none, or gone. */
  const gitIntegration = (name: string): string | null => {
    if (name === BUILTIN_HOST) return BUILTIN_HOST;
    const row = name === NO_HOST ? undefined : repos.integrations.byName(name);
    return row && row.name === name && gitHostName(row) ? row.name : null;
  };

  // Legacy role values: computed per layer; only a layer that sets the legacy key pins a role there.
  const roleValues: {
    scope: string;
    project?: ProjectView;
    role: 'repo_host' | 'notify';
    value: unknown;
  }[] = [];
  if (global) {
    roleValues.push({ scope: 'global', role: 'notify', value: notifyChannelsOn(global.notifications) });
  }
  for (const p of projectList) {
    const overrides = isObj(p.overrides) ? p.overrides : {};
    // repo_host is pinned per project (projects keep their host, decision 59): `none` → null.
    if (p.git_provider)
      roleValues.push({ scope: p.id, project: p, role: 'repo_host', value: gitIntegration(p.git_provider) });
    if (hasPath(overrides, ['notifications', 'routes'])) {
      const eff = effective(globalData, overrides);
      if (!eff) continue;
      roleValues.push({ scope: p.id, project: p, role: 'notify', value: notifyChannelsOn(eff.notifications) });
    }
  }

  // Notification channels (ntfy, Telegram, Discord, Slack, Matrix, email, webhook) are no legacy records any more:
  // their settings moved onto their rows (Settings v2, VM-1693, `notify-channels-migration.ts`).

  for (const a of repos.accounts.list()) {
    derived.push({
      table: 'accounts',
      key: a.id,
      id: a.id,
      name: a.name,
      provider: a.provider,
      kinds: ['ai'],
      url: null,
      auth: a.secret ? auth('token', a.secret) : auth(a.kind === 'subscription' ? 'device_login' : 'none'),
      settings: { account_kind: a.kind },
      allowed_projects: [...a.allowed_projects],
      enabled: a.enabled,
      source: 'migrated',
    });
  }

  // ── apply ────────────────────────────────────────────────────────────────────
  const rowFor = (table: string, key: string): IntegrationRow | undefined =>
    d
      .select()
      .from(integrations)
      .where(sql`${integrations.migrated_table} = ${table} AND ${integrations.migrated_key} = ${key}`)
      .get();

  const freeName = (wanted: string, self?: string): string => {
    for (let i = 1; ; i++) {
      const name = i === 1 ? wanted : `${wanted.slice(0, 60)}-${i}`;
      const taken = repos.integrations.byName(name);
      if (!taken || taken.id === self) return name;
    }
  };
  const renamed = (row: IntegrationRow, from: string, reason: string) => {
    report.renamed.push({ id: row.id, from, to: row.name });
    repos.events.append({
      type: 'integration.renamed',
      actor: 'system',
      summary: `integration renamed ${from} → ${row.name} (${reason})`,
      data: { id: row.id, name: row.name, provider: row.provider, from, reason },
    });
  };

  const derivedKeys = new Set(derived.map((x) => `${x.table}:${x.key}`));
  /** Role names that follow a rename (VM-2454), applied with the roles below. */
  const roleRenames: ReturnType<typeof swapRoleNames>[] = [];
  for (const x of derived) {
    const key = `row:${x.table}:${x.key}`;
    const hash = fingerprint({ ...x, source: undefined });
    const row = rowFor(x.table, x.key) ?? (x.id ? repos.integrations.get(x.id) : undefined);
    if (!row) {
      // Deleted by the owner through the integrations API: not recreated while the legacy record is unchanged.
      if (state.get(key) === hash) continue;
      const name = freeName(x.name);
      const created = repos.integrations.create({
        ...(x.id ? { id: x.id } : { id: newId() }),
        name,
        provider: x.provider,
        kinds: x.kinds,
        url: x.url,
        auth: x.auth,
        settings: x.settings,
        capabilities: [],
        allowed_projects: x.allowed_projects,
        enabled: x.enabled,
        mcp: { enabled: false },
        health: UNKNOWN_HEALTH,
        source: x.source,
        migrated_table: x.table,
        migrated_key: x.key,
      });
      report.created.push(created.name);
      if (name !== x.name) renamed(created, x.name, 'name taken by another integration');
      setState(key, hash);
      continue;
    }
    if (state.get(key) === hash && row.migrated_table === x.table) continue;
    // The legacy record changed: legacy values win for the fields it describes (a rename too, suffixed on a clash).
    const name = row.name.toLowerCase() === x.name.toLowerCase() ? row.name : freeName(x.name, row.id);
    const next = repos.integrations.update(row.id, {
      ...(name !== row.name ? { name } : {}),
      provider: x.provider,
      kinds: [...new Set([...row.kinds, ...x.kinds])],
      // The built-in row's URL is the address nodes reach its registry by: the row's own (VM-1695).
      url: x.table === 'builtin' ? row.url : x.url,
      auth: x.auth,
      settings: { ...withoutLegacyKeys(row.settings, x.table), ...x.settings },
      allowed_projects: x.allowed_projects,
      enabled: x.table === 'accounts' ? x.enabled : row.enabled,
      migrated_table: x.table,
      migrated_key: x.key,
    })!;
    d.update(integrations).set({ source: x.source }).where(eq(integrations.id, row.id)).run();
    report.updated.push(next.name);
    if (name !== row.name) {
      renamed(next, row.name, 'renamed through the old API');
      roleRenames.push(swapRoleNames(row.name, name));
      renameStepIntegration(repos, row.name, name);
    }
    setState(key, hash);
  }

  // Legacy records that are gone: their migrated rows go too (roles naming them were re-pointed below).
  for (const row of repos.integrations.list()) {
    const t = row.migrated_table;
    if (!t || !(LEGACY_TABLES as readonly string[]).includes(t) || t === 'builtin' || !row.migrated_key) continue;
    if (derivedKeys.has(`${t}:${row.migrated_key}`)) continue;
    repos.integrations.delete(row.id);
    dropState(`row:${t}:${row.migrated_key}`);
    report.deleted.push(row.name);
  }

  // The built-in gitea MCP entry → the MCP toggle of the (default, else first) Gitea, on where any mcp.<mode> enabled it.
  const gitea = giteaMcpToggle(db, global, globalData, projectList);
  if (gitea && state.get(GITEA_MCP_STATE) !== gitea.hash) {
    const row = repos.integrations.get(gitea.id)!;
    repos.integrations.update(row.id, { mcp: { ...row.mcp, enabled: gitea.on, catalog: 'gitea' } });
    report.updated.push(row.name);
    setState(GITEA_MCP_STATE, gitea.hash);
  }

  // ── roles ────────────────────────────────────────────────────────────────────
  // A role is written when its legacy value changed since the last mirror (first run: always), so a role the owner
  // set later through `vibem integration use` stays until the legacy setting changes.
  const nameOf = (v: unknown): unknown => {
    // Integration names may have been suffixed on a clash: map legacy names to the current row names.
    const one = (n: string) => {
      const x = derived.find((r) => r.name === n);
      const row = x ? (rowFor(x.table, x.key) ?? (x.id ? repos.integrations.get(x.id) : undefined)) : undefined;
      return row?.name ?? n;
    };
    if (Array.isArray(v)) return v.filter((n): n is string => typeof n === 'string').map(one);
    return typeof v === 'string' ? one(v) : null;
  };
  let globalDoc = globalData;
  const projectDocs = new Map<string, JsonObject>();
  for (const swap of roleRenames) {
    globalDoc = swap(globalDoc) ?? globalDoc;
    for (const p of projectList) {
      const doc = projectDocs.get(p.id) ?? p.overrides;
      const next = isObj(doc) ? swap(doc) : null;
      if (next) projectDocs.set(p.id, next);
    }
  }
  for (const r of roleValues) {
    const key = `role:${r.scope}:${r.role}`;
    const value = nameOf(r.value);
    const hash = fingerprint(value);
    if (state.get(key) === hash) continue;
    const path = ['integrations', 'roles', r.role];
    if (r.project) {
      const base = projectDocs.get(r.project.id) ?? (isObj(r.project.overrides) ? r.project.overrides : {});
      projectDocs.set(r.project.id, setPath(base, path, value));
      report.roles.push(`${r.project.slug}:${r.role}`);
    } else {
      globalDoc = setPath(globalDoc, path, value);
      report.roles.push(`global:${r.role}`);
    }
    setState(key, hash);
  }
  if (globalDoc !== globalData) repos.config.put(globalDoc);
  for (const [id, doc] of projectDocs) repos.projects.update(id, { config_overrides: doc });

  if (report.created.length || report.updated.length || report.deleted.length || report.roles.length) {
    opts.log?.(
      `integrations mirror: ${report.created.length} created, ${report.updated.length} updated, ${report.deleted.length} removed, roles ${report.roles.join(', ') || 'unchanged'}`,
    );
  }
  return report;
}

const GITEA_MCP_STATE = 'mcp:gitea';

/** Which integration the built-in `gitea` MCP entry belongs to and whether it is on; undefined = none of both. */
function giteaMcpToggle(
  db: MasterDatabase,
  global: Effective | null,
  globalData: JsonObject,
  projectList: readonly Pick<ProjectView, 'overrides'>[],
): { id: string; on: boolean; hash: string } | undefined {
  const entry = db.repos.mcpCatalog.get('gitea');
  if (!entry?.builtin || !global) return undefined;
  const hosts = db.repos.integrations.list().filter((r) => r.provider === 'gitea' && gitHostName(r));
  const target =
    hosts.find((r) => r.name === 'gitea') ??
    hosts.find((r) => r.name === global.integrations.roles.repo_host) ??
    hosts[0];
  if (!target) return undefined;
  const modeLists = (c: Effective | null) => (c ? Object.values(c.mcp as Record<string, string[]>) : []);
  const on =
    entry.enabled &&
    [
      global,
      ...projectList.map((p) =>
        isObj(p.overrides) && 'mcp' in p.overrides ? effective(globalData, p.overrides) : null,
      ),
    ]
      .flatMap(modeLists)
      .some((list) => list.includes('gitea'));
  return { id: target.id, on, hash: fingerprint([target.id, on]) };
}

/** Takes the gitea MCP toggle as it is on its row now: only a later change of the catalog or the modes writes it. */
export function keepGiteaMcpToggle(db: MasterDatabase): void {
  const globalData = db.repos.config.get()?.data ?? {};
  const projectList = db.db.select({ overrides: projects.config_overrides }).from(projects).all();
  const toggle = giteaMcpToggle(db, effective(globalData), globalData, projectList);
  if (!toggle) return;
  db.db
    .insert(integrationLegacyState)
    .values({ key: GITEA_MCP_STATE, hash: toggle.hash, updated_at: new Date().toISOString() })
    .onConflictDoNothing()
    .run();
}

/** Writes the global `repo_host` role: the git host of new projects (an integration's name, or `none`). */
export function setGlobalRepoHost(db: MasterDatabase, name: string): void {
  db.repos.config.put(setPath(db.repos.config.get()?.data ?? {}, ['integrations', 'roles', 'repo_host'], name));
}
