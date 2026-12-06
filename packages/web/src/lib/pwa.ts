/**
 * PWA (task 85, SPEC §14): registers the service worker (`/sw.js`) and exposes the browser's install prompt. Both need
 * a secure context (HTTPS or localhost); on plain HTTP over the LAN the app works as a normal page and says why it
 * cannot be installed.
 */
import { useSyncExternalStore } from 'react';

/** Chromium's `beforeinstallprompt` event (not in the DOM typings). */
interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export type InstallState =
  /** Running as an installed app. */
  | 'installed'
  /** The browser offers installing now (Chromium: the prompt was captured). */
  | 'available'
  /** iOS Safari: installing is Share → Add to Home Screen. */
  | 'ios'
  /** Plain HTTP on a LAN address: no service worker, no install. */
  | 'insecure'
  /** Supported, but the browser has not offered it (already installed, dismissed, or not eligible yet). */
  | 'unavailable';

let deferred: InstallPromptEvent | null = null;
let installed = false;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

export interface PwaEnv {
  isSecureContext: boolean;
  standalone: boolean;
  userAgent: string;
  hasPrompt: boolean;
  installed: boolean;
}

/** What the install entry should say, from the environment (pure, for tests). */
export function installState(env: PwaEnv): InstallState {
  if (env.standalone || env.installed) return 'installed';
  if (!env.isSecureContext) return 'insecure';
  if (env.hasPrompt) return 'available';
  if (/iPhone|iPad|iPod/.test(env.userAgent)) return 'ios';
  return 'unavailable';
}

function currentEnv(): PwaEnv {
  if (typeof window === 'undefined') {
    return { isSecureContext: false, standalone: false, userAgent: '', hasPrompt: false, installed: false };
  }
  return {
    isSecureContext: window.isSecureContext,
    standalone:
      window.matchMedia?.('(display-mode: standalone)').matches === true ||
      (navigator as { standalone?: boolean }).standalone === true,
    userAgent: navigator.userAgent,
    hasPrompt: deferred !== null,
    installed,
  };
}

/** Registers `/sw.js` and listens for the install prompt; call once at start (production builds only). */
export function startPwa(): void {
  if (typeof window === 'undefined') return;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // offered from our own button instead of the mini-infobar
    deferred = e as InstallPromptEvent;
    notify();
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    installed = true;
    notify();
  });
  if (!window.isSecureContext || !('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
  });
}

/** Shows the browser's install dialog; resolves with whether the owner accepted. */
export async function promptInstall(): Promise<boolean> {
  const e = deferred;
  if (!e) return false;
  await e.prompt();
  const { outcome } = await e.userChoice;
  deferred = null;
  if (outcome === 'accepted') installed = true;
  notify();
  return outcome === 'accepted';
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** The install state, re-rendered when the prompt arrives or the app gets installed. */
export function useInstallState(): InstallState {
  return useSyncExternalStore(
    subscribe,
    () => installState(currentEnv()),
    () => 'unavailable',
  );
}

/** The service worker's message on a notification tap (task VM-935): open `url` in the running app. */
export const NAVIGATE_MESSAGE = 'vibem:navigate';

/**
 * In-app navigation for notification taps (task VM-935): the service worker posts `{type, url}` with a reply port to
 * an open window; the app routes there without a reload (the inbox opens the card in its group) and answers on the
 * port. A window that does not answer (an old build) is navigated by the service worker instead.
 */
export function routeFromWorker(
  data: unknown,
  port: MessagePort | undefined,
  navigate: (url: string) => void,
  origin: string = window.location.origin,
): boolean {
  if (!data || typeof data !== 'object') return false;
  const { type, url } = data as { type?: unknown; url?: unknown };
  if (type !== NAVIGATE_MESSAGE || typeof url !== 'string') return false;
  let target: URL;
  try {
    target = new URL(url, origin);
  } catch {
    return false;
  }
  // Only this app's own pages.
  if (target.origin !== origin) return false;
  navigate(`${target.pathname}${target.search}${target.hash}`);
  port?.postMessage({ ok: true });
  return true;
}

/** Listens for the service worker's navigation messages; returns the cleanup. */
export function listenForWorkerNavigation(navigate: (url: string) => void): () => void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return () => undefined;
  const on = (e: MessageEvent) => void routeFromWorker(e.data, e.ports[0], navigate);
  navigator.serviceWorker.addEventListener('message', on);
  return () => navigator.serviceWorker.removeEventListener('message', on);
}
