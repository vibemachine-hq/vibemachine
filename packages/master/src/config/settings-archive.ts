/**
 * Master settings export / import (task VM-1543, SPEC §17.16.1): what a new install needs besides its projects
 * (project archives) and its vault (the secrets file) — the global config layer, the integrations (git providers, AI
 * accounts with their order and colours, notification channels, MCP, …), global prompts, skills, MCP servers,
 * automations, schedules and pipelines, and the nodes' settings. Secret values never travel, only names.
 *
 * Import creates what this master lacks and keeps what it has: a row whose name exists here stays as it is (`exists`),
 * a global prompt with another body gets a new version (`updated`), a node's settings apply to the node of that name
 * once it has joined. Integrations go through the integration service (its checks, its legacy records): one whose
 * secret is missing here cannot be created (`skipped`, import the secrets file first and import again), one restricted
 * to projects not here yet arrives disabled with the projects that are. Imported pipelines arrive disabled like
 * project ones (VM-1541). The config merges into this master's (the archive wins per key); danger switches never travel.
 */
import { and, eq, getTableColumns, isNull } from 'drizzle-orm';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import {
  SETTINGS_ARCHIVE_ENTITIES,
  SETTINGS_ARCHIVE_FORMAT,
  SETTINGS_ARCHIVE_VERSION,
  SETTINGS_CONFIG_REFUSED,
  VERSION,
  migrateConfigLayer,
  parseExternalSecretRef,
  storedAsPatch,
  type Integration,
  type IntegrationCreate,
  type JsonObject,
  type SettingsArchive,
  type SettingsArchiveEntity,
  type SettingsImportItem,
  type SettingsImportResult,
} from '@vibem/shared';
import { dangerDroppedNote, withoutDangerKeys } from '../auth/presets.js';
import { currentNodeModeFields } from '../nodes/run-modes-migration.js';
import { migrationState, type MasterDatabase } from '../db/index.js';
import * as t from '../db/schema.js';
import type { EventBus } from '../events/bus.js';
import type { IntegrationService } from '../integrations/service.js';
import { pipelineSecrets } from '../projects/export.js';
import { configChanges, deepMerge, NEVER_FIRED } from '../projects/import.js';
import { splitRuleExtras } from '../prompts/rules-migration.js';
import type { PromptService } from '../prompts/service.js';
import type { ConfigService } from './service.js';

type Row = Record<string, unknown>;

/** `{{secret:NAME}}` references in config, MCP env/headers, … */
const SECRET_REF = /\{\{secret:([A-Za-z0-9_.-]+)\}\}/g;
/** Node fields that travel (the owner's settings; state, capacity and heartbeats are the node's own). */
const NODE_FIELDS = ['labels', 'taints', 'work_windows', 'resources', 'settings'] as const;
/** Account fields the integration does not carry (VM-1543): pool order, colour, plan. */
const ACCOUNT_FIELDS = ['priority', 'color', 'plan', 'plan_source'] as const;

export interface SettingsArchiverOptions {
  db: Pick<MasterDatabase, 'db' | 'sqlite' | 'repos' | 'transaction'>;
  integrations: Pick<IntegrationService, 'list' | 'create' | 'patch'>;
  config: Pick<ConfigService, 'patchGlobal'>;
  prompts: Pick<PromptService, 'put'>;
  secrets?: { get(name: string): unknown };
  events?: EventBus;
  newId: () => string;
  now?: () => string;
}

export class SettingsArchiver {
  constructor(private readonly opts: SettingsArchiverOptions) {}

