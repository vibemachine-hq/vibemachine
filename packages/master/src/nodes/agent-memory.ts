/**
 * The node agent's own memory (task VM-551): a node agent killed at its container's memory limit takes every run on
 * the node with it and leaves no log (VM-528 found such a restart only afterwards). Each heartbeat carries the agent's
 * memory against its limit; at {@link AGENT_MEMORY_WARN} of the limit for a few minutes the owner gets one `health`
 * item per episode (key {@link agentMemoryKey}), resolved once the agent stayed below {@link AGENT_MEMORY_CLEAR} for a
 * while (no flapping around GC, task VM-686). The
 * in-process node of master+node is worded for the master container it shares (task VM-600).
 */
import type { Node, NodeHeartbeat } from '@vibem/shared';
import { HealthItems, type HealthItemsOptions } from '../inbox/health.js';
import {
  AGENT_MEMORY_WARN,
  agentHeapMismatch,
  agentHeapMismatchMessage,
  agentMemoryMessage,
  agentMemoryShare,
} from './problems.js';

/** Below this share of the limit an open item resolves. */
export const AGENT_MEMORY_CLEAR = 0.7;
/**
 * How long the share must stay at or above {@link AGENT_MEMORY_WARN} before an item is raised, and below
 * {@link AGENT_MEMORY_CLEAR} before it resolves (task VM-686): the heap share swings with every GC, and items opened
 * and closed with it (10 a day on two nodes).
 */
export const AGENT_MEMORY_RAISE_AFTER_MS = 3 * 60_000;
export const AGENT_MEMORY_CLEAR_AFTER_MS = 15 * 60_000;

export const agentMemoryKey = (nodeId: string) => `node-agent-memory:${nodeId}`;
/** A heap limit that no longer fits the container (task VM-686). */
export const agentHeapKey = (nodeId: string) => `node-agent-heap-limit:${nodeId}`;

export class NodeAgentMemoryMonitor {
  private readonly health: HealthItems;
  private readonly now: () => number;
  /** Per node: since when the share is high / low without a break (task VM-686). */
  private readonly streaks = new Map<string, { high?: number; low?: number }>();

  constructor(opts: HealthItemsOptions) {
    this.health = new HealthItems(opts);
    this.now = opts.now ?? Date.now;
  }

  onHeartbeat(node: Pick<Node, 'id' | 'name'>, heartbeat: Pick<NodeHeartbeat, 'agent_memory'>): void {
    this.heapLimit(node, heartbeat);
    const mem = agentMemoryShare(heartbeat.agent_memory);
    if (mem === null) {
      this.streaks.delete(node.id);
      return;
    }
    const key = agentMemoryKey(node.id);
    const m = heartbeat.agent_memory!;
    // The in-process node of master+node shares the master's container and process (task VM-600).
    const heap = mem.kind === 'heap';
    const who = m.with_master ? `the master ${heap ? 'process' : 'container'} (master + node agent)` : 'the node agent';
    const now = this.now();
    const streak = this.streaks.get(node.id) ?? {};
    if (mem.share >= AGENT_MEMORY_WARN) {
      streak.high ??= now;
      delete streak.low;
    } else if (mem.share < AGENT_MEMORY_CLEAR) {
      streak.low ??= now;
      delete streak.high;
    } else {
      delete streak.high;
      delete streak.low;
    }
    this.streaks.set(node.id, streak);
    if (streak.high !== undefined && now - streak.high >= AGENT_MEMORY_RAISE_AFTER_MS) {
      const pct = Math.round(mem.share * 100);
      const peak = !heap && typeof m.peak_mb === 'number' ? `, peak ${m.peak_mb} MB with file cache` : '';
      const minutes = Math.round(AGENT_MEMORY_RAISE_AFTER_MS / 60_000);
      this.health.raise({
        key,
        title: `Node ${node.name}: ${who} is near its ${heap ? 'heap' : 'memory'} limit`,
        context:
          `On ${node.name} (${pct} %${peak}, at least ${Math.round(AGENT_MEMORY_WARN * 100)} % for ${minutes} min): ` +
          agentMemoryMessage(mem, m) +
          `\n\nThis item resolves itself when ${who} stays below ${Math.round(AGENT_MEMORY_CLEAR * 100)} % for ` +
          `${Math.round(AGENT_MEMORY_CLEAR_AFTER_MS / 60_000)} min.`,
        urgency: 'normal',
        node_id: node.id,
      });
    } else if (streak.low !== undefined && now - streak.low >= AGENT_MEMORY_CLEAR_AFTER_MS) {
      this.health.resolve(
        key,
        `${who} on ${node.name} uses ${mem.used} MB of ${mem.limit} MB${heap ? ' heap' : ''} again`,
      );
    }
  }

  /** A heap limit that no longer fits the container (task VM-686): one item until a restart fixes it. */
  private heapLimit(node: Pick<Node, 'id' | 'name'>, heartbeat: Pick<NodeHeartbeat, 'agent_memory'>): void {
    const m = heartbeat.agent_memory;
    if (!m || m.limit_mb === null || m.heap_limit_mb === undefined) return;
    const key = agentHeapKey(node.id);
    const x = agentHeapMismatch(m);
    if (x) {
      const who = m.with_master ? 'the master' : 'the node agent';
      this.health.raise({
        key,
        title: `Node ${node.name}: ${who}'s heap limit does not match its container (restart needed)`,
        context: `On ${node.name}: ${agentHeapMismatchMessage(x, m.with_master)}`,
        urgency: 'normal',
        node_id: node.id,
      });
    } else {
      this.health.resolve(key, `the heap limit on ${node.name} fits its container again (${m.heap_limit_mb} MB)`);
    }
  }
}
