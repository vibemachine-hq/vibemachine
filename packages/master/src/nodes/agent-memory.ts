/**
 * The node agent's own memory (task VM-551): a node agent killed at its container's memory limit takes every run on
 * the node with it and leaves no log (VM-528 found such a restart only afterwards). Each heartbeat carries the agent's
 * memory against its limit; at {@link AGENT_MEMORY_WARN} of the limit the owner gets one `health` item per episode
 * (key {@link agentMemoryKey}), resolved once the agent is back below {@link AGENT_MEMORY_CLEAR} (no flapping). The
 * in-process node of master+node is worded for the master container it shares (task VM-600).
 */
import type { Node, NodeHeartbeat } from '@vibem/shared';
import { HealthItems, type HealthItemsOptions } from '../inbox/health.js';
import { AGENT_MEMORY_WARN, agentMemoryMessage, agentMemoryShare } from './problems.js';

/** Below this share of the limit an open item resolves. */
export const AGENT_MEMORY_CLEAR = 0.7;

export const agentMemoryKey = (nodeId: string) => `node-agent-memory:${nodeId}`;

export class NodeAgentMemoryMonitor {
  private readonly health: HealthItems;

  constructor(opts: HealthItemsOptions) {
    this.health = new HealthItems(opts);
  }

  onHeartbeat(node: Pick<Node, 'id' | 'name'>, heartbeat: Pick<NodeHeartbeat, 'agent_memory'>): void {
    const mem = agentMemoryShare(heartbeat.agent_memory);
    if (mem === null) return;
    const key = agentMemoryKey(node.id);
    const m = heartbeat.agent_memory!;
    // The in-process node of master+node shares the master's container and process (task VM-600).
    const heap = mem.kind === 'heap';
    const who = m.with_master ? `the master ${heap ? 'process' : 'container'} (master + node agent)` : 'the node agent';
    if (mem.share >= AGENT_MEMORY_WARN) {
      const pct = Math.round(mem.share * 100);
      const peak = !heap && typeof m.peak_mb === 'number' ? `, peak ${m.peak_mb} MB with file cache` : '';
      this.health.raise({
        key,
        title: `Node ${node.name}: ${who} is near its ${heap ? 'heap' : 'memory'} limit`,
        context:
          `On ${node.name} (${pct} %${peak}): ${agentMemoryMessage(mem, m)}` +
          `\n\nThis item resolves itself when ${who} is back below ${Math.round(AGENT_MEMORY_CLEAR * 100)} %.`,
        urgency: 'normal',
        node_id: node.id,
      });
    } else if (mem.share < AGENT_MEMORY_CLEAR) {
      this.health.resolve(
        key,
        `${who} on ${node.name} uses ${mem.used} MB of ${mem.limit} MB${heap ? ' heap' : ''} again`,
      );
    }
  }
}
