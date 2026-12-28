/**
 * Interface mode (VM-1779): `simple` hides the expert concepts — lanes, pipelines, guards, placement, run modes,
 * history, advanced settings — from the navigation and the pages, and shows projects, the board, the controller chat,
 * Needs me and usage; `expert` shows everything. The mode is an owner preference on the master (`GET|PATCH
 * /preferences`, so every device shows the same); a new install starts simple. Hidden pages still open by link.
 * The last mode seen is kept per browser (localStorage `vm-ui-mode`) so a reload does not flash the other mode while
 * the preferences load; a master that does not send a mode (older builds, tests without it) means expert.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { OwnerPreferences, UiMode } from '@vibem/shared';
import { api } from '../lib/api.js';
import { PREFERENCES_KEY, usePreferences } from './pins.js';

const STORAGE_KEY = 'vm-ui-mode';

/** The mode this browser saw last, or null. */
export function storedUiMode(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): UiMode | null {
  try {
    const v = storage?.getItem(STORAGE_KEY);
    return v === 'simple' || v === 'expert' ? v : null;
  } catch {
    return null;
  }
}

function rememberUiMode(mode: UiMode, storage: Pick<Storage, 'setItem'> | undefined = globalThis.localStorage): void {
  try {
    storage?.setItem(STORAGE_KEY, mode);
  } catch {
    // Storage disabled: a reload just waits for the preferences.
  }
}

/** The mode to show: the master's answer, else the one this browser saw last, else expert. */
export function uiModeOf(prefs: Partial<Pick<OwnerPreferences, 'ui_mode'>> | undefined, stored: UiMode | null): UiMode {
  return prefs?.ui_mode ?? (prefs ? 'expert' : (stored ?? 'expert'));
}

/** The interface mode (VM-1779). */
export function useUiMode(): UiMode {
  const prefs = usePreferences();
  const stored = storedUiMode();
  const mode = uiModeOf(prefs.data, stored);
  // Only a change is written: every card of a board asks for the mode, on every render (VM-3078).
  if (prefs.data?.ui_mode && prefs.data.ui_mode !== stored) rememberUiMode(prefs.data.ui_mode);
  return mode;
}

/** Whether simple mode hides the expert concepts now. */
export function useSimple(): boolean {
  return useUiMode() === 'simple';
}

export const UI_MODE_MUTATION_KEY = ['preferences', 'ui_mode'] as const;

/** Switches the interface mode (optimistic; the master's answer replaces it). */
export function useSetUiMode() {
  const client = useQueryClient();
  return useMutation({
    mutationKey: UI_MODE_MUTATION_KEY,
    mutationFn: (mode: UiMode) => api.ops.patchPreferences({ body: { ui_mode: mode } }) as Promise<OwnerPreferences>,
    onMutate: async (mode) => {
      await client.cancelQueries({ queryKey: PREFERENCES_KEY });
      const before = client.getQueryData<OwnerPreferences>(PREFERENCES_KEY);
      if (before) client.setQueryData<OwnerPreferences>(PREFERENCES_KEY, { ...before, ui_mode: mode });
      // What was shown, also when the preferences are not loaded yet (VM-2513).
      const shown = uiModeOf(before, storedUiMode());
      rememberUiMode(mode);
      return { before, shown };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.before) client.setQueryData(PREFERENCES_KEY, ctx.before);
      if (ctx) rememberUiMode(ctx.shown);
      void client.invalidateQueries({ queryKey: PREFERENCES_KEY });
    },
    onSuccess: (prefs) => client.setQueryData(PREFERENCES_KEY, prefs),
  });
}
