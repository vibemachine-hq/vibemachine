/**
 * A run paused at one of its limits (VM-1763, VM-2829): which limit, the current number, how far it may be raised and
 * both answers. The hold's Inbox card asks the same question; the master closes it when it is answered here.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { GuardDecideBody, Run } from '@vibem/shared';
import { GUARD_OWNER_RAISE_FACTOR } from '@vibem/shared/light';
import { PauseCircle } from 'lucide-react';
import { useState } from 'react';
import { useMe } from '../../auth/AuthGate.js';
import { api, errorMessage } from '../../lib/api.js';
import { fullTime, until } from '../../ui/format.js';
import { ErrorLine } from '../../ui/kit.js';
import { Button, INPUT } from '../controls.js';
import { NOT_ALLOWED } from '../settings/CheckAction.js';
import { GUARD_LIMITS } from '../settings/guardLimitsModel.js';
import { LIVE_STATUSES } from './model.js';

type Hold = NonNullable<Run['stamps']['guard_hold']>;

/** The pending hold of a run; null once it ended or is being stopped (the master refuses an answer then). */
export function pendingHold(run: Pick<Run, 'status'> & { stamps?: Partial<Run['stamps']> | null }): Hold | null {
  if (!LIVE_STATUSES.has(run.status) || run.stamps?.soft_stop) return null;
  return run.stamps?.guard_hold ?? null;
}

/** The typed new limit as a number; null unless it is above the limit and at most `max`. */
export function newLimit(text: string, hold: Pick<Hold, 'limit'>, max: number): number | null {
  const n = /^\d+$/.test(text.trim()) ? Number(text.trim()) : NaN;
  return n > hold.limit && n <= max ? n : null;
}

export function GuardHoldBanner({ run }: { run: Run }) {
  const qc = useQueryClient();
  const me = useMe().data;
  const hold = pendingHold(run);
  const decide = useMutation({
    mutationFn: (body: GuardDecideBody) => api.ops.decideRunGuard({ params: { id: run.id }, body }),
    // Also after a refusal: the hold may have been answered elsewhere meanwhile.
    onSettled: () => {
      for (const root of ['runs', 'inbox', 'needs-me']) void qc.invalidateQueries({ queryKey: [root] });
    },
  });
  if (!hold) return null;
  return (
    <GuardHoldView
      // A second hold starts with its own suggestion.
      key={hold.at}
      hold={hold}
      refused={me && me.scope !== 'owner' ? NOT_ALLOWED : null}
      pending={decide.isPending}
      error={decide.error ? errorMessage(decide.error) : null}
      onDecide={decide.mutate}
    />
  );
}

export function GuardHoldView({
  hold,
  refused,
  pending,
  error,
  onDecide,
}: {
  hold: Hold;
  /** Why the reader may not answer. */
  refused: string | null;
  pending: boolean;
  error: string | null;
  onDecide: (body: GuardDecideBody) => void;
}) {
  const max = hold.limit * GUARD_OWNER_RAISE_FACTOR;
  // Twice the limit, like the Inbox card.
  const [text, setText] = useState(String(hold.limit * 2));
  const to = newLimit(text, hold, max);
  const label = GUARD_LIMITS.find((l) => l.key === hold.guard)?.label ?? hold.guard;
  const reason = 'answered on the run page';
  const off = pending || refused !== null;
  return (
    <section
      aria-label="Paused at a limit"
      className="flex min-w-0 flex-col gap-2 rounded-lg border border-yellow/40 bg-yellow/10 px-4 py-3 text-[13px] max-md:px-3"
    >
      <p className="flex min-w-0 items-start gap-2">
        <PauseCircle size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-yellow" />
        <span className="min-w-0 break-words">
          <strong className="font-semibold">{`Paused at a limit: ${label}, ${hold.count} of ${hold.limit}.`}</strong>{' '}
          {`You can raise it to at most ${max}. `}
          <span title={fullTime(hold.until)} className="text-tx2">
            {`Without an answer the run ends cleanly ${until(hold.until)}.`}
          </span>
        </span>
      </p>
      <div className="flex min-w-0 flex-wrap items-center gap-2 max-md:flex-col max-md:items-stretch">
        <label className="flex items-center gap-2 text-[12px] text-tx2">
          <span className="shrink-0">New limit</span>
          <input
            className={`${INPUT} md:h-8 md:w-28`}
            inputMode="numeric"
            value={text}
            disabled={off}
            aria-invalid={to === null}
            aria-describedby={to === null ? 'guard-hold-range' : undefined}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        <Button
          kind="primary"
          disabled={off || to === null}
          onClick={() => to !== null && onDecide({ decision: 'raise', to, reason })}
        >
          {to === null ? 'Let it go on' : `Let it go on (up to ${to})`}
        </Button>
        <Button disabled={off} onClick={() => onDecide({ decision: 'end', reason })}>
          End it cleanly
        </Button>
      </div>
      {to === null ? (
        <p id="guard-hold-range" className="text-[12px] text-red">
          {`Enter a number from ${hold.limit + 1} to ${max}.`}
        </p>
      ) : null}
      {refused ? <p className="text-[12px] text-tx2">{refused}</p> : null}
      {error ? <ErrorLine className="text-[12px] break-words">{error}</ErrorLine> : null}
    </section>
  );
}
