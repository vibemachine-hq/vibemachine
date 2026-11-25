/** SPEC §4.11 `schedules` and `mcp_catalog`. */
import type { JsonObject, McpInstall, McpServer, McpTransport, Provider, Schedule, WorkMode } from '@vibem/shared';
import { asc, eq, isNull } from 'drizzle-orm';
import { mcpCatalog, schedules } from '../schema.js';
import { defined, hasKeys, type RepoContext, bump } from './context.js';

export interface ScheduleInput {
  project_id?: string | null;
  name: string;
  cron: string;
  action: JsonObject;
  enabled?: boolean;
  next_run_at?: string | null;
}

export type ScheduleUpdate = Partial<Omit<Schedule, 'id' | 'project_id'>>;

export function scheduleRepository({ db, newId }: RepoContext) {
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
        })
        .returning()
        .get();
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
  };
}

export type ScheduleRepository = ReturnType<typeof scheduleRepository>;
export type McpCatalogRepository = ReturnType<typeof mcpCatalogRepository>;
