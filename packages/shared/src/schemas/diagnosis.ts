import { z } from 'zod';
import { Timestamp, Ulid } from './common.js';
import { named } from './registry.js';
import { DIAGNOSIS_OUTCOMES } from '../constants.js';

/**
 * Automatic failure diagnosis (task VM-1022, SPEC §6.4 "Failure diagnosis"): a failed run or a merge problem becomes a diagnosis request
 * for the project controller (the global controller for platform-level failures) with the facts; the controller
 * classifies it, acts, and reports the outcome, which reaches the owner as one notice line. Repeats of the same cause
 * are grouped into one diagnosis.
 */
/** `job_failed`: a job that ended failed twice in a row with the same cause (task VM-1122). */
export const DIAGNOSIS_KINDS = ['run_failed', 'merge_conflict', 'merge_failed', 'job_failed'] as const;
export const DiagnosisKind = named('DiagnosisKind', z.enum(DIAGNOSIS_KINDS));
export type DiagnosisKind = z.infer<typeof DiagnosisKind>;

/**
 * `sent`: with the controller, no outcome yet · `held`: not sent (rate limit, `notify` mode or no controller), the owner
 * got the facts · `done`: the controller reported its outcome.
 */
export const DIAGNOSIS_STATUSES = ['sent', 'held', 'done'] as const;
export const DiagnosisStatus = named('DiagnosisStatus', z.enum(DIAGNOSIS_STATUSES));
export type DiagnosisStatus = z.infer<typeof DiagnosisStatus>;

/**
 * What the controller did: `retry` (flaky or transient, started again once) · `bug` (a platform or code bug, filed) ·
 * `reopen` (a task problem: the task reopened with a note) · `fix` (a config fix proposed to the owner) · `none` (nothing
 * to do, e.g. already handled).
 */
export const DiagnosisOutcome = named('DiagnosisOutcome', z.enum(DIAGNOSIS_OUTCOMES));
export type DiagnosisOutcome = z.infer<typeof DiagnosisOutcome>;

/** Who diagnoses: the project controller, or the global controller for platform-level failures. */
export const DiagnosisTarget = z.enum(['project', 'global']);
export type DiagnosisTarget = z.infer<typeof DiagnosisTarget>;

export const DiagnosisFacts = z.object({
  /** The failed (or merging) run. */
  run_id: Ulid.nullable(),
  mode: z.string().nullable(),
  /** Run status at its end (`failed`, `lost`) or the merge result (`conflict`, `error`, `missing`). */
  status: z.string(),
  reason: z.string(),
  task_keys: z.array(z.string()),
  node: z.string().nullable(),
  /** Last lines of the run's system log (`step state: detail`), the failed step first. */
  log: z.array(z.string()),
  /** The merge (merge problems): branch, repo and base. */
  merge: z.object({ branch: z.string(), repo: z.string(), base: z.string(), task: z.string().nullable() }).nullable(),
  /**
   * The failed job (`job_failed`, task VM-1122): id, kind, the exit code when it reports one, and the job before it
   * that failed the same way. Absent on other kinds.
   */
  job: z
    .object({
      id: Ulid,
      kind: z.string(),
      exit_code: z.int().nullable(),
      previous_id: Ulid.nullable(),
    })
    .nullable()
    .optional(),
});
export type DiagnosisFacts = z.infer<typeof DiagnosisFacts>;

export const Diagnosis = named(
  'Diagnosis',
  z.object({
    id: Ulid,
    project_id: Ulid,
    kind: DiagnosisKind,
    /** The grouping key: kind + the reason with ids, numbers and hashes stripped. */
    cause: z.string(),
    /** One line: `dev run 5XK3QF failed: agent exited with code 1`. */
    title: z.string(),
    facts: DiagnosisFacts,
    target: DiagnosisTarget,
    status: DiagnosisStatus,
    /** Failures grouped into this one (1 = only the first). */
    count: z.int().min(1),
    /** Runs of the grouped failures, newest last (at most 20). */
    run_ids: z.array(Ulid),
    outcome: DiagnosisOutcome.nullable(),
    note: z.string().nullable(),
    /** The filed bug or reopened task (`VM-123`), when the outcome names one. */
    ref: z.string().nullable(),
    /** The owner's notice (inbox item) for it. */
    notice_id: Ulid.nullable(),
    created_at: Timestamp,
    last_seen_at: Timestamp,
    done_at: Timestamp.nullable(),
  }),
);
export type Diagnosis = z.infer<typeof Diagnosis>;

/** `POST /diagnoses/:id/outcome` (`vibem diagnosis done`). */
export const DiagnosisOutcomeRequest = named(
  'DiagnosisOutcomeRequest',
  z.object({
    outcome: DiagnosisOutcome,
    /** One line for the owner: what the cause was and what was done. */
    note: z.string().trim().min(3).max(1000),
    /** The filed bug or reopened task, e.g. `VM-123`. */
    ref: z.string().trim().max(64).optional(),
  }),
);
export type DiagnosisOutcomeRequest = z.input<typeof DiagnosisOutcomeRequest>;
