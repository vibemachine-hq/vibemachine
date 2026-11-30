/**
 * Event-driven health items (task VM-165, VM-125 part C): events that mean something became unavailable raise a
 * `health` item at once, by code (no run, controller or provider involved), and the matching recovery resolves it.
 *
 * - `node.status` → `unreachable`: "Node <name> is offline" (urgent), key `doctor:node.connection@<node id>` — the
 *   same key as the self-test and the health watch (VM-142), so the three never make two items for one outage; any
 *   other status of a node that has an open item (back `ready`, draining, cordoned, removed) resolves it.
 */
import type { InboxItem, Node } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { HealthItems } from './health.js';

/** Key of a node's connection item (shared with `doctor:` checks, `checkKey` of `node.connection`). */
export const nodeOfflineKey = (nodeId: string) => `doctor:node.connection@${nodeId}`;

export interface HealthEventsDeps {
  repos: Pick<Repositories, 'inbox'>;
  events?: Pick<EventBus, 'publish'> | undefined;
  now?: () => number;
}

export class HealthEvents {
  private readonly health: HealthItems;

  constructor(deps: HealthEventsDeps) {
    this.health = new HealthItems({ repos: deps.repos, events: deps.events, ...(deps.now ? { now: deps.now } : {}) });
  }

  /** A bus event; returns the item raised or resolved, if any. Never throws. */
  onEvent(event: { type: string; data?: unknown }): InboxItem | null {
    if (event.type !== 'node.status') return null;
    const node = event.data as Partial<Node> & { node_id?: string };
    const id = node.id ?? node.node_id;
    if (!id || !node.status) return null;
    const key = nodeOfflineKey(id);
    if (node.status === 'unreachable') {
      const at = node.last_heartbeat?.at ?? null;
      return this.health.raise({
        key,
        title: `Node ${node.name ?? id} is offline`,
        context:
          `${node.name ?? id} stopped sending heartbeats${at ? ` (last at ${at})` : ''}; its runs wait or move to ` +
          `another node.\n\nFix: check the machine is on and the node service runs (\`docker logs vibem-node\` on ` +
          `it); it reconnects by itself. Remove it with \`vibem node rm ${node.name ?? id}\` if it is gone for good.` +
          '\n\nThis item resolves itself when the node is back.',
        urgency: 'urgent',
        node_id: id,
      }).item;
    }
    return this.health.resolve(key, `${node.name ?? 'the node'} is ${node.status === 'ready' ? 'back' : node.status}`);
  }
}
