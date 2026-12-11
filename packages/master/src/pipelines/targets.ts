/**
 * Step targets as the pipeline executor sees them (SPEC §17.45.2, task VM-988). The executor owns order, env, logs,
 * redaction, timeouts, retries and failure handling; a target only runs one attempt of one step where it belongs
 * (a node container, an SSH host, an HTTP request, …: VM-848 and later) and honours the abort signal (timeout or
 * cancel: stop the container, close the channel, abort the request). Every target has a fake in tests.
 */
import type { PipelineCheck, PipelineRun, PipelineStep, PipelineTargetKind } from '@vibem/shared';
import type { PipelineDefinition } from './executor.js';

export interface PipelineStepContext {
  run: PipelineRun;
  /** The definition at the run's version. */
  pipeline: PipelineDefinition;
  step: PipelineStep;
  phase: 'main' | 'rollback';
  /** 1-based. */
  attempt: number;
  /**
   * The step's environment: vars, the run's vars, the step's env, the pipeline's secrets (values), `VIBEM_PIPELINE*`,
   * `VIBEM_TRIGGER_*`, `VIBEM_STEP_<STEP>_<KEY>` of earlier steps (and `VIBEM_FAILED_STEP` in rollback steps). The
   * target adds `VIBEM_OUTPUT` (a file where it runs) and must never log the values.
   */
  env: Readonly<Record<string, string>>;
  /** Outputs of earlier steps by step name (HTTP placeholders `{{steps.s.outputs.k}}`). */
  outputs: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Plain value of a vault secret the pipeline may use (`key_secret`, header `{secret}`); registered for redaction. */
  secret(name: string): string;
  /** Aborted on the step's timeout (`reason` 'timeout'), on cancel ('cancel') and master shutdown ('shutdown'). */
  signal: AbortSignal;
  /** Output of the step, in chunks as it comes; the executor redacts it before anything is stored or streamed. */
  log(chunk: string): void;
  /**
   * `text` with every value the run's redactor knows replaced. A target that cuts text before logging it (the head of
   * an http answer) redacts first: a cut secret is no longer recognised (VM-1272).
   */
  redact(text: string): string;
}

export interface PipelineStepResult {
  /** 0 = success; HTTP steps answer 0 for an expected status, else 1. */
  exit_code: number;
  /** What the step wrote to `$VIBEM_OUTPUT` (`key=value` lines); parsed and capped by the executor. */
  output?: string;
  /**
   * Why a non-zero `exit_code` failed, when the target knows it better than a process exit code (VM-1252: an http step
   * says `HTTP 200, expected 418`); else the step's error is `exit code N`.
   */
  error?: string;
  /**
   * The target did not run the step and the run goes on (VM-1191: an agent step without a token cap or headroom): the
   * reason, logged and kept as the step's note; the step is `skipped`, `exit_code` is ignored.
   */
  skipped?: string;
  /**
   * The step succeeded and there is nothing more to do (VM-1563: `check_ci` with `on_not_green: end_run` and no green
   * commit): the reason is logged, the later main steps are skipped with it and the run succeeds.
   */
  end_run?: string;
}

/** What `validate` and `dryRun` see of the pipeline (the current definition, not a run's version). */
export interface PipelineTargetPipeline {
  /** null while it is being created. */
  id: string | null;
  project_id: string | null;
  name: string;
}

/**
 * One target kind (SPEC §17.45.2, `PipelineTarget {validate, dryRun, run, cancel}`): cancel is the abort signal of
 * `run` (timeout, cancel, shutdown), not a method.
 */
export interface PipelineTargetRunner {
  /** Runs one attempt; throws (or returns a non-zero exit code) when it failed. */
  run(ctx: PipelineStepContext): Promise<PipelineStepResult>;
  /** The run ended: remove what its steps shared (a node checkout). */
  cleanup?(runId: string): Promise<void>;
  /** Problems of a step only the target knows (at save, beside the schema and the service's checks); none = []. */
  validate?(step: PipelineStep, pipeline: PipelineTargetPipeline): string[];
  /**
   * The dry-run's checks of a step (§17.45.5): nothing runs and nothing is sent (ssh: a key exchange only, which
   * pins an unpinned host key). Never throws: a problem is an `error` check.
   */
  dryRun?(step: PipelineStep, pipeline: PipelineTargetPipeline, signal: AbortSignal): Promise<PipelineCheck[]>;
  /**
   * A run a master restart left behind that no `resume_after_restart` step can pick up (VM-1395): the target may know
   * from outside the database where it really is — a self-update rollback restores a backup the run took itself, so
   * its record is rewound to that step. Answers where to resume, else null (the run then fails as interrupted).
   * Never throws for "not mine".
   */
  reconcile?(run: PipelineRun, pipeline: PipelineDefinition): Promise<PipelineReconcile | null>;
  /**
   * Called once after the restart recovery (`reconcile` answered for every lost run): housekeeping of what the
   * target left outside the database, e.g. the self-update's detached rollback helpers (VM-1400). Never throws.
   */
  recovered?(): void;
}

/** How a target puts a rewound run back on track (VM-1395), or ends it as it really ended (VM-1400). */
export type PipelineReconcile = PipelineReconcileResume | PipelineReconcileEnd;

export interface PipelineReconcileResume {
  /** The main step to resume at; it must be marked `resume_after_restart`. Every earlier main step is `succeeded`. */
  resume_at: string;
  /** Outputs of earlier steps by name (what the rewound record lost). */
  outputs: Record<string, Record<string, string>>;
  /** Kept as the note (`error`) of the earlier steps that the record had not finished: where their result came from. */
  note: string;
}

/** The run already ended (its rollback ran) before the record was rewound: it ends `failed` with these steps. */
export interface PipelineReconcileEnd {
  end: {
    /** The run's error. */
    error: string;
    /** Steps by phase and name; a step not named is `cancelled` when it was pending or running, else kept. */
    steps: { phase: 'main' | 'rollback'; name: string; step: PipelineReconcileStep }[];
  };
}

export interface PipelineReconcileStep {
  status: 'succeeded' | 'failed' | 'skipped';
  exit_code?: number | null;
  outputs?: Record<string, string>;
  /** The step's `error` (why it failed, or where its result came from). */
  note?: string | null;
  /** Appended to the step's log. */
  log?: string;
}

/** Runners by target kind; a kind without one fails its step with a clear message. */
export type PipelineTargets = Partial<Record<PipelineTargetKind, PipelineTargetRunner>>;
