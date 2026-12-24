import type { Job, JobLogLine, JobScope, JobStats, JobStatus, JsonObject } from '@vibem/shared';
import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, notInArray, or, sql } from 'drizzle-orm';
import { jobLogs, jobs } from '../schema.js';
import { bump, defined, hasKeys, type RepoContext } from './context.js';

export interface JobInput {
  kind: string;
  scope: JobScope;
  project_id?: string | null;
  node_id?: string | null;
  runs_on?: 'master' | 'node';
  params?: JsonObject;
  max_attempts?: number;
  key?: string | null;
  created_by: string;
}

export type JobUpdate = Partial<Omit<Job, 'id' | 'version' | 'kind' | 'created_at' | 'created_by'>>;

/** Which job kinds a queue takes (task VM-988: pipeline runs have a queue of their own). */
export interface JobKindFilter {
  only?: readonly string[];
  except?: readonly string[];
}

const kindWhere = (k: JobKindFilter | undefined) =>
  and(
    k?.only ? inArray(jobs.kind, [...k.only]) : undefined,
    k?.except?.length ? notInArray(jobs.kind, [...k.except]) : undefined,
  );

export interface JobListFilter {
  project_id?: string;
  node_id?: string;
  status?: JobStatus;
  kind?: string;
  /** Newest first, at most this many. */
  limit?: number;
}

