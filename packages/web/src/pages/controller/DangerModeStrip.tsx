/**
 * Danger mode in the Controller chat (task VM-471): while `controllers.danger_mode` is on, a red strip over the
 * chat says so, with the time left, the host and a one-click "Stop now" (the shell's banner shows it on every page too).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ShieldAlert } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import { remaining } from '../../shell/Shell.js';
import { usePlain } from '../../ui/simple.js';

export function DangerModeStrip() {
  const client = useQueryClient();
  const plain = usePlain();
  const q = useQuery({
    queryKey: ['config', 'danger'],
    queryFn: () => api.ops.getDangerSwitches(),
    refetchInterval: 60_000,
    staleTime: 30_000,
  });
  const stop = useMutation({
    mutationFn: () => api.ops.setDangerSwitch({ body: { switch: 'danger_mode', on: false } }),
    onSuccess: (state) => {
      client.setQueryData(['config', 'danger'], state);
      void client.invalidateQueries({ queryKey: ['config'] });
    },
  });
  const mode = q.data?.active.find((a) => a.switch === 'danger_mode');
  if (!mode) return null;
  return (
    <div
      role="alert"
      data-testid="danger-mode-strip"
      className="flex flex-wrap items-center gap-2 rounded-t-lg border-b px-3 py-2 text-[12px]"
      style={{
        background: 'color-mix(in srgb, var(--red) 14%, transparent)',
        borderColor: 'color-mix(in srgb, var(--red) 45%, transparent)',
      }}
    >
      <ShieldAlert size={15} className="shrink-0" style={{ color: 'var(--red)' }} aria-hidden="true" />
      <span className="min-w-0 flex-1 break-words">
        <strong className="font-semibold">Danger mode</strong> — this controller acts as you on{' '}
        {mode.node ? `${plain('node')} ${mode.node.name}` : "the master's host"}
        <span className="text-tx2">{mode.until ? ` · ${remaining(mode.until)} left` : ''}</span>
      </span>
      <button
        type="button"
        disabled={stop.isPending}
        onClick={() => stop.mutate()}
        className="h-7 shrink-0 rounded-md border px-2.5 text-[12px] font-semibold disabled:opacity-50 max-md:h-9"
        style={{ color: 'var(--red)', borderColor: 'color-mix(in srgb, var(--red) 60%, transparent)' }}
      >
        Stop now
      </button>
      {/* The strip is the alert already: a change inside it is announced, a nested alert would speak twice (VM-2114). */}
      {stop.error ? <span className="w-full text-red">{errorMessage(stop.error)}</span> : null}
    </div>
  );
}
