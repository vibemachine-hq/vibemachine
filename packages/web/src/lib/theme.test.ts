// Theme (DESIGN §2, VM-2082): the OS is followed live while no choice is stored, System/Light/Dark in turn, and the
// browser bar colour (theme-color) matches the theme shown.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTheme, resolveTheme, saveTheme, storedTheme, THEME_COLORS, watchTheme } from './theme.js';

function fakeBrowser(prefersLight: boolean) {
  const classes = new Set<string>();
  const metas = [{ content: '#0D0F12' }, { content: '#F5F6F8' }];
  const store = new Map<string, string>();
  const changeListeners = new Set<() => void>();
  const query = {
    matches: prefersLight,
    addEventListener: (_: string, l: () => void) => changeListeners.add(l),
    removeEventListener: (_: string, l: () => void) => changeListeners.delete(l),
  };
  vi.stubGlobal('document', {
    documentElement: {
      classList: {
        add: (c: string) => classes.add(c),
        remove: (...cs: string[]) => cs.forEach((c) => classes.delete(c)),
      },
    },
    querySelectorAll: () => metas,
  });
  vi.stubGlobal('matchMedia', () => query);
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  return {
    classes,
    metas,
    /** The OS switches its scheme. */
    os(light: boolean) {
      query.matches = light;
      for (const l of changeListeners) l();
    },
  };
}

describe('theme (VM-2082)', () => {
  let stop: () => void = () => {};
  beforeEach(() => {
    stop = () => {};
  });
  afterEach(() => {
    stop();
    vi.unstubAllGlobals();
  });

  it('resolves an explicit setting first, else the OS, and cycles System → Light → Dark → System', () => {
    expect(resolveTheme('system', true)).toBe('light');
    expect(resolveTheme('system', false)).toBe('dark');
    expect(resolveTheme('dark', true)).toBe('dark');
    expect(['system', 'light', 'dark'].map((s) => nextTheme(s as never))).toEqual(['light', 'dark', 'system']);
  });

  it('follows an OS switch live while no choice is stored, with the bar colour of the shown theme', () => {
    const b = fakeBrowser(true);
    stop = watchTheme();
    expect([...b.classes]).toEqual(['vm-light']);
    expect(b.metas.map((m) => m.content)).toEqual([THEME_COLORS.light, THEME_COLORS.light]);
    b.os(false);
    expect([...b.classes]).toEqual(['vm-dark']);
    expect(b.metas.map((m) => m.content)).toEqual([THEME_COLORS.dark, THEME_COLORS.dark]);
  });

  it('an explicit choice ignores the OS; System follows it again', () => {
    const b = fakeBrowser(true);
    stop = watchTheme();
    saveTheme('dark');
    expect(storedTheme()).toBe('dark');
    b.os(true);
    expect([...b.classes]).toEqual(['vm-dark']);
    saveTheme('system');
    expect(storedTheme()).toBe('system');
    expect([...b.classes]).toEqual(['vm-light']);
    b.os(false);
    expect([...b.classes]).toEqual(['vm-dark']);
  });
});
