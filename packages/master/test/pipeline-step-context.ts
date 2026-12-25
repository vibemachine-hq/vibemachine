/** A {@link PipelineStepContext} for target unit tests (task VM-848): log collected, secrets from a map. */
import type { PipelineRun, PipelineStep } from '@vibem/shared';
import { onTestFinished } from 'vitest';
import type { PipelineStepContext, ReplacedRecords } from '../src/pipelines/targets.js';

/** What the runs of the current test replaced, by run and scope (the executor keeps it in the database). */
const replaced = new Map<string, Map<string, string>>();
function replacedOf(runId: string): ReplacedRecords {
  onTestFinished(() => replaced.clear());
  return {
    get: (scope) => replaced.get(`${runId}|${scope}`),
    keep: (scope, values) => {
      const kept = replaced.get(`${runId}|${scope}`) ?? new Map<string, string>();
      for (const [name, value] of values) if (!kept.has(name)) kept.set(name, value);
      replaced.set(`${runId}|${scope}`, kept);
    },
  };
}

export interface TestStepContext extends PipelineStepContext {
  /** Everything the target logged. */
  logged(): string;
  /** Secret names the target asked for. */
  asked: string[];
  abort(reason?: string): void;
}

export function stepContext(
  step: PipelineStep,
  opts: {
    env?: Record<string, string>;
    secrets?: Record<string, string>;
    outputs?: Record<string, Record<string, string>>;
    run?: Partial<PipelineRun>;
  } = {},
): TestStepContext {
  const chunks: string[] = [];
  const ac = new AbortController();
  const asked: string[] = [];
  const run = {
    id: '01JRUN00000000000000000000',
    version: 1,
    pipeline_id: '01JPIPE0000000000000000000',
    pipeline_name: 'deploy',
    pipeline_version: 1,
    project_id: '01JPROJ0000000000000000000',
    trigger: { type: 'manual', event_seq: null, ref: null, sha: null, data: {} },
    vars: {},
    commits: {},
    status: 'running',
    steps: [],
    rerun_of: null,
    from_step: null,
    job_id: null,
    error: null,
    created_by: 'owner',
    created_at: '2026-12-07T00:00:00.000Z',
    started_at: null,
    ended_at: null,
    ...opts.run,
  } as PipelineRun;
  return {
    run,
    pipeline: {
      id: run.pipeline_id,
      version: 1,
      project_id: run.project_id,
      name: run.pipeline_name,
      rules: {},
      vars: {},
      secrets: [],
      steps: [step],
      rollback_steps: [],
    },
    step,
    phase: 'main',
    attempt: 1,
    env: opts.env ?? {},
    outputs: opts.outputs ?? {},
    recordCommits: (commits) => void (run.commits = { ...commits, ...run.commits }),
    replaced: replacedOf(run.id),
    secret: (name) => {
      asked.push(name);
      const v = opts.secrets?.[name];
      if (v === undefined) throw new Error(`secret ${name} not found`);
      return v;
    },
    signal: ac.signal,
    log: (chunk) => chunks.push(chunk),
    redact: (text) =>
      Object.values(opts.secrets ?? {})
        .filter((v) => v.length >= 4)
        .reduce((t, v) => t.split(v).join('[REDACTED]'), text),
    logged: () => chunks.join(''),
    asked,
    abort: (reason = 'cancel') => ac.abort(reason),
  };
}
