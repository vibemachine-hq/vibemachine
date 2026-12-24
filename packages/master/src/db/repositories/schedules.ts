/** SPEC §4.11 `schedules` and `mcp_catalog`. */
import type { McpInstall, McpServer, McpTransport, Provider, Schedule, ScheduleAction, WorkMode } from '@vibem/shared';
import { and, asc, eq, isNotNull, isNull, lte } from 'drizzle-orm';
import { mcpCatalog, mcpChecks, schedules } from '../schema.js';
import { defined, hasKeys, type RepoContext, bump } from './context.js';

export interface ScheduleInput {
  project_id?: string | null;
  name: string;
  cron: string;
  action: ScheduleAction;
  enabled?: boolean;
  next_run_at?: string | null;
  created_by?: string;
}

export type ScheduleUpdate = Partial<Omit<Schedule, 'id' | 'project_id' | 'created_by' | 'created_at'>>;

/** What a fire leaves on a schedule: telemetry, not edits. */
export type ScheduleFire = Pick<ScheduleUpdate, 'last_run_at' | 'last_status' | 'last_error' | 'next_run_at'>;

export function scheduleRepository({ db, newId, now }: RepoContext) {
  return {
    create(input: ScheduleInput): Schedule {
      return db
        .insert(schedules)
        .values({
          id: newId(),
          project_id: input.project_id ?? null,
          name: input.name,
          cron: input.cron,
          action: input.action,
          enabled: input.enabled ?? true,
          last_run_at: null,
          next_run_at: input.next_run_at ?? null,
          created_by: input.created_by ?? 'owner',
          created_at: now(),
        })
        .returning()
        .get();
    },

    /** Enabled schedules whose `next_run_at` is at or before `at` (task 104). */
    due(at: string): Schedule[] {
      return db
        .select()
        .from(schedules)
        .where(and(eq(schedules.enabled, true), isNotNull(schedules.next_run_at), lte(schedules.next_run_at, at)))
        .orderBy(asc(schedules.next_run_at), asc(schedules.id))
        .all();
    },

    get(id: string): Schedule | undefined {
      return db.select().from(schedules).where(eq(schedules.id, id)).get();
    },

    /** All schedules, or those of one project (`null` = global ones). */
    list(projectId?: string | null): Schedule[] {
      return db
        .select()
        .from(schedules)
        .where(
          projectId === undefined
            ? undefined
            : projectId === null
              ? isNull(schedules.project_id)
              : eq(schedules.project_id, projectId),
        )
        .orderBy(asc(schedules.name), asc(schedules.id))
        .all();
    },

    update(id: string, patch: ScheduleUpdate): Schedule | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      return db
        .update(schedules)
        .set({ ...values, ...bump() })
        .where(eq(schedules.id, id))
        .returning()
        .get();
    },

    /**
     * Stores the outcome of a fire and the next fire time (VM-2578). Like the usage of an account (VM-2571) these are
     * not edits: `version` stays, so a fire does not turn an open edit (`If-Match`) stale.
     */
    record(id: string, patch: ScheduleFire): Schedule | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      return db.update(schedules).set(values).where(eq(schedules.id, id)).returning().get();
    },

    delete(id: string): boolean {
      return db.delete(schedules).where(eq(schedules.id, id)).run().changes > 0;
    },
  };
}

export interface McpServerInput {
  name: string;
  transport: McpTransport;
  command?: string | null;
  args?: string[];
  url?: string | null;
  needs_secret?: string | null;
  default_modes?: WorkMode[];
  description?: string;
  providers?: Provider[];
  env?: Record<string, string>;
  builtin?: boolean;
  scope?: 'global' | 'project';
  project_id?: string | null;
  install?: McpInstall | null;
  headers?: Record<string, string>;
  enabled?: boolean;
  tool_allowlist?: string[];
  resources?: { memory_mb?: number };
  notes?: string;
}

