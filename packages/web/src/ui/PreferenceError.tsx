/**
 * "Not saved" message for the owner's preferences (VM-2513): the interface mode and the pinned projects are written
 * optimistically from many places (sidebar, phone menu, project page, search), so a refused write only snapped back.
 * The shell shows this once for all of them. It stays until it is dismissed or the same change is made again.
 */
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { AlertTriangle, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { errorMessage } from '../lib/api.js';
import { PINS_MUTATION_KEY, PREFERENCES_KEY, type PinChange } from './pins.js';
import { UI_MODE_MUTATION_KEY } from './uiMode.js';

export interface PreferenceFailure {
  /** What the change was about: the mode, or one project's pin. */
  target: string;
  title: string;
  reason: string;
}

function describeWrite(
  key: readonly unknown[],
  variables: unknown,
): Pick<PreferenceFailure, 'target' | 'title'> | null {
  if (key[1] === UI_MODE_MUTATION_KEY[1]) return { target: 'mode', title: 'Expert mode was not changed' };
  if (key[1] !== PINS_MUTATION_KEY[1]) return null;
  const change = variables as PinChange;
  const title = {
    pin: 'The project was not pinned',
    unpin: 'The project was not unpinned',
    move: 'The order of the pinned projects was not saved',
  }[change.op];
  return { target: `pin:${change.id}`, title };
}

/** Calls `set` with each failed preference write, and with null once the same thing is written again. */
export function watchPreferenceWrites(
  client: QueryClient,
  set: (next: (shown: PreferenceFailure | null) => PreferenceFailure | null) => void,
): () => void {
  return client.getMutationCache().subscribe((event) => {
    if (event.type !== 'updated') return;
    const key = event.mutation.options.mutationKey;
    if (key?.[0] !== PREFERENCES_KEY[0]) return;
    const { action } = event;
    if (action.type !== 'pending' && action.type !== 'error') return;
    const write = describeWrite(key, event.mutation.state.variables);
    if (!write) return;
    if (action.type === 'error') set(() => ({ ...write, reason: errorMessage(action.error) }));
    else set((shown) => (shown?.target === write.target ? null : shown));
  });
}

export function PreferenceError() {
  const client = useQueryClient();
  const [failure, setFailure] = useState<PreferenceFailure | null>(null);
  useEffect(() => watchPreferenceWrites(client, setFailure), [client]);
  return failure ? <PreferenceErrorToast failure={failure} onDismiss={() => setFailure(null)} /> : null;
}

export function PreferenceErrorToast({ failure, onDismiss }: { failure: PreferenceFailure; onDismiss: () => void }) {
  return (
    <div
      role="alert"
      data-testid="preference-error"
      // Above the menus and sheets the change is made from; on phones above the bottom tabs.
      className="fixed right-4 bottom-4 z-[90] flex w-[360px] max-w-[calc(100vw-24px)] items-start gap-2 rounded-lg border border-red bg-s1 px-3 py-2.5 text-tx shadow-lg max-md:right-3 max-md:bottom-[calc(64px+env(safe-area-inset-bottom))] max-md:w-[calc(100vw-24px)]"
    >
      <AlertTriangle size={16} aria-hidden className="mt-0.5 shrink-0 text-red" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-[13px] font-semibold">{failure.title}</span>
        <span className="text-[12px] break-words text-tx2">{failure.reason}</span>
      </span>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={onDismiss}
        className="-m-1 flex size-7 shrink-0 items-center justify-center rounded-md text-tx3 hover:bg-s2 hover:text-tx max-md:size-11"
      >
        <X size={14} aria-hidden />
      </button>
    </div>
  );
}
