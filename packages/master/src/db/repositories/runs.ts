import {
  EMPTY_RUN_STAMPS,
  type Provider,
  type Run,
  type RunMode,
  type RunPipelineStep,
  type RunResources,
  type RunStamps,
  type RunStatus,
  type Usage,
} from '@vibem/shared';
import { and, desc, eq, gte, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import { runs } from '../schema.js';
import { defined, hasKeys, type RepoContext, bump, prepared } from './context.js';

/** Run as stored (= the API shape; `created_at` gives queue order, `started_at` is null while queued). */
export type RunRecord = Run;

export const EMPTY_USAGE: Usage = { input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0 };

type RunRow = Omit<RunRecord, 'stamps' | 'summary'> & {
  stamps: Partial<RunStamps>;
  stop_requested?: string | null;
  thermal_cpus?: number | null;
  summary?: string | null;
};

/**
 * The permissions stamp of a run recorded as research/design before VM-1839 names its old role: those roles went, the
 * run reads as the dev role (VM-1890; `RunPermissionsStamp` maps it the same way).
 */
function legacyPermissions(stamps: RunStamps): RunStamps {
  const role: string | undefined = stamps.permissions?.role;
  return role === 'research' || role === 'design'
    ? { ...stamps, permissions: { ...stamps.permissions!, role: 'dev' } }
    : stamps;
}

/**
 * Runs stored before version stamping (task 156) have `{}`: every stamp unknown. The internal `stop_requested`
 * (VM-1456) and `thermal_cpus` (VM-2388) and the run's `summary` (VM-1925, read by {@link summary}) are not part of the list shape.
 */
const withStamps = <T extends RunRow | undefined>(row: T): T extends RunRow ? RunRecord : undefined => {
  if (!row) return undefined as never;
  const { stop_requested: _stop, thermal_cpus: _thermal, summary: _summary, ...run } = row;
  return { ...run, stamps: legacyPermissions({ ...EMPTY_RUN_STAMPS, ...row.stamps }) } as never;
};

export interface RunInput {
  project_id: string;
  mode: RunMode;
  provider: Provider;
  model: string;
  effort: string;
  node_id?: string | null;
  account_id?: string | null;
  image_digest?: string | null;
  status?: RunStatus;
  task_ids?: string[];
  takeover?: boolean;
  lane_id?: string | null;
  as_root?: boolean;
  full_access?: boolean;
  test_role?: 'gate' | 'tasks' | null;
  runtime?: 'docker' | 'host';
  stamps?: Partial<RunStamps>;
  resources?: RunResources | null;
  pipeline_step?: RunPipelineStep | null;
  /** The global controller chat of a controller run (VM-2120); null = the main chat. */
  chat_id?: string | null;
}

export type RunUpdate = Partial<Omit<RunRecord, 'id' | 'project_id' | 'created_at' | 'stamps'>> & {
  /** Merged into the stored stamps (only the given keys change). */
  stamps?: Partial<RunStamps>;
  /** Stamps removed (VM-1713: a cancelled "Finish and stop"). */
  unstamp?: (keyof RunStamps)[];
};

export interface RunListFilter {
  project_id?: string;
  node_id?: string;
  /** Runs on this account (VM-1808). */
  account_id?: string;
  status?: RunStatus | readonly RunStatus[];
  mode?: RunMode;
  /** Created at or after this timestamp. */
  since?: string;
  /** Created before this timestamp (VM-1012). */
  until?: string;
  /** Ended at or after this timestamp (VM-2012). */
  ended_since?: string;
  /** Only runs that worked on this task (`task_ids`, VM-2736). */
  task_id?: string;
  /** Only runs with a pending run merge (`stamps.merge_pending`, VM-2012). */
  merge_pending?: boolean;
  /** Only runs after this one in the list's order: the next page (VM-3081). */
  after?: Pick<RunRecord, 'created_at' | 'id'>;
  limit?: number;
}

/** A run that began (`runs.begun`). */
export type BegunRun = Pick<RunRecord, 'created_at' | 'ended_at'> & { started_at: string };

export function runRepository({ db, newId, now }: RepoContext) {
  // The events stream rechecks its run grant on every live delivery. Avoid loading the run's full JSON.
  const subject = db
    .select({ id: runs.id, project_id: runs.project_id, status: runs.status })
    .from(runs)
    .where(eq(runs.id, sql.placeholder('id')))
    .prepare();
  // Hot in the transcript ingest and the scheduler (VM-3081): building these queries cost more than running them.
  const byId = prepared(() =>
    db
      .select()
      .from(runs)
      .where(eq(runs.id, sql.placeholder('id')))
      .prepare(),
  );
  const lastWindow = prepared(() =>
    db
      .select({ w: runs.context_window })
      .from(runs)
      .where(
        and(
          eq(runs.account_id, sql.placeholder('account')),
          eq(runs.model, sql.placeholder('model')),
          isNotNull(runs.context_window),
        ),
      )
      .orderBy(desc(runs.created_at))
      .limit(1)
      .prepare(),
  );
  return {
    tokenSubject(id: string) {
      return subject.get({ id });
    },

    create(input: RunInput): RunRecord {
      return withStamps(
        db
          .insert(runs)
          .values({
            id: newId(),
            project_id: input.project_id,
            mode: input.mode,
            node_id: input.node_id ?? null,
            account_id: input.account_id ?? null,
            provider: input.provider,
            model: input.model,
            effort: input.effort,
            image_digest: input.image_digest ?? null,
            status: input.status ?? 'queued',
            reason: null,
            task_ids: input.task_ids ?? [],
            created_at: now(),
            started_at: null,
            ended_at: null,
            usage: EMPTY_USAGE,
            branches: {},
            commits: [],
            progress: false,
            transcript_ref: null,
            session_ref: null,
            context_tokens: null,
            context_window: null,
            takeover: input.takeover ?? false,
            lane_id: input.lane_id ?? null,
            as_root: input.as_root ?? false,
            full_access: input.full_access ?? false,
            test_role: input.test_role ?? null,
            runtime: input.runtime ?? 'docker',
            stamps: { ...EMPTY_RUN_STAMPS, ...input.stamps },
            resources: input.resources ?? null,
            pipeline_step: input.pipeline_step ?? null,
            chat_id: input.chat_id ?? null,
          })
          .returning()
          .get(),
      );
    },

    get(id: string): RunRecord | undefined {
      return withStamps(byId().get({ id }));
    },

    /** Newest first. */
    list(filter: RunListFilter = {}): RunRecord[] {
      const query = db
        .select()
        .from(runs)
        .where(
          and(
            filter.project_id ? eq(runs.project_id, filter.project_id) : undefined,
            filter.node_id ? eq(runs.node_id, filter.node_id) : undefined,
            filter.account_id ? eq(runs.account_id, filter.account_id) : undefined,
            filter.status ? inArray(runs.status, [filter.status].flat() as RunStatus[]) : undefined,
            filter.mode ? eq(runs.mode, filter.mode) : undefined,
            filter.since ? gte(runs.created_at, filter.since) : undefined,
            filter.until ? lt(runs.created_at, filter.until) : undefined,
            filter.ended_since ? gte(runs.ended_at, filter.ended_since) : undefined,
            filter.task_id
              ? sql`exists (select 1 from json_each(${runs.task_ids}) where json_each.value = ${filter.task_id})`
              : undefined,
            filter.after
              ? sql`(${runs.created_at}, ${runs.id}) < (${filter.after.created_at}, ${filter.after.id})`
              : undefined,
            filter.merge_pending ? sql`json_extract(${runs.stamps}, '$.merge_pending') is not null` : undefined,
          ),
        )
        .orderBy(desc(runs.created_at), desc(runs.id));
      return (filter.limit !== undefined ? query.limit(filter.limit).all() : query.all()).map((r) => withStamps(r));
    },

    /** When the project's runs of `mode` that began were created, began and ended, newest first; without their JSON. */
    begun(projectId: string, mode: RunMode, opts: { since?: string; limit?: number } = {}): BegunRun[] {
      return db
        .select({ created_at: runs.created_at, started_at: sql<string>`${runs.started_at}`, ended_at: runs.ended_at })
        .from(runs)
        .where(
          and(
            eq(runs.project_id, projectId),
            eq(runs.mode, mode),
            isNotNull(runs.started_at),
            opts.since ? gte(runs.created_at, opts.since) : undefined,
          ),
        )
        .orderBy(desc(runs.created_at), desc(runs.id))
        .limit(opts.limit ?? -1)
        .all();
    },

    /**
     * The project's newest `limit` runs of `mode` in one of `statuses` by their end (their start while they have none),
     * with what they measured only: every run start reads them (VM-3081).
     */
    newestMeasured(projectId: string, mode: RunMode, statuses: readonly RunStatus[], limit: number) {
      return db
        .select({
          mode: runs.mode,
          status: runs.status,
          created_at: runs.created_at,
          ended_at: runs.ended_at,
          resources_used: runs.resources_used,
        })
        .from(runs)
        .where(and(eq(runs.project_id, projectId), eq(runs.mode, mode), inArray(runs.status, [...statuses])))
        .orderBy(desc(sql`coalesce(${runs.ended_at}, ${runs.created_at})`), desc(runs.created_at), desc(runs.id))
        .limit(limit)
        .all();
    },

    /** The image of the project's newest Docker work run (dev, test, merge) that started, on any node (VM-3107). */
    lastWorkImage(projectId: string): string | null {
      const image = sql<string | null>`json_extract(${runs.stamps}, '$.image')`;
      const row = db
        .select({ image })
        .from(runs)
        .where(
          and(
            eq(runs.project_id, projectId),
            inArray(runs.mode, ['dev', 'test', 'merge']),
            eq(runs.runtime, 'docker'),
            sql`${image} is not null`,
          ),
        )
        .orderBy(desc(runs.created_at), desc(runs.id))
        .limit(1)
        .get();
      return row?.image ?? null;
    },

    /**
     * The newest context window reported for an account and model (task VM-78): the window a new session of it
     * starts with before its provider reports one.
     */
    lastContextWindow(accountId: string, model: string): number | null {
      return lastWindow().get({ account: accountId, model })?.w ?? null;
    },

    /** Run counts per status (metrics). */
    countByStatus(): { status: RunStatus; n: number }[] {
      return db
        .select({ status: runs.status, n: sql<number>`count(*)` })
        .from(runs)
        .groupBy(runs.status)
        .all();
    },

    /** Summed usage per provider and model over all runs (metrics, SPEC §17.8). */
    usageTotals(): ({ provider: Provider; model: string } & Usage)[] {
      const sum = (key: keyof Usage) => sql<number>`coalesce(sum(json_extract(${runs.usage}, ${`$.${key}`})), 0)`;
      return db
        .select({
          provider: runs.provider,
          model: runs.model,
          input: sum('input'),
          output: sum('output'),
          cache_read: sum('cache_read'),
          cache_write: sum('cache_write'),
          cost_usd: sum('cost_usd'),
        })
        .from(runs)
        .groupBy(runs.provider, runs.model)
        .all();
    },

    update(id: string, patch: RunUpdate): RunRecord | undefined {
      const { stamps, unstamp, ...rest } = patch;
      const values: Partial<RunRow> = defined(rest);
      if (stamps || unstamp?.length) {
        const current = this.get(id);
        if (!current) return undefined;
        const merged: Partial<RunStamps> = { ...current.stamps, ...defined(stamps ?? {}) };
        for (const key of unstamp ?? []) delete merged[key];
        values.stamps = merged;
      }
      if (!hasKeys(values)) return this.get(id);
      return withStamps(
        db
          .update(runs)
          .set({ ...values, ...bump() })
          .where(eq(runs.id, id))
          .returning()
          .get(),
      );
    },

    /** A worker run's summary (VM-1925), null when it has none; set without a version bump. */
    summary(id: string): string | null {
      return db.select({ s: runs.summary }).from(runs).where(eq(runs.id, id)).get()?.s ?? null;
    },

    setSummary(id: string, text: string | null): void {
      db.update(runs).set({ summary: text }).where(eq(runs.id, id)).run();
    },

    /** The pending stop request's reason (VM-1456), null when none; set and cleared without a version bump. */
    stopRequest(id: string): string | null {
      return db.select({ r: runs.stop_requested }).from(runs).where(eq(runs.id, id)).get()?.r ?? null;
    },

    setStopRequest(id: string, reason: string | null): void {
      db.update(runs).set({ stop_requested: reason }).where(eq(runs.id, id)).run();
    },

    /** Running runs of a node the thermal policy lowered → the CPU limit to give back (VM-2388). */
    thermalLimits(nodeId: string): Map<string, number> {
      const rows = db
        .select({ id: runs.id, cpus: runs.thermal_cpus })
        .from(runs)
        .where(and(eq(runs.node_id, nodeId), eq(runs.status, 'running'), isNotNull(runs.thermal_cpus)))
        .all();
      return new Map(rows.map((r) => [r.id, r.cpus!]));
    },

    /** Set and cleared (null) without a version bump. */
    setThermalLimit(id: string, cpus: number | null): void {
      db.update(runs).set({ thermal_cpus: cpus }).where(eq(runs.id, id)).run();
    },

    /**
     * Compare-and-set (task VM-1276): applies `patch` only while the run's status is one of `from`; undefined when it
     * is not (e.g. a queued run stopped while its dispatch awaited something) or the run is gone.
     */
    updateIfStatus(id: string, from: readonly RunStatus[], patch: RunUpdate): RunRecord | undefined {
      const { stamps, ...rest } = patch;
      const values: Partial<RunRow> = defined(rest);
      if (stamps) {
        const current = this.get(id);
        if (!current) return undefined;
        values.stamps = { ...current.stamps, ...defined(stamps) };
      }
      const row = db
        .update(runs)
        .set({ ...values, ...bump() })
        .where(and(eq(runs.id, id), inArray(runs.status, [...from])))
        .returning()
        .get();
      return row ? withStamps(row) : undefined;
    },

    delete(id: string): boolean {
      return db.delete(runs).where(eq(runs.id, id)).run().changes > 0;
    },
  };
}

export type RunRepository = ReturnType<typeof runRepository>;