  export(actor = 'system'): SettingsArchive {
    const { db, repos } = this.opts.db;
    const slugOf = new Map(repos.projects.list().map((p) => [p.id, p.slug]));
    // An account-backed integration shares its account's id (VM-819).
    const accounts = new Map(repos.accounts.list().map((a) => [a.id, a]));
    const integrations = this.opts.integrations
      .list()
      // Built-in ones exist on every master; env ones come from its environment.
      .filter((i) => i.source === 'owner' || i.source === 'migrated')
      .map((i) => integrationRow(i, slugOf, accounts.get(i.id) as Row | undefined));
    const globalRows = (table: SQLiteTable) =>
      db
        .select()
        .from(table)
        .where(isNull((table as unknown as typeof t.automations).project_id))
        .all() as Row[];
    const entities: Record<SettingsArchiveEntity, Row[]> = {
      integrations,
      prompts: (db.select().from(t.prompts).where(eq(t.prompts.scope, 'global')).all() as Row[]).map(
        ({ name, body }) => ({ name, body }),
      ),
      skills: globalRows(t.skills),
      mcp_servers: db
        .select()
        .from(t.mcpCatalog)
        .where(and(eq(t.mcpCatalog.scope, 'global'), eq(t.mcpCatalog.builtin, false)))
        .all() as Row[],
      automations: globalRows(t.automations),
      schedules: globalRows(t.schedules),
      pipelines: globalRows(t.pipelines),
      nodes: repos.nodes
        .list()
        .map((n) => Object.fromEntries([['name', n.name], ...NODE_FIELDS.map((f) => [f, (n as Row)[f]])])),
    };
    const data = (repos.config.get()?.data ?? {}) as Row;
    const config = withoutDanger(data);
    const archive: SettingsArchive = {
      format: SETTINGS_ARCHIVE_FORMAT,
      format_version: SETTINGS_ARCHIVE_VERSION,
      exported_at: this.opts.now?.() ?? new Date().toISOString(),
      source: { version: VERSION, migration: migrationTag(this.opts.db.sqlite) },
      config,
      entities,
      secrets: secretUses(config, entities),
      counts: Object.fromEntries(SETTINGS_ARCHIVE_ENTITIES.map((e) => [e, entities[e].length])),
    };
    this.opts.events?.publish({
      type: 'settings.exported',
      actor,
      summary: 'master settings exported',
      data: { counts: archive.counts, secrets: archive.secrets.length },
    });
    return archive;
  }

