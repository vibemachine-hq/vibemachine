/**
 * Live updates (DESIGN §3, SPEC §17.27, task 179): one WebSocket to `/api/v1/events` with the session cookie. Events
 * invalidate the queries of their domain (`inbox.answered` → queries keyed `['inbox', …]`); a dropped socket shows a
 * "reconnecting" state and reconnects with back-off, replaying from the last seen `seq` (a master restart or upgrade
 * loses nothing); when the master asks for a resync, every query is refetched.
 */
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';

export type LiveState = 'connecting' | 'live' | 'reconnecting';

/** Close code the master uses when the client is too far behind (`WS_CLOSE.resyncRequired`). */
const RESYNC_REQUIRED = 4410;

/** Reconnect delay after `attempt` failed tries: 1 s doubling to 30 s. */
export function backoffMs(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.max(0, attempt));
}

/**
 * Query-key root of each event domain: events are singular (`milestone.done`), query keys plural
 * (`['milestones', …]`). Domains not listed use their own name.
 */
const ROOT: Record<string, string> = {
  run: 'runs',
  task: 'tasks',
  milestone: 'milestones',
  project: 'projects',
  node: 'nodes',
  account: 'accounts',
  terminal: 'terminals',
  // Provisioning sessions and the probes they run on (task 512).
  provision: 'provisions',
  probe: 'provisions',
};

/** Run events that change which runs are live (not the high-volume `run.event` / `run.log`). */
const RUN_LIFECYCLE: ReadonlySet<string> = new Set(['run.queued', 'run.started', 'run.ended', 'run.released']);

/** Query-key roots an event touches (its domain, related domains, plus the activity feed which shows every event). */
export function domainsOf(type: string): string[] {
  const domain = type.split('.')[0] ?? type;
  const extra: Record<string, string[]> = {
    // Inbox answers move tasks; task and run changes show on the dashboard.
    inbox: ['tasks'],
    run: ['tasks'],
    budget: ['inbox'],
    // Task changes move milestone progress; a deleted milestone detaches its tasks.
    task: ['milestones'],
    milestone: ['tasks'],
    // Archiving or trashing a project drops it from the pinned list (task 539).
    project: ['preferences', 'scheduler', 'next-mode'],
    // The scheduler line reads `GET /scheduler` (VM-2050: its own root, so a run event does not refetch all config).
    config: ['scheduler'],
  };
  // The 'Needs me' queue (VM-1752) follows the inbox and the chat requests (not every run event).
  const needs = domain === 'inbox' || domain === 'budget' || type === 'run.chat_request' ? ['needs-me'] : [];
  // A run that ended changes what it cost (VM-2049): task costs, the Usage page and the dashboard's token KPIs
  // (`usage`), the accounts' token counts (`accounts`) and the Runs model scorecard (`cycle`).
  const ended = type === 'run.ended' ? ['usage', 'accounts', 'cycle'] : [];
  // A run that is queued, starts or ends moves the project header's Running line (`scheduler`), its work cycle phase
  // (`next-mode`) and cycle chip (`cycle`) at once instead of on their 15-30 s polls (VM-2050).
  const lifecycle = RUN_LIFECYCLE.has(type) ? ['scheduler', 'next-mode', 'cycle'] : [];
  return [...new Set([ROOT[domain] ?? domain, ...(extra[domain] ?? []), ...needs, ...ended, ...lifecycle, 'activity'])];
}

/**
 * Domain type of an envelope: event types that are not WebSocket types (`project.paused`, `project.archived`, …) reach
 * the socket as `activity` envelopes whose `data` is the activity row — use the row's own type so the views it changes
 * refresh too (task 502).
 */
export function domainTypeOf(event: { type: string; data?: unknown }): string {
  if (event.type !== 'activity') return event.type;
  const inner = (event.data as { type?: unknown } | null | undefined)?.type;
  return typeof inner === 'string' && inner !== '' ? inner : event.type;
}

