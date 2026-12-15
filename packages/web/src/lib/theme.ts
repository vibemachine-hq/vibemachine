/**
 * Theme (DESIGN §2): user setting (localStorage) → `prefers-color-scheme` → dark. Without an explicit choice the app
 * follows the OS live (VM-2082: a phone switching to dark at sunset), and `<meta name="theme-color">` (the browser and
 * installed-app bar) takes the colour of the theme shown.
 */
import { useSyncExternalStore } from 'react';

export type ThemeSetting = 'dark' | 'light' | 'system';
const KEY = 'vm-theme';
const LIGHT_QUERY = '(prefers-color-scheme: light)';

/** The bar colour of each theme: its page background (`--bg` in styles.css). */
export const THEME_COLORS: Readonly<Record<'dark' | 'light', string>> = { dark: '#0D0F12', light: '#F5F6F8' };

/** The theme control's order (VM-2082): System, Light, Dark, then System again. */
export const THEME_CYCLE: readonly ThemeSetting[] = ['system', 'light', 'dark'];

export const THEME_LABELS: Readonly<Record<ThemeSetting, string>> = {
  system: 'System theme',
  light: 'Light theme',
  dark: 'Dark theme',
};

export function nextTheme(setting: ThemeSetting): ThemeSetting {
  return THEME_CYCLE[(THEME_CYCLE.indexOf(setting) + 1) % THEME_CYCLE.length]!;
}

export function storedTheme(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): ThemeSetting {
  const v = storage?.getItem(KEY);
  return v === 'dark' || v === 'light' ? v : 'system';
}

/** The theme to show: an explicit setting wins, else the OS preference, else dark. */
export function resolveTheme(setting: ThemeSetting, prefersLight: boolean): 'dark' | 'light' {
  if (setting !== 'system') return setting;
  return prefersLight ? 'light' : 'dark';
}

const lightQuery = () => globalThis.matchMedia?.(LIGHT_QUERY);

export function applyTheme(setting: ThemeSetting): 'dark' | 'light' {
  const theme = resolveTheme(setting, lightQuery()?.matches ?? false);
  const root = document.documentElement;
  root.classList.remove('vm-dark', 'vm-light');
  root.classList.add(`vm-${theme}`);
  // index.html has one per OS scheme for the first paint; the shown theme wins over the OS once the app runs.
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    meta.content = THEME_COLORS[theme];
  }
  return theme;
}

const listeners = new Set<() => void>();
let current: ThemeSetting | null = null;

export function saveTheme(setting: ThemeSetting): void {
  if (setting === 'system') localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, setting);
  current = setting;
  applyTheme(setting);
  for (const l of listeners) l();
}

/**
 * Applies the stored theme and keeps it applied (main.tsx, once): an OS switch re-applies a `system` setting, a choice
 * made in another tab is taken over. Returns the cleanup (tests).
 */
export function watchTheme(): () => void {
  current = storedTheme();
  applyTheme(current);
  const changed = () => {
    current = storedTheme();
    applyTheme(current);
    for (const l of listeners) l();
  };
  const query = lightQuery();
  query?.addEventListener?.('change', changed);
  const onStorage = (e: StorageEvent) => {
    if (e.key === KEY || e.key === null) changed();
  };
  globalThis.addEventListener?.('storage', onStorage);
  return () => {
    query?.removeEventListener?.('change', changed);
    globalThis.removeEventListener?.('storage', onStorage);
  };
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const snapshot = () => (current ??= storedTheme());

/** The theme setting and the theme it shows now, kept current (the theme control). */
export function useTheme(): { setting: ThemeSetting; shown: 'dark' | 'light' } {
  const setting = useSyncExternalStore(subscribe, snapshot, () => 'system' as const);
  // An OS switch notifies too, so `shown` follows it for `system`.
  const shown = useSyncExternalStore(
    subscribe,
    () => resolveTheme(snapshot(), lightQuery()?.matches ?? false),
    () => 'dark' as const,
  );
  return { setting, shown };
}