  async import(archive: SettingsArchive, actor: string, dryRun = false): Promise<SettingsImportResult> {
    const { repos } = this.opts.db;
    const items: SettingsImportItem[] = [];
    const notes: string[] = [];
    const have = (name: string) => !this.opts.secrets || this.opts.secrets.get(name) !== undefined;
    const missing = archive.secrets.map((s) => s.name).filter((n) => !have(n));

    // Config: merged into this master's; danger switches never (an archive edited by hand included).
    const before = (repos.config.get()?.data ?? {}) as Row;
    const stripped = withoutDangerKeys(archive.config as JsonObject);
    const droppedNote = dangerDroppedNote(stripped.dropped, 'imported');
    if (droppedNote) notes.push(droppedNote);
    // An older archive is read as its current form first (VM-2028): pre-VM-1735 run instructions become the global
    // rules prompts (with the archive's prompts below), retired keys their successors; the result lists what is stored.
    const split = splitRuleExtras(stripped.doc);
    const migrated = migrateConfigLayer(split.layer ?? stripped.doc);
    const incoming = migrated.doc as Row;
    for (const c of migrated.changes) notes.push(`config: ${c.note}`);
    const archivedPrompts = new Set(archive.entities.prompts.map((p) => String(p.name)));
    const ruleRows = split.rules
      .filter((r) => !archivedPrompts.has(r.name))
      .map((r) => {
        notes.push(`\`${r.key}\` of the archive → the global rules prompt \`${r.name}\` (VM-1735)`);
        return { name: r.name, body: r.body } as Row;
      });
    const merged = deepMerge(before, incoming);
    let config = configChanges(before, merged);
    // Applied last: it may name the integrations created below (notification channels).

    const projectIds = new Map(repos.projects.list().map((p) => [p.slug, p.id]));
    const existing = new Set(this.opts.integrations.list().map((i) => i.name.toLowerCase()));
    for (const row of archive.entities.integrations) {
      const name = String(row.name);
      if (existing.has(name.toLowerCase())) {
        items.push({ entity: 'integrations', name, action: 'exists' });
        continue;
      }
      const lacking = integrationSecrets(row).filter((n) => !have(n));
      if (lacking.length) {
        items.push({
          entity: 'integrations',
          name,
          action: 'skipped',
          reason: `needs secret ${lacking.join(', ')}: import the secrets file, then the settings again`,
        });
        continue;
      }
      const slugs = (row.allowed_projects as string[] | undefined) ?? [];
      const found = slugs.filter((s) => projectIds.has(s));
      const absent = slugs.filter((s) => !projectIds.has(s));
      const disabled = absent.length > 0 && row.enabled !== false;
      const item: SettingsImportItem = { entity: 'integrations', name, action: 'created' };
      if (absent.length) {
        item.disabled = true;
        item.reason =
          `restricted to projects not on this master (${absent.join(', ')}): import them, set its projects ` +
          `(vibem integration set ${name} --projects …) and enable it`;
      }
      items.push(item);
      if (dryRun) continue;
      try {
        const body: IntegrationCreate = {
          ...(createBody(row) as IntegrationCreate),
          allowed_projects: found.map((s) => projectIds.get(s)!),
          ...(disabled || row.enabled === false ? { enabled: false } : {}),
        };
        const created = this.opts.integrations.create(body, actor);
        // A legacy-backed one (an account) may ignore `enabled` on create.
        if ((disabled || row.enabled === false) && created.enabled) {
          this.opts.integrations.patch(created.name, { enabled: false }, undefined, actor);
        }
        const account = row.account as Row | undefined;
        const acc = account && repos.accounts.get(created.id);
        if (acc && account) {
          repos.accounts.update(acc.id, Object.fromEntries(ACCOUNT_FIELDS.map((f) => [f, account[f]])));
        }
      } catch (err) {
        Object.assign(item, { action: 'skipped', reason: (err as Error).message });
        delete item.disabled;
      }
    }

    // Global prompts: created, or a new version when the body differs.
    const prompts = new Map(
      (this.opts.db.db.select().from(t.prompts).where(eq(t.prompts.scope, 'global')).all() as Row[]).map((p) => [
        String(p.name),
        String(p.body),
      ]),
    );
    for (const row of [...archive.entities.prompts, ...ruleRows]) {
      const name = String(row.name);
      const body = String(row.body ?? '');
      const current = prompts.get(name);
      const action = current === undefined ? 'created' : current === body ? 'unchanged' : 'updated';
      items.push({ entity: 'prompts', name, action });
      if (!dryRun && action !== 'unchanged') this.opts.prompts.put(null, name, { body }, { kind: 'owner', actor });
    }

    // Rows by name: created when the name is free here.
    const simple: [SettingsArchiveEntity, SQLiteTable, (r: Row) => Row][] = [
      ['skills', t.skills, (r) => ({ ...r, project_id: null })],
      ['mcp_servers', t.mcpCatalog, (r) => ({ ...r, scope: 'global', project_id: null, builtin: false })],
      ['automations', t.automations, (r) => ({ ...r, project_id: null })],
      ['schedules', t.schedules, (r) => ({ ...r, ...NEVER_FIRED, project_id: null })],
      ['pipelines', t.pipelines, (r) => ({ ...r, project_id: null, enabled: false })],
    ];
    const inserts: [SQLiteTable, Row][] = [];
    for (const [entity, table, shape] of simple) {
      const names = new Set(this.namesOf(entity, table));
      for (const row of archive.entities[entity]) {
        const name = String(row.name);
        if (names.has(name)) {
          items.push({ entity, name, action: 'exists' });
          continue;
        }
        names.add(name);
        const item: SettingsImportItem = { entity, name, action: 'created' };
        if (entity === 'pipelines' && row.enabled !== false) {
          item.disabled = true;
          item.reason = `check its secrets and targets, then enable it (vibem pipeline set ${name} --enable)`;
        }
        items.push(item);
        inserts.push([table, { ...shape(row), ...(entity === 'mcp_servers' ? {} : { id: this.opts.newId() }) }]);
      }
    }
    if (!dryRun && inserts.length) {
      this.opts.db.transaction(() => {
        for (const [table, row] of inserts) {
          this.opts.db.db.insert(table).values(columnsOf(table, row)).run();
          // Entities with a history start it here, so their first edit can be reverted (VM-2248).
          const entity = table === t.skills ? 'skill' : table === t.pipelines ? 'pipeline' : null;
          const id = String(row.id);
          const stored = entity === 'skill' ? repos.skills.get(id) : entity ? repos.pipelines.get(id) : undefined;
          if (!entity || !stored) continue;
          const { version } = stored;
          repos.history.record({
            entity,
            entity_id: id,
            version,
            op: 'create',
            data: stored,
            reason: 'settings import',
          });
        }
      });
    }

    // Node settings: onto the node of that name.
    for (const row of archive.entities.nodes) {
      const name = String(row.name);
      const node = repos.nodes.getByName(name);
      if (!node) {
        items.push({
          entity: 'nodes',
          name,
          action: 'skipped',
          reason: 'not joined to this master yet: join it, then import the settings again',
        });
        continue;
      }
      const patch = Object.fromEntries(NODE_FIELDS.filter((f) => f in row).map((f) => [f, row[f]]));
      // An archive from before VM-2471 may still name the research and design modes.
      const current = currentNodeModeFields(patch);
      Object.assign(patch, current.patch);
      for (const c of current.changes) notes.push(`node ${name}: ${c} (research and design tasks run as dev runs)`);
      const same = NODE_FIELDS.every((f) => JSON.stringify((node as Row)[f]) === JSON.stringify(patch[f]));
      items.push({ entity: 'nodes', name, action: same ? 'unchanged' : 'updated' });
      if (!dryRun && !same) repos.nodes.update(node.id, patch);
    }

    if (!dryRun && config.length) {
      try {
        this.opts.config.patchGlobal(mergePatch(before, merged) as JsonObject, actor);
      } catch (err) {
        notes.push(`${SETTINGS_CONFIG_REFUSED}: ${(err as Error).message}`);
        // The result lists what is stored: nothing of the config.
        config = [];
      }
    }
    if (missing.length) notes.push(`secrets not on this master: ${missing.join(', ')} (import the secrets file first)`);
    if (!dryRun) {
      this.opts.events?.publish({
        type: 'settings.imported',
        actor,
        summary: `master settings imported from VibeMachine ${archive.source.version}`,
        data: {
          source_version: archive.source.version,
          created: items.filter((i) => i.action === 'created').length,
          config: config.length,
        },
      });
    }
    return { dry_run: dryRun, config, items, missing_secrets: missing, notes };
  }

