/**
 * The page updates itself after a deploy (task VM-343). The bundle knows its build id (`import.meta.env.VIBEM_WEB_BUILD`,
 * stamped by `vite.config.ts`); the master names the id of the UI it serves (`GET /api/v1/health` → `web_build`). The
 * page compares them on focus, when it becomes visible, after the live event stream reconnects and every 2 minutes.
 *
 * - Different and the owner is not mid-edit: the page reloads itself (same URL, so route, drawer and filters survive;
 *   the main column's scroll is restored).
 * - Mid-edit (a dialog or edit scope the owner typed in, a composer with text or attachments, a text area with typed
 *   text, a focused field with typed text, a save/send/upload in flight, an editor on a page that says so with
 *   `useHoldReload()` (VM-2682), or an explicit `holdReload()`): the banner "VibeMachine was updated —
 *   Reload" shows instead and the page reloads by itself once the edit ends.
 * - At most one automatic reload per new build id (sessionStorage): when the id still differs afterwards (a cache in
 *   between), only the banner stays.
 */
import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { TypedText } from '../ui/typedText.js';

/** This bundle's build id; null in tests and `dev` in the Vite dev server (both never reload). */
export const WEB_BUILD: string | null = (import.meta.env.VIBEM_WEB_BUILD as string | undefined) ?? null;

export const CHECK_EVERY_MS = 2 * 60_000;
/** While held by an edit: how often the page looks whether the edit ended. */
export const HELD_POLL_MS = 1_000;
export const RELOADED_KEY = 'vibem.update.reloaded-for';
export const SCROLL_KEY = 'vibem.update.scroll';

/** `current` = nothing to do; `held` = newer build, reload waits for the edit to end; `stuck` = reloaded once already. */
export type UpdateState = 'current' | 'held' | 'stuck';

export interface UpdateDeps {
  /** This bundle's id. */
  current: string | null;
  /** The master's `web_build` (null = unknown); may throw (offline). */
  fetchBuild(): Promise<string | null>;
  storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  isEditing(): boolean;
  reload(): void;
}

/** The comparison and reload policy, without timers or the DOM (unit-tested). */
export class UpdateWatcher {
  state: UpdateState = 'current';
  /** The master's build id when it differs from ours. */
  target: string | null = null;
  private checking = false;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly deps: UpdateDeps) {}

  /** False in tests and the dev server: nothing to compare with. */
  get enabled(): boolean {
    return !!this.deps.current && this.deps.current !== 'dev';
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(state: UpdateState): void {
    if (state === this.state) return;
    this.state = state;
    for (const fn of this.listeners) fn();
  }

  /** Asks the master for its build id and acts on it. */
  async check(): Promise<void> {
    if (!this.enabled || this.checking) return;
    this.checking = true;
    let remote: string | null;
    try {
      remote = await this.deps.fetchBuild();
    } catch {
      return; // offline or restarting: the next trigger asks again
    } finally {
      this.checking = false;
    }
    if (!remote) return;
    if (remote === this.deps.current) {
      this.target = null;
      this.set('current');
      return;
    }
    this.target = remote;
    this.tryReload();
  }

  /** Reloads unless it did for this build already (`stuck`) or the owner is mid-edit (`held`); true when it reloaded. */
  tryReload(): boolean {
    if (!this.target) return false;
    if (this.deps.storage?.getItem(RELOADED_KEY) === this.target) {
      this.set('stuck');
      return false;
    }
    if (this.deps.isEditing()) {
      this.set('held');
      return false;
    }
    this.reloadNow();
    return true;
  }

  /** The banner's Reload button, or the automatic reload: once per build id. */
  reloadNow(): void {
    if (this.target) {
      try {
        this.deps.storage?.setItem(RELOADED_KEY, this.target);
      } catch {
        // storage full or blocked: reload anyway
      }
    }
    this.deps.reload();
  }
}

// --- what counts as "mid-edit" ---------------------------------------------------------------------------------

/** Dialogs and edit scopes the owner changed something in; they count while they are still in the document. */
const dirtyScopes = new Set<Element>();
/** Text fields the owner typed in. */
const typedFields = new WeakSet<Element>();
/**
 * Text areas anywhere on a page (a task note, a memory entry): typed text counts also without the focus (VM-2682).
 * Editors that keep their fields after a save know better whether something is unsaved: they use `useHoldReload` and
 * mark the fields `data-edit-tracked`.
 */
let typedAreas = new TypedText();
let holds = 0;
let tracking = false;

const SCOPE = '[role="dialog"], [data-edit-scope]';
const TOGGLES = 'input, select, textarea, [role="switch"], [role="checkbox"], [role="radio"], [aria-pressed]';

function textArea(target: EventTarget | null): HTMLTextAreaElement | null {
  return target instanceof HTMLTextAreaElement && !target.closest('[data-edit-tracked]') ? target : null;
}

function onStart(e: Event): void {
  const area = textArea(e.target);
  if (area) typedAreas.start(area);
}

function onInput(e: Event): void {
  const el = e.target;
  if (!(el instanceof Element)) return;
  typedFields.add(el);
  const area = textArea(el);
  if (area) typedAreas.input(area);
  const scope = el.closest(SCOPE);
  if (scope) dirtyScopes.add(scope);
}

function onClick(e: Event): void {
  const el = e.target;
  if (!(el instanceof Element)) return;
  const control = el.closest(TOGGLES);
  const scope = control?.closest(SCOPE);
  if (scope) dirtyScopes.add(scope);
}

