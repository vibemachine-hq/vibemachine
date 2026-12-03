/**
 * Stopping a run (task 66; split controls task 382): `StopButton` (one button, dialog offers both) for the header, and
 * `StopControls` (Stop gracefully · Kill, each confirmed) for the Live control bar.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Run } from '@vibem/shared';
import { Square, Zap } from 'lucide-react';
import { useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { Button, Dialog } from '../controls.js';
import { shortRun } from './model.js';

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
  const stop = useRunAction<{ kill: boolean }>(run, (body) => api.ops.stopRun({ params: { id: run.id }, body }));
  const queued = run.status === 'queued';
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
                kind="primary"
                disabled={stop.isPending}
                onClick={() => stop.mutate({ kill: false }, { onSuccess: () => setOpen(false) })}
              >
                {queued ? 'Stop' : 'Stop gracefully'}
              </Button>
            </>
          }
        >
          {queued ? (
            <p>The run has not started yet; it ends as stopped right away.</p>
          ) : (
            <p>
              Stop gracefully interrupts the agent and gives it a grace period to commit and hand off. Kill ends the
              container at once; uncommitted work is lost.
            </p>
          )}
          {stop.error ? <p className="mt-2 text-red">{errorMessage(stop.error)}</p> : null}
        </Dialog>
      ) : null}
    </>
  );
}

/** Live control bar: "Stop gracefully" and "Kill" as separate buttons, each with its own confirmation. */
export function StopControls({ run }: { run: Run }) {
  const [asking, setAsking] = useState<'stop' | 'kill' | null>(null);
  const stop = useRunAction<{ kill: boolean }>(run, (body) => api.ops.stopRun({ params: { id: run.id }, body }));
  const close = () => setAsking(null);
  return (
    <>
      <Button label="Stop gracefully" onClick={() => setAsking('stop')}>
        <Square size={12} aria-hidden="true" /> Stop gracefully
      </Button>
      <Button kind="danger" label="Kill run" onClick={() => setAsking('kill')}>
        <Zap size={12} aria-hidden="true" /> Kill
      </Button>
      {asking ? (
        <Dialog
          title={asking === 'kill' ? `Kill ${shortRun(run.id)}?` : `Stop ${shortRun(run.id)} gracefully?`}
          onClose={close}
          actions={
            <>
              <Button onClick={close}>Cancel</Button>
              <Button
                kind={asking === 'kill' ? 'danger' : 'primary'}
                disabled={stop.isPending}
                onClick={() => stop.mutate({ kill: asking === 'kill' }, { onSuccess: close })}
              >
                {asking === 'kill' ? 'Kill now' : 'Stop gracefully'}
              </Button>
            </>
          }
        >
          <p>
            {asking === 'kill'
              ? 'Kill ends the container at once; uncommitted work is lost.'
              : 'The agent is interrupted and gets a grace period to commit and hand off.'}
          </p>
          {stop.error ? <p className="mt-2 text-red">{errorMessage(stop.error)}</p> : null}
        </Dialog>
      ) : null}
    </>
  );
}
