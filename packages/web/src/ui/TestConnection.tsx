/**
 * "Test connection" in setup dialogs (task VM-2186; the rules are in `connectionTest.ts` and DESIGN.md): a Test button
 * that tests what the form holds now, the result with the capabilities the roles need, and the state the dialog's
 * primary button reads ("Add anyway" after a failed test of this draft).
 */
import { useMutation } from '@tanstack/react-query';
import { CircleCheck, CircleMinus, CircleX, TriangleAlert } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { errorMessage } from '../lib/api.js';
import { capitalFirst } from '../lib/capitalFirst.js';
import { Button } from '../pages/controls.js';
import { fromError, type ConnectionResult } from './connectionTest.js';
import { Pill } from './kit.js';

export interface ConnectionTestState {
  /** Test the draft as it is now. */
  test: () => void;
  pending: boolean;
  /** The result for the draft as it is now (null: not tested, or changed since). */
  result: ConnectionResult | null;
  /** A result exists but the form changed since: test again. */
  stale: boolean;
  /** The current draft failed its test: the primary button says "… anyway". */
  failed: boolean;
  /** Show a result from elsewhere (the test after save) for the current draft. */
  show: (r: ConnectionResult) => void;
}

/**
 * The test state of a draft. `draft` identifies what the form holds (e.g. the JSON of the body it would send): a
 * result belongs to the draft it was run for, and editing the form makes it stale.
 */
export function useConnectionTest(run: () => Promise<ConnectionResult>, draft: string): ConnectionTestState {
  const [last, setLast] = useState<{ draft: string; result: ConnectionResult } | null>(null);
  const m = useMutation({
    mutationFn: (_draft: string) => run(),
    onSuccess: (result, at) => setLast({ draft: at, result }),
    onError: (err, at) => setLast({ draft: at, result: fromError(errorMessage(err)) }),
  });
  const result = last && last.draft === draft ? last.result : null;
  return {
    test: () => m.mutate(draft),
    pending: m.isPending,
    result,
    stale: last !== null && result === null,
    failed: result !== null && !result.ok && !result.not_tested,
    show: (r) => setLast({ draft, result: r }),
  };
}

/** A result: the line in green or red (grey when the test could not tell), then the checks as pills (a failed one a role needs in red, with its reason). */
export function ConnectionResultView({
  result,
  pills = true,
  children,
}: {
  result: ConnectionResult;
  /** Show the checks as pills (off where the caller lists them itself). */
  pills?: boolean;
  children?: ReactNode;
}) {
  const needed = result.checks.filter((c) => !c.ok && c.needed_by);
  return (
    <div className="flex min-w-0 flex-col gap-1.5" role="status" data-testid="connection-result">
      <span
        className={`flex min-w-0 items-start gap-1.5 ${result.ok ? 'text-green' : result.not_tested ? 'text-tx2' : 'text-red'}`}
      >
        {result.ok ? (
          <CircleCheck size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
        ) : result.not_tested ? (
          <CircleMinus size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
        ) : (
          <CircleX size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
        )}
        <span className="min-w-0 [overflow-wrap:anywhere]">{result.summary}</span>
      </span>
      {(result.warnings ?? []).map((w) => (
        <span key={w} className="flex min-w-0 items-start gap-1.5 text-yellow" data-testid="connection-warning">
          <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 [overflow-wrap:anywhere]">{capitalFirst(w)}</span>
        </span>
      ))}
      {pills && result.checks.length ? (
        <div className="flex min-w-0 flex-wrap gap-1" aria-label="Checks">
          {result.checks.map((c) => (
            <span key={c.name} title={c.detail ?? undefined} className="max-w-full min-w-0">
              <Pill tone={c.ok ? 'green' : c.needed_by ? 'red' : 'tx3'} mono wrap>
                {c.ok ? c.name : c.unchecked ? `${c.name} ?` : `${c.name} ✕`}
              </Pill>
            </span>
          ))}
        </div>
      ) : null}
      {/* Phones have no hover: the reasons of what a role needs as text. */}
      {needed.some((c) => c.detail) ? (
        <ul className="flex min-w-0 flex-col gap-0.5 text-[12px] text-tx2">
          {needed
            .filter((c) => c.detail)
            .map((c) => (
              <li key={c.name} className="min-w-0 [overflow-wrap:anywhere]">
                <span className="font-mono">{c.name}</span>
                {` (${c.needed_by}): ${c.detail}`}
              </li>
            ))}
        </ul>
      ) : null}
      {children}
    </div>
  );
}

/**
 * The Test block of a setup dialog: a title, what the test does, the button and the result. `children` render under
 * the result (e.g. a repo's host key to trust).
 */
export function TestConnection({
  state,
  hint,
  label = 'Test connection',
  again = 'Test again',
  pills = true,
  disabled = false,
  disabledReason,
  children,
}: {
  state: ConnectionTestState;
  /** What the test does, in a few words. */
  hint: string;
  label?: string;
  /** The button once a result is shown. */
  again?: string;
  pills?: boolean;
  disabled?: boolean;
  /** Why it cannot run now (form incomplete, no node connected). */
  disabledReason?: string | undefined;
  children?: ReactNode;
}) {
  return (
    <section
      aria-label="Test connection"
      data-testid="test-connection"
      className="flex min-w-0 flex-col gap-2 rounded-md border border-bd bg-s1 px-3 py-2.5 text-[13px]"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 text-[12px] text-tx3">
          {disabled && disabledReason ? disabledReason : hint}
        </span>
        <Button disabled={disabled || state.pending} onClick={state.test}>
          {state.pending ? 'Testing…' : state.result ? again : label}
        </Button>
      </div>
      {state.result ? (
        <ConnectionResultView result={state.result} pills={pills}>
          {children}
        </ConnectionResultView>
      ) : null}
      {state.stale && !state.pending ? (
        <span className="text-[12px] text-tx3">Changed since the last test: test again.</span>
      ) : null}
    </section>
  );
}
