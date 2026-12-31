/**
 * System health items (SPEC §17.37, task VM-125, owner decision 2026-11-29): when something becomes unavailable, code
 * — never an LLM — raises an inbox item of type `health`; when it recovers, code resolves it with "recovered after
 * <duration>". One open item per `dedup_key` (the episode), kept in the database so restarts neither duplicate nor
 * forget it. Sessions may raise or enrich items through the same helper (same key → no duplicate).
 *
 * One live status per cause (task VM-1760, after VM-1619's flapping rule): a key that fails again reopens its last
 * item instead of raising a new one — one item per check for good, with a counter ("(3×)"), the latest facts, first
 * seen (`created_at`) and last seen (the episode marker, {@link healthEpisode}). It notifies only when it opens: a
 * reopen less than {@link HEALTH_REOPEN_COOLDOWN_MS} after the recovery is quiet, a later one is announced like a new
 * item. While open, a repeat of the check refreshes the facts and last-seen time quietly; a higher urgency is an
 * escalation and notifies once.
 */
import {
  HEALTH_ACK_OPTION,
  HEALTH_ACK_QUIET_MINUTES,
  HEALTH_EPISODE_MARKER,
  HEALTH_ONE_SHOT_DAYS,
  healthEpisode,
  isTestNode,
  URGENCIES,
  withHealthEpisode,
  type InboxItem,
  type JsonObject,
  type Urgency,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';

/**
 * Ids of the nodes that joined from a run's test machine (VM-667): checks about them raise no items — they are
 * fixtures of that run and go with its machine. Empty without a node repository.
 */
export function quietNodeIds(repos: Partial<Pick<Repositories, 'nodes'>>): Set<string> {
  return new Set((repos.nodes?.list() ?? []).filter((n) => isTestNode(n)).map((n) => n.id));
}

/** Key of a node's "installing <tool> on first use failed" item (runs/dispatch.ts; resolved by tools/preinstall.ts). */
export const toolInstallKey = (tool: string, nodeId: string) => `tool-install:${tool}@${nodeId}`;

export interface HealthRaise {
  /** What the item is about: `doctor:<check>@<node>`, `placement:<project id>`, … */
  key: string;
  title: string;
  context: string;
  urgency?: Urgency;
  project_id?: string | null;
  node_id?: string | null;
  /** The run it is about (a run stopped by a guard or quota, a run whose login failed). */
  run_id?: string | null;
  /** Re-login items (task 555): the account the inbox offers Re-login for. */
  account_id?: string | null;
  /** Who raises it (default `system`). */
  by?: string;
  /**
   * A one-shot report with no recovery condition (task VM-447: e.g. a run a guard stopped): resolved as expired after
   * `HEALTH_ONE_SHOT_DAYS` unless answered sooner.
   */
  oneShot?: boolean;
  /** Fixes the owner can apply with one click (task VM-948); a handler of `inbox.answered` applies them. */
  options?: { key: string; label: string; description?: string }[];
  /** The controller that decides it first (task VM-3159): the item pushes nothing until it is handed back. */
  handled_by?: string;
}

/**
 * A reopen this soon after the recovery is quiet (task VM-1619: the agent-memory check flapped 88 times in three days,
 * usage-limit waits come back with every 5 h reset); a later one notifies like an opening (VM-1760).
 */
export const HEALTH_REOPEN_COOLDOWN_MS = 6 * 3_600_000;

/** How often a repeat of an open item's check, with the same facts, updates its last-seen time (VM-1760). */
export const HEALTH_SEEN_EVERY_MS = 10 * 60_000;

const EPISODE = HEALTH_EPISODE_MARKER;
const readEpisode = healthEpisode;
const withEpisode = withHealthEpisode;

/** The title without the counter a reopen added (`… (3×)`). */
const baseTitle = (title: string) => title.replace(/ \(\d+×\)$/, '');

/** The facts of an item that came back: the check's text and one stable line on its history. */
function factsOf(context: string, count: number, firstSeen: string): string {
  return count > 1 ? `${context}\n\nCame back ${count}× since ${firstSeen}; one item for this cause.` : context;
}

const rank = (u: Urgency) => URGENCIES.indexOf(u);

export interface HealthItemsOptions {
  repos: Pick<Repositories, 'inbox'>;
  events?: Pick<EventBus, 'publish'> | undefined;
  now?: () => number;
}

/** `4 min`, `3 h 12 min`, `2 days`. */
export function durationText(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h${min % 60 ? ` ${min % 60} min` : ''}`;
  return `${Math.round(h / 24)} days`;
}

export class HealthItems {
  constructor(private readonly opts: HealthItemsOptions) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** The open item of a key (the current episode), if any. */
  open(key: string): InboxItem | undefined {
    return this.opts.repos.inbox.list({ status: 'open', type: 'health' }).find((i) => i.dedup_key === key);
  }

  /** The item the owner acknowledged ("Got it") whose key is still quiet for it, if any. */
  acknowledged(key: string): InboxItem | undefined {
    const quiet = this.muted(key);
    return quiet && ackQuiet(quiet) ? quiet : undefined;
  }

  /**
   * The item of the key's episode: the open one, else the acknowledged one. Ask this, not {@link open}, before
   * {@link resolve}: a recovery ends the quiet time after "Got it" too (VM-2372).
   */
  episode(key: string): InboxItem | undefined {
    return this.open(key) ?? this.acknowledged(key);
  }

  /** The items of the episodes whose key starts with `prefix`, open or acknowledged ({@link episode}). */
  episodesWith(prefix: string): InboxItem[] {
    const { inbox } = this.opts.repos;
    const mine = (i: InboxItem) => i.dedup_key?.startsWith(prefix);
    const open = inbox.list({ status: 'open', type: 'health' }).filter(mine);
    const keys = new Set(open.map((i) => i.dedup_key));
    const quiet = inbox
      .muted(new Date(this.now()).toISOString())
      .filter((i) => mine(i) && ackQuiet(i) && !keys.has(i.dedup_key));
    return [...open, ...quiet];
  }

  /** The item whose mute (task VM-145) still silences `key`, if any. */
  muted(key: string): InboxItem | undefined {
    return this.opts.repos.inbox.mutedFor(key, new Date(this.now()).toISOString());
  }

  /**
   * Opens the episode's item, or returns the one already open (no duplicate, no new notification). While the owner
   * muted the key's check (task VM-145) nothing is raised: the muted item comes back with `muted: true`.
   */
  raise(input: HealthRaise): {
    item: InboxItem;
    created: boolean;
    muted?: boolean;
    reopened?: boolean;
    escalated?: boolean;
  } {
    const existing = this.open(input.key);
    if (existing) return this.repeat(existing, input);
    const muted = this.muted(input.key);
    if (muted) return { item: muted, created: false, muted: true };
    const reopened = this.reopen(input);
    if (reopened) return { item: reopened, created: false, reopened: true };
    const item = this.opts.repos.inbox.create({
      project_id: input.project_id ?? null,
      type: 'health',
      title: input.title.slice(0, 200),
      context: input.context,
      urgency: input.urgency ?? 'normal',
      ...(input.node_id ? { node_id: input.node_id } : {}),
      ...(input.run_id ? { run_id: input.run_id } : {}),
      ...(input.account_id ? { account_id: input.account_id } : {}),
      dedup_key: input.key,
      ...(input.options?.length ? { options: input.options } : {}),
      ...(input.handled_by ? { handled_by: input.handled_by, handled_at: new Date(this.now()).toISOString() } : {}),
      created_by: input.by ?? 'system',
      ...(input.oneShot
        ? {
            auto_resolve_after: HEALTH_ONE_SHOT_DAYS * 24 * 60,
            auto_resolve_at: new Date(this.now() + HEALTH_ONE_SHOT_DAYS * 86_400_000).toISOString(),
          }
        : {}),
    });
    this.opts.events?.publish({
      type: 'inbox.created',
      actor: input.by ?? 'system',
      ...(item.project_id ? { project_id: item.project_id } : {}),
      ...(input.node_id ? { node_id: input.node_id } : {}),
      ...(input.run_id ? { run_id: input.run_id } : {}),
      summary: item.title,
      data: item as unknown as JsonObject,
    });
    return { item, created: true };
  }

  /**
   * The check failed again while its item is open (VM-1760): the latest facts and the last-seen time are written
   * quietly (`inbox.updated`; same facts at most every {@link HEALTH_SEEN_EVERY_MS}); a higher urgency escalates the
   * item and announces it again (`inbox.created`, which notifies).
   */
  private repeat(open: InboxItem, input: HealthRaise): { item: InboxItem; created: false; escalated?: boolean } {
    const e = readEpisode(open);
    const now = this.now();
    const escalated = input.urgency !== undefined && rank(input.urgency) > rank(open.urgency);
    const facts = factsOf(input.context, e.count, open.created_at);
    const same = open.context.replace(EPISODE, '') === facts;
    // An item without a last-seen time was last seen when it opened.
    const fresh = now - Date.parse(e.last_seen ?? e.since) < HEALTH_SEEN_EVERY_MS;
    if (!escalated && same && fresh) return { item: open, created: false };
    const item =
      this.opts.repos.inbox.update(open.id, {
        context: withEpisode(facts, { ...e, last_seen: new Date(now).toISOString() }),
        ...(escalated ? { urgency: input.urgency } : {}),
      }) ?? open;
    const base = {
      actor: input.by ?? 'system',
      ...(item.project_id ? { project_id: item.project_id } : {}),
      ...(item.node_id ? { node_id: item.node_id } : {}),
      data: item as unknown as JsonObject,
    };
    this.opts.events?.publish({ type: 'inbox.updated', ...base, summary: item.title });
    if (escalated) {
      this.opts.events?.publish({ type: 'inbox.created', ...base, summary: `${item.title} (now ${item.urgency})` });
    }
    return { item, created: false, ...(escalated ? { escalated: true } : {}) };
  }

  /**
   * The key's last item, resolved, open again (tasks VM-1619, VM-1760): the latest facts replace the context, the
   * title gets the counter. Within {@link HEALTH_REOPEN_COOLDOWN_MS} of its recovery only the UI hears it
   * (`inbox.updated`); later it is announced like an opening (`inbox.created`, which notifies). One-shot reports and
   * items the owner dismissed (answered other than by recovery) raise anew.
   */
  private reopen(input: HealthRaise): InboxItem | null {
    const last = this.opts.repos.inbox.byDedupKey(input.key);
    if (!last || last.type !== 'health' || last.status !== 'resolved' || input.oneShot || last.answer) return null;
    const e = readEpisode(last);
    if (!e.resolved) return null;
    const now = this.now();
    const quiet = now - Date.parse(e.resolved) < HEALTH_REOPEN_COOLDOWN_MS;
    const count = e.count + 1;
    const nowIso = new Date(now).toISOString();
    const item =
      this.opts.repos.inbox.update(last.id, {
        status: 'open',
        title: `${baseTitle(input.title)} (${count}×)`.slice(0, 200),
        context: withEpisode(factsOf(input.context, count, last.created_at), {
          count,
          since: nowIso,
          resolved: null,
          last_seen: nowIso,
        }),
        urgency: input.urgency ?? last.urgency,
      }) ?? last;
    const base = {
      actor: input.by ?? 'system',
      ...(item.project_id ? { project_id: item.project_id } : {}),
      ...(item.node_id ? { node_id: item.node_id } : {}),
      data: item as unknown as JsonObject,
    };
    this.opts.events?.publish({ type: 'inbox.updated', ...base, summary: `${item.title} (back again)` });
    if (!quiet) this.opts.events?.publish({ type: 'inbox.created', ...base, summary: item.title });
    return item;
  }

  /**
   * Replaces the context of the episode's item with the latest facts, its episode kept (VM-1672: a grouped item that
   * gains or loses a member, also an acknowledged one, VM-2372). Quiet like a reopen: the UI hears `inbox.updated`,
   * nobody is notified. Null without an episode.
   */
  refresh(key: string, context: string): InboxItem | null {
    const open = this.episode(key);
    if (!open) return null;
    const item = this.opts.repos.inbox.update(open.id, { context: withEpisode(context, readEpisode(open)) }) ?? open;
    this.opts.events?.publish({
      type: 'inbox.updated',
      actor: 'system',
      ...(item.project_id ? { project_id: item.project_id } : {}),
      summary: item.title,
      data: item as unknown as JsonObject,
    });
    return item;
  }

  /**
   * Ends the episode: the open item is resolved with "recovered after <duration>" (null when none was open).
   * `openedBefore` (ms, task VM-352): resolve only an item opened before then — a check whose facts were read at that
   * time says nothing about an outage that started later (the item stays open, null is returned).
   */
  resolve(key: string, note?: string, opts: { openedBefore?: number } = {}): InboxItem | null {
    const item = this.open(key);
    if (!item) {
      this.clearAcknowledged(key, opts.openedBefore);
      return null;
    }
    const e = readEpisode(item);
    if (opts.openedBefore !== undefined && Date.parse(e.since) >= opts.openedBefore) return null;
    const now = this.now();
    const after = durationText(now - Date.parse(e.since));
    const line = `Recovered after ${after}${note ? `: ${note}` : ''}.`;
    const body = item.context.replace(EPISODE, '');
    const resolved =
      this.opts.repos.inbox.update(item.id, {
        status: 'resolved',
        context: withEpisode(`${body}\n\n${line}`, { ...e, resolved: new Date(now).toISOString() }),
      }) ?? item;
    this.opts.events?.publish({
      type: 'inbox.resolved',
      actor: 'system',
      ...(item.project_id ? { project_id: item.project_id } : {}),
      ...(item.node_id ? { node_id: item.node_id } : {}),
      summary: `${item.title} (recovered after ${after})`,
      data: resolved as unknown as JsonObject,
    });
    this.clearAcknowledged(key);
    return resolved;
  }

  /**
   * The condition cleared (task VM-447): an item the owner acknowledged ("Got it") kept its check quiet until now — the
   * next failure is a new episode and raises again. Mutes the owner set on purpose stay.
   */
  private clearAcknowledged(key: string, openedBefore?: number): void {
    const quiet = this.acknowledged(key);
    if (!quiet || (openedBefore !== undefined && Date.parse(readEpisode(quiet).since) >= openedBefore)) return;
    this.opts.repos.inbox.update(quiet.id, { muted_until: null });
  }
}

/** Whether the item's mute is the quiet time of its "Got it"; one the owner set before or after it has another end. */
function ackQuiet(item: InboxItem): boolean {
  if (item.answer?.option !== HEALTH_ACK_OPTION || !item.muted_until) return false;
  const end = Date.parse(item.answer.at) + HEALTH_ACK_QUIET_MINUTES * 60_000;
  return Math.abs(Date.parse(item.muted_until) - end) < 1000;
}

/** Item types about a node's state that end with the node (task VM-326); questions and approvals stay. */
const NODE_STATE_TYPES = new Set<InboxItem['type']>(['health', 'node']);

/**
 * A node was removed (task VM-326): its open `health` and `node` items (offline, tool installs, memory, provisioning
 * and smoke reports, …) are resolved with the note, so none waits for a recovery that cannot come.
 */
export function resolveNodeItems(
  opts: Pick<HealthItemsOptions, 'repos' | 'events'>,
  node: { id: string; name: string },
  note = 'node removed',
): InboxItem[] {
  const out: InboxItem[] = [];
  for (const item of opts.repos.inbox.list({ status: 'open' })) {
    if (item.node_id !== node.id || !NODE_STATE_TYPES.has(item.type)) continue;
    const resolved =
      opts.repos.inbox.update(item.id, {
        status: 'resolved',
        context: `${item.context}\n\nResolved: ${note} (${node.name}).`.slice(0, 65_536),
      }) ?? item;
    opts.events?.publish({
      type: 'inbox.resolved',
      actor: 'system',
      ...(item.project_id ? { project_id: item.project_id } : {}),
      node_id: node.id,
      summary: `${item.title} (${note})`,
      data: resolved as unknown as JsonObject,
    });
    out.push(resolved);
  }
  return out;
}
