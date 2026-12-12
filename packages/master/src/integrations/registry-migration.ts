/**
 * The registry setting → the `registry` role and its integration row (Settings v2, VM-1695; parent VM-1691).
 *
 * Until VM-1695 `registry.*` (kind, provider, url, namespace, username, secret, pull_secret) decided the registry and
 * the legacy mirror (VM-819) derived the role and an external registry's row from it, carrying only part of the values.
 * Settings v2 drops the keys: the role names the row and the row holds the values ({@link registryOfRow}). This data
 * migration reads each **raw** stored layer once (the effective config no longer has `registry`, so it runs before the
 * config sweep that drops the keys with a notice) and puts what the layer meant onto rows and its role:
 *
 * - `none` → the role null;
 * - `builtin` → the built-in row; the global layer's `url`/`namespace` go onto it (address nodes reach it by,
 *   namespace); a project whose own address or namespace differs gets a `registry-<slug>` built-in row of its own;
 * - `gitea` → the Gitea provider's git row gains the registry kind; the global layer's namespace, login, registry
 *   token and pull token go onto it (`settings.registry_namespace`, `auth.username`, `auth.extra.registry`,
 *   `auth.extra.pull_secret`); a project whose own values differ gets a `registry-<slug>` Gitea registry row
 *   (`settings.git_provider`);
 * - `external` → the row the mirror made (`registry`, `registry-<slug>`; created when missing) with the URL, login,
 *   secrets and namespace — or the row the layer's role already names when it means the same registry (a GitLab row).
 *
 * The mirrored registry rows are detached (`migrated_table`/`migrated_key` cleared): the mirror derives no registry rows
 * any more and would delete them otherwise. Idempotent: a rerun updates the same rows to the same values; once the
 * sweep dropped the keys it finds nothing to move.
 */
import type { JsonObject } from '@vibem/shared';
import { like, or, eq } from 'drizzle-orm';
import type { MasterDatabase } from '../db/index.js';
import { newId } from '../db/ids.js';
import { UNKNOWN_HEALTH, type IntegrationRow } from '../db/repositories/integrations.js';
import { integrationLegacyState, projects } from '../db/schema.js';
import { registryOfRow, type RegistrySetting } from '../registry/of-row.js';
import { registryProviderFor } from './legacy.js';

/** Id of the data migration (`vibem-master migrate status`). */
export const REGISTRY_MIGRATION_ID = 'VM-1695-registry';

const KINDS = ['builtin', 'none', 'gitea', 'external'] as const;
const KEYS = ['kind', 'provider', 'url', 'namespace', 'username', 'secret', 'pull_secret'] as const;

const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const trimUrl = (v: unknown): string | null => str(v)?.replace(/\/+$/, '') ?? null;

/** The `registry.*` keys a stored layer sets (the retired `prebuild_node_images` is none of them). */
function storedKeys(layer: unknown): JsonObject | null {
  const r = isObj(layer) ? layer.registry : undefined;
  if (!isObj(r)) return null;
  const own = Object.fromEntries(Object.entries(r).filter(([k]) => (KEYS as readonly string[]).includes(k)));
  return Object.keys(own).length ? own : null;
}

/** A layer's registry over the one below it (default: the built-in registry), key by key as config layers merge. */
function settingOf(layer: JsonObject, below: RegistrySetting): RegistrySetting {
  const pick = <K extends (typeof KEYS)[number]>(k: K, map: (v: unknown) => string | null) =>
    k in layer ? map(layer[k]) : below[k];
  const kind = str(layer.kind);
  return {
    kind: kind && (KINDS as readonly string[]).includes(kind) ? (kind as RegistrySetting['kind']) : below.kind,
    provider: pick('provider', str),
    url: pick('url', trimUrl),
    namespace: pick('namespace', str),
    username: pick('username', str),
    secret: pick('secret', str),
    pull_secret: pick('pull_secret', str),
  };
}

