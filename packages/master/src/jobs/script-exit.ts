import { TEST_MACHINE_EXEC_JOB, TestMachineExecJobResult, type Job } from '@vibem/shared';

/** What the container runtime prints as the only output when it could not start the exec at all (seen in VM-1503). */
const NOT_STARTED = /^\s*(?:OCI runtime exec failed|exec \/\S+: )/;

/**
 * Whether a failed job is a run's own test-machine script that ran and exited non-zero (task VM-2336). That exit code
 * is an answer to the run, which reads it at once: the platform did its part, so neither the failure diagnosis nor the
 * job crash loop counts it. A script that did not run or was cut short (node offline, machine gone, exec not started,
 * timeout, cancelled) is not one.
 */
export function isScriptExit(job: Job): boolean {
  if (job.kind !== TEST_MACHINE_EXEC_JOB || job.status !== 'failed') return false;
  const parsed = TestMachineExecJobResult.safeParse(job.result);
  if (!parsed.success) return false;
  const r = parsed.data;
  if (r.exit_code === null || r.error || r.timed_out || r.cancelled) return false;
  return !NOT_STARTED.test(r.stderr_tail) && !NOT_STARTED.test(r.stdout_tail);
}
