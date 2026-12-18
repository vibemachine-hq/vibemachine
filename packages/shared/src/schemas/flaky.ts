/**
 * The flaky-test registry (task VM-1669, part of VM-1663, proposal VM-1597 §3.9): one record per test of a project
 * (file + name) that failed and then passed on the rerun. `POST /projects/:id/flaky-tests` (`vibem test flaky`)
 * reports an occurrence; the second one opens or updates exactly one task (label `flaky`). The owner quarantines a
 * test: the gate still runs and reports it but does not fail on it.
 */
import { z } from 'zod';
import { lineText, Timestamp } from './common.js';
import { named } from './registry.js';

/** Run ids kept per test (newest last). */
export const FLAKY_RUNS_KEPT = 20;
/** Report times kept per test (oldest dropped first; VM-1671: the per-day trend of the last 30 days). */
export const FLAKY_SEEN_KEPT = 100;
/** The days the flaky-test card's trend covers (VM-1671). */
export const FLAKY_TREND_DAYS = 30;
/** The occurrence that files the test's task (the first one could be a real failure that got fixed). */
export const FLAKY_TASK_AT = 2;
/**
 * New flaky tasks the registry files per project in 24 hours (VM-2152); tests past it join one open umbrella task
 * (label `flaky-umbrella`) instead.
 */
export const FLAKY_TASKS_PER_DAY = 3;
/** Tests flaky in one run that make it a group failure (VM-2152): their new tasks start in `backlog`. */
export const FLAKY_GROUP_AT = 3;

export const FlakyTest = named(
  'FlakyTest',
  z.object({
    id: z.string(),
    project_id: z.string(),
    /** Repo-relative test file (`e2e/screens-chat.spec.ts`). */
    file: z.string(),
    /** The test's name (Playwright title path or vitest full name). */
    name: z.string(),
    occurrences: z.int(),
    first_seen_at: Timestamp,
    last_seen_at: Timestamp,
    /** Runs that reported it, newest last (at most 20). */
    runs: z.array(z.string()),
    /**
     * When it was reported, oldest first (at most 100; VM-1671). Records from before it hold their last report only.
     */
    seen: z.array(Timestamp),
    /** The first attempt's error of the last report, if given. */
    last_error: z.string().nullable(),
    /** The task the registry filed or linked for it (one per test). */
    task_id: z.string().nullable(),
    task_key: z.string().nullable(),
    quarantined: z.boolean(),
    quarantined_by: z.string().nullable(),
    quarantined_at: Timestamp.nullable(),
    quarantine_reason: z.string().nullable(),
  }),
  'A test that failed and passed on the rerun: occurrences, runs, its task and quarantine (VM-1669)',
);
export type FlakyTest = z.infer<typeof FlakyTest>;

export const FlakyTestReport = named(
  'FlakyTestReport',
  z.object({
    file: lineText(500),
    name: lineText(1000),
    /** The first attempt's error (trimmed to 2,000 characters). */
    error: z.string().max(20_000).optional(),
    /** The reporting run; a run token's own run when left out. */
    run_id: z.string().max(64).optional(),
  }),
  'One flaky occurrence of a test (VM-1669)',
);
export type FlakyTestReport = z.infer<typeof FlakyTestReport>;

export const FLAKY_REPORT_ACTIONS = ['recorded', 'task_created', 'task_noted', 'task_reopened'] as const;

export const FlakyTestReportResult = named(
  'FlakyTestReportResult',
  z.object({
    test: FlakyTest,
    /** recorded (first occurrence), task_created, task_noted (the open task got a note) or task_reopened (filed anew). */
    action: z.enum(FLAKY_REPORT_ACTIONS),
  }),
  'The record after a report and what happened to its task (VM-1669)',
);
export type FlakyTestReportResult = z.infer<typeof FlakyTestReportResult>;

export const FlakyTestPatch = named(
  'FlakyTestPatch',
  z.object({
    quarantined: z.boolean(),
    reason: lineText(500).optional(),
  }),
  "The owner's quarantine of a flaky test (VM-1669)",
);
export type FlakyTestPatch = z.infer<typeof FlakyTestPatch>;
