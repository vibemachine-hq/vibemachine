/**
 * Pinned projects (task 539, SPEC §17.39): the owner's pinned sidebar projects live on the master
 * (`GET|PATCH /preferences`), so every device shows the same list in the same order. Changes are applied optimistically
 * and the answer of the master replaces them; `preferences.changed` events (another device) and project events
 * (archiving drops a pin) refetch. Recently opened projects stay per browser (localStorage `vm-recent-projects`).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { OwnerPreferences } from '@vibem/shared';
import { useCallback } from 'react';
import { api } from '../lib/api.js';

export const PREFERENCES_KEY = ['preferences'] as const;

export function usePreferences() {
  return useQuery({
    queryKey: PREFERENCES_KEY,
    queryFn: () => api.ops.getPreferences({}) as Promise<OwnerPreferences>,
    staleTime: 60_000,
  });
}

/** Ids of the pinned projects in order (empty while loading). */
export function usePinnedIds(): string[] {
  return usePreferences().data?.pinned_projects ?? [];
}

/** `list` with `id` added at the end, or removed when it is there. */
export function togglePinned(list: readonly string[], id: string): string[] {
  return list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
}

/** `list` with `id` moved to `index` (counted in the list without it; clamped). */
export function movePinned(list: readonly string[], id: string, index: number): string[] {
  if (!list.includes(id)) return [...list];
  const rest = list.filter((x) => x !== id);
  const at = Math.max(0, Math.min(rest.length, index));
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

/** Writes the pinned list (whole list, optimistic). */
export function useSetPinned() {
  const client = useQueryClient();
  const m = useMutation({
    mutationFn: (pinned: string[]) =>
      api.ops.patchPreferences({ body: { pinned_projects: pinned } }) as Promise<OwnerPreferences>,
    onMutate: async (pinned) => {
      await client.cancelQueries({ queryKey: PREFERENCES_KEY });
      const before = client.getQueryData<OwnerPreferences>(PREFERENCES_KEY);
      client.setQueryData<OwnerPreferences>(PREFERENCES_KEY, {
        version: before?.version ?? 0,
        updated_at: before?.updated_at ?? null,
        ui_mode: before?.ui_mode ?? 'expert',
        pinned_projects: pinned,
      });
      return { before };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.before) client.setQueryData(PREFERENCES_KEY, ctx.before);
      void client.invalidateQueries({ queryKey: PREFERENCES_KEY });
    },
    onSuccess: (prefs) => client.setQueryData(PREFERENCES_KEY, prefs),
  });
  return m;
}

/** `{pinned, toggle, move}` for one place in the UI. */
export function usePins() {
  const client = useQueryClient();
  const pinned = usePinnedIds();
  const set = useSetPinned();
  const current = useCallback(
    () => client.getQueryData<OwnerPreferences>(PREFERENCES_KEY)?.pinned_projects ?? [],
    [client],
  );
  return {
    pinned,
    isPinned: (id: string) => pinned.includes(id),
    toggle: (id: string) => set.mutate(togglePinned(current(), id)),
    move: (id: string, index: number) => set.mutate(movePinned(current(), id, index)),
    error: set.error,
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