const DEFAULT: RegistrySetting = {
  kind: 'builtin',
  provider: null,
  url: null,
  namespace: null,
  username: null,
  secret: null,
  pull_secret: null,
};

const slugOf = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'project';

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

const roleOf = (layer: JsonObject): unknown => {
  const roles = isObj(layer.integrations) && isObj(layer.integrations.roles) ? layer.integrations.roles : {};
  return roles.registry;
};

/** The keys that decide a registry of each kind (the built-in one mints its own logins). */
const DECIDING: Readonly<Record<RegistrySetting['kind'], readonly (keyof RegistrySetting)[]>> = {
  none: [],
  builtin: ['url', 'namespace'],
  gitea: ['provider', 'namespace', 'username', 'secret', 'pull_secret'],
  external: ['url', 'namespace', 'username', 'secret', 'pull_secret'],
};

/** Whether two settings name the same registry with the same login (what decides pushes and pulls). */
const same = (a: RegistrySetting | undefined, b: RegistrySetting): boolean =>
  !!a && a.kind === b.kind && DECIDING[b.kind].every((k) => (a[k] ?? null) === (b[k] ?? null));

export interface RegistryMigrationReport {
  created: string[];
  updated: string[];
  detached: string[];
  /** Roles written: `global`, `<project slug>`. */
  roles: string[];
}

interface ProjectView {
  id: string;
  slug: string;
  overrides: JsonObject;
}

function projectList(db: MasterDatabase): ProjectView[] {
  return db.db
    .select({ id: projects.id, slug: projects.slug, overrides: projects.config_overrides })
    .from(projects)
    .all()
    .map((p) => ({ id: p.id, slug: p.slug, overrides: isObj(p.overrides) ? p.overrides : {} }));
}

const mirroredRegistry = (r: IntegrationRow): boolean =>
  r.migrated_table === 'config' && (r.migrated_key === 'registry' || r.migrated_key?.startsWith('registry:') === true);

/** Whether a stored layer holds `registry.*` or a registry row is still mirrored from one. */
export function registryMigrationNeeded(db: MasterDatabase): boolean {
  return (
    !!storedKeys(db.repos.config.get()?.data ?? {}) ||
    projectList(db).some((p) => !!storedKeys(p.overrides)) ||
    db.repos.integrations.list().some(mirroredRegistry)
  );
}

/**
 * Moves the stored `registry.*` of every layer onto rows and the layer's `registry` role, and detaches the mirrored
 * registry rows. Synchronous; callers wrap it in a transaction (the data migration does).
 */
