import {
  DEFAULT_MAX_ATTEMPTS,
  TASK_STATUSES,
  type MergedTask,
  mergedTaskOf,
  type ModelOverride,
  type RunProfile,
  type Task,
  type TaskCard,
  type TaskMode,
  type TaskRequirements,
  type TaskSize,
  type TaskStatus,
  type TaskType,
} from '@vibem/shared';
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, ne, notInArray, or, sql } from 'drizzle-orm';
import { formatTaskKey } from '../keys.js';
import { milestones, projects, tasks } from '../schema.js';
import { bump, defined, hasKeys, type RepoContext } from './context.js';

export const DEFAULT_TASK_PRIORITY = 2;

export interface TaskInput {
  project_id: string;
  title: string;
  description?: string;
  acceptance?: string[];
  type?: TaskType;
  status?: TaskStatus;
  /** Default `owner`. */
  source?: string;
  /** Untrusted external content (VM-844). */
  untrusted?: boolean;
  external_url?: string | null;
  trust_approved_by?: string | null;
  priority?: number;
  /** Default M (VM-1659). */
  size?: TaskSize;
  milestone_id?: string | null;
  parent_id?: string | null;
  for_task_id?: string | null;
  allow_tasks?: boolean;
  depends_on?: string[];
  labels?: string[];
  mode?: TaskMode;
  requirements?: TaskRequirements;
  model_override?: ModelOverride;
  /** Account, model and effort for its dev runs (VM-1910); null = none. */
  run_profile?: RunProfile | null;
  owner_review?: boolean;
  max_attempts?: number;
  /** Repo-relative globs the task will change (VM-1643). */
  paths?: string[];
  /** Extra checks on top of the standard verification (VM-1746). */
  verification?: string | null;
  /** A test run for document-only work (VM-2736); null = by its type. */
  test_verification?: boolean | null;
  /** Default: the source. */
  created_by?: string;
}

/** Everything except identity, key and project; `updated_at` is set automatically. */
export type TaskUpdate = Partial<Omit<Task, 'id' | 'key' | 'project_id' | 'created_at' | 'updated_at' | 'created_by'>>;

/** Every status but done and cancelled: a project's closed tasks are most of its rows (VM-3081). */
export const OPEN_TASK_STATUSES: TaskStatus[] = TASK_STATUSES.filter((s) => s !== 'done' && s !== 'cancelled');

export interface TaskListFilter {
  status?: TaskStatus | TaskStatus[];
  type?: TaskType;
  mode?: TaskMode;
  milestone_id?: string;
  source?: string;
}

/** The columns of a {@link TaskCard} (VM-3078). */
const CARD = {
  id: tasks.id,
  version: tasks.version,
  key: tasks.key,
  project_id: tasks.project_id,
  title: tasks.title,
  type: tasks.type,
  status: tasks.status,
  source: tasks.source,
  untrusted: tasks.untrusted,
  external_url: tasks.external_url,
  trust_approved_by: tasks.trust_approved_by,
  priority: tasks.priority,
  size: tasks.size,
  milestone_id: tasks.milestone_id,
  parent_id: tasks.parent_id,
  for_task_id: tasks.for_task_id,
  duplicate_of: tasks.duplicate_of,
  allow_tasks: tasks.allow_tasks,
  depends_on: tasks.depends_on,
  labels: tasks.labels,
  mode: tasks.mode,
  run_profile: tasks.run_profile,
  run_wait: tasks.run_wait,
  owner_review: tasks.owner_review,
  attempts: tasks.attempts,
  max_attempts: tasks.max_attempts,
  waiting_on: tasks.waiting_on,
  created_by: tasks.created_by,
  created_at: tasks.created_at,
  updated_at: tasks.updated_at,
  started_at: tasks.started_at,
  done_at: tasks.done_at,
  // A closed task's merge records list every path it changed; no list shows them.
  merged: sql<
    Task['merged']
  >`CASE WHEN ${tasks.status} IN ('done', 'cancelled') THEN NULL ELSE ${tasks.merged} END`.mapWith(tasks.merged),
  cycle_seq: tasks.cycle_seq,
};

const CLOSED = sql`status IN ('done', 'cancelled')`;
const CLOSED_AT = sql<string>`coalesce(${tasks.done_at}, ${tasks.updated_at})`;

/** What lanes read of a task (VM-3078): which lane it is in, its place there and what the lane shows of it. */
const LANE_TASK = {
  id: tasks.id,
  key: tasks.key,
  title: tasks.title,
  status: tasks.status,
  priority: tasks.priority,
  labels: tasks.labels,
  milestone_id: tasks.milestone_id,
  parent_id: tasks.parent_id,
  depends_on: tasks.depends_on,
  created_at: tasks.created_at,
};
export type LaneTask = Pick<Task, keyof typeof LANE_TASK>;

