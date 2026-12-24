/**
 * Live updates (DESIGN §3, SPEC §17.27, task 179): one WebSocket to `/api/v1/events` with the session cookie. Events
 * invalidate the queries of their domain (`inbox.answered` → queries keyed `['inbox', …]`), coalesced per query by
 * {@link LiveRefresh} (VM-2234); a dropped socket shows a
 * "reconnecting" state and reconnects with back-off, replaying from the last seen `seq` (a master restart or upgrade
 * loses nothing); when the master asks for a resync, every query is refetched. When the socket keeps failing while the
 * master answers over REST (a proxy without WebSocket upgrades, VM-2094), the state is `degraded`: the shell names the
 * cause and the shown queries are refetched every {@link POLL_MS} until the socket opens again.
 * Views kept live from raw events outside the query cache (a run's or a controller chat's transcript, VM-2177) read
 * again on {@link useResync}: after a reconnect (live-only `run.event` entries are not replayed) and on every poll while
 * degraded, so a chat never misses a reply until it is left and opened again.
 */
import { useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { LiveRefresh } from './live-refresh.js';

export type LiveState = 'connecting' | 'live' | 'reconnecting' | 'degraded';

/** Failed socket attempts in a row before the master is asked over REST whether it is up (VM-2094). */
export const PROBE_AFTER = 3;
/** How often the shown queries are refetched while the socket is refused but the master answers. */
export const POLL_MS = 15_000;

/** Whether the master answers over REST (`GET /api/v1/health`): a refused socket then is the proxy's, not the master. */
export async function masterReachable(fetchFn: typeof fetch = globalThis.fetch): Promise<boolean> {
  try {
    const res = await fetchFn('/api/v1/health', { credentials: 'same-origin', cache: 'no-store' });
    return res.ok;
  } catch {
    return false;
  }
}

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
  // A node's devices are part of the node (VM-2633).
  device: 'nodes',
  account: 'accounts',
  terminal: 'terminals',
  // Provisioning sessions and the probes they run on (task 512).
  provision: 'provisions',
  probe: 'provisions',
  // Pages that said "live" but waited for a reload (VM-2550).
  artifact: 'artifacts',
  automation: 'automations',
  // The Failures fold of the Runs page (VM-2828).
  diagnosis: 'diagnoses',
  backup: 'backups',
  // A follow-up is a task with a trigger (VM-2827).
  followup: 'tasks',
  git_provider: 'git',
  integration: 'integrations',
  job: 'jobs',
  known_host: 'git',
  lane: 'lanes',
  pipeline: 'pipelines',
  prompt: 'prompts',
  repo: 'repos',
  // Runbooks are read per project (`['projects', <id>, 'runbooks']`).
  runbook: 'projects',
  schedule: 'schedules',
  secret: 'secrets',
  skill: 'skills',
  template: 'templates',
  // The test machine lists of a run and a node (VM-2829).
  test_machine: 'test-machines',
  token: 'tokens',
};

/**
 * Events that only the activity feed shows: a job's progress ticks (its lists poll while it runs) and the use of an
 * integration by runs, which change no list and can come every second (VM-2550).
 */
const FEED_ONLY: ReadonlySet<string> = new Set(['job.updated', 'integration.called', 'integration.token_minted']);

const PIPELINE_EDITS: ReadonlySet<string> = new Set(['pipeline.created', 'pipeline.updated', 'pipeline.deleted']);

/** Run events that change which runs are live (not the high-volume `run.event` / `run.log`). */
const RUN_LIFECYCLE: ReadonlySet<string> = new Set(['run.queued', 'run.started', 'run.ended', 'run.released']);

/**
 * A run's transcript entries and system log lines: several per second and run, sent to every tab. The views showing them
 * take them from the socket ({@link useEventListener}); they change no list, so they refetch nothing (VM-2234: each one
 * reloaded the whole board, the run lists and the activity feed, and a few open tabs blocked the master).
 */
export function isRunStream(type: string): boolean {
  return type === 'run.event' || type === 'run.log';
}

