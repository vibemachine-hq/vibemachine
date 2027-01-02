/**
 * Step targets as the pipeline executor sees them (SPEC §17.45.2, task VM-988). The executor owns order, env, logs,
 * redaction, timeouts, retries and failure handling; a target only runs one attempt of one step where it belongs
 * (a node container, an SSH host, an HTTP request, …: VM-848 and later) and honours the abort signal (timeout or
 * cancel: stop the container, close the channel, abort the request). Every target has a fake in tests.
 */
import type { PipelineCheck, PipelineRun, PipelineStep, PipelineTargetKind } from '@vibem/shared';
import type { PipelineDefinition } from './executor.js';
import type { CollectedFile } from './node-scripts.js';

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
  /**
   * Records the commits a checkout of this run got (`run.commits`, VM-2476): the first one of a repo counts, every
   * later node step, a resume after a restart and a rerun check out the same.
   */
  recordCommits(commits: Readonly<Record<string, string>>): void;
  /** What the run's deploy steps replaced, for its rollback steps (VM-2264): kept with the run over a master restart. */
  replaced: ReplacedRecords;
  /** Plain value of a vault secret the pipeline may use (`key_secret`, header `{secret}`); registered for redaction. */
  secret(name: string): string;
  /** Aborted on the step's timeout (`reason` 'timeout'), on cancel ('cancel') and master shutdown ('shutdown'). */
  signal: AbortSignal;
  /** Runs a wait before the step's work (its node reconnects, VM-2261); the step's timeout starts again after it. */
  untimed?<T>(wait: () => Promise<T>): Promise<T>;
  /** Output of the step, in chunks as it comes; the executor redacts it before anything is stored or streamed. */
  log(chunk: string): void;
  /**
   * `text` with every value the run's redactor knows replaced. A target that cuts text before logging it (the head of
   * an http answer) redacts first: a cut secret is no longer recognised (VM-1272).
   */
  redact(text: string): string;
}

/** Per target (`scope`): object → the version it had before the run (VM-2264). */
export interface ReplacedRecords {
  /** undefined: no step of the run recorded this scope; an empty map: one did and replaced nothing. */
  get(scope: string): ReadonlyMap<string, string> | undefined;
  /** The first version kept of an object stays. */
  keep(scope: string, values: Iterable<readonly [string, string]>): void;
}

/**
 * For a rollback step without a record: whether a main step on the same target succeeded in this run (or in the run a
 * rerun copied it from). Deploying the step's own files would then put the new version there again (VM-2264).
 */
export function deployedInRun(ctx: PipelineStepContext, same: (target: PipelineStep['target']) => boolean): boolean {
  return ctx.pipeline.steps.some(
    (s) => same(s.target) && ctx.run.steps.some((r) => r.phase === 'main' && r.name === s.name && r.exit_code === 0),
  );
}

export interface PipelineStepResult {
  /** 0 = success; HTTP steps answer 0 for an expected status, else 1. */
  exit_code: number;
  /** What the step wrote to `$VIBEM_OUTPUT` (`key=value` lines); parsed and capped by the executor. */
  output?: string;
  /** The file of the step's `record_build.file` (VM-3148): stored, or why not; the step succeeded either way. */
  file?: CollectedFile;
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
  /**
   * The step stops here until the owner approves (VM-3119): the run waits (`waiting_approval`) with this card and holds
   * no job. Approved, it runs this step again from its start, after the target's `approved`; anything else rejects it.
   */
  hold?: PipelineHold;
}

/** The approval card of a step that waits for the owner. */
export interface PipelineHold {
  title: string;
  context: string;
  /** Label of the approving option. */
  approve: string;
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
  /** The owner approved the card of this step's `hold` (VM-3119). Called before the run goes back to the queue. */
  approved?(runId: string, step: string): void;
  /**
   * The master started: ends what steps of the process before it left behind (VM-2440). Called once, before any step
   * runs; it finds the leftovers before its first await.
   */
  recover?(): Promise<void>;
  /** Problems of a step only the target knows (at save, beside the schema and the service's checks); none = []. */
  validate?(step: PipelineStep, pipeline: PipelineTargetPipeline): string[];
  /**
   * The dry-run's checks of a step (§17.45.5): the step's command never runs. Host keys are checked (a key exchange,
   * which pins an unpinned host key) and, with `secret` (VM-2192), the target logs in as the step would and does
   * nothing else: ssh runs `true`, docker asks the engine's version, kubernetes asks whether it may deploy (a
   * SelfSubjectAccessReview), portainer lists its environments. Never throws: a problem is an `error` check (a login
   * the target refused, with its fix), a place the master cannot reach but a node might is a `warn`.
   */
  dryRun?(
    step: PipelineStep,
    pipeline: PipelineTargetPipeline,
    signal: AbortSignal,
    secret?: DryRunSecret,
  ): Promise<PipelineCheck[]>;
}

/**
 * A vault secret's value for a dry-run login (VM-2192), under the rules a run reads it with (the pipeline's project);
 * throws when it is missing or not allowed. External refs (`<integration>:…`) are not read by a dry-run: `null`.
 */
export type DryRunSecret = (name: string) => string | null;

/** Runners by target kind; a kind without one fails its step with a clear message. */
export type PipelineTargets = Partial<Record<PipelineTargetKind, PipelineTargetRunner>>;