  private namesOf(entity: SettingsArchiveEntity, table: SQLiteTable): string[] {
    const { db } = this.opts.db;
    // MCP servers share one namespace (global and project); the others are per scope (global = no project).
    const rows =
      entity === 'mcp_servers'
        ? (db.select().from(table).all() as Row[])
        : (db
            .select()
            .from(table)
            .where(isNull((table as unknown as typeof t.automations).project_id))
            .all() as Row[]);
    return rows.map((r) => String(r.name));
  }
}

/** An integration as archived: what `create` takes, projects by slug, an account's pool fields. */
function integrationRow(i: Integration, slugOf: ReadonlyMap<string, string>, account: Row | undefined): Row {
  const { token_in_runs: tokenInRuns, ...mcp } = (i.mcp ?? { enabled: false }) as Row;
  return {
    name: i.name,
    provider: i.provider,
    kinds: i.kinds,
    url: i.url,
    auth: {
      method: i.auth.method,
      ...(i.auth.secret ? { secret: i.auth.secret } : {}),
      ...(i.auth.username ? { username: i.auth.username } : {}),
      ...(Object.keys(i.auth.extra).length ? { extra: i.auth.extra } : {}),
    },
    settings: i.settings,
    allowed_projects: i.allowed_projects.map((id) => slugOf.get(id) ?? id),
    enabled: i.enabled,
    mcp: { ...mcp, ...(tokenInRuns ? { confirm_token_in_runs: true } : {}) },
    ...(i.run_modes ? { run_modes: i.run_modes } : {}),
    ...(account ? { account: Object.fromEntries(ACCOUNT_FIELDS.map((f) => [f, account[f]])) } : {}),
  };
}

