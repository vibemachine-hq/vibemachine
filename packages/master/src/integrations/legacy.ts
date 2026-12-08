/**
 * The integrations migration and its legacy mirror (task VM-819, SPEC §17.44.8).
 *
 * Git providers, the registry setting, notification channels, accounts and the built-in `gitea` MCP entry become
 * integration rows (`source` builtin / env / migrated, `migrated_from {table, key}`), and the legacy settings pin the
 * project roles (`integrations.roles.*`). Until the adapters move (M14–M17) the platform still runs on the legacy
 * records — runs, merges, registry pushes, notifications and account selection read them exactly as before — so this
 * module also keeps the rows in step with them: the master calls {@link syncLegacyIntegrations} at start and after
 * every write through the old paths (`/git/providers*`, `/accounts*`, config).
 *
 * Idempotent: rows are matched by `migrated_from`; each legacy record's (and each pinned role's) fingerprint is kept in
 * `integration_legacy_state`, and a value is re-applied only when its legacy source changed. So a rerun is a no-op,
 * edits made through the integrations API stay, and a migrated row the owner deleted is not recreated while its legacy
 * record stays the same. Old tables and config keys are never dropped here (rollback = previous binary + backup).
 */
import { createHash } from 'node:crypto';
import { type IntegrationAuth, type IntegrationKind, type JsonObject, resolveConfig } from '@vibem/shared';
import { eq, sql } from 'drizzle-orm';
import type { MasterDatabase } from '../db/index.js';
import { newId } from '../db/ids.js';
import { UNKNOWN_HEALTH, type IntegrationRow } from '../db/repositories/integrations.js';
import { integrationLegacyState, integrations, projects } from '../db/schema.js';

/** Id of the data migration (`vibem-master migrate status`). */
export const INTEGRATIONS_MIGRATION_ID = 'VM-819-integrations';

/** `migrated_from.table` values this mirror owns. */
export const LEGACY_TABLES = ['builtin', 'git_providers', 'accounts', 'config'] as const;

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
  /**
   * Undefined = the legacy record has no allowed projects (a git provider): they live on the mirrored row, which the
   * mirror keeps (VM-1358; before, every sync reset a git integration to every project).
   */
  allowed_projects: string[] | undefined;
  enabled: boolean;
  source: IntegrationRow['source'];
  /** The MCP-for-agents toggle (the built-in `gitea` catalog entry, §17.44.6); undefined = leave as is. */
  mcp?: { enabled: boolean; catalog?: string };
}

