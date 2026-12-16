/**
 * Stopping a run (task 66; split controls task 382): `StopButton` (one button, dialog offers every kind) for the
 * header, and `StopControls` (Finish and stop · Stop gracefully · Kill, each confirmed) for the Live control bar.
 * "Finish and stop" (VM-1713): the run finishes its current task, takes no new one, then ends; `FinishingNote` shows
 * the pending request with its Cancel.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Run } from '@vibem/shared';
import { CircleStop, Square, Zap } from 'lucide-react';
import { useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { Button, Dialog } from '../controls.js';
import { ago } from '../../ui/format.js';
import { shortRun } from './model.js';
import { ErrorLine } from '../../ui/kit.js';

type StopBody = { kill?: boolean; finish?: boolean; cancel_finish?: boolean };

/** Runs that work on tasks (VM-1713): "Finish and stop" applies to them, not to controller or chat sessions. */
const TASK_MODES: ReadonlySet<string> = new Set(['dev', 'test', 'merge', 'research', 'design']);

/** "Finish and stop" can be asked: a running task run without a pending request or stop (VM-1713). */
export function canFinish(run: Pick<Run, 'status' | 'mode'> & { stamps?: Partial<Run['stamps']> | null }): boolean {
  return run.status === 'running' && TASK_MODES.has(run.mode) && !run.stamps?.finish_request && !run.stamps?.soft_stop;
}

/** `finishing VM-12: stops after this task (requested by owner, 12 min ago)`; null without a pending request. */
export function finishingText(
  run: Pick<Run, 'status'> & { stamps?: Partial<Run['stamps']> | null },
  now = Date.now(),
): string | null {
  const f = run.stamps?.finish_request;
  if (!f || (run.status !== 'running' && run.status !== 'starting')) return null;
  const what = f.task_key ? `finishing ${f.task_key}` : 'finishing its task';
  return `${what}: stops after this task (${f.reason}, ${ago(f.at, now)})`;
}

const FINISH_HELP =
  'Finish and stop lets the agent finish the task it is working on (tests, commit, review or handoff), take no new ' +
  'task, then end; if it is not done within the time limit it gets two minutes to hand off.';

export const runKey = (id: string) => ['runs', 'one', id] as const;

export function useRunAction<B>(run: Run, call: (body: B) => Promise<unknown>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: call,
    onSuccess: (updated) => {
      if (updated && typeof updated === 'object' && 'id' in updated) qc.setQueryData(runKey(run.id), updated);
      void qc.invalidateQueries({ queryKey: ['runs'] });
    },
  });
}