/** The archived integration as an `IntegrationCreate` body (without its project restriction). */
function createBody(row: Row): Row {
  const { account: _account, allowed_projects: _allowed, enabled: _enabled, ...body } = row;
  const mcp = body.mcp as Row | undefined;
  // The MCP toggle takes only its input keys; a disabled one is the default.
  if (mcp && mcp.enabled !== true) delete body.mcp;
  return body;
}

function integrationSecrets(row: Row): string[] {
  const auth = (row.auth ?? {}) as { secret?: string; extra?: Record<string, string> };
  return [auth.secret, ...Object.values(auth.extra ?? {})].filter(
    (n): n is string => typeof n === 'string' && n !== '' && !parseExternalSecretRef(n),
  );
}

/** The secret names the settings use, with where. */
function secretUses(config: Row, entities: Record<SettingsArchiveEntity, Row[]>): SettingsArchive['secrets'] {
  const uses = new Map<string, Set<string>>();
  const add = (name: string, where: string) => {
    if (!name || parseExternalSecretRef(name)) return;
    const set = uses.get(name) ?? new Set();
    set.add(where);
    uses.set(name, set);
  };
  const refsIn = (value: unknown, where: string) => {
    for (const m of JSON.stringify(value).matchAll(SECRET_REF)) add(m[1]!, where);
  };
  refsIn(config, 'global config');
  for (const i of entities.integrations) for (const n of integrationSecrets(i)) add(n, `integration ${String(i.name)}`);
  for (const p of entities.pipelines) for (const n of pipelineSecrets(p)) add(n, `pipeline ${String(p.name)}`);
  for (const m of entities.mcp_servers) {
    if (typeof m.needs_secret === 'string') add(m.needs_secret, `mcp_servers ${String(m.name)}`);
  }
  for (const entity of ['mcp_servers', 'automations', 'schedules', 'skills'] as const) {
    for (const r of entities[entity]) refsIn(r, `${entity} ${String(r.name)}`);
  }
  return [...uses.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, where]) => ({ name, where: [...where].sort() }));
}

/** The config without its danger switches and the keys they opened (they go on only with the password, SPEC §17.18). */
function withoutDanger(data: Row): Row {
  return withoutDangerKeys(data as JsonObject).doc as Row;
}

/** The JSON merge patch that turns `before` into `after` (only additions and changes: a merge never removes; nulls are kept). */
function mergePatch(before: Row, after: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(after)) {
    const b = before[k];
    if (isPlain(b) && isPlain(v)) {
      const sub = mergePatch(b, v);
      if (Object.keys(sub).length) out[k] = sub;
    } else if (JSON.stringify(b) !== JSON.stringify(v)) out[k] = storedAsPatch(v);
  }
  return out;
}

function isPlain(v: unknown): v is Row {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The row's values for the table's columns. */
function columnsOf(table: SQLiteTable, row: Row): Row {
  const columns = Object.keys(getTableColumns(table));
  return Object.fromEntries(columns.filter((c) => c in row).map((c) => [c, row[c]]));
}

function migrationTag(sqlite: MasterDatabase['sqlite']): string | null {
  try {
    const { applied, known } = migrationState(sqlite);
    return `${applied}/${known}`;
  } catch {
    return null;
  }
}