/** Which cards {@link taskRepository} `cards` returns. */
export type CardFilter =
  | { open: true }
  /** The `newest` closed ones, by when they closed. */
  | { newest: number }
  | { since: string }
  | { ids: readonly string[] }
  | { linkedTo: string };

function toTask(row: typeof tasks.$inferSelect): Task {
  const { seq: _seq, ...rest } = row;
  return rest;
}

/** Which tasks `tasks/next` considers for a mode (SPEC §4.3); the service applies dependencies and placement. */
export type NextCandidateMode = 'dev' | 'test' | 'merge' | 'research' | 'design';
/**
 * Side-mode routing (VM-112): `types` = a side run's task types (it takes ready tasks of these types only); `exclude` =
 * the enabled side modes' types, which ready dev/test candidates skip (a test run still verifies them in review).
 */
export interface NextCandidateRouting {
  types?: readonly string[];
  exclude?: readonly string[];
}

/** A page of ranked candidates (VM-319): `tasks/next` usually needs only the first few of thousands. */
export interface NextCandidatePage {
  limit: number;
  offset: number;
}

export function taskRepository({ db, newId, now, history }: RepoContext) {
  // Hot lookups as prepared statements (task 295): building the query costs ~0.3 ms per call on the Pi. Prepared on
  // first use, so a database opened at an older migration (migration tests) does not fail on newer task columns.
  const prepareById = () =>
    db
      .select()
      .from(tasks)
      .where(eq(tasks.id, sql.placeholder('id')))
      .prepare();
  const prepareByKey = () =>
    db
      .select()
      .from(tasks)
      .where(eq(tasks.key, sql.placeholder('key')))
      .prepare();
  let byIdStmt: ReturnType<typeof prepareById> | undefined;
  let byKeyStmt: ReturnType<typeof prepareByKey> | undefined;
  const record = (task: Task, op: 'create' | 'update' | 'delete', version = task.version) =>
    history?.({ entity: 'task', entity_id: task.id, project_id: task.project_id, version, op, data: task });
  return {
    /**
     * Creates a task and allocates its key atomically: the project's `task_counter` is incremented in the same
     * transaction, so keys are unique per project, gap-free under concurrency and never reused after a delete.
     */
    create(input: TaskInput): Task {
      return db.transaction((tx) => {
        const counter = tx
          .update(projects)
          .set({ task_counter: sql`${projects.task_counter} + 1` })
          .where(eq(projects.id, input.project_id))
          .returning({ seq: projects.task_counter, prefix: projects.key_prefix })
          .get();
        if (!counter) throw new Error(`project ${input.project_id} not found`);
        const ts = now();
        const source = input.source ?? 'owner';
        const row = tx
          .insert(tasks)
          .values({
            id: newId(),
            key: formatTaskKey(counter.prefix, counter.seq),
            seq: counter.seq,
            project_id: input.project_id,
            title: input.title,
            description: input.description ?? '',
            acceptance: input.acceptance ?? [],
            type: input.type ?? 'feature',
            status: input.status ?? 'ready',
            source,
            untrusted: input.untrusted ?? false,
            external_url: input.external_url ?? null,
            trust_approved_by: input.trust_approved_by ?? null,
            priority: input.priority ?? DEFAULT_TASK_PRIORITY,
            size: input.size ?? 'M',
            milestone_id: input.milestone_id ?? null,
            parent_id: input.parent_id ?? null,
            for_task_id: input.for_task_id ?? null,
            allow_tasks: input.allow_tasks ?? false,
            depends_on: input.depends_on ?? [],
            labels: input.labels ?? [],
            mode: input.mode ?? 'any',
            requirements: input.requirements ?? {},
            model_override: input.model_override ?? {},
            run_profile: input.run_profile ?? null,
            owner_review: input.owner_review ?? false,
            attempts: 0,
            max_attempts: input.max_attempts ?? DEFAULT_MAX_ATTEMPTS,
            handoff: null,
            assumptions: [],
            waiting_on: null,
            created_by: input.created_by ?? source,
            created_at: ts,
            updated_at: ts,
            started_at: null,
            done_at: null,
            paths: input.paths ?? [],
            verification: input.verification ?? null,
            test_verification: input.test_verification ?? null,
          })
          .returning()
          .get();
        const task = toTask(row);
        record(task, 'create');
        return task;
      });
    },

    get(id: string): Task | undefined {
      const row = (byIdStmt ??= prepareById()).get({ id });
      return row && toTask(row);
    },

    getByKey(key: string): Task | undefined {
      const row = (byKeyStmt ??= prepareByKey()).get({ key });
      return row && toTask(row);
    },

    /** Path parameter lookup: ULID or key (`SM-123`), case-insensitive (keys and ULIDs are stored upper-case). */
    resolve(ref: string): Task | undefined {
      const up = ref.toUpperCase();
      const row = db
        .select()
        .from(tasks)
        .where(or(eq(tasks.id, up), eq(tasks.key, up)))
        .get();
      return row && toTask(row);
    },

    getMany(ids: string[]): Task[] {
      if (ids.length === 0) return [];
      return db.select().from(tasks).where(inArray(tasks.id, ids)).all().map(toTask);
    },

    /** Tasks of a project in key order. */
    list(projectId: string, filter: TaskListFilter = {}): Task[] {
      const statuses = filter.status === undefined ? undefined : [filter.status].flat();
      return db
        .select()
        .from(tasks)
        .where(
          and(
            eq(tasks.project_id, projectId),
            statuses ? inArray(tasks.status, statuses) : undefined,
            filter.type ? eq(tasks.type, filter.type) : undefined,
            filter.mode ? eq(tasks.mode, filter.mode) : undefined,
            filter.milestone_id ? eq(tasks.milestone_id, filter.milestone_id) : undefined,
            filter.source ? eq(tasks.source, filter.source) : undefined,
          ),
        )
        .orderBy(asc(tasks.seq))
        .all()
        .map(toTask);
    },

    /** Tasks of a project that `createdBy` filed at or after `since` (ISO), in key order. */
    createdSince(projectId: string, createdBy: string, since: string): Task[] {
      return db
        .select()
        .from(tasks)
        .where(
          and(
            eq(tasks.project_id, projectId),
            // What changed since then holds what was created since then, and has an index.
            gte(tasks.updated_at, since),
            eq(tasks.created_by, createdBy),
            gte(tasks.created_at, since),
          ),
        )
        .orderBy(asc(tasks.seq))
        .all()
        .map(toTask);
    },

    /** Done tasks of a project finished at or after `since` (ISO), in key order. */
    doneSince(projectId: string, since: string): Task[] {
      return db
        .select()
        .from(tasks)
        .where(and(eq(tasks.project_id, projectId), CLOSED, gte(CLOSED_AT, since), eq(tasks.status, 'done')))
        .orderBy(asc(tasks.seq))
        .all()
        .map(toTask);
    },

    /** Tasks of work cycle `seq` of a project, in key order. */
    ofCycle(projectId: string, seq: number): Task[] {
      return db
        .select()
        .from(tasks)
        .where(and(eq(tasks.project_id, projectId), eq(tasks.cycle_seq, seq)))
        .orderBy(asc(tasks.seq))
        .all()
        .map(toTask);
    },

    /** Task counts of work cycle `seq` by status. */
    cycleCounts(projectId: string, seq: number): { status: TaskStatus; n: number }[] {
      return db
        .select({ status: tasks.status, n: sql<number>`count(*)` })
        .from(tasks)
        .where(and(eq(tasks.project_id, projectId), eq(tasks.cycle_seq, seq)))
        .groupBy(tasks.status)
        .all();
    },

    /**
     * One page of a project's tasks in key order (task 295): those with a key number above `afterSeq`, at most `limit`
     * (the key number is the task's per-project `seq`). Same filters as {@link list}.
     */
    page(projectId: string, filter: TaskListFilter, afterSeq: number | undefined, limit: number): Task[] {
      const statuses = filter.status === undefined ? undefined : [filter.status].flat();
      return db
        .select()
        .from(tasks)
        .where(
          and(
            eq(tasks.project_id, projectId),
            afterSeq !== undefined ? gt(tasks.seq, afterSeq) : undefined,
            statuses ? inArray(tasks.status, statuses) : undefined,
            filter.mode ? eq(tasks.mode, filter.mode) : undefined,
            filter.milestone_id ? eq(tasks.milestone_id, filter.milestone_id) : undefined,
            filter.source ? eq(tasks.source, filter.source) : undefined,
          ),
        )
        .orderBy(asc(tasks.seq))
        .limit(limit)
        .all()
        .map(toTask);
    },

    /**
     * Ids of the tasks `tasks/next` may pick for `mode`, best first (task 295; SPEC §4.3): priority, milestone order
     * (none last), owner-created first, oldest, lowest key. Only ids, so a project with thousands of tasks costs a
     * single index scan; the service loads candidates one by one until one has its dependencies done.
     */
    nextCandidateIds(
      projectId: string,
      mode: NextCandidateMode,
      routing: NextCandidateRouting = {},
      page?: NextCandidatePage,
    ): string[] {
      const notSide = routing.exclude?.length ? notInArray(tasks.type, routing.exclude as Task['type'][]) : undefined;
      const candidate =
        mode === 'merge'
          ? and(eq(tasks.type, 'merge'), eq(tasks.status, 'ready'))
          : mode === 'research' || mode === 'design'
            ? and(eq(tasks.status, 'ready'), inArray(tasks.type, (routing.types ?? [mode]) as Task['type'][]))
            : mode === 'dev'
              ? // Every ready task whatever its mode (VM-495): test runs take no ready work (VM-467), so a ready
                // `mode=test` task is a dev run's too; a test run verifies it in review.
                // A dev run of a research/design kind (VM-1839) takes only its kind's types.
                and(
                  ne(tasks.type, 'merge'),
                  eq(tasks.status, 'ready'),
                  notSide,
                  routing.types ? inArray(tasks.type, routing.types as Task['type'][]) : undefined,
                )
              : // Test runs verify every task in review — merge tasks too (a merge run hands its task to review, task 56).
                // Never ready work (VM-467): a test run may not start or complete a ready task, whatever its mode.
                eq(tasks.status, 'review');
      return (
        db
          .select({ id: tasks.id })
          .from(tasks)
          .leftJoin(milestones, eq(milestones.id, tasks.milestone_id))
          // An untrusted task nobody approved is never work for a run (VM-844), whatever status it reached.
          .where(
            and(
              eq(tasks.project_id, projectId),
              candidate,
              or(eq(tasks.untrusted, false), isNotNull(tasks.trust_approved_by)),
            ),
          )
          .orderBy(
            asc(tasks.priority),
            sql`CASE WHEN ${milestones.order} IS NULL THEN 1 ELSE 0 END`,
            asc(milestones.order),
            desc(sql`${tasks.source} = 'owner'`),
            asc(tasks.created_at),
            asc(tasks.seq),
          )
          .limit(page?.limit ?? -1)
          .offset(page?.offset ?? 0)
          .all()
          .map((r) => r.id)
      );
    },

    update(id: string, patch: TaskUpdate): Task | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      // Only a cancelled task doubles another (VM-2826): any other status drops the link in the same version.
      if (values.status !== undefined && values.status !== 'cancelled') values.duplicate_of = null;
      // Whoever took it or ended it: a run profile keeps only a ready task from starting (VM-2497).
      if (values.status !== undefined && values.status !== 'ready') values.run_wait = null;
      const row = db
        .update(tasks)
        .set({ ...values, ...bump(), updated_at: now() })
        .where(eq(tasks.id, id))
        .returning()
        .get();
      if (!row) return undefined;
      const task = toTask(row);
      record(task, 'update');
      return task;
    },

    /** Task counts per status over all projects (metrics). */
    countByStatus(): { status: TaskStatus; n: number }[] {
      return db
        .select({ status: tasks.status, n: sql<number>`count(*)` })
        .from(tasks)
        .groupBy(tasks.status)
        .all();
    },

    /** A project's tasks without their long texts (VM-3078), in key order; every one without a filter. */
    cards(projectId: string, filter?: CardFilter): TaskCard[] {
      const mine = eq(tasks.project_id, projectId);
      if (filter && 'newest' in filter) {
        return db
          .select(CARD)
          .from(tasks)
          .where(and(mine, CLOSED))
          .orderBy(desc(CLOSED_AT), desc(tasks.seq))
          .limit(filter.newest)
          .all()
          .reverse();
      }
      let which;
      if (!filter) which = undefined;
      else if ('open' in filter) which = notInArray(tasks.status, ['done', 'cancelled']);
      else if ('since' in filter) which = gte(tasks.updated_at, filter.since);
      // One JSON parameter: a project may have more ids than SQLite takes variables.
      else if ('ids' in filter)
        which = sql`${tasks.id} IN (SELECT value FROM json_each(${JSON.stringify(filter.ids)}))`;
      else {
        const id = filter.linkedTo;
        which = or(
          eq(tasks.parent_id, id),
          eq(tasks.for_task_id, id),
          eq(tasks.duplicate_of, id),
          sql`EXISTS (SELECT 1 FROM json_each(${tasks.depends_on}) WHERE json_each.value = ${id})`,
        );
      }
      return db.select(CARD).from(tasks).where(and(mine, which)).orderBy(asc(tasks.seq)).all();
    },

    /** A project's tasks in key order with only what lanes read of them. */
    laneTasks(projectId: string): LaneTask[] {
      return db.select(LANE_TASK).from(tasks).where(eq(tasks.project_id, projectId)).orderBy(asc(tasks.seq)).all();
    },

    /** Task counts of a project's milestones by status, or of the milestone `id` only. */
    milestoneCounts(projectId: string, id?: string): { milestone_id: string; status: TaskStatus; n: number }[] {
      return db
        .select({ milestone_id: sql<string>`${tasks.milestone_id}`, status: tasks.status, n: sql<number>`count(*)` })
        .from(tasks)
        .where(and(eq(tasks.project_id, projectId), id ? eq(tasks.milestone_id, id) : isNotNull(tasks.milestone_id)))
        .groupBy(tasks.milestone_id, tasks.status)
        .all();
    },

    /** A project's task counts: open, done, cancelled. */
    boardCounts(projectId: string): { open: number; done: number; cancelled: number } {
      const out = { open: 0, done: 0, cancelled: 0 };
      const rows = db
        .select({ status: tasks.status, n: sql<number>`count(*)` })
        .from(tasks)
        .where(eq(tasks.project_id, projectId))
        .groupBy(tasks.status)
        .all();
      for (const r of rows) out[r.status === 'done' || r.status === 'cancelled' ? r.status : 'open'] += r.n;
      return out;
    },

    /** Ids of a project's tasks with `q` in key, title or description, whatever the letter case of any alphabet. */
    idsWithText(projectId: string, q: string): string[] {
      const wanted = q.toLowerCase();
      return db
        .select({ id: tasks.id, key: tasks.key, title: tasks.title, description: tasks.description })
        .from(tasks)
        .where(eq(tasks.project_id, projectId))
        .orderBy(asc(tasks.seq))
        .all()
        .flatMap((t) => (`${t.key} ${t.title} ${t.description}`.toLowerCase().includes(wanted) ? [t.id] : []));
    },

    /** Tasks (any project) whose `depends_on` contains `id`. */
    dependents(id: string): Task[] {
      return db
        .select()
        .from(tasks)
        .where(sql`EXISTS (SELECT 1 FROM json_each(${tasks.depends_on}) WHERE json_each.value = ${id})`)
        .all()
        .map(toTask);
    },

    /** Tasks (any project) in status `waiting` on `id` (cross-project requests, SPEC §4.3). */
    waitingOn(id: string): Task[] {
      return db
        .select()
        .from(tasks)
        .where(and(eq(tasks.status, 'waiting'), eq(tasks.waiting_on, id)))
        .all()
        .map(toTask);
    },

    /** Direct subtasks of `id`. */
    children(id: string): Task[] {
      return db.select().from(tasks).where(eq(tasks.parent_id, id)).all().map(toTask);
    },

    /**
     * The project's tasks merged per task (VM-1610: learned footprints and hot files), newest merge first, at most
     * `limit` of the most recently updated ones with merge records. Light rows: no task text.
     */
    mergedTasks(projectId: string, limit = 1000): MergedTask[] {
      return db
        .select({
          id: tasks.id,
          parent_id: tasks.parent_id,
          milestone_id: tasks.milestone_id,
          labels: tasks.labels,
          merged: tasks.merged,
        })
        .from(tasks)
        .where(and(eq(tasks.project_id, projectId), isNotNull(tasks.merged)))
        .orderBy(desc(tasks.updated_at))
        .limit(limit)
        .all()
        .map(mergedTaskOf)
        .filter((m): m is MergedTask => m !== null)
        .sort((a, b) => (a.at === b.at ? 0 : a.at > b.at ? -1 : 1));
    },

    /** Tasks filed for `id` (VM-225: research tasks answering it). */
    filedFor(id: string): Task[] {
      return db.select().from(tasks).where(eq(tasks.for_task_id, id)).all().map(toTask);
    },

    /** Tasks cancelled as a duplicate of `id` (VM-2826). */
    duplicatesOf(id: string): Task[] {
      return db.select().from(tasks).where(eq(tasks.duplicate_of, id)).all().map(toTask);
    },

    /** Subtasks keep existing with `parent_id = null`. The key number is not reused. */
    delete(id: string): boolean {
      const task = this.get(id);
      if (!task) return false;
      record(task, 'delete', task.version + 1);
      return db.delete(tasks).where(eq(tasks.id, id)).run().changes > 0;
    },
  };
}

export type TaskRepository = ReturnType<typeof taskRepository>;
