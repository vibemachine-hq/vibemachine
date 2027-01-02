/**
 * Master-down watchdog (task VM-144, SPEC §17.37, owner decision 2026-11-29): the inbox lives in the master, so when
 * the master (or its database, which the node handshake needs) is unreachable, nothing there can tell the owner. The
 * node notices it from its own channel: when the channel stays down for `after_s`, it pushes directly — ntfy,
 * Telegram and Web Push with the credentials the master handed it (`watchdog.config`, kept in `<data>/watchdog/`,
 * 0700) — and always writes the alert to `<data>/watchdog/alerts.log` and the node log (the local fallback). A
 * channel that did not take the alert is tried again while the outage lasts ({@link WATCHDOG_RETRY_MS}, VM-2472). The
 * outage is queued on disk; when the master is back the node sends a short "reachable again" push and reports the
 * queue (`watchdog.events`), which the master turns into a health item. No LLM, no provider: plain HTTP requests.
 * A master that answers and refuses this node's token (the node was removed) is not down: no alert (VM-2457).
 */
import { randomBytes } from 'node:crypto';
import { appendFile, chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type NodeWatchdogConfigMessage, type WatchdogEvent, watchdogReport, type WatchdogTarget } from '@vibem/shared';
import { fetchTransport, sendPush, type PushTransport } from '@vibem/shared/webpush';
import type { AgentState } from './agent.js';

/** One HTTP request (ntfy publish, Telegram `sendMessage`); fetch in production, a fake in tests. */
export type WatchdogHttp = (
  url: string,
  init: { headers: Record<string, string>; body: string },
) => Promise<{ status: number; body: string }>;

/** A redirect is an answer like any other refusal: followed, a 301/302 would drop the message and count as sent (VM-2399). */
export const fetchHttp: WatchdogHttp = async (url, init) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: init.headers,
    body: init.body,
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
  });
  return { status: res.status, body: res.ok ? '' : (await res.text()).slice(0, 300) };
};

/** Queued outages kept at most (the oldest go first). */
export const WATCHDOG_QUEUE_MAX = 100;
/** Until the master sent its settings: alert after 3 min, local log only. */
export const WATCHDOG_DEFAULT_AFTER_S = 180;
/** Waits before the next try on the channels that have not taken the alert; the last one repeats (VM-2472). */
export const WATCHDOG_RETRY_MS: readonly number[] = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];

type Config = Omit<NodeWatchdogConfigMessage, 'type'>;

export interface MasterWatchdogOptions {
  /** `<data>/watchdog` (node-only, never mounted into sessions). */
  dir: string;
  /** This node's name (from the node config / last `welcome`), shown in the alert. */
  nodeName: () => string;
  /** The master URL, shown in the alert. */
  master: string;
  /** Asked before an alert: does the master answer and refuse this node's token (it was removed)? Then none is sent. */
  refused?: () => Promise<boolean>;
  http?: WatchdogHttp;
  pushTransport?: PushTransport;
  now?: () => number;
  /** How often the outage timer is checked (default 5 s). */
  tickMs?: number;
  log?: (msg: string) => void;
}

interface Alert {
  title: string;
  body: string;
  urgent: boolean;
}

