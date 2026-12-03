/**
 * The node agent's own memory (task VM-551): a node agent killed at its container's memory limit takes every run on
 * the node with it and leaves no log (VM-528 found such a restart only afterwards). Each heartbeat carries the agent's
 * memory against its limit; at {@link AGENT_MEMORY_WARN} of the limit the owner gets one `health` item per episode
 * (key {@link agentMemoryKey}), resolved once the agent is back below {@link AGENT_MEMORY_CLEAR} (no flapping).
 */
import type { Node, NodeHeartbeat } from '@vibem/shared';
import { HealthItems, type HealthItemsOptions } from '../inbox/health.js';
import { AGENT_MEMORY_WARN, agentMemoryShare } from './problems.js';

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
    if (mem.share >= AGENT_MEMORY_WARN) {
      const peak = heartbeat.agent_memory?.peak_mb;
      this.health.raise({
        key,
        title: `Node ${node.name}: the node agent is near its memory limit`,
        context:
          `The node agent on ${node.name} uses ${mem.used} MB of its ${mem.limit} MB memory limit ` +
          `(${Math.round(mem.share * 100)} %${typeof peak === 'number' ? `, peak ${peak} MB with file cache` : ''}). ` +
          'At the limit the kernel kills it, and every run on the node is lost.\n\nFix: raise the memory limit of ' +
          "the node's container (`VIBEM_NODE_MEM_LIMIT` / `--memory`, see INSTALL-NODE.md) and recreate it when no " +
          'runs are active.\n\nThis item resolves itself when the node agent is back below ' +
          `${Math.round(AGENT_MEMORY_CLEAR * 100)} %.`,
        urgency: 'normal',
        node_id: node.id,
      });
    } else if (mem.share < AGENT_MEMORY_CLEAR) {
      this.health.resolve(key, `the node agent on ${node.name} uses ${mem.used} MB of ${mem.limit} MB again`);
    }
  }
}
