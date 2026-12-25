import {
  MACHINE_FIX_JOB,
  MACHINE_INSPECT_JOB,
  MACHINE_UPDATE_JOB,
  TEST_MACHINE_EXEC_JOB,
  TestMachineExecJobResult,
  type Job,
} from '@vibem/shared';

/** What the container runtime prints as the only output when it could not start the exec at all (seen in VM-1503). */
const NOT_STARTED = /^\s*(?:OCI runtime exec failed|exec \/\S+: )/;

const MACHINE_JOBS: readonly string[] = [MACHINE_INSPECT_JOB, MACHINE_FIX_JOB, MACHINE_UPDATE_JOB];

/**
 * Whether a failed job is a run's own test-machine script that ran and exited non-zero (task VM-2336). That exit code
 * is an answer to the run, which reads it at once: the platform did its part, so neither the failure diagnosis nor the
 * job crash loop counts it. A script that did not run or was cut short (node offline, machine gone, exec not started,
 * timeout, cancelled) is not one. The same goes for the exit code of an inspection or a plan step run as a job
 * (VM-3036): whoever started it reads it.
 */
export function isScriptExit(job: Job): boolean {
  if (job.status === 'failed' && MACHINE_JOBS.includes(job.kind)) {
    const r = job.result as { exit_code?: unknown; timed_out?: unknown } | null;
    return typeof r?.exit_code === 'number' && !r.timed_out;
  }
  if (job.kind !== TEST_MACHINE_EXEC_JOB || job.status !== 'failed') return false;
  const parsed = TestMachineExecJobResult.safeParse(job.result);
  if (!parsed.success) return false;
  const r = parsed.data;
  if (r.exit_code === null || r.error || r.timed_out || r.cancelled) return false;
  return !NOT_STARTED.test(r.stderr_tail) && !NOT_STARTED.test(r.stdout_tail);
}
