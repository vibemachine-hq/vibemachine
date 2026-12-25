/**
 * A mutation whose state every component with the same key shows (VM-3032): a table row and its phone card are both in
 * the page and CSS hides one by width, so an action pressed in one must show its busy line and its answer in the other
 * too. Only what was sent since the component appeared counts: an answer does not come back on the next visit.
 */
import { useMutation, useMutationState, type MutationKey, type MutationState } from '@tanstack/react-query';
import { useState } from 'react';

/** The last run sent since `since`, and the last one that succeeded (a new run keeps its answer until it has its own). */
export function lastRuns<S extends Pick<MutationState, 'status' | 'submittedAt'>>(
  runs: readonly S[],
  since: number,
): { last: S | undefined; answered: S | undefined } {
  const own = runs.filter((r) => r.submittedAt >= since).sort((a, b) => a.submittedAt - b.submittedAt);
  return { last: own.at(-1), answered: own.filter((r) => r.status === 'success').at(-1) };
}

export function useSharedMutation<Data, Vars = void>(
  key: MutationKey,
  options: {
    mutationFn: (vars: Vars) => Promise<Data>;
    onSuccess?: (data: Data) => void;
    onError?: () => void;
    onSettled?: () => void;
  },
) {
  const [since] = useState(() => Date.now());
  const { mutate } = useMutation<Data, Error, Vars>({ ...options, mutationKey: key });
  const runs = useMutationState<MutationState<Data, Error, Vars>>({ filters: { mutationKey: key, exact: true } });
  const { last, answered } = lastRuns(runs, since);
  return {
    mutate,
    isPending: last?.status === 'pending',
    data: last?.data,
    error: last?.error ?? null,
    variables: last?.variables,
    answered,
  };
}