/** Query-key roots an event touches (its domain, related domains, plus the activity feed which shows every event). */
export function domainsOf(type: string): string[] {
  if (isRunStream(type)) return [];
  // Live only, never in the activity log.
  if (type === 'node.heartbeat') return ['nodes'];
  if (FEED_ONLY.has(type)) return ['activity'];
  const domain = type.split('.')[0] ?? type;
  const extra: Record<string, string[]> = {
    // Inbox answers move tasks and settle conflicts of config as code (VM-2671); task and run changes show on the dashboard.
    inbox: ['tasks', 'config-sync'],
    run: ['tasks'],
    budget: ['inbox'],
    // Task changes move milestone and lane progress; a deleted milestone detaches its tasks.
    task: ['milestones', 'lanes'],
    milestone: ['tasks'],
    // Archiving or trashing a project drops it from the pinned list (task 539).
    project: ['preferences', 'scheduler', 'next-mode', 'secrets'],
    // The scheduler line reads `GET /scheduler` (VM-2050: its own root, so a run event does not refetch all config).
    // `GET /backups` names the folder, interval and kept number in use (VM-2663).
    // A sync of the config file, or one that needs the owner, changes its status (VM-2671).
    config: ['scheduler', 'secrets', 'backups', 'config-sync'],
    // A lane decides which task runs next (VM-2550).
    lane: ['tasks', 'scheduler'],
    // A repo's mirror runs are jobs with a list of their own.
    job: ['mirror-jobs'],
    // The rules are prompts; the prompt preview shows both.
    prompt: ['rules', 'harness'],
    // A set or deleted secret changes what pipelines and projects still miss.
    secret: ['pipelines', 'projects'],
    // What names a secret changes who uses it and what a project still misses (VM-2559); so do `project` and `config`.
    repo: ['secrets'],
    git_provider: ['secrets'],
    mcp: ['secrets'],
    automation: ['secrets'],
    // Runbook schedules name their runbook.
    runbook: ['schedules'],
  };
  // The 'Needs me' queue (VM-1752) follows the inbox and the chat requests (not every run event).
  const needs = domain === 'inbox' || domain === 'budget' || type === 'run.chat_request' ? ['needs-me'] : [];
  // A run that ended changes what it cost (VM-2049): task costs, the Usage page and the dashboard's token KPIs
  // (`usage`), the accounts' token counts (`accounts`) and the Runs model scorecard (`cycle`). A failed one may repeat a
  // known failure, which is counted without an event of its own (`diagnoses`, VM-2828).
  const ended = type === 'run.ended' ? ['usage', 'accounts', 'cycle', 'diagnoses'] : [];
  // A run that is queued, starts or ends moves the project header's Running line (`scheduler`), its work cycle phase
  // (`next-mode`) and cycle chip (`cycle`) at once instead of on their 15-30 s polls (VM-2050), and why a lane idles.
  const lifecycle = RUN_LIFECYCLE.has(type) ? ['scheduler', 'next-mode', 'cycle', 'lanes'] : [];
  // A node that joined used up its join token (VM-2550).
  const joined = type === 'node.status' ? ['tokens'] : [];
  // An edited pipeline may name other integrations: their 'Used by' (VM-2562); its runs change nothing there.
  const named = PIPELINE_EDITS.has(type) ? ['integrations'] : [];
  const more = [...(extra[domain] ?? []), ...named, ...needs, ...ended, ...lifecycle, ...joined];
  return [...new Set([ROOT[domain] ?? domain, ...more, 'activity'])];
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

/**
 * What {@link useEventListener} gets: an `activity` envelope as the event it carries, with that event's type and payload.
 * Only a dozen types travel under their own name; a listener testing for `run.idle` never saw one (VM-2632).
 */
export function unwrapEvent(event: LiveEvent): LiveEvent {
  const type = domainTypeOf(event);
  return type === event.type ? event : { ...event, type, data: (event.data as { data?: unknown }).data };
}

export function eventsUrl(loc: Pick<Location, 'protocol' | 'host'>, sinceSeq: number | null): string {
  const scheme = loc.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${loc.host}/api/v1/events${sinceSeq !== null ? `?since_seq=${sinceSeq}` : ''}`;
}

const LiveContext = createContext<LiveState>('connecting');

/**
 * What a live view (a running transcript, a controller chat) says instead of "live" while the socket is down (VM-2177):
 * `reconnecting` (dropped, reconnecting), `polling` (refused, refetched every {@link POLL_MS}), else null.
 */
export function notLiveMark(state: LiveState): 'reconnecting' | 'polling' | null {
  return state === 'reconnecting' ? 'reconnecting' : state === 'degraded' ? 'polling' : null;
}

/** Counts the times live-only data must be read again: a reopened socket, a poll while degraded (VM-2177). */
const ResyncContext = createContext(0);

/**
 * Calls `fn` whenever what the socket streams live-only may have been missed (VM-2177): the socket reopened after a drop,
 * or a poll tick while it is refused. Not on mount (the view loads by itself).
 */
export function useResync(fn: () => void): void {
  const tick = useContext(ResyncContext);
  const ref = useRef(fn);
  useEffect(() => {
    ref.current = fn;
  });
  const seen = useRef(tick);
  useEffect(() => {
    if (seen.current === tick) return;
    seen.current = tick;
    ref.current();
  }, [tick]);
}

export function useLiveState(): LiveState {
  return useContext(LiveContext);
}

/** One message from `/api/v1/events` as a listener sees it ({@link unwrapEvent}, payload untyped). */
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
  const [resync, setResync] = useState(0);
  const [listeners] = useState(() => new Set<Listener>());

  useEffect(() => {
    if (!enabled || typeof WebSocket === 'undefined') return;
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let lastSeq: number | null = null;
    let stopped = false;
    const refresh = new LiveRefresh(client);
    const onVisible = () => {
      if (globalThis.document?.visibilityState === 'visible') refresh.shown();
    };
    globalThis.document?.addEventListener?.('visibilitychange', onVisible);
    // Socket refused, master up (VM-2094): poll the shown queries instead of waiting for events.
    let poll: ReturnType<typeof setInterval> | undefined;
    const degrade = (on: boolean) => {
      if (on && poll === undefined) {
        poll = setInterval(() => {
          void client.refetchQueries({ type: 'active' }, { cancelRefetch: false });
          setResync((n) => n + 1);
        }, POLL_MS);
      }
      if (!on && poll !== undefined) {
        clearInterval(poll);
        poll = undefined;
      }
    };

    const connect = () => {
      socket = new WebSocket(eventsUrl(location, lastSeq));
      socket.onopen = () => {
        // After a drop the cached data may be stale (events while away are replayed, but be sure).
        // Live-only `run.event` entries are not replayed: transcripts read what they missed (VM-2177).
        if (attempt > 0) {
          void client.invalidateQueries();
          setResync((n) => n + 1);
        }
        attempt = 0;
        degrade(false);
        setState('live');
      };
      socket.onmessage = (msg) => {
        try {
          const envelope = JSON.parse(String(msg.data)) as { seq?: number; type?: string };
          if (typeof envelope.seq === 'number') lastSeq = envelope.seq;
          if (typeof envelope.type !== 'string') return;
          const event = unwrapEvent(envelope as LiveEvent);
          for (const fn of listeners) fn(event);
          refresh.touch(domainsOf(event.type));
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
        // Already degraded: stay so (no flicker to "offline" on every refused attempt) unless the probe says otherwise.
        if (poll === undefined) setState('reconnecting');
        timer = setTimeout(connect, backoffMs(attempt++));
        if (attempt >= PROBE_AFTER && globalThis.navigator?.onLine !== false) {
          void masterReachable().then((up) => {
            if (stopped || socket?.readyState === WebSocket.OPEN) return;
            degrade(up);
            setState(up ? 'degraded' : 'reconnecting');
          });
        }
      };
    };
    connect();
    // The browser's own offline state (VM-2090): the socket may outlive a dropped network for a while, so the pill says
    // offline at once; back online, a socket waiting for its next attempt reconnects now instead of after the back-off.
    const offline = () => {
      degrade(false);
      setState('reconnecting');
    };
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
      globalThis.document?.removeEventListener?.('visibilitychange', onVisible);
      refresh.stop();
      degrade(false);
      socket?.close();
    };
  }, [client, enabled, listeners]);

  return (
    <ListenersContext.Provider value={listeners}>
      <LiveContext.Provider value={state}>
        <ResyncContext.Provider value={resync}>{children}</ResyncContext.Provider>
      </LiveContext.Provider>
    </ListenersContext.Provider>
  );
}
