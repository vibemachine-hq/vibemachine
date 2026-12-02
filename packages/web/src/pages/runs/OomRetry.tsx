/** Pills of the automatic retry after an OOM kill (task VM-322): on the retry run, and on the run it replaced. */
import type { Run } from '@vibem/shared';
import { Pill } from '../../ui/kit.js';
import { shortRun } from './model.js';

export function OomRetryPills({
  run,
  retry,
}: {
  run: Pick<Run, 'resources'>;
  /** The run that retried this one, when known. */
  retry?: Pick<Run, 'id' | 'resources'> | undefined;
}) {
  const of = run.resources?.limit_source === 'oom_retry' ? run.resources.oom_retry_of : undefined;
  return (
    <>
      {of ? (
        <Pill
          tone="blue"
          mono
          title={`Automatic retry of run ${shortRun(of)}, killed for memory, with ${run.resources?.limits.memory_mb} MB`}
        >
          OOM retry
        </Pill>
      ) : null}
      {retry ? (
        <Pill
          tone="yellow"
          mono
          title={`Killed for memory; retried as run ${shortRun(retry.id)} with ${retry.resources?.limits.memory_mb} MB`}
        >
          retried after OOM
        </Pill>
      ) : null}
    </>
  );
}