/** An alerted outage that is going on. */
interface Outage {
  /** Its entry in the queue. */
  event: WatchdogEvent;
  alert: Alert;
  /** Channels that took the alert: they do not get it again. */
  taken: Set<string>;
  /** Tries that left a channel without the alert. */
  failures: number;
  /** When the other channels are tried again; undefined while a try is on its way or nothing is left to send. */
  retryAt: number | undefined;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** `4 min`, `2 h 5 min`. */
function minutes(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`;
}

export class MasterWatchdog {
  private config: Config | undefined;
  private queue: WatchdogEvent[] = [];
  /** Since when the channel is down (undefined while connected). */
  private downSince: number | undefined;
  private reason = 'no connection yet';
  /** The outage that is going on and was alerted. */
  private current: Outage | undefined;
  /** The question to the master before an alert is on its way. */
  private asking = false;
  /** The master refused this node's token: silent until the channel is connected again. */
  private removed = false;
  private timer: NodeJS.Timeout | undefined;
  /** The alert or recovery being sent (tests await it). */
  private sending: Promise<void> = Promise.resolve();
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly opts: MasterWatchdogOptions) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private log(msg: string): void {
    this.opts.log?.(`watchdog: ${msg}`);
  }

  /** Reads the stored settings and queue (missing or unreadable files start empty). */
  async load(): Promise<void> {
    await mkdir(this.opts.dir, { recursive: true, mode: 0o700 });
    await chmod(this.opts.dir, 0o700);
    const read = async (name: string): Promise<unknown> => {
      try {
        return JSON.parse(await readFile(join(this.opts.dir, name), 'utf8')) as unknown;
      } catch {
        return undefined;
      }
    };
    const cfg = (await read('config.json')) as Config | undefined;
    if (cfg && typeof cfg.after_s === 'number' && cfg.channels) this.config = cfg;
    const queue = await read('queue.json');
    if (Array.isArray(queue)) this.queue = queue as WatchdogEvent[];
    // An outage the node restarted in is over for this process: a new one starts with this run.
    for (const e of this.queue) if (!e.ended_at) e.ended_at = e.detected_at;
  }

  /** Checks the outage timer every `tickMs` until {@link stop}. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.opts.tickMs ?? 5000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Settings from the master (`watchdog.config`); stored so a node restarting during an outage still has them. */
  async configure(msg: NodeWatchdogConfigMessage): Promise<void> {
    const { type: _type, ...config } = msg;
    this.config = config;
    if (config.withheld) this.log(`push credentials withheld by the master: ${config.withheld}`);
    await this.write('config.json', config);
  }

  /** The last connection error (from the agent's log), shown in the alert. */
  noteReason(reason: string): void {
    this.reason = reason.slice(0, 300);
  }

  /** Follows the node channel: down from the first non-connected state, up again at `connected`. */
  onState(state: AgentState): void {
    if (state === 'connected') {
      this.downSince = undefined;
      this.removed = false;
      const ended = this.current?.event;
      this.current = undefined;
      if (ended) {
        ended.ended_at = iso(this.now());
        void this.persistQueue();
        const lasted = minutes(this.now() - Date.parse(ended.started_at));
        this.dispatch({
          title: 'VibeMachine master reachable again',
          body: `Node ${this.opts.nodeName()} reaches the master again after ${lasted}. The outage is in the inbox.`,
          urgent: false,
        });
      }
      return;
    }
    // Stopping, or a master that answered but refused the protocol: the master is not down.
    if (state === 'stopped' || state === 'incompatible' || state === 'idle') {
      this.downSince = undefined;
      return;
    }
    this.downSince ??= this.now();
  }

  /**
   * Alerts once per outage when the channel has been down for `after_s`; later in the outage, tries the channels again
   * that did not take the alert.
   */
  tick(): void {
    if (this.downSince === undefined || this.asking || this.removed) return;
    if (this.config && !this.config.enabled) return;
    const since = this.downSince;
    const outage = this.current;
    const dueAt = outage ? outage.retryAt : since + (this.config?.after_s ?? WATCHDOG_DEFAULT_AFTER_S) * 1000;
    if (dueAt === undefined || this.now() < dueAt) return;
    const send = () => (outage ? this.deliver(outage) : this.alert(since));
    const refused = this.opts.refused;
    if (!refused) return send();
    this.asking = true;
    this.sending = this.sending.then(async () => {
      const removed = await refused().catch(() => false);
      this.asking = false;
      // Connected or stopped while the master was asked: this outage is over.
      if (this.downSince !== since) return;
      if (removed) this.onRemoved();
      else send();
    });
  }

  /**
   * The master runs but does not know this node any more (VM-2457). Its push credentials are deleted, so a later start of
   * this process cannot alert with them either; a node that is let in again gets them after `welcome`.
   */
  private onRemoved(): void {
    this.removed = true;
    this.config = undefined;
    this.log(
      "no alert: the master answers but refuses this node's token (the node was removed, or joined again elsewhere). " +
        'Stop or uninstall this node, or join it again with a new join token; the stored push settings are deleted',
    );
    this.writes = this.writes
      .then(() => rm(join(this.opts.dir, 'config.json'), { force: true }))
      .catch((err: Error) => this.log(`config.json: ${err.message}`));
  }

  private alert(downSince: number): void {
    const now = this.now();
    const event: WatchdogEvent = {
      id: `wd-${now.toString(36)}-${randomBytes(4).toString('hex')}`,
      kind: 'master_unreachable',
      started_at: iso(downSince),
      detected_at: iso(now),
      ended_at: null,
      reason: this.reason,
      pushed: [],
      errors: [],
    };
    this.queue.push(event);
    if (this.queue.length > WATCHDOG_QUEUE_MAX) this.queue.splice(0, this.queue.length - WATCHDOG_QUEUE_MAX);
    void this.persistQueue();
    const since = new Date(downSince).toISOString().replace('T', ' ').slice(0, 16);
    const outage: Outage = {
      event,
      alert: {
        title: 'VibeMachine master unreachable',
        body:
          `Node ${this.opts.nodeName()} cannot reach the master (${this.opts.master}) since ${since} UTC: ` +
          `${this.reason}. Inbox items and notifications from the master do not come through until it is back.`,
        urgent: true,
      },
      taken: new Set(),
      failures: 0,
      retryAt: undefined,
    };
    this.current = outage;
    this.deliver(outage);
  }

  /** Sends the alert of an outage to the channels that have not taken it, and plans the next try for those that fail. */
  private deliver(outage: Outage): void {
    outage.retryAt = undefined;
    this.dispatch(outage.alert, outage);
  }

  /** Outages to report after `welcome` (finished ones; the master acknowledges them with `watchdog.ack`). */
  async pending(): Promise<WatchdogEvent[]> {
    await this.sending; // the alert's outcome (channels) belongs in the report
    return this.queue
      .filter((e) => e.ended_at !== null)
      .slice(0, 100)
      .map(watchdogReport);
  }

  async ack(ids: readonly string[]): Promise<void> {
    const drop = new Set(ids);
    const before = this.queue.length;
    this.queue = this.queue.filter((e) => !drop.has(e.id));
    if (this.queue.length !== before) await this.persistQueue();
  }

  /** Resolves once the alerts sent so far went out (tests). */
  async idle(): Promise<void> {
    // A question to the master may queue an alert behind it.
    for (let last; last !== this.sending;) await (last = this.sending);
    await this.writes;
  }

  private dispatch(alert: Alert, outage?: Outage): void {
    this.sending = this.sending.then(() => this.send(alert, outage)).catch((err: unknown) => this.log(String(err)));
  }

  /** Sends one alert on every channel it has (of an outage: that has not taken it); the local log always gets it. */
  private async send(alert: Alert, outage?: Outage): Promise<void> {
    const pushed: string[] = [];
    const errors: string[] = [];
    const channels = this.config?.channels;
    const uiUrl = this.config?.ui_url ?? null;
    const http = this.opts.http ?? fetchHttp;
    const attempt = async (name: string, fn: () => Promise<void>) => {
      if (outage?.taken.has(name)) return;
      try {
        await fn();
        pushed.push(name);
      } catch (err) {
        errors.push(`${name}: ${(err as Error).message}`.slice(0, 300));
      }
    };
    const ok = (res: { status: number; body: string }, what: string) => {
      if (res.status < 200 || res.status >= 300) throw new Error(`${what} answered ${res.status} ${res.body}`.trim());
    };
    const jobs: Promise<void>[] = [];
    // ntfy / Telegram targets by name (VM-1354); a master before it sends only the per-channel slots.
    const targets: WatchdogTarget[] =
      this.config?.integrations ??
      [
        channels?.ntfy
          ? {
              name: 'ntfy',
              provider: 'ntfy' as const,
              server: channels.ntfy.server,
              topic: channels.ntfy.topic,
              authorization: channels.ntfy.token ? `Bearer ${channels.ntfy.token}` : null,
            }
          : null,
        channels?.telegram
          ? {
              name: 'telegram',
              provider: 'telegram' as const,
              token: channels.telegram.token,
              chat_id: channels.telegram.chat_id,
            }
          : null,
      ].filter((t): t is WatchdogTarget => t !== null);
    for (const t of targets) {
      if (t.provider === 'ntfy') {
        jobs.push(
          attempt(t.name, async () => {
            const res = await http(t.server.replace(/\/+$/, ''), {
              headers: {
                'content-type': 'application/json',
                ...(t.authorization ? { authorization: t.authorization } : {}),
              },
              body: JSON.stringify({
                topic: t.topic,
                title: alert.title,
                message: alert.body,
                priority: alert.urgent ? 5 : 3,
                tags: [alert.urgent ? 'rotating_light' : 'white_check_mark'],
                ...(uiUrl ? { click: uiUrl } : {}),
              }),
            });
            ok(res, 'ntfy');
          }),
        );
      } else if (t.provider === 'telegram') {
        jobs.push(
          attempt(t.name, async () => {
            const res = await http(`https://api.telegram.org/bot${t.token}/sendMessage`, {
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                chat_id: t.chat_id,
                text: `${alert.title}\n\n${alert.body}${uiUrl ? `\n${uiUrl}` : ''}`,
                disable_web_page_preview: true,
              }),
            });
            ok(res, 'Telegram');
          }),
        );
      }
    }
    const wp = channels?.webpush;
    if (wp && wp.subscriptions.length > 0) {
      jobs.push(
        attempt('webpush', async () => {
          const results = await Promise.all(
            wp.subscriptions.map((s) =>
              sendPush(
                this.opts.pushTransport ?? fetchTransport,
                s,
                { title: alert.title, body: alert.body, url: '/', tag: 'vibem-master-down', urgency: 'high' },
                wp.vapid,
                { subject: wp.subject, urgency: alert.urgent ? 'high' : 'normal', topic: 'vibem-master-down' },
              ).catch((err: Error) => ({ status: 0, body: err.message })),
            ),
          );
          const good = results.filter((r) => r.status >= 200 && r.status < 300).length;
          if (good === 0) {
            const first = results[0];
            throw new Error(`no device accepted it (${first?.status ?? 0} ${first?.body ?? ''})`.trim());
          }
        }),
      );
    }
    await Promise.all(jobs);
    const line = `${iso(this.now())} ${alert.title}: ${alert.body}`;
    this.log(
      `${alert.title} — sent: ${pushed.join(', ') || 'local log only'}${errors.length ? `; failed: ${errors.join('; ')}` : ''}`,
    );
    if (outage) {
      const { event, taken } = outage;
      const retry = outage.failures > 0;
      for (const name of pushed) taken.add(name);
      event.pushed = taken.size > 0 ? [...taken] : ['local'];
      event.errors = errors.slice(0, 10); // of the channels still without the alert
      if (errors.length > 0) {
        outage.retryAt = this.now() + WATCHDOG_RETRY_MS[Math.min(outage.failures, WATCHDOG_RETRY_MS.length - 1)]!;
        outage.failures++;
      }
      await this.persistQueue();
      if (retry) return; // alerts.log has this alert
    }
    await appendFile(join(this.opts.dir, 'alerts.log'), `${line}\n`, { mode: 0o600 }).catch((err: Error) =>
      this.log(`alerts.log: ${err.message}`),
    );
  }

  private persistQueue(): Promise<void> {
    return this.write('queue.json', this.queue);
  }

  /** Atomic, private, serialised writes. */
  private write(name: string, value: unknown): Promise<void> {
    const data = JSON.stringify(value);
    this.writes = this.writes
      .then(async () => {
        await mkdir(this.opts.dir, { recursive: true, mode: 0o700 });
        const file = join(this.opts.dir, name);
        const tmp = `${file}.tmp`;
        await writeFile(tmp, data, { mode: 0o600 });
        await rename(tmp, file);
      })
      .catch((err: Error) => this.log(`${name}: ${err.message}`));
    return this.writes;
  }
}
