/**
 * Pinned projects (task 539, SPEC §17.39): the owner's pinned sidebar projects live on the master
 * (`GET|PATCH /preferences`), so every device shows the same list in the same order. Changes are applied optimistically
 * and the answer of the master replaces them; `preferences.changed` events (another device) and project events
 * (archiving drops a pin) refetch. A write replaces the whole list, so a change made while the list is not known (still
 * loading, or its read failed) reads it first (VM-2730). Recently opened projects stay per browser (localStorage `vm-recent-projects`).
 */
import {
  CancelledError,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import type { OwnerPreferences } from '@vibem/shared';
import { api } from '../lib/api.js';

export const PREFERENCES_KEY = ['preferences'] as const;

const PREFERENCES_QUERY = {
  queryKey: PREFERENCES_KEY,
  queryFn: () => api.ops.getPreferences({}) as Promise<OwnerPreferences>,
  staleTime: 60_000,
};

export function usePreferences() {
  return useQuery(PREFERENCES_QUERY);
}

/** Ids of the pinned projects in order (empty while loading). */
export function usePinnedIds(): string[] {
  return usePreferences().data?.pinned_projects ?? [];
}

/** `list` with `id` moved to `index` (counted in the list without it; clamped). */
export function movePinned(list: readonly string[], id: string, index: number): string[] {
  if (!list.includes(id)) return [...list];
  const rest = list.filter((x) => x !== id);
  const at = Math.max(0, Math.min(rest.length, index));
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

/** One change of the pinned list. It says what the owner wants, so it can be applied to a list read later. */
export type PinChange = { op: 'pin' | 'unpin'; id: string } | { op: 'move'; id: string; index: number };

/** `list` after `change`: a pin goes to the end; pinning a pinned project or unpinning another changes nothing. */
export function applyPinChange(list: readonly string[], change: PinChange): string[] {
  if (change.op === 'move') return movePinned(list, change.id, change.index);
  if (change.op === 'unpin') return list.filter((x) => x !== change.id);
  return list.includes(change.id) ? [...list] : [...list, change.id];
}

/** The preferences this browser has, else the master's answer (joins a read that is running); throws when it fails. */
async function knownPreferences(client: QueryClient): Promise<OwnerPreferences> {
  for (;;) {
    const known = client.getQueryData<OwnerPreferences>(PREFERENCES_KEY);
    if (known) return known;
    try {
      return await client.fetchQuery(PREFERENCES_QUERY);
    } catch (err) {
      // Another write (the interface mode) cancelled the read: read again.
      if (!(err instanceof CancelledError)) throw err;
    }
  }
}

export const PINS_MUTATION_KEY = ['preferences', 'pins'] as const;

const PINS_PENDING = { mutationKey: PINS_MUTATION_KEY, status: 'pending' } as const;

/** Puts a list of the master in the cache with the changes still under way on top (not `done`). */
function showPreferences(client: QueryClient, prefs: OwnerPreferences, done: PinChange): void {
  const list = client
    .getMutationCache()
    .findAll(PINS_PENDING)
    .map((m) => m.state.variables as PinChange | undefined)
    .reduce((l, c) => (c && c !== done ? applyPinChange(l, c) : l), prefs.pinned_projects);
  client.setQueryData<OwnerPreferences>(PREFERENCES_KEY, { ...prefs, pinned_projects: list });
}

/**
 * Applies one change to the pinned list and writes it (whole list, optimistic). Never writes from an unknown list.
 * Changes are sent one after the other, so none is made from a list that lacks the one before it.
 */
export function useChangePins() {
  const client = useQueryClient();
  return useMutation({
    mutationKey: PINS_MUTATION_KEY,
    scope: { id: PINS_MUTATION_KEY.join('.') },
    mutationFn: async (change: PinChange) => {
      const { pinned_projects } = await knownPreferences(client);
      return (await api.ops.patchPreferences({
        body: { pinned_projects: applyPinChange(pinned_projects, change) },
      })) as OwnerPreferences;
    },
    onMutate: async (change) => {
      const read = await knownPreferences(client);
      await client.cancelQueries({ queryKey: PREFERENCES_KEY });
      // Another change may have been applied during the waits; no wait between this read and the write below.
      const before = client.getQueryData<OwnerPreferences>(PREFERENCES_KEY) ?? read;
      client.setQueryData<OwnerPreferences>(PREFERENCES_KEY, {
        ...before,
        pinned_projects: applyPinChange(before.pinned_projects, change),
      });
      return { before };
    },
    onError: (_e, change, ctx) => {
      if (ctx?.before) showPreferences(client, ctx.before, change);
      void client.invalidateQueries({ queryKey: PREFERENCES_KEY });
    },
    onSuccess: (prefs, change) => showPreferences(client, prefs, change),
  });
}

/** Ids of the pins that wait for the list to be read, from the changes under way (oldest first). */
export function waitingPins(changes: readonly (PinChange | undefined)[]): string[] {
  return changes.reduce<string[]>((list, c) => (c ? applyPinChange(list, c) : list), []);
}

/** `{pinned, toggle, move}` for one place in the UI. */
export function usePins() {
  const client = useQueryClient();
  const known = usePreferences().data?.pinned_projects;
  const waiting = waitingPins(
    useMutationState({
      filters: PINS_PENDING,
      select: (m) => m.state.variables as PinChange | undefined,
    }),
  );
  // While the list is not known, a project just pinned already shows as pinned.
  const pinned = known ?? waiting;
  const { mutate, error } = useChangePins();
  return {
    pinned,
    isPinned: (id: string) => pinned.includes(id),
    toggle: (id: string) => {
      // The cache is newer than this render when two presses come quickly.
      const now = client.getQueryData<OwnerPreferences>(PREFERENCES_KEY)?.pinned_projects ?? waiting;
      mutate({ op: now.includes(id) ? 'unpin' : 'pin', id });
    },
    move: (id: string, index: number) => mutate({ op: 'move', id, index }),
    error,
  };
}

// ── Recently opened projects (per browser) ──────────────────────────────────────────────────────────────────────

const RECENT_KEY = 'vm-recent-projects';
export const RECENT_MAX = 12;

/** Ids of recently opened projects, newest first. */
export function recentProjects(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): string[] {
  try {
    const v = JSON.parse(storage?.getItem(RECENT_KEY) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

/** Remembers that project `id` was opened now. */
export function recordRecentProject(
  id: string,
  storage: Pick<Storage, 'getItem' | 'setItem'> | undefined = globalThis.localStorage,
): void {
  if (!storage) return;
  const next = [id, ...recentProjects(storage).filter((x) => x !== id)].slice(0, RECENT_MAX);
  try {
    storage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // Storage full or disabled: the order just falls back to priority.
  }
}
