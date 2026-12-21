/**
 * Web Push notifications (task 86, SPEC §11): the master's VAPID key pair (generated on first use, kept in the vault
 * as `VIBEM_VAPID_KEYS`), the owner's browser subscriptions, test sends, and the notifier that turns events into
 * pushes by `notifications.routes` — inbox items by kind (blocking/urgent, approval, question), failed runs, finished
 * milestones, invalid account logins and nodes going offline. Every push deep-links into the UI (`url`). A push
 * service answering 404/410 removes the subscription. During quiet hours non-urgent notifications are held and sent as
 * one digest at `notifications.digest` (task 87); with the morning digest item (task VM-200) that push links to it.
 */
import {
  DEFAULT_CONFIG,
  isQuietTime,
  localMinuteOfDay,
  minuteInRange,
  ownerTimeZone,
  parseTimeRange,
  resolveConfig,
  type ActivityEvent,
  type EventEnvelope,
  type ConfigOverrides,
  type InboxItem,
  type NotifyEvent,
  type PushSendResult,
  type PushSubscribeRequest,
  type PushSubscription,
  type Run,
  notifyChannelsOn,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { answerable, type AnswerLinks } from './answer-links.js';
import type { DiscordChannel } from './discord.js';
import type { DeliverChannel } from './deliver-channel.js';
import { IntegrationChannel } from './integration-channel.js';
import type { MatrixChannel } from './matrix.js';
import type { SlackChannel } from './slack.js';
import type { NtfyChannel } from './ntfy.js';
import type { TelegramChannel } from './telegram.js';
import type { PushSubscriptionRecord } from '../db/repositories/system.js';
import { HttpError } from '../errors.js';
import {
  fetchTransport,
  generateVapidKeys,
  sendPush,
  type PushTransport,
  type PushUrgency,
  type VapidKeys,
} from './webpush.js';

export const VAPID_SECRET = 'VIBEM_VAPID_KEYS';
/** RFC 8292 `sub`: push services want a contact; a self-hosted master has none to give, so an inert address. */
export const VAPID_SUBJECT = 'mailto:owner@vibemachine.invalid';

/** What the service worker shows (task 85's `sw.js` push handler). */
export interface PushPayload {
  title: string;
  body: string;
  /** Path in the UI the notification opens. */
  url: string;
  /** Same tag = replaces the earlier notification (one per inbox item). */
  tag: string;
  urgency: PushUrgency;
  /**
   * Answer buttons of an inbox item (task 488; browsers show at most two): the service worker POSTs `url` (a signed
   * one-time answer link, same origin) when one is pressed.
   */
  actions?: { action: string; title: string; url: string }[];
}

export interface PushServiceDeps {
  repos: Pick<Repositories, 'pushSubscriptions' | 'pushHeld' | 'config' | 'projects' | 'nodes'>;
  vault?: {
    get(name: string): unknown;
    reveal(name: string): string;
    put(input: { name: string; value: string }): unknown;
  };
  transport?: PushTransport;
  now?: () => number;
  /** Delivery errors of other channels (logged by the app). */
  onError?: (err: unknown) => void;
  /**
   * The result of each send through a channel other than web push (VM-2188): `channel` is a built-in channel name or
   * an added notify integration's; the app stores it on the channel's integration (its health and last delivery).
   */
  onDelivery?: (channel: string, outcome: { ok: boolean; error?: string }) => void;
}

const OK = new Set([200, 201, 202, 204]);

const shown = (r: PushSubscriptionRecord): PushSubscription => {
  const { keys: _keys, ...rest } = r;
  return rest;
};

/** "Pixel 8 · Chrome"-like label from a user agent. */
export function deviceLabel(ua: string | null | undefined): string {
  if (!ua) return 'Browser';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Browser';
  const os = /Android/.test(ua)
    ? 'Android'
    : /iPhone|iPad/.test(ua)
      ? 'iOS'
      : /Mac OS X/.test(ua)
        ? 'macOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Linux/.test(ua)
            ? 'Linux'
            : null;
  return os ? `${os} · ${browser}` : browser;
}

/** A routed notification: its kind, whether it may bypass quiet hours, and the push. */
export interface Notification {
  kind: NotifyEvent;
  /** Urgent inbox items, invalid account logins and offline nodes (DESIGN routing "bypass quiet hours"). */
  urgent: boolean;
  payload: PushPayload;
  /** The inbox item (Telegram shows its options as buttons). */
  item?: InboxItem;
}

/** What the notifier reads of an event: typed WS events carry their payload, the rest travel as `activity` rows. */
export interface NotifyInput {
  type: string;
  project_id: string | null;
  summary: string;
  data: Record<string, unknown>;
}

export function eventOf(e: EventEnvelope): NotifyInput {
  if (e.type === 'activity') {
    const row = e.data as ActivityEvent;
    return { type: row.type, project_id: row.project_id, summary: row.summary, data: row.data };
  }
  return {
    type: e.type,
    project_id: e.project_id ?? null,
    summary: '',
    data: (e.data ?? {}) as Record<string, unknown>,
  };
}

/** A digest time inside the quiet hours would never come while it is not quiet: the digest then goes when they end. */
function digestWhileQuiet(digest: string, quietHours: string | null): boolean {
  if (quietHours === null) return false;
  try {
    const [h, m] = digest.split(':').map(Number) as [number, number];
    return minuteInRange(h * 60 + m, parseTimeRange(quietHours));
  } catch {
    return false;
  }
}

/** One push for the notifications held overnight: a count, the first titles, a link to the inbox. */
export function digestPayload(held: readonly { kind: string; title: string; url: string }[]): PushPayload {
  const inbox = held.filter((h) => h.kind.startsWith('inbox_') || h.kind === 'health').length;
  const titles = held.slice(0, 4).map((h) => `• ${h.title}`);
  if (held.length > 4) titles.push(`… and ${held.length - 4} more`);
  return {
    title: `While you were away: ${held.length} notification${held.length === 1 ? '' : 's'}`,
    body: titles.join('\n').slice(0, 400),
    url: inbox > 0 ? '/inbox' : held.length === 1 ? held[0]!.url : '/activity',
    tag: 'vibem-digest',
    urgency: 'normal',
  };
}

export class PushService {
  private keys: VapidKeys | null = null;
  private readonly transport: PushTransport;
  private readonly now: () => number;

  constructor(private readonly deps: PushServiceDeps) {
    this.transport = deps.transport ?? fetchTransport;
    this.now = deps.now ?? Date.now;
  }

  private get repos() {
    return this.deps.repos;
  }

  /** The VAPID keys: from the vault, else generated and stored there once. */
  vapid(): VapidKeys {
    const vault = this.deps.vault;
    if (!vault) throw new HttpError(503, 'unavailable', 'web push needs the secrets vault (master key)');
    // Deleting the secret rotates the keys (Settings › Secrets › Rotate, VM-1248): the cache holds only while it exists.
    if (this.keys && vault.get(VAPID_SECRET)) return this.keys;
    if (vault.get(VAPID_SECRET)) {
      try {
        const parsed = JSON.parse(vault.reveal(VAPID_SECRET)) as VapidKeys;
        if (parsed.publicKey && parsed.privateKey) return (this.keys = parsed);
      } catch {
        // unreadable: replaced below (existing subscriptions then need enabling again)
      }
    }
    const fresh = generateVapidKeys();
    vault.put({ name: VAPID_SECRET, value: JSON.stringify(fresh) });
    return (this.keys = fresh);
  }

  publicKey(): { public_key: string } {
    return { public_key: this.vapid().publicKey };
  }

  /** Called after a device subscribed or was removed (the nodes' master-down watchdog gets the list, VM-144). */
  onSubscriptionsChanged: (() => void) | null = null;

  subscribe(body: PushSubscribeRequest, userAgent: string | null): PushSubscription {
    this.vapid(); // fail before storing anything when push cannot work
    const sub = shown(
      this.repos.pushSubscriptions.create({
        endpoint: body.endpoint,
        keys: body.keys,
        label: body.label ?? deviceLabel(userAgent),
        user_agent: userAgent?.slice(0, 300) ?? null,
      }),
    );
    this.onSubscriptionsChanged?.();
    return sub;
  }

  list(): PushSubscription[] {
    return this.repos.pushSubscriptions.list().map(shown);
  }

  delete(id: string): { ok: true } {
    if (!this.repos.pushSubscriptions.delete(id)) throw HttpError.notFound('push subscription not found');
    this.onSubscriptionsChanged?.();
    return { ok: true };
  }

  async test(id?: string): Promise<PushSendResult> {
    const subs = id
      ? [this.repos.pushSubscriptions.get(id) ?? (undefined as never)].filter(Boolean)
      : this.repos.pushSubscriptions.list();
    if (id && subs.length === 0) throw HttpError.notFound('push subscription not found');
    return this.send(subs, {
      title: 'VibeMachine test notification',
      body: 'Notifications work on this device.',
      url: '/settings?section=notifications',
      tag: 'vibem-test',
      urgency: 'normal',
    });
  }

  /** Sends a payload to the given subscriptions; records the outcome, removes gone ones. Never throws. */
  async send(subs: PushSubscriptionRecord[], payload: PushPayload): Promise<PushSendResult> {
    const out: PushSendResult = { sent: 0, failed: 0, removed: 0, results: [] };
    if (subs.length === 0) return out;
    let vapid: VapidKeys;
    try {
      vapid = this.vapid();
    } catch (err) {
      for (const s of subs) out.results.push({ id: s.id, status: 0, error: (err as Error).message });
      out.failed = subs.length;
      return out;
    }
    await Promise.all(
      subs.map(async (s) => {
        try {
          const res = await sendPush(this.transport, { endpoint: s.endpoint, ...s.keys }, payload, vapid, {
            subject: VAPID_SUBJECT,
            urgency: payload.urgency,
            topic: payload.tag,
          });
          if (OK.has(res.status)) {
            out.sent++;
            this.repos.pushSubscriptions.recordSend(s.id, true);
            out.results.push({ id: s.id, status: res.status, error: null });
          } else if (res.status === 404 || res.status === 410) {
            out.removed++;
            this.repos.pushSubscriptions.delete(s.id);
            out.results.push({ id: s.id, status: res.status, error: 'subscription expired (removed)' });
          } else {
            const error = `push service answered ${res.status}${res.body ? `: ${res.body.slice(0, 200)}` : ''}`;
            out.failed++;
            this.repos.pushSubscriptions.recordSend(s.id, false, error);
            out.results.push({ id: s.id, status: res.status, error });
          }
        } catch (err) {
          const error = (err as Error).message.slice(0, 300);
          out.failed++;
          this.repos.pushSubscriptions.recordSend(s.id, false, error);
          out.results.push({ id: s.id, status: 0, error });
        }
      }),
    );
    return out;
  }

  private routes() {
    return this.settings().notifications;
  }

  /** Whether an event kind goes to a channel (its row of the notification table `notifications.routes`, VM-1734). */
  routed(kind: NotifyEvent, channel: string = 'webpush'): boolean {
    return (this.routes().routes[kind] ?? []).includes(channel);
  }

  /** The Telegram channel (task 88), set by the app once the inbox can answer. */
  telegram: TelegramChannel | null = null;
  /** The ntfy channel (task 289), set by the app likewise. */
  ntfy: NtfyChannel | null = null;
  /** The Discord channel (task VM-839), set by the app likewise. */
  discord: DiscordChannel | null = null;
  /** The Slack and Matrix channels (task VM-840), set by the app likewise. */
  slack: SlackChannel | null = null;
  matrix: MatrixChannel | null = null;
  /** Email and the signed webhook (task VM-841), set by the app likewise. */
  smtp: DeliverChannel | null = null;
  webhook: DeliverChannel | null = null;
  /** Notify integrations the owner added, routed by name (task VM-1352), set by the app likewise. */
  integrations: IntegrationChannel | null = null;
  /** Signed answer links for web push buttons (task 488), set by the app; without them pushes only deep-link. */
  links: AnswerLinks | null = null;

  /** A push with the item's answer buttons when web push may answer it (approvals: `allow_approvals`). */
  private withActions(payload: PushPayload, item?: InboxItem): PushPayload {
    const links = this.links;
    if (!links || !answerable(this.repos, item, 'webpush')) return payload;
    try {
      return {
        ...payload,
        actions: item.options.slice(0, 2).map((o, i) => ({
          action: `answer-${i}`,
          title: o.label.slice(0, 40),
          url: `/api/v1/notifications/answer/${links.token(item.id, i, 'webpush')}`,
        })),
      };
    } catch {
      return payload; // no vault: links only
    }
  }

  /** Where a notification goes now: web push subscriptions and/or Telegram. */
  private targets(kind: NotifyEvent): {
    push: boolean;
    telegram: boolean;
    ntfy: boolean;
    discord: boolean;
    slack: boolean;
    matrix: boolean;
    smtp: boolean;
    webhook: boolean;
  } {
    return {
      push: this.routed(kind, 'webpush') && this.repos.pushSubscriptions.list().length > 0,
      telegram: this.routed(kind, 'telegram') && this.telegram?.configured() != null,
      ntfy: this.routed(kind, 'ntfy') && this.ntfy?.configured() != null,
      discord: this.routed(kind, 'discord') && this.discord?.configured() != null,
      slack: this.routed(kind, 'slack') && this.slack?.configured() != null,
      matrix: this.routed(kind, 'matrix') && this.matrix?.configured() != null,
      smtp: this.routed(kind, 'smtp') && this.smtp?.configured() != null,
      webhook: this.routed(kind, 'webhook') && this.webhook?.configured() != null,
    };
  }

  /** Added notify integrations (VM-1352) the notification table names that pass `pick`, deliverable now. */
  private integrationTargets(pick: (name: string) => boolean): string[] {
    const channel = this.integrations;
    if (!channel) return [];
    return notifyChannelsOn(this.routes()).filter(
      (name) => IntegrationChannel.isIntegration(name) && pick(name) && channel.configured(name),
    );
  }

  /** Reports how a channel's send ended (VM-2188); a failure is logged too. */
  private track(channel: string, sent: Promise<void> | undefined): void {
    if (!sent) return;
    void sent.then(
      () => this.report(channel, { ok: true }),
      (err: unknown) => {
        this.deps.onError?.(err);
        this.report(channel, { ok: false, error: err instanceof Error ? err.message : String(err) });
      },
    );
  }

  /** A send made elsewhere (a channel's test message): reported like a routed one (VM-2188). */
  noteDelivery(channel: string, outcome: { ok: boolean; error?: string | null }): void {
    this.report(channel, outcome.ok ? { ok: true } : { ok: false, error: outcome.error ?? 'the test message failed' });
  }

  private report(channel: string, outcome: { ok: boolean; error?: string }): void {
    try {
      this.deps.onDelivery?.(channel, outcome);
    } catch (err) {
      this.deps.onError?.(err);
    }
  }

  private integrationSend(names: readonly string[], p: PushPayload, item?: InboxItem): void {
    for (const name of names) this.track(name, this.integrations?.send(name, p, item));
  }

  private ntfySend(p: PushPayload, item?: InboxItem): void {
    this.track('ntfy', this.ntfy?.send(p, item));
  }

  private discordSend(p: PushPayload, item?: InboxItem): void {
    this.track('discord', this.discord?.send(p, item));
  }

  private slackSend(p: PushPayload, item?: InboxItem): void {
    this.track('slack', this.slack?.send(p, item));
  }

  private matrixSend(p: PushPayload, item?: InboxItem): void {
    this.track('matrix', this.matrix?.send(p, item));
  }

  private deliverSend(ch: 'smtp' | 'webhook', p: PushPayload, item?: InboxItem): void {
    this.track(ch, this[ch]?.send(p, item));
  }

  private telegramSend(p: { title: string; body: string; url: string }, item?: InboxItem): void {
    this.track('telegram', this.telegram?.send(p, item));
  }

  /** The push for an event, or null when it does not notify. */
  payloadFor(event: NotifyInput): Notification | null {
    const slug = event.project_id ? this.repos.projects.get(event.project_id)?.slug : undefined;
    const where = slug ? `${slug} · ` : '';
    const project = slug ? `/projects/${encodeURIComponent(slug)}` : null;
    switch (event.type) {
      case 'inbox.created': {
        const item = event.data as unknown as InboxItem;
        if (!item?.id) return null;
        // A node's offline item (task VM-165) is already announced by its `node_offline` push.
        if (item.type === 'health' && item.dedup_key?.startsWith('doctor:node.connection@')) return null;
        // The morning digest (task VM-200) is announced by `announceDigest`, together with the held notifications.
        if (item.type === 'digest') return null;
        // A weekly project report (task VM-1778) is announced by `announceReport`.
        if (item.type === 'report') return null;
        // A notice (task VM-882) is information nobody answers: it shows in the inbox, it does not push.
        if (item.type === 'notice') return null;
        // An owner check the controller does (task VM-1761) pushes only when the controller hands it back.
        if (item.type === 'owner_task' && item.handled_by) return null;
        // Health items push on their own (owner decision 2026-11-29, VM-166) through their own route
        // `notifications.routes.health` (task VM-145); low-urgency ones route like non-blocking questions.
        // Agent decisions (task VM-97) have their own route `inbox_assumption` (no channel by default).
        const kind: NotifyEvent =
          item.type === 'health' && item.urgency !== 'low'
            ? 'health'
            : item.type === 'assumption'
              ? 'inbox_assumption'
              : item.urgency === 'urgent' || item.blocking || item.type === 'blocked'
                ? 'inbox_blocking'
                : item.type === 'approval'
                  ? 'inbox_approval'
                  : 'inbox_question';
        return {
          kind,
          item,
          urgent: item.urgency === 'urgent',
          payload: {
            title: `${where}${item.title}`.slice(0, 120),
            body: (item.context || (item.options.length ? item.options.map((o) => o.label).join(' · ') : ''))
              .replace(/\s+/g, ' ')
              .slice(0, 180),
            url: `/inbox?item=${item.id}`,
            tag: `inbox-${item.id}`,
            urgency: kind === 'inbox_blocking' || item.urgency === 'urgent' ? 'high' : 'normal',
          },
        };
      }
      case 'run.ended': {
        const run = (event.data as { run?: Run }).run;
        if (!run || run.status !== 'failed' || run.mode === 'chat') return null;
        return {
          kind: 'run_failed',
          urgent: false,
          payload: {
            title: `${where}${run.mode} run failed`,
            body: (run.reason ?? (event.summary || `${run.mode} run ${run.id.slice(-6)}`)).slice(0, 180),
            url: project ? `${project}/runs/${run.id}` : '/',
            tag: `run-${run.id}`,
            urgency: 'normal',
          },
        };
      }
      case 'milestone.done':
        return {
          kind: 'milestone_done',
          urgent: false,
          payload: {
            title: `${where}milestone done`,
            body: event.summary.slice(0, 180),
            url: project ? `${project}/milestones` : '/',
            tag: `milestone-${String((event.data as { id?: string }).id ?? '')}`,
            urgency: 'low',
          },
        };
      case 'account.state': {
        const d = event.data as {
          account?: { name: string; node_states?: Record<string, { state: string }> };
          node_id?: string;
        };
        const state = d.node_id ? d.account?.node_states?.[d.node_id]?.state : undefined;
        if (state !== 'invalid') return null;
        return {
          kind: 'account_limit',
          urgent: true,
          payload: {
            title: `Account ${d.account?.name ?? ''} needs a new login`,
            body: (event.summary || 'Its login on a node is no longer valid.').slice(0, 180),
            url: '/accounts',
            tag: `account-${d.account?.name ?? ''}-${d.node_id ?? ''}`,
            urgency: 'high',
          },
        };
      }
      case 'node.status': {
        const d = event.data as { node_id?: string; name?: string; status?: string };
        if (d.status !== 'unreachable') return null;
        return {
          kind: 'node_offline',
          urgent: true,
          payload: {
            title: `Node ${d.name ?? ''} is offline`,
            body: (event.summary || 'It stopped sending heartbeats; its runs wait or move.').slice(0, 180),
            url: d.node_id ? `/nodes/${d.node_id}` : '/nodes',
            tag: `node-${d.node_id ?? ''}`,
            urgency: 'high',
          },
        };
      }
      default:
        return null;
    }
  }

  /** The bus listener: routed events push to every subscription. Never throws. */
  async onEvent(envelope: EventEnvelope): Promise<PushSendResult | null> {
    const p = this.payloadFor(eventOf(envelope));
    if (!p) return null;
    const to = this.targets(p.kind);
    const added = this.integrationTargets((name) => this.routed(p.kind, name));
    if (!Object.values(to).some(Boolean) && added.length === 0) return null;
    // Quiet hours (task 87): hold it for the digest unless it is urgent and urgent items may bypass.
    const { quiet, bypass } = this.quiet();
    if (quiet && !(p.urgent && bypass)) {
      this.repos.pushHeld.add({ kind: p.kind, title: p.payload.title, url: p.payload.url });
      return null;
    }
    if (to.telegram) this.telegramSend(p.payload, p.item);
    if (to.ntfy) this.ntfySend(p.payload, p.item);
    if (to.discord) this.discordSend(p.payload, p.item);
    if (to.slack) this.slackSend(p.payload, p.item);
    if (to.matrix) this.matrixSend(p.payload, p.item);
    if (to.smtp) this.deliverSend('smtp', p.payload, p.item);
    if (to.webhook) this.deliverSend('webhook', p.payload, p.item);
    this.integrationSend(added, p.payload, p.item);
    return to.push ? this.send(this.repos.pushSubscriptions.list(), this.withActions(p.payload, p.item)) : null;
  }

  private settings() {
    try {
      const global = this.repos.config.get()?.data as ConfigOverrides | undefined;
      return resolveConfig(global ? { global } : {}).config;
    } catch {
      return DEFAULT_CONFIG;
    }
  }

  private quiet(at = this.now()): { quiet: boolean; bypass: boolean; tz: string; digest: string | null } {
    const c = this.settings();
    const tz = ownerTimeZone(c.schedule.timezone);
    let quiet = false;
    try {
      quiet = isQuietTime(at, c.schedule.quiet_hours, tz);
    } catch {
      // an invalid range never silences anything
    }
    return { quiet, bypass: c.notifications.urgent_bypass_quiet, tz, digest: c.notifications.digest };
  }

  /**
   * The push of a new morning digest item (task VM-200): it carries the notifications held during quiet hours (which it
   * clears) and deep-links to the item. Goes to every channel that the `digest` route or a held kind's route names.
   * Never throws.
   */
  async announceDigest(item: InboxItem): Promise<PushSendResult | null> {
    try {
      const held = this.repos.pushHeld.list();
      if (held.length) this.repos.pushHeld.clear(held.map((x) => x.id));
      const url = `/inbox?item=${item.id}`;
      const payload: PushPayload = held.length
        ? { ...digestPayload(held), url }
        : {
            title: item.title.slice(0, 120),
            body: 'What happened since the previous digest.',
            url,
            tag: 'vibem-digest',
            urgency: 'low',
          };
      const to = (ch: string) => this.routed('digest', ch) || held.some((h) => this.routed(h.kind as NotifyEvent, ch));
      if (to('telegram') && this.telegram?.configured() != null) this.telegramSend(payload);
      if (to('ntfy') && this.ntfy?.configured() != null) this.ntfySend(payload);
      if (to('discord') && this.discord?.configured() != null) this.discordSend(payload);
      if (to('slack') && this.slack?.configured() != null) this.slackSend(payload);
      if (to('matrix') && this.matrix?.configured() != null) this.matrixSend(payload);
      if (to('smtp') && this.smtp?.configured() != null) this.deliverSend('smtp', payload);
      if (to('webhook') && this.webhook?.configured() != null) this.deliverSend('webhook', payload);
      this.integrationSend(this.integrationTargets(to), payload);
      if (!to('webpush')) return null;
      return await this.send(this.repos.pushSubscriptions.list(), payload);
    } catch (err) {
      this.deps.onError?.(err);
      return null;
    }
  }

  /**
   * The push of a new weekly project report (task VM-1778): a calm notification deep-linking to the item, to every
   * channel the `digest` route names. Reports wait for the end of the quiet hours themselves. Never throws.
   */
  async announceReport(item: InboxItem): Promise<PushSendResult | null> {
    try {
      const slug = item.project_id ? this.repos.projects.get(item.project_id)?.slug : undefined;
      const payload: PushPayload = {
        title: item.title.slice(0, 120),
        body: 'Done, next, stuck, spend and decisions of the week.',
        url: `/inbox?item=${item.id}`,
        tag: `report-${slug ?? item.project_id ?? 'project'}`,
        urgency: 'low',
      };
      const to = (ch: string) => this.routed('digest', ch);
      if (to('telegram') && this.telegram?.configured() != null) this.telegramSend(payload);
      if (to('ntfy') && this.ntfy?.configured() != null) this.ntfySend(payload);
      if (to('discord') && this.discord?.configured() != null) this.discordSend(payload);
      if (to('slack') && this.slack?.configured() != null) this.slackSend(payload);
      if (to('matrix') && this.matrix?.configured() != null) this.matrixSend(payload);
      if (to('smtp') && this.smtp?.configured() != null) this.deliverSend('smtp', payload);
      if (to('webhook') && this.webhook?.configured() != null) this.deliverSend('webhook', payload);
      this.integrationSend(this.integrationTargets(to), payload);
      if (!to('webpush')) return null;
      return await this.send(this.repos.pushSubscriptions.list(), payload);
    } catch (err) {
      this.deps.onError?.(err);
      return null;
    }
  }

  /**
   * The digest (task 87, every minute): notifications held during quiet hours go out as one push once the quiet hours
   * are over and the digest time of the day has come (`notifications.digest`, owner timezone; null = as soon as the
   * quiet hours end). Never throws.
   */
  async tick(): Promise<PushSendResult | null> {
    const held = this.repos.pushHeld.list();
    if (held.length === 0) return null;
    const { quiet, tz, digest } = this.quiet();
    if (quiet) return null;
    if (digest !== null && !digestWhileQuiet(digest, this.settings().schedule.quiet_hours)) {
      const [h, m] = digest.split(':').map(Number) as [number, number];
      if (localMinuteOfDay(this.now(), tz) < h * 60 + m) return null;
    }
    const subs = this.repos.pushSubscriptions.list();
    this.repos.pushHeld.clear(held.map((x) => x.id));
    const digestMsg = digestPayload(held);
    // Telegram gets the digest too when any held kind is routed there.
    if (held.some((h) => this.routed(h.kind as NotifyEvent, 'telegram'))) this.telegramSend(digestMsg);
    if (held.some((h) => this.routed(h.kind as NotifyEvent, 'ntfy'))) this.ntfySend(digestMsg);
    if (held.some((h) => this.routed(h.kind as NotifyEvent, 'discord'))) this.discordSend(digestMsg);
    if (held.some((h) => this.routed(h.kind as NotifyEvent, 'slack'))) this.slackSend(digestMsg);
    if (held.some((h) => this.routed(h.kind as NotifyEvent, 'matrix'))) this.matrixSend(digestMsg);
    if (held.some((h) => this.routed(h.kind as NotifyEvent, 'smtp'))) this.deliverSend('smtp', digestMsg);
    if (held.some((h) => this.routed(h.kind as NotifyEvent, 'webhook'))) this.deliverSend('webhook', digestMsg);
    this.integrationSend(
      this.integrationTargets((name) => held.some((h) => this.routed(h.kind as NotifyEvent, name))),
      digestMsg,
    );
    if (subs.length === 0) return null;
    return this.send(subs, digestMsg);
  }
}
