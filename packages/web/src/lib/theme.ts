/** Theme (DESIGN §2): user setting (localStorage) → `prefers-color-scheme` → dark. */
export type ThemeSetting = 'dark' | 'light' | 'system';
const KEY = 'vm-theme';

export function storedTheme(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): ThemeSetting {
  const v = storage?.getItem(KEY);
  return v === 'dark' || v === 'light' ? v : 'system';
}

/** The theme to show: an explicit setting wins, else the OS preference, else dark. */
export function resolveTheme(setting: ThemeSetting, prefersLight: boolean): 'dark' | 'light' {
  if (setting !== 'system') return setting;
  return prefersLight ? 'light' : 'dark';
}

export function applyTheme(setting: ThemeSetting): 'dark' | 'light' {
  const prefersLight = globalThis.matchMedia?.('(prefers-color-scheme: light)').matches ?? false;
  const theme = resolveTheme(setting, prefersLight);
  const root = document.documentElement;
  root.classList.remove('vm-dark', 'vm-light');
  root.classList.add(`vm-${theme}`);
  return theme;
}

export function saveTheme(setting: ThemeSetting): void {
  if (setting === 'system') localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, setting);
  applyTheme(setting);
}
