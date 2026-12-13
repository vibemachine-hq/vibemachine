/**
 * The work cycle of a project from `workflow.*` (VM-1723): what the scheduler, lanes, tasks and prompts read instead
 * of the retired `parallel.dev_runs|tests|test_sessions`.
 *
 * - `parallel` (VM-1786): dev runs up to `max_dev_runs` (automatic parallel runs beside lanes when above 1), merge and
 *   test runs beside them as soon as their work is ready, up to `max_merge_test_runs` each.
 * - `direct` (VM-1785): phases — one dev run, or one per open lane (capped by `max_dev_runs`), then merge, then up to
 *   `max_merge_test_runs` test sessions; they never overlap.
 */
import type { WorkflowMode } from './schema.js';

export interface WorkCycle {
  mode: WorkflowMode;
  /** Dev runs of the project at once, lanes included. */
  devRuns: number;
  /** Automatic parallel dev runs on the main stream (VM-1644): only in parallel mode with more than one dev run. */
  auto: boolean;
  /** Test runs start beside dev runs (else a test pass runs alone and dev waits). */
  testsBeside: boolean;
  /** Test sessions of the project at once. */
  testSessions: number;
}

export function workCycle(config: {
  workflow: { mode: WorkflowMode; max_dev_runs: number; max_merge_test_runs: number };
}): WorkCycle {
  const w = config.workflow;
  const parallel = w.mode === 'parallel';
  return {
    mode: w.mode,
    devRuns: w.max_dev_runs,
    auto: parallel && w.max_dev_runs > 1,
    testsBeside: parallel,
    testSessions: w.max_merge_test_runs,
  };
}
