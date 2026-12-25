/**
 * The connection behind the live updates (`events.tsx`): one WebSocket to `/api/v1/events` that reconnects with
 * back-off from the last seen `seq`, tells a refused socket from a master that is down (VM-2094), and notices a
 * connection that went silent without being closed (VM-2728: a laptop back from sleep, a VPN or NAT change; the browser
 * may take hours to say so). A page cannot see the master's ping frames, so it asks for a message with each of them
 * (`alive=1`); without any message for {@link SILENT_MS} the socket is given up and a new one opened.
 */
import type { LiveEvent } from './events.js';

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

/** A connection that brought nothing for this long is dead: two of the master's `alive` messages (every 30 s) are missing. */
export const SILENT_MS = 60_000;
/** How often the silence is measured. */
export const WATCH_MS = 5_000;

export function eventsUrl(loc: Pick<Location, 'protocol' | 'host'>, sinceSeq: number | null): string {
  const scheme = loc.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${loc.host}/api/v1/events?alive=1${sinceSeq !== null ? `&since_seq=${sinceSeq}` : ''}`;
}

export interface EventSocketHandlers {
  onState: (state: LiveState) => void;
  onEvent: (event: LiveEvent) => void;
  /** Open again after a drop: what was live-only is missed. */
  onReopened: () => void;
  /** Every {@link POLL_MS} while the socket is refused but the master answers. */
  onPoll: () => void;
  /** The connection ended other than by a normal close. */
  onLost: () => void;
}

/** Opens the event socket and keeps it open; returns the function that ends it. */
export function openEventSocket(on: EventSocketHandlers): () => void {
  let socket: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  let lastSeq: number | null = null;
  let stopped = false;
  /** Wall clock of the last sign of life: it goes on while the machine sleeps, timers do not. */
  let heardAt = 0;
  /** This connection's master sends `alive` messages: only then does silence mean anything. */
  let promised = false;

  // Socket refused, master up (VM-2094): poll the shown queries instead of waiting for events.
  let poll: ReturnType<typeof setInterval> | undefined;
  const degrade = (yes: boolean) => {
    if (yes && poll === undefined) poll = setInterval(on.onPoll, POLL_MS);
    if (!yes && poll !== undefined) {
      clearInterval(poll);
      poll = undefined;
    }
  };

  const connect = () => {
    heardAt = Date.now();
    promised = false;
    socket = new WebSocket(eventsUrl(location, lastSeq));
    socket.onopen = () => {
      heardAt = Date.now();
      if (attempt > 0) on.onReopened();
      attempt = 0;
      degrade(false);
      on.onState('live');
    };
    socket.onmessage = (msg) => {
      heardAt = Date.now();
      try {
        const envelope = JSON.parse(String(msg.data)) as Partial<LiveEvent>;
        if (typeof envelope.seq === 'number') lastSeq = envelope.seq;
        if (envelope.type === 'alive') promised = true;
        else if (typeof envelope.type === 'string') on.onEvent(envelope as LiveEvent);
      } catch {
        // not an event envelope
      }
    };
    socket.onclose = (ev) => {
      if (ev.code === RESYNC_REQUIRED) lastSeq = null;
      lost(ev.code !== 1000);
    };
  };

  const lost = (abnormal: boolean) => {
    socket = null;
    if (abnormal) on.onLost();
    // Already degraded: stay so (no flicker to "offline" on every refused attempt) unless the probe says otherwise.
    if (poll === undefined) on.onState('reconnecting');
    timer = setTimeout(connect, backoffMs(attempt++));
    if (attempt >= PROBE_AFTER && globalThis.navigator?.onLine !== false) {
      void masterReachable().then((up) => {
        if (stopped || socket?.readyState === WebSocket.OPEN) return;
        degrade(up);
        on.onState(up ? 'degraded' : 'reconnecting');
      });
    }
  };

  /** Lets go of the socket without waiting for its close event, which a dead connection delivers late or never. */
  const abandon = () => {
    if (!socket) return;
    socket.onopen = socket.onmessage = socket.onclose = null;
    socket.close();
    socket = null;
  };

  const checkSilence = () => {
    if (!socket || Date.now() - heardAt < SILENT_MS) return;
    // An attempt without an answer hangs just as long as a dead connection.
    if (!promised && socket.readyState !== WebSocket.CONNECTING) return;
    abandon();
    lost(true);
  };
  const watch = setInterval(checkSilence, WATCH_MS);
  // Hidden tabs measure late: look at once when the tab is shown.
  const onVisible = () => {
    if (globalThis.document?.visibilityState === 'visible') checkSilence();
  };

  // The browser's own offline state (VM-2090): the socket may outlive a dropped network for a while, so the pill says
  // offline at once. Back online, the page connects now instead of after the back-off, also when the old socket still
  // reads open: the network it was made on is gone, and nobody would hear if it is dead (VM-2728).
  const offline = () => {
    degrade(false);
    on.onState('reconnecting');
  };
  const online = () => {
    if (socket && socket.readyState !== WebSocket.OPEN) return; // connecting or closing: its open or close decides
    if (socket) attempt = Math.max(1, attempt); // reopened, not opened
    abandon();
    clearTimeout(timer);
    connect();
  };

  connect();
  globalThis.document?.addEventListener?.('visibilitychange', onVisible);
  globalThis.addEventListener?.('offline', offline);
  globalThis.addEventListener?.('online', online);
  return () => {
    stopped = true;
    globalThis.document?.removeEventListener?.('visibilitychange', onVisible);
    globalThis.removeEventListener?.('offline', offline);
    globalThis.removeEventListener?.('online', online);
    clearTimeout(timer);
    clearInterval(watch);
    degrade(false);
    abandon();
  };
}