/** Stop: graceful (interrupt + grace period) or Kill at once, confirmed in a dialog. */
export function StopButton({ run }: { run: Run }) {
  const [open, setOpen] = useState(false);
  const stop = useRunAction<StopBody>(run, (body) => api.ops.stopRun({ params: { id: run.id }, body }));
  const queued = run.status === 'queued';
  const finish = canFinish(run);
  return (
    <>
      <Button kind="danger" onClick={() => setOpen(true)}>
        <Square size={12} aria-hidden="true" />
        Stop
      </Button>
      {open ? (
        <Dialog
          title={`Stop ${shortRun(run.id)}?`}
          onClose={() => setOpen(false)}
          actions={
            <>
              {/* A plain way back, like the sibling dialogs (VM-393). */}
              <Button onClick={() => setOpen(false)}>Cancel</Button>
              {queued ? null : (
                <Button
                  kind="danger"
                  disabled={stop.isPending}
                  onClick={() => stop.mutate({ kill: true }, { onSuccess: () => setOpen(false) })}
                >
                  Kill now
                </Button>
              )}
              <Button
                kind={finish ? undefined : 'primary'}
                disabled={stop.isPending}
                onClick={() => stop.mutate({ kill: false }, { onSuccess: () => setOpen(false) })}
              >
                {queued ? 'Stop' : 'Stop gracefully'}
              </Button>
              {finish ? (
                <Button
                  kind="primary"
                  disabled={stop.isPending}
                  onClick={() => stop.mutate({ finish: true }, { onSuccess: () => setOpen(false) })}
                >
                  Finish and stop
                </Button>
              ) : null}
            </>
          }
        >
          {queued ? (
            <p>The run has not started yet; it ends as stopped right away.</p>
          ) : (
            <>
              {finish ? <p className="mb-2">{FINISH_HELP}</p> : null}
              <p>
                Stop gracefully interrupts the agent and gives it a grace period to commit and hand off. Kill ends the
                container at once; uncommitted work is lost.
              </p>
            </>
          )}
          {stop.error ? <ErrorLine className="mt-2">{errorMessage(stop.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </>
  );
}

/** Live control bar: "Stop gracefully" and "Kill" as separate buttons, each with its own confirmation. */
export function StopControls({ run }: { run: Run }) {
  const [asking, setAsking] = useState<'finish' | 'stop' | 'kill' | null>(null);
  const stop = useRunAction<StopBody>(run, (body) => api.ops.stopRun({ params: { id: run.id }, body }));
  const close = () => setAsking(null);
  const title =
    asking === 'kill'
      ? `Kill ${shortRun(run.id)}?`
      : asking === 'finish'
        ? `Finish and stop ${shortRun(run.id)}?`
        : `Stop ${shortRun(run.id)} gracefully?`;
  return (
    <>
      {canFinish(run) ? (
        <Button label="Finish and stop" onClick={() => setAsking('finish')}>
          <CircleStop size={12} aria-hidden="true" /> Finish and stop
        </Button>
      ) : null}
      <Button label="Stop gracefully" onClick={() => setAsking('stop')}>
        <Square size={12} aria-hidden="true" /> Stop gracefully
      </Button>
      <Button kind="danger" label="Kill run" onClick={() => setAsking('kill')}>
        <Zap size={12} aria-hidden="true" /> Kill
      </Button>
      {asking ? (
        <Dialog
          title={title}
          onClose={close}
          actions={
            <>
              <Button onClick={close}>Cancel</Button>
              <Button
                kind={asking === 'kill' ? 'danger' : 'primary'}
                disabled={stop.isPending}
                onClick={() =>
                  stop.mutate(asking === 'finish' ? { finish: true } : { kill: asking === 'kill' }, {
                    onSuccess: close,
                  })
                }
              >
                {asking === 'kill' ? 'Kill now' : asking === 'finish' ? 'Finish and stop' : 'Stop gracefully'}
              </Button>
            </>
          }
        >
          <p>
            {asking === 'kill'
              ? 'Kill ends the container at once; uncommitted work is lost.'
              : asking === 'finish'
                ? FINISH_HELP
                : 'The agent is interrupted and gets a grace period to commit and hand off.'}
          </p>
          {stop.error ? <ErrorLine className="mt-2">{errorMessage(stop.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </>
  );
}

/**
 * A pending "Finish and stop" (VM-1713): `finishing VM-12: stops after this task (requested by owner, 12 min ago)`
 * with a Cancel that lifts it (the run is told to carry on). Null without one.
 */
export function FinishingNote({ run, readOnly = false }: { run: Run; readOnly?: boolean }) {
  const cancel = useRunAction<StopBody>(run, (body) => api.ops.stopRun({ params: { id: run.id }, body }));
  const text = finishingText(run);
  if (!text) return null;
  return (
    <p
      data-testid="run-finishing"
      className="flex flex-wrap items-center gap-2 pl-10 text-[12px] break-words text-yellow max-md:pl-0"
    >
      <span className="inline-flex items-center gap-1.5 rounded-full border border-yellow/40 bg-yellow/10 px-2 py-0.5">
        <CircleStop size={12} aria-hidden="true" />
        <span className="min-w-0">{text}</span>
      </span>
      {readOnly || run.stamps?.soft_stop ? null : (
        <Button
          label="Cancel Finish and stop"
          disabled={cancel.isPending}
          onClick={() => cancel.mutate({ cancel_finish: true })}
        >
          Cancel
        </Button>
      )}
      {cancel.error ? (
        <span role="alert" className="text-red">
          {errorMessage(cancel.error)}
        </span>
      ) : null}
    </p>
  );
}