/** MCP catalog, keyed by server name. */
export function mcpCatalogRepository({ db }: RepoContext) {
  return {
    /** Creates or replaces an entry. */
    upsert(input: McpServerInput): McpServer {
      const row = {
        name: input.name,
        transport: input.transport,
        command: input.command ?? null,
        args: input.args ?? [],
        url: input.url ?? null,
        needs_secret: input.needs_secret ?? null,
        default_modes: input.default_modes ?? [],
        description: input.description ?? '',
        providers: input.providers ?? ['claude', 'codex'],
        env: input.env ?? {},
        builtin: input.builtin ?? false,
        scope: input.scope ?? 'global',
        project_id: input.project_id ?? null,
        install: input.install ?? null,
        headers: input.headers ?? {},
        enabled: input.enabled ?? true,
        tool_allowlist: input.tool_allowlist ?? [],
        resources: input.resources ?? {},
        notes: input.notes ?? '',
      };
      return db
        .insert(mcpCatalog)
        .values(row)
        .onConflictDoUpdate({ target: mcpCatalog.name, set: row })
        .returning()
        .get();
    },

    get(name: string): McpServer | undefined {
      return db.select().from(mcpCatalog).where(eq(mcpCatalog.name, name)).get();
    },

    list(): McpServer[] {
      return db.select().from(mcpCatalog).orderBy(asc(mcpCatalog.name)).all();
    },

    update(name: string, patch: Partial<Omit<McpServer, 'name'>>): McpServer | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(name);
      return db
        .update(mcpCatalog)
        .set({ ...values, ...bump() })
        .where(eq(mcpCatalog.name, name))
        .returning()
        .get();
    },

    delete(name: string): boolean {
      return db.delete(mcpCatalog).where(eq(mcpCatalog.name, name)).run().changes > 0;
    },

    /**
     * Renames an entry (task VM-104): the row is copied under the new name, its checks follow, the old row goes.
     * Call inside a transaction; the caller checks that `to` is free.
     */
    rename(from: string, to: string): McpServer | undefined {
      const row = this.get(from);
      if (!row) return undefined;
      db.insert(mcpCatalog)
        .values({ ...row, name: to, version: row.version + 1 })
        .run();
      db.update(mcpChecks).set({ name: to }).where(eq(mcpChecks.name, from)).run();
      db.delete(mcpCatalog).where(eq(mcpCatalog.name, from)).run();
      return this.get(to);
    },
  };
}

export type McpCheckRow = typeof mcpChecks.$inferSelect;

/** Latest MCP check per server and node (task 137). */
export function mcpCheckRepository({ db }: RepoContext) {
  return {
    record(row: McpCheckRow): McpCheckRow {
      const { name: _n, node_id: _id, ...set } = row;
      return db
        .insert(mcpChecks)
        .values(row)
        .onConflictDoUpdate({ target: [mcpChecks.name, mcpChecks.node_id], set })
        .returning()
        .get();
    },
    list(name?: string): McpCheckRow[] {
      return db
        .select()
        .from(mcpChecks)
        .where(name ? eq(mcpChecks.name, name) : undefined)
        .orderBy(asc(mcpChecks.name), asc(mcpChecks.node_id))
        .all();
    },
    get(name: string, nodeId: string): McpCheckRow | undefined {
      return db
        .select()
        .from(mcpChecks)
        .where(and(eq(mcpChecks.name, name), eq(mcpChecks.node_id, nodeId)))
        .get();
    },
    /** Forgets the checks of a server (its definition changed). */
    clear(name: string): void {
      db.delete(mcpChecks).where(eq(mcpChecks.name, name)).run();
    },
  };
}

export type McpCheckRepository = ReturnType<typeof mcpCheckRepository>;
export type ScheduleRepository = ReturnType<typeof scheduleRepository>;
export type McpCatalogRepository = ReturnType<typeof mcpCatalogRepository>;