/** Starts watching typing and toggles in dialogs (once). */
export function trackEdits(doc: Document = document): void {
  if (tracking) return;
  tracking = true;
  doc.addEventListener('focusin', onStart, true);
  doc.addEventListener('beforeinput', onStart, true);
  doc.addEventListener('input', onInput, true);
  doc.addEventListener('change', onInput, true);
  doc.addEventListener('click', onClick, true);
}

/** Holds automatic reloads until the returned function is called (e.g. a long operation outside react-query). */
export function holdReload(): () => void {
  holds++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds--;
  };
}

/** Holds automatic reloads while an editor on a page (no dialog) has unsaved changes; the banner shows meanwhile. */
export function useHoldReload(unsaved: boolean): void {
  useEffect(() => (unsaved ? holdReload() : undefined), [unsaved]);
}

function editableValue(el: Element): string {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return el.value;
  if (el instanceof HTMLElement && el.isContentEditable) return el.textContent ?? '';
  return '';
}

/** The owner is mid-edit: reloading now would lose or interrupt something. */
export function editInProgress(doc: Document, client: Pick<QueryClient, 'isMutating'> | null): boolean {
  if (holds > 0) return true;
  if (client && client.isMutating() > 0) return true; // a save, send or upload in flight
  for (const scope of dirtyScopes) {
    if (scope.isConnected) return true;
    dirtyScopes.delete(scope);
  }
  // Composers mark themselves while they hold text or attachments (`Composer`).
  if (doc.querySelector('[data-edit-pending]')) return true;
  if (typedAreas.holdsText()) return true;
  const active = doc.activeElement;
  if (active && typedFields.has(active) && editableValue(active).trim() !== '') return true;
  return false;
}

/** For tests: forget tracked edits. */
export function resetEditTracking(): void {
  dirtyScopes.clear();
  typedAreas = new TypedText();
  holds = 0;
}

// --- reload with scroll ----------------------------------------------------------------------------------------

interface SavedScroll {
  url: string;
  top: number;
}

const here = () => `${location.pathname}${location.search}${location.hash}`;

/** Saves the main column's scroll, lets a new service worker take over, then reloads the same URL. */
export async function reloadPage(): Promise<void> {
  try {
    const top = document.getElementById('main')?.scrollTop ?? 0;
    sessionStorage.setItem(SCROLL_KEY, JSON.stringify({ url: here(), top } satisfies SavedScroll));
  } catch {
    // no storage: reload without the scroll
  }
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) await Promise.race([reg.update(), new Promise((r) => setTimeout(r, 3_000))]);
  } catch {
    // no service worker (plain HTTP) or the update failed: the network-first navigation still loads the new shell
  }
  location.reload();
}

/** After a self-reload: puts the main column back where it was (a few tries while the page's data loads). */
export function restoreScroll(): void {
  let saved: SavedScroll | null;
  try {
    const raw = sessionStorage.getItem(SCROLL_KEY);
    if (!raw) return;
    sessionStorage.removeItem(SCROLL_KEY);
    saved = JSON.parse(raw) as SavedScroll;
  } catch {
    return;
  }
  if (!saved || saved.url !== here() || !(saved.top > 0)) return;
  const top = saved.top;
  let moved = false;
  const stop = () => (moved = true);
  window.addEventListener('wheel', stop, { once: true, passive: true });
  window.addEventListener('touchstart', stop, { once: true, passive: true });
  for (const ms of [50, 300, 1000, 2000]) {
    setTimeout(() => {
      const main = document.getElementById('main');
      if (moved || !main || Math.abs(main.scrollTop - top) < 2) return;
      main.scrollTop = top;
    }, ms);
  }
}

// --- React glue --------------------------------------------------------------------------------------------------

async function fetchMasterBuild(): Promise<string | null> {
  const res = await fetch('/api/v1/health', { cache: 'no-store', credentials: 'same-origin' });
  if (!res.ok) return null;
  const body = (await res.json()) as { web_build?: unknown };
  return typeof body.web_build === 'string' ? body.web_build : null;
}

let watcher: UpdateWatcher | null = null;

function sessionStore(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/** The page's one watcher (created on first use). */
export function updateWatcher(client: QueryClient | null): UpdateWatcher {
  watcher ??= new UpdateWatcher({
    current: WEB_BUILD,
    fetchBuild: fetchMasterBuild,
    storage: sessionStore(),
    isEditing: () => editInProgress(document, client),
    reload: () => void reloadPage(),
  });
  return watcher;
}

/**
 * Runs the checks while mounted (the shell): at start, on focus and visibility, after a reconnect (`live` turning
 * `live` again) and every 2 minutes; while `held`, looks every second whether the edit ended. Returns the state.
 */
export function useBuildWatch(client: QueryClient, live: string): { state: UpdateState; reload: () => void } {
  const w = updateWatcher(client);
  const state = useSyncExternalStore(
    (fn) => w.subscribe(fn),
    () => w.state,
    () => 'current' as const,
  );

  useEffect(() => {
    if (!w.enabled) return;
    trackEdits();
    restoreScroll();
    const check = () => void w.check();
    const onVisible = () => document.visibilityState === 'visible' && check();
    check();
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', onVisible);
    const timer = setInterval(check, CHECK_EVERY_MS);
    return () => {
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(timer);
    };
  }, [w]);

  // After the event stream reconnects (a master restart is the usual deploy).
  const prevLive = useRef(live);
  useEffect(() => {
    if ((prevLive.current === 'reconnecting' || prevLive.current === 'degraded') && live === 'live') void w.check();
    prevLive.current = live;
  }, [live, w]);

  useEffect(() => {
    if (state !== 'held') return;
    const timer = setInterval(() => w.tryReload(), HELD_POLL_MS);
    return () => clearInterval(timer);
  }, [state, w]);

  return { state, reload: () => w.reloadNow() };
}