export function eventsUrl(loc: Pick<Location, 'protocol' | 'host'>, sinceSeq: number | null): string {
  const scheme = loc.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${loc.host}/api/v1/events${sinceSeq !== null ? `?since_seq=${sinceSeq}` : ''}`;
}

function invalidate(client: QueryClient, roots: Iterable<string>): void {
  for (const root of roots) void client.invalidateQueries({ queryKey: [root] });
}

const LiveContext = createContext<LiveState>('connecting');

export function useLiveState(): LiveState {
  return useContext(LiveContext);
}

/** One message from `/api/v1/events` as a listener sees it (`EventEnvelope`, payload untyped). */
export interface LiveEvent {
  seq?: number;
  type: string;
  project_id?: string;
  data?: unknown;
}

type Listener = (event: LiveEvent) => void;

/** Listeners of raw events (task 65: `run.event` payloads feed the live transcript instead of a refetch). */
const ListenersContext = createContext<Set<Listener> | null>(null);

/** Calls `handler` with every event of the socket while mounted (no-op outside an `EventsProvider`). */
export function useEventListener(handler: Listener): void {
  const listeners = useContext(ListenersContext);
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });
  useEffect(() => {
    if (!listeners) return;
    const fn: Listener = (e) => ref.current(e);
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, [listeners]);
}

export function EventsProvider({ children, enabled }: { children: ReactNode; enabled: boolean }) {
  const client = useQueryClient();
  const [state, setState] = useState<LiveState>('connecting');
  const [listeners] = useState(() => new Set<Listener>());

  useEffect(() => {
    if (!enabled || typeof WebSocket === 'undefined') return;
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let lastSeq: number | null = null;
    let stopped = false;
    let pending = new Set<string>();
    let flush: ReturnType<typeof setTimeout> | undefined;

    const connect = () => {
      socket = new WebSocket(eventsUrl(location, lastSeq));
      socket.onopen = () => {
        // After a drop the cached data may be stale (events while away are replayed, but be sure).
        if (attempt > 0) void client.invalidateQueries();
        attempt = 0;
        setState('live');
      };
      socket.onmessage = (msg) => {
        try {
          const event = JSON.parse(String(msg.data)) as { seq?: number; type?: string };
          if (typeof event.seq === 'number') lastSeq = event.seq;
          if (typeof event.type !== 'string') return;
          for (const fn of listeners) fn(event as LiveEvent);
          for (const d of domainsOf(domainTypeOf(event as LiveEvent))) pending.add(d);
          flush ??= setTimeout(() => {
            flush = undefined;
            const roots = pending;
            pending = new Set();
            invalidate(client, roots);
          }, 150);
        } catch {
          // not an event envelope
        }
      };
      socket.onclose = (ev) => {
        socket = null;
        if (stopped) return;
        if (ev.code === RESYNC_REQUIRED) lastSeq = null;
        // The master closes the socket of a revoked session (4401), and refuses the upgrade of a signed-out one (seen
        // here as a plain drop): ask `/auth/me` again, so the app shows the sign-in instead of reconnecting forever
        // (VM-2089). The key is AuthGate's ME_KEY (not imported: the gate imports the app's pages).
        if (ev.code !== 1000) void client.invalidateQueries({ queryKey: ['auth', 'me'] });
        setState('reconnecting');
        timer = setTimeout(connect, backoffMs(attempt++));
      };
    };
    connect();
    // The browser's own offline state (VM-2090): the socket may outlive a dropped network for a while, so the pill says
    // offline at once; back online, a socket waiting for its next attempt reconnects now instead of after the back-off.
    const offline = () => setState('reconnecting');
    const online = () => {
      if (stopped) return;
      if (socket?.readyState === WebSocket.OPEN) {
        setState('live');
        return;
      }
      if (socket) return; // connecting: its open or close decides
      clearTimeout(timer);
      connect();
    };
    globalThis.addEventListener?.('offline', offline);
    globalThis.addEventListener?.('online', online);
    return () => {
      globalThis.removeEventListener?.('offline', offline);
      globalThis.removeEventListener?.('online', online);
      stopped = true;
      clearTimeout(timer);
      clearTimeout(flush);
      socket?.close();
    };
  }, [client, enabled, listeners]);

  return (
    <ListenersContext.Provider value={listeners}>
      <LiveContext.Provider value={state}>{children}</LiveContext.Provider>
    </ListenersContext.Provider>
  );
}