export interface LegacySyncReport {
  created: string[];
  updated: string[];
  deleted: string[];
  /** Name clashes resolved with a suffix (§17.44.1), recorded as `integration.renamed`. */
  renamed: { id: string; from: string; to: string }[];
  /** Roles written: `global:repo_host`, `<project slug>:registry`, … */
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

const slugOf = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'project';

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

/** Legacy registry settings → what the registry role names (`ref`) and the rows it needs. */
interface RegistryView {
  kind: string;
  provider: string | null;
  url: string | null;
  namespace: string | null;
  username: string | null;
  secret: string | null;
  pull_secret: string | null;
}

const registryOf = (c: Effective): RegistryView => {
  const r = c.registry as unknown as RegistryView;
  return {
    kind: r.kind,
    provider: r.provider ?? null,
    url: r.url ?? null,
    namespace: r.namespace ?? null,
    username: r.username ?? null,
    secret: r.secret ?? null,
    pull_secret: r.pull_secret ?? null,
  };
};

/**
 * Whether the database holds records the migration converts: a project, an account, an added git provider or saved
 * global settings. A fresh install has none (env-made providers are re-derived from the environment), so the
 * migration needs no backup before it there.
 */
export function hasLegacyRecords(db: MasterDatabase): boolean {
  const { repos } = db;
  const data = repos.config.get()?.data ?? {};
  return (
    db.db.select({ id: projects.id }).from(projects).limit(1).all().length > 0 ||
    repos.accounts.list().length > 0 ||
    repos.gitProviders.list().some((p) => !p.env) ||
    Object.keys(data).length > 0
  );
}

/**
 * Settings a legacy record owns (VM-1176): they follow the record, so one it dropped (an owner cleared on the Git
 * providers panel) leaves the row too; the row's other settings stay.
 */
const LEGACY_SETTING_KEYS: Readonly<Record<string, readonly string[]>> = {
  git_providers: ['owner', 'registry_namespace'],
  accounts: ['account_kind'],
};

function withoutLegacyKeys(settings: Record<string, unknown>, table: string): Record<string, unknown> {
  const next = { ...settings };
  for (const k of LEGACY_SETTING_KEYS[table] ?? []) delete next[k];
  return next;
}

/**
 * A changed legacy record's auth on its row: a git provider record holds only the token secret, so the row keeps what
 * it has beside it (VM-1159/VM-1210) — GitHub App auth (`app`, the record's secret being the App's key) and the extra
 * secrets.
 */
function keptAuth(current: IntegrationAuth, x: { table: string; auth: IntegrationAuth }): IntegrationAuth {
  if (x.table !== 'git_providers') return x.auth;
  return {
    ...x.auth,
    method: current.method === 'app' && x.auth.secret ? 'app' : x.auth.method,
    extra: { ...current.extra, ...x.auth.extra },
  };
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

  const providers = repos.gitProviders.list();
  const gitDerived = new Map<string, Derived>();
  for (const p of providers) {
    if (p.kind === 'none' || p.kind === 'builtin') continue; // `none` is no integration; builtin is the row above
    if (p.kind === 'plugin' && !/^[a-z][a-z0-9-]{0,31}$/.test(p.name)) continue;
    const provider = p.kind === 'plugin' ? p.name : p.kind;
    const row: Derived = {
      table: 'git_providers',
      key: p.name,
      name: p.name,
      provider,
      kinds: ['git'],
      url: p.url,
      auth: p.token_secret ? auth('token', p.token_secret) : auth('none'),
      settings: p.owner ? { owner: p.owner } : {},
      allowed_projects: undefined, // kept on the row (VM-1358)
      enabled: true,
      source: p.env ? 'env' : 'migrated',
    };
    gitDerived.set(p.name, row);
    derived.push(row);
  }
  const defaultProvider = providers.find((p) => p.is_default)?.name ?? null;
  const gitIntegration = (name: string | null): string | null => {
    if (!name || name === 'none') return null;
    if (name === 'builtin') return 'builtin';
    return gitDerived.has(name) ? name : null;
  };

  // Registry (§17.44.8): builtin → builtin; gitea → that provider gains `registry`; external → `registry[-<slug>]`.
  const registryRef = (r: RegistryView, project?: ProjectView): string | null => {
    if (r.kind === 'builtin') return 'builtin';
    if (r.kind === 'none') return null;
    if (r.kind === 'gitea') {
      const name = r.provider ?? defaultProvider;
      const git = name ? gitDerived.get(name) : undefined;
      if (!git) return null;
      if (!git.kinds.includes('registry')) git.kinds = [...git.kinds, 'registry'];
      if (!project) {
        // Registry values that differ from the git ones become its registry settings/auth.
        if (r.namespace && r.namespace !== git.settings.owner) git.settings.registry_namespace = r.namespace;
        if (r.username) git.auth = { ...git.auth, username: r.username };
        if (r.secret && r.secret !== git.auth.secret)
          git.auth = { ...git.auth, extra: { ...git.auth.extra, registry: r.secret } };
        if (r.pull_secret) git.auth = { ...git.auth, extra: { ...git.auth.extra, pull_secret: r.pull_secret } };
      }
      return git.name;
    }
    // external
    const name = project ? `registry-${slugOf(project.slug)}` : 'registry';
    const extra: Record<string, string> = {};
    if (r.pull_secret) extra.pull_secret = r.pull_secret;
    derived.push({
      table: 'config',
      key: project ? `registry:${project.id}` : 'registry',
      name,
      provider: registryProviderFor(r.url),
      kinds: ['registry'],
      url: r.url ? r.url.replace(/\/+$/, '') : null,
      auth: { method: r.secret ? 'basic' : 'none', secret: r.secret, username: r.username, extra },
      settings: r.namespace ? { namespace: r.namespace } : {},
      allowed_projects: project ? [project.id] : [],
      enabled: true,
      source: 'migrated',
    });
    return name;
  };

  // Legacy role values: computed per layer; only a layer that sets the legacy key pins a role there.
  const roleValues: {
    scope: string;
    project?: ProjectView;
    role: 'repo_host' | 'registry' | 'notify';
    value: unknown;
  }[] = [];
  if (global) {
    roleValues.push({ scope: 'global', role: 'repo_host', value: gitIntegration(defaultProvider) });
    roleValues.push({ scope: 'global', role: 'registry', value: registryRef(registryOf(global)) });
    roleValues.push({ scope: 'global', role: 'notify', value: [...global.notifications.channels] });
  }
  for (const p of projectList) {
    const overrides = isObj(p.overrides) ? p.overrides : {};
    // repo_host is pinned per project (projects keep their provider, decision 59): `none` → null.
    if (p.git_provider)
      roleValues.push({ scope: p.id, project: p, role: 'repo_host', value: gitIntegration(p.git_provider) });
    if (hasPath(overrides, ['registry']) || hasPath(overrides, ['notifications', 'channels'])) {
      const eff = effective(globalData, overrides);
      if (!eff) continue;
      if (hasPath(overrides, ['registry'])) {
        roleValues.push({ scope: p.id, project: p, role: 'registry', value: registryRef(registryOf(eff), p) });
      }
      if (hasPath(overrides, ['notifications', 'channels'])) {
        roleValues.push({ scope: p.id, project: p, role: 'notify', value: [...eff.notifications.channels] });
      }
    }
  }

  if (global) {
    // Notification channels: ntfy / telegram rows when configured or enabled on any layer (same names, so routes and
    // allow_approvals_channels keep working).
    const usedChannels = new Set(
      roleValues.flatMap((r) => (r.role === 'notify' && Array.isArray(r.value) ? r.value : [])),
    );
    const n = global.notifications;
    if (usedChannels.has('ntfy') || n.ntfy.topic) {
      derived.push({
        table: 'config',
        key: 'notifications.ntfy',
        name: 'ntfy',
        provider: 'ntfy',
        kinds: ['notify'],
        url: n.ntfy.server.replace(/\/+$/, ''),
        auth: n.ntfy.token_secret ? auth('token', n.ntfy.token_secret) : auth('none'),
        settings: n.ntfy.topic ? { topic: n.ntfy.topic } : {},
        allowed_projects: [],
        enabled: true,
        source: 'migrated',
      });
    }
    if (usedChannels.has('telegram') || n.telegram.bot_token_secret) {
      derived.push({
        table: 'config',
        key: 'notifications.telegram',
        name: 'telegram',
        provider: 'telegram',
        kinds: ['notify'],
        url: null,
        auth: n.telegram.bot_token_secret ? auth('token', n.telegram.bot_token_secret) : auth('none'),
        settings: n.telegram.chat_id ? { chat_id: n.telegram.chat_id } : {},
        allowed_projects: [],
        enabled: true,
        source: 'migrated',
      });
    }
    if (usedChannels.has('discord') || n.discord.secret) {
      derived.push({
        table: 'config',
        key: 'notifications.discord',
        name: 'discord',
        provider: 'discord',
        kinds: ['notify'],
        url: null,
        auth: n.discord.secret ? auth('token', n.discord.secret) : auth('none'),
        settings: n.discord.channel_id ? { channel_id: n.discord.channel_id } : {},
        allowed_projects: [],
        enabled: true,
        source: 'migrated',
      });
    }
    // Slack and Matrix (VM-840): same pattern; Slack's app token (Socket Mode buttons) is the extra `app_token`.
    if (usedChannels.has('slack') || n.slack.secret) {
      derived.push({
        table: 'config',
        key: 'notifications.slack',
        name: 'slack',
        provider: 'slack',
        kinds: ['notify'],
        url: null,
        auth: n.slack.secret
          ? auth('token', n.slack.secret, n.slack.app_token_secret ? { app_token: n.slack.app_token_secret } : {})
          : auth('none'),
        settings: n.slack.channel_id ? { channel_id: n.slack.channel_id } : {},
        allowed_projects: [],
        enabled: true,
        source: 'migrated',
      });
    }
    if (usedChannels.has('matrix') || n.matrix.token_secret) {
      derived.push({
        table: 'config',
        key: 'notifications.matrix',
        name: 'matrix',
        provider: 'matrix',
        kinds: ['notify'],
        url: n.matrix.homeserver?.replace(/\/+$/, '') ?? null,
        auth: n.matrix.token_secret ? auth('token', n.matrix.token_secret) : auth('none'),
        settings: n.matrix.room ? { room: n.matrix.room } : {},
        allowed_projects: [],
        enabled: true,
        source: 'migrated',
      });
    }
    // Email and the signed webhook (VM-841).
    if (usedChannels.has('smtp') || n.smtp.server) {
      derived.push({
        table: 'config',
        key: 'notifications.smtp',
        name: 'smtp',
        provider: 'smtp',
        kinds: ['notify'],
        url: n.smtp.server?.replace(/\/+$/, '') ?? null,
        auth:
          n.smtp.username && n.smtp.password_secret
            ? { method: 'basic', secret: n.smtp.password_secret, username: n.smtp.username, extra: {} }
            : auth('none'),
        settings: {
          ...(n.smtp.from ? { from: n.smtp.from } : {}),
          ...(n.smtp.to.length ? { to: [...n.smtp.to] } : {}),
          ...(n.smtp.security ? { security: n.smtp.security } : {}),
          ...(n.smtp.allow_self_signed ? { allow_self_signed: true } : {}),
        },
        allowed_projects: [],
        enabled: true,
        source: 'migrated',
      });
    }
    if (usedChannels.has('webhook') || n.webhook.url) {
      derived.push({
        table: 'config',
        key: 'notifications.webhook',
        name: 'webhook',
        provider: 'webhook',
        kinds: ['notify'],
        url: n.webhook.url,
        auth: n.webhook.secret ? auth('token', n.webhook.secret) : auth('none'),
        settings: {},
        allowed_projects: [],
        enabled: true,
        source: 'migrated',
      });
    }
  }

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

  // The built-in gitea MCP entry → the Gitea integration's MCP toggle, on where any mcp.<mode> enabled it.
  const giteaMcp = repos.mcpCatalog.get('gitea');
  if (giteaMcp?.builtin && global) {
    const modeLists = (c: Effective | null) => (c ? Object.values(c.mcp as Record<string, string[]>) : []);
    const on =
      giteaMcp.enabled &&
      [
        global,
        ...projectList.map((p) =>
          isObj(p.overrides) && 'mcp' in p.overrides ? effective(globalData, p.overrides) : null,
        ),
      ]
        .flatMap(modeLists)
        .some((list) => list.includes('gitea'));
    const target =
      gitDerived.get('gitea')?.provider === 'gitea'
        ? gitDerived.get('gitea')
        : defaultProvider && gitDerived.get(defaultProvider)?.provider === 'gitea'
          ? gitDerived.get(defaultProvider)
          : [...gitDerived.values()].find((g) => g.provider === 'gitea');
    if (target) target.mcp = { enabled: on, catalog: 'gitea' };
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

  // A git provider renamed through the old API keeps its integration (and id): follow `git_provider.renamed`.
  const derivedKeys = new Set(derived.map((x) => `${x.table}:${x.key}`));
  for (const row of repos.integrations.list()) {
    if (
      row.migrated_table !== 'git_providers' ||
      !row.migrated_key ||
      derivedKeys.has(`git_providers:${row.migrated_key}`)
    )
      continue;
    let current = row.migrated_key;
    for (let hops = 0; hops < 20 && !gitDerived.has(current); hops++) {
      const from = current;
      const hit = repos.events
        .list({ type: 'git_provider.renamed', limit: 200 })
        .find((e) => (e.data as { from?: unknown }).from === from);
      const to = (hit?.data as { name?: unknown } | undefined)?.name;
      if (typeof to !== 'string') break;
      current = to;
    }
    if (current !== row.migrated_key && gitDerived.has(current) && !rowFor('git_providers', current)) {
      const oldKey = `row:git_providers:${row.migrated_key}`;
      d.update(integrations).set({ migrated_key: current }).where(eq(integrations.id, row.id)).run();
      if (state.has(oldKey)) dropState(oldKey);
    }
  }

  for (const x of derived) {
    const key = `row:${x.table}:${x.key}`;
    // Hashed as before VM-1358 (allowed projects `[]`, same key order), so a git row's mirror state stays valid.
    const hash = fingerprint({ ...x, allowed_projects: x.allowed_projects ?? [], source: undefined });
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
        allowed_projects: x.allowed_projects ?? [],
        enabled: x.enabled,
        mcp: x.mcp ?? { enabled: false },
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
      url: x.url,
      auth: keptAuth(row.auth, x),
      settings: { ...withoutLegacyKeys(row.settings, x.table), ...x.settings },
      allowed_projects: x.allowed_projects ?? row.allowed_projects,
      enabled: x.table === 'accounts' ? x.enabled : row.enabled,
      ...(x.mcp ? { mcp: { ...row.mcp, ...x.mcp } } : {}),
      migrated_table: x.table,
      migrated_key: x.key,
    })!;
    d.update(integrations).set({ source: x.source }).where(eq(integrations.id, row.id)).run();
    report.updated.push(next.name);
    if (name !== row.name) renamed(next, row.name, 'renamed through the old API');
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

/**
 * Whether a global role still holds the value the legacy settings gave it at the last mirror (true = nothing to write
 * back); false = the owner changed the role since (task VM-819, {@link LegacyBridge.rolesToLegacy}).
 */
export function roleMatchesLegacy(db: MasterDatabase, role: string, value: unknown): boolean {
  const row = db.db
    .select()
    .from(integrationLegacyState)
    .where(eq(integrationLegacyState.key, `role:global:${role}`))
    .get();
  return !row || row.hash === fingerprint(value);
}