/** Jobs (SPEC §17.20) and their log lines. */
export function jobRepository({ db, newId, now }: RepoContext) {
  return {
    create(input: JobInput): Job {
      const at = now();
      return db
        .insert(jobs)
        .values({
          id: newId(),
          kind: input.kind,
          scope: input.scope,
          project_id: input.project_id ?? null,
          node_id: input.node_id ?? null,
          runs_on: input.runs_on ?? 'master',
          status: 'queued',
          progress: { percent: 0, message: '' },
          params: input.params ?? {},
          result: null,
          error: null,
          attempts: 0,
          max_attempts: input.max_attempts ?? 3,
          next_attempt_at: null,
          key: input.key ?? null,
          cancel_requested: false,
          created_by: input.created_by,
          created_at: at,
          updated_at: at,
          started_at: null,
          ended_at: null,
        })
        .returning()
        .get() as Job;
    },

    get(id: string): Job | undefined {
      return db.select().from(jobs).where(eq(jobs.id, id)).get() as Job | undefined;
    },

    /** The newest job of `kind` with `key` whose status is one of `statuses`. */
    findByKey(kind: string, key: string, statuses: readonly JobStatus[]): Job | undefined {
      return db
        .select()
        .from(jobs)
        .where(and(eq(jobs.kind, kind), eq(jobs.key, key), inArray(jobs.status, [...statuses])))
        .orderBy(desc(jobs.created_at), desc(jobs.id))
        .get() as Job | undefined;
    },

    list(filter: JobListFilter = {}): Job[] {
      return db
        .select()
        .from(jobs)
        .where(
          and(
            filter.project_id ? eq(jobs.project_id, filter.project_id) : undefined,
            filter.status ? eq(jobs.status, filter.status) : undefined,
            filter.node_id ? eq(jobs.node_id, filter.node_id) : undefined,
            filter.kind ? eq(jobs.kind, filter.kind) : undefined,
          ),
        )
        .orderBy(desc(jobs.created_at), desc(jobs.id))
        .limit(filter.limit ?? -1)
        .all() as Job[];
    },

    /** Counts of all jobs (of a project), and of those that failed since a time (VM-2537). */
    stats(filter: { project_id?: string; since?: string } = {}): JobStats {
      const project = filter.project_id ? eq(jobs.project_id, filter.project_id) : undefined;
      const rows = db
        .select({ kind: jobs.kind, status: jobs.status, n: sql<number>`count(*)` })
        .from(jobs)
        .where(project)
        .groupBy(jobs.kind, jobs.status)
        .all();
      const by_status = { queued: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0 };
      const kinds = new Map<string, number>();
      for (const r of rows) {
        by_status[r.status as JobStatus] += r.n;
        kinds.set(r.kind, (kinds.get(r.kind) ?? 0) + r.n);
      }
      const failed_since = filter.since
        ? (db
            .select({ n: sql<number>`count(*)` })
            .from(jobs)
            .where(and(project, eq(jobs.status, 'failed'), gte(jobs.ended_at, filter.since)))
            .get()?.n ?? 0)
        : by_status.failed;
      return {
        total: Object.values(by_status).reduce((a, b) => a + b, 0),
        by_status,
        kinds: [...kinds].map(([kind, total]) => ({ kind, total })).sort((a, b) => (a.kind < b.kind ? -1 : 1)),
        failed_since,
      };
    },

    /**
     * The job of the same kind and owner (project, node) that ended (succeeded or failed) last before `job`, if any;
     * cancelled jobs are skipped (task VM-1122: a job failing twice in a row).
     */
    previousEnded(job: Pick<Job, 'id' | 'kind' | 'project_id' | 'node_id' | 'ended_at'>): Job | undefined {
      return db
        .select()
        .from(jobs)
        .where(
          and(
            eq(jobs.kind, job.kind),
            job.project_id ? eq(jobs.project_id, job.project_id) : isNull(jobs.project_id),
            job.node_id ? eq(jobs.node_id, job.node_id) : isNull(jobs.node_id),
            inArray(jobs.status, ['succeeded', 'failed']),
            sql`${jobs.id} <> ${job.id}`,
            job.ended_at ? lte(jobs.ended_at, job.ended_at) : undefined,
          ),
        )
        .orderBy(desc(jobs.ended_at), desc(jobs.id))
        .limit(1)
        .get() as Job | undefined;
    },

    /** Queued master jobs whose backoff has elapsed, oldest first. */
    runnable(at: string, limit: number, kinds?: JobKindFilter): Job[] {
      return db
        .select()
        .from(jobs)
        .where(
          and(
            kindWhere(kinds),
            eq(jobs.status, 'queued'),
            eq(jobs.runs_on, 'master'),
            or(isNull(jobs.next_attempt_at), lte(jobs.next_attempt_at, at)),
          ),
        )
        .orderBy(asc(jobs.created_at), asc(jobs.id))
        .limit(limit)
        .all() as Job[];
    },

    /** Earliest `next_attempt_at` of queued master jobs waiting for their backoff (null when none). */
    nextWakeup(kinds?: JobKindFilter): string | null {
      const row = db
        .select({ at: sql<string | null>`min(${jobs.next_attempt_at})` })
        .from(jobs)
        .where(and(kindWhere(kinds), eq(jobs.status, 'queued'), eq(jobs.runs_on, 'master')))
        .get();
      return row?.at ?? null;
    },

    byStatus(status: JobStatus): Job[] {
      return db.select().from(jobs).where(eq(jobs.status, status)).all() as Job[];
    },

    update(id: string, patch: JobUpdate): Job | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      return db
        .update(jobs)
        .set({ ...values, ...bump(), updated_at: now() })
        .where(eq(jobs.id, id))
        .returning()
        .get() as Job | undefined;
    },

    /** Updates only while the job is in `from` (compare-and-set); undefined when it moved on. */
    transition(id: string, from: readonly JobStatus[], patch: JobUpdate): Job | undefined {
      return db
        .update(jobs)
        .set({ ...defined(patch), ...bump(), updated_at: now() })
        .where(and(eq(jobs.id, id), inArray(jobs.status, [...from])))
        .returning()
        .get() as Job | undefined;
    },

    appendLog(jobId: string, attempt: number, line: string): void {
      db.insert(jobLogs).values({ job_id: jobId, attempt, at: now(), line }).run();
    },

    logCount(jobId: string): number {
      return (
        db
          .select({ n: sql<number>`count(*)` })
          .from(jobLogs)
          .where(eq(jobLogs.job_id, jobId))
          .get()?.n ?? 0
      );
    },

    /**
     * Shortens a job's log to its first `head` and newest `tail` lines (VM-2907) with one line between them that says how
     * many were left out, over all calls. That line takes the seq of the newest removed one: a follower that asks for
     * `seq > n` and is behind reads it before the lines that are left, one that is not behind never sees it. It has
     * attempt 0, which no line of a runner has, so output cannot pass for it. Returns the lines kept; call it in a
     * transaction.
     */
    trimLog(jobId: string, head: number, tail: number): number {
      const total = this.logCount(jobId);
      if (total <= head + 1 + tail) return total;
      const at = (offset: number) =>
        db
          .select({ seq: jobLogs.seq, attempt: jobLogs.attempt, line: jobLogs.line })
          .from(jobLogs)
          .where(eq(jobLogs.job_id, jobId))
          .orderBy(asc(jobLogs.seq))
          .limit(1)
          .offset(offset)
          .get()!;
      const first = at(head);
      const last = at(total - tail - 1);
      const before = first.attempt === 0 ? /^… (\d+) lines left out here/.exec(first.line) : null;
      const removed = total - tail - head + (before ? Number(before[1]) - 1 : 0);
      db.delete(jobLogs)
        .where(and(eq(jobLogs.job_id, jobId), gte(jobLogs.seq, first.seq), lt(jobLogs.seq, last.seq)))
        .run();
      db.update(jobLogs)
        .set({
          attempt: 0,
          line: `… ${removed} lines left out here: the log keeps the first ${head} and the newest lines`,
        })
        .where(eq(jobLogs.seq, last.seq))
        .run();
      return head + 1 + tail;
    },

    /** The last `n` log lines, oldest first (VM-1001: a progress card's tail). */
    logTail(jobId: string, n: number): JobLogLine[] {
      return db
        .select({ seq: jobLogs.seq, at: jobLogs.at, attempt: jobLogs.attempt, line: jobLogs.line })
        .from(jobLogs)
        .where(eq(jobLogs.job_id, jobId))
        .orderBy(desc(jobLogs.seq))
        .limit(n)
        .all()
        .reverse();
    },

    logs(jobId: string): JobLogLine[] {
      return db
        .select({ seq: jobLogs.seq, at: jobLogs.at, attempt: jobLogs.attempt, line: jobLogs.line })
        .from(jobLogs)
        .where(eq(jobLogs.job_id, jobId))
        .orderBy(asc(jobLogs.seq))
        .all();
    },
  };
}

export type JobRepository = ReturnType<typeof jobRepository>;
