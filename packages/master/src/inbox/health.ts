/**
 * System health items (SPEC §17.37, task VM-125, owner decision 2026-11-29): when something becomes unavailable, code
 * — never an LLM — raises an inbox item of type `health`; when it recovers, code resolves it with "recovered after
 * <duration>". One open item per `dedup_key` (the episode), kept in the database so restarts neither duplicate nor
 * forget it. Sessions may raise or enrich items through the same helper (same key → no duplicate).
 *
 * Flapping (task VM-1619): a key that fails again less than {@link HEALTH_REOPEN_COOLDOWN_MS} after its item recovered
 * reopens that item instead of raising a new one — one item per check and episode, with a counter ("3× in 2 h") and
 * the latest facts, and no second notification. Only after a quiet cool-down does a failure raise (and notify) anew.
 */
import {
  HEALTH_ACK_OPTION,
  HEALTH_ONE_SHOT_DAYS,
  isTestNode,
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
}

/**
 * How long after its recovery a key's item is reopened instead of raising a new one (task VM-1619): the agent-memory
 * check flapped 88 times in three days and usage-limit waits come back with every reset (5 h windows).
 */
export const HEALTH_REOPEN_COOLDOWN_MS = 6 * 3_600_000;

/** Episode bookkeeping in the item's context (hidden like every marker, `hideMarkers`). */
const EPISODE = /\n*<!-- vibem-episode (\d+) ([0-9TZ:.-]+) ([0-9TZ:.-]+|-) -->/;

interface Episode {
  /** How often the condition occurred in this item (1 = once). */
  count: number;
  /** When the current occurrence started (created_at for the first). */
  since: string;
  /** When it last recovered; null while open. */
  resolved: string | null;
}

function readEpisode(item: InboxItem): Episode {
  const m = EPISODE.exec(item.context);
  if (!m) return { count: 1, since: item.created_at, resolved: null };
  return { count: Number(m[1]), since: m[2]!, resolved: m[3] === '-' ? null : m[3]! };
}

function withEpisode(context: string, e: Episode): string {
  const marker = `<!-- vibem-episode ${e.count} ${e.since} ${e.resolved ?? '-'} -->`;
  return `${context.replace(EPISODE, '').slice(0, 65_536 - marker.length - 2)}\n\n${marker}`;
}

/** The title without the counter a reopen added (`… (3×)`). */
const baseTitle = (title: string) => title.replace(/ \(\d+×\)$/, '');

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

  /** Open items whose key starts with `prefix`. */
  openWith(prefix: string): InboxItem[] {
    return this.opts.repos.inbox
      .list({ status: 'open', type: 'health' })
      .filter((i) => i.dedup_key?.startsWith(prefix));
  }

  /** The item whose mute (task VM-145) still silences `key`, if any. */
  muted(key: string): InboxItem | undefined {
    return this.opts.repos.inbox.mutedFor(key, new Date(this.now()).toISOString());
  }

  /**
   * Opens the episode's item, or returns the one already open (no duplicate, no new notification). While the owner
   * muted the key's check (task VM-145) nothing is raised: the muted item comes back with `muted: true`.
   */
  raise(input: HealthRaise): { item: InboxItem; created: boolean; muted?: boolean; reopened?: boolean } {
    const existing = this.open(input.key);
    if (existing) return { item: existing, created: false };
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
   * The key's item that recovered less than {@link HEALTH_REOPEN_COOLDOWN_MS} ago, open again (task VM-1619): the
   * latest facts replace the context, the title gets the counter, the UI hears `inbox.updated` — nobody is notified.
   */
  private reopen(input: HealthRaise): InboxItem | null {
    const last = this.opts.repos.inbox.byDedupKey(input.key);
    if (!last || last.type !== 'health' || last.status !== 'resolved' || input.oneShot) return null;
    const e = readEpisode(last);
    const now = this.now();
    if (!e.resolved || now - Date.parse(e.resolved) >= HEALTH_REOPEN_COOLDOWN_MS) return null;
    const count = e.count + 1;
    const nowIso = new Date(now).toISOString();
    const history =
      `Came back ${count}× in ${durationText(now - Date.parse(last.created_at))} (first ${last.created_at}); ` +
      `last recovered ${durationText(now - Date.parse(e.resolved))} ago. One item per episode: no new notification.`;
    const item =
      this.opts.repos.inbox.update(last.id, {
        status: 'open',
        title: `${baseTitle(input.title)} (${count}×)`.slice(0, 200),
        context: withEpisode(`${input.context}\n\n${history}`, { count, since: nowIso, resolved: null }),
        urgency: input.urgency ?? last.urgency,
      }) ?? last;
    this.opts.events?.publish({
      type: 'inbox.updated',
      actor: input.by ?? 'system',
      ...(item.project_id ? { project_id: item.project_id } : {}),
      ...(item.node_id ? { node_id: item.node_id } : {}),
      summary: `${item.title} (back again)`,
      data: item as unknown as JsonObject,
    });
    return item;
  }

  /**
   * Replaces the open item's context with the latest facts, its episode kept (VM-1672: a grouped item that gains or
   * loses a member). Quiet like a reopen: the UI hears `inbox.updated`, nobody is notified. Null when none is open.
   */
  refresh(key: string, context: string): InboxItem | null {
    const open = this.open(key);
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
      this.clearAcknowledged(key);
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
  private clearAcknowledged(key: string): void {
    const quiet = this.muted(key);
    if (quiet?.answer?.option === HEALTH_ACK_OPTION) this.opts.repos.inbox.update(quiet.id, { muted_until: null });
  }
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