export function migrateRegistry(db: MasterDatabase): RegistryMigrationReport {
  const { repos } = db;
  const report: RegistryMigrationReport = { created: [], updated: [], detached: [], roles: [] };
  const touched = (name: string) => {
    if (!report.updated.includes(name) && !report.created.includes(name)) report.updated.push(name);
  };

  const freeName = (base: string): string => {
    const taken = new Set(repos.integrations.list().map((r) => r.name.toLowerCase()));
    if (!taken.has(base)) return base;
    for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
  };

  /** The row of a mirror key, else the row of `name` this migration made before (a rerun). */
  const rowFor = (key: string, name: string, provider: string): IntegrationRow | undefined => {
    const rows = repos.integrations.list();
    return (
      rows.find((r) => r.migrated_table === 'config' && r.migrated_key === key) ??
      rows.find((r) => r.name === name && r.provider === provider && r.kinds.includes('registry'))
    );
  };

  /** Creates or updates a registry row of the migration's own; answers its name. */
  const upsert = (
    key: string,
    name: string,
    values: Pick<IntegrationRow, 'provider' | 'url' | 'auth' | 'settings'> & { allowed_projects: string[] },
  ): string => {
    const row = rowFor(key, name, values.provider);
    if (row) {
      repos.integrations.update(row.id, {
        provider: values.provider,
        kinds: [...new Set([...row.kinds, 'registry' as const])],
        url: values.url,
        auth: values.auth,
        settings: { ...row.settings, ...values.settings },
        migrated_table: null,
        migrated_key: null,
      });
      touched(row.name);
      return row.name;
    }
    const created = repos.integrations.create({
      id: newId(),
      name: freeName(name),
      provider: values.provider,
      kinds: ['registry'],
      url: values.url,
      auth: values.auth,
      settings: values.settings,
      capabilities: [],
      allowed_projects: values.allowed_projects,
      enabled: true,
      mcp: { enabled: false },
      health: UNKNOWN_HEALTH,
      source: 'migrated',
      migrated_table: null,
      migrated_key: null,
    });
    report.created.push(created.name);
    return created.name;
  };

  const builtinRow = (): IntegrationRow => {
    const rows = repos.integrations.list();
    const found =
      rows.find((r) => r.migrated_table === 'builtin' && r.migrated_key === 'builtin') ??
      rows.find((r) => r.source === 'builtin' && r.provider === 'vibemachine');
    if (found) return found;
    // The owner deleted it, or the mirror never ran: the mirror's row (it keeps the URL and settings from now on).
    const created = repos.integrations.create({
      id: newId(),
      name: freeName('builtin'),
      provider: 'vibemachine',
      kinds: ['git', 'registry'],
      url: null,
      auth: { method: 'none', username: null, secret: null, extra: {} },
      settings: {},
      capabilities: [],
      allowed_projects: [],
      enabled: true,
      mcp: { enabled: false },
      health: UNKNOWN_HEALTH,
      source: 'builtin',
      migrated_table: 'builtin',
      migrated_key: 'builtin',
    });
    report.created.push(created.name);
    return created;
  };

  const giteaRow = (provider: string | null): IntegrationRow | undefined => {
    const providers = repos.gitProviders.list();
    const entry = provider
      ? providers.find((p) => p.name === provider)
      : (providers.find((p) => p.is_default && p.kind === 'gitea') ?? providers.find((p) => p.kind === 'gitea'));
    if (!entry || entry.kind !== 'gitea') return undefined;
    return repos.integrations
      .list()
      .find((r) => r.migrated_table === 'git_providers' && r.migrated_key === entry.name && r.provider === 'gitea');
  };

  /** The role a layer's registry gives; `project` undefined = the global layer (its values go onto shared rows). */
  const apply = (r: RegistrySetting, currentRole: unknown, project?: ProjectView): string | null => {
    if (r.kind === 'none') return null;
    if (r.kind === 'builtin') {
      const row = builtinRow();
      if (!project) {
        const settings = { ...row.settings };
        if (r.namespace) settings.namespace = r.namespace;
        else delete settings.namespace;
        repos.integrations.update(row.id, { url: r.url, settings });
        touched(row.name);
        return row.name;
      }
      if (same(registryOfRow(repos.integrations.get(row.id) ?? row), r)) return row.name;
      return upsert(`registry:${project.id}`, `registry-${slugOf(project.slug)}`, {
        provider: 'vibemachine',
        url: r.url,
        auth: { method: 'none', username: null, secret: null, extra: {} },
        settings: r.namespace ? { namespace: r.namespace } : {},
        allowed_projects: [project.id],
      });
    }
    if (r.kind === 'gitea') {
      const git = giteaRow(r.provider);
      // No such Gitea (any more): the role keeps naming it, so the registry answers why instead of silently none.
      if (!git) return r.provider;
      if (!project) {
        const owner = str(git.settings.owner);
        const settings = { ...git.settings };
        if (r.namespace && r.namespace !== owner) settings.registry_namespace = r.namespace;
        else delete settings.registry_namespace;
        const extra = { ...git.auth.extra };
        if (r.secret && r.secret !== git.auth.secret) extra.registry = r.secret;
        else delete extra.registry;
        if (r.pull_secret) extra.pull_secret = r.pull_secret;
        else delete extra.pull_secret;
        repos.integrations.update(git.id, {
          kinds: [...new Set([...git.kinds, 'registry' as const])],
          settings,
          auth: { ...git.auth, username: r.username, extra },
        });
        touched(git.name);
        return git.name;
      }
      const shared = registryOfRow(repos.integrations.get(git.id) ?? git);
      const ownValues = { ...r, provider: git.migrated_key };
      const sharedValues = shared && {
        ...shared,
        namespace: shared.namespace ?? str(git.settings.owner),
        secret: shared.secret ?? git.auth.secret,
      };
      const resolved = {
        ...ownValues,
        namespace: r.namespace ?? str(git.settings.owner),
        secret: r.secret ?? git.auth.secret,
      };
      if (same(sharedValues, resolved) && git.kinds.includes('registry')) return git.name;
      return upsert(`registry:${project.id}`, `registry-${slugOf(project.slug)}`, {
        provider: 'gitea',
        url: git.url,
        auth: {
          method: r.secret ? 'basic' : 'none',
          username: r.username,
          secret: r.secret,
          extra: r.pull_secret ? { pull_secret: r.pull_secret } : {},
        },
        settings: { git_provider: git.migrated_key!, ...(r.namespace ? { namespace: r.namespace } : {}) },
        allowed_projects: [project.id],
      });
    }
    // external: the row the layer's role names already when it means the same registry (a GitLab row, VM-837).
    const named = typeof currentRole === 'string' ? repos.integrations.byName(currentRole) : undefined;
    if (named && same(registryOfRow(named), { ...r, provider: null })) return named.name;
    return upsert(
      project ? `registry:${project.id}` : 'registry',
      project ? `registry-${slugOf(project.slug)}` : 'registry',
      {
        provider: registryProviderFor(r.url),
        url: r.url,
        auth: {
          method: r.secret ? 'basic' : 'none',
          username: r.username,
          secret: r.secret,
          extra: r.pull_secret ? { pull_secret: r.pull_secret } : {},
        },
        settings: r.namespace ? { namespace: r.namespace } : {},
        allowed_projects: project ? [project.id] : [],
      },
    );
  };

  const globalData = (repos.config.get()?.data ?? {}) as JsonObject;
  const globalKeys = storedKeys(globalData);
  const globalSetting = globalKeys ? settingOf(globalKeys, DEFAULT) : DEFAULT;
  if (globalKeys) {
    const role = apply(globalSetting, roleOf(globalData));
    if (roleOf(globalData) !== role) {
      repos.config.put(setPath(globalData, ['integrations', 'roles', 'registry'], role));
      report.roles.push('global');
    }
  }
  for (const p of projectList(db)) {
    const own = storedKeys(p.overrides);
    if (!own) continue;
    const role = apply(settingOf(own, globalSetting), roleOf(p.overrides), p);
    if (roleOf(p.overrides) !== role) {
      repos.projects.update(p.id, {
        config_overrides: setPath(p.overrides, ['integrations', 'roles', 'registry'], role),
      });
      report.roles.push(p.slug);
    }
  }

  // Mirrored rows no layer named any more (a project's registry the owner cleared): kept, but no longer mirrored.
  for (const row of repos.integrations.list().filter(mirroredRegistry)) {
    repos.integrations.update(row.id, { migrated_table: null, migrated_key: null });
    report.detached.push(row.name);
  }
  // The mirror's fingerprints of the registry rows and roles: nothing derives them any more.
  db.db
    .delete(integrationLegacyState)
    .where(
      or(
        eq(integrationLegacyState.key, 'row:config:registry'),
        like(integrationLegacyState.key, 'row:config:registry:%'),
        like(integrationLegacyState.key, 'role:%:registry'),
      ),
    )
    .run();
  return report;
}
