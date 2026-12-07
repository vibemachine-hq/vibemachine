/**
 * Step targets as the pipeline executor sees them (SPEC §17.45.2, task VM-988). The executor owns order, env, logs,
 * redaction, timeouts, retries and failure handling; a target only runs one attempt of one step where it belongs
 * (a node container, an SSH host, an HTTP request, …: VM-848 and later) and honours the abort signal (timeout or
 * cancel: stop the container, close the channel, abort the request). Every target has a fake in tests.
 */
import type { PipelineRun, PipelineStep, PipelineTargetKind } from '@vibem/shared';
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
}

export interface PipelineStepResult {
  /** 0 = success; HTTP steps answer 0 for an expected status, else 1. */
  exit_code: number;
  /** What the step wrote to `$VIBEM_OUTPUT` (`key=value` lines); parsed and capped by the executor. */
  output?: string;
}

export interface PipelineTargetRunner {
  /** Runs one attempt; throws (or returns a non-zero exit code) when it failed. */
  run(ctx: PipelineStepContext): Promise<PipelineStepResult>;
  /** The run ended: remove what its steps shared (a node checkout). */
  cleanup?(runId: string): Promise<void>;
}

/** Runners by target kind; a kind without one fails its step with a clear message. */
export type PipelineTargets = Partial<Record<PipelineTargetKind, PipelineTargetRunner>>;
