// The node agent's own memory (task VM-551): a problem and one health item per episode near the container limit.
import type { Node } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import {
  AGENT_MEMORY_CLEAR_AFTER_MS,
  AGENT_MEMORY_RAISE_AFTER_MS,
  agentHeapKey,
  agentMemoryKey,
  NodeAgentMemoryMonitor,
} from './agent-memory.js';
import { agentHeapMismatch, agentMemoryShare, nodeProblems } from './problems.js';

let mdb: MasterDatabase;
let monitor: NodeAgentMemoryMonitor;
let t: number;
const MIN = 60_000;
const node = { id: '01NODE', name: 'deck' } as Node;
const hb = (used: number | null, limit: number | null = 256) => ({
  agent_memory: { rss_mb: 80, used_mb: used, peak_mb: 240, limit_mb: limit },
});
const open = () => mdb.repos.inbox.list({ status: 'open' }).filter((i) => i.dedup_key === agentMemoryKey(node.id));

beforeEach(() => {
  mdb = memoryDb();
  t = Date.parse('2026-12-03T20:00:00Z');
  monitor = new NodeAgentMemoryMonitor({ repos: mdb.repos, now: () => t });
});
/** The same reading for longer than both windows (task VM-686): raises or resolves like a steady state. */
const steady = (n: Pick<Node, 'id' | 'name'>, h: Parameters<NodeAgentMemoryMonitor['onHeartbeat']>[1]) => {
  monitor.onHeartbeat(n, h);
  t += AGENT_MEMORY_CLEAR_AFTER_MS;
  monitor.onHeartbeat(n, h);
};
afterEach(() => mdb.close());

describe('node agent memory (VM-551)', () => {
  it('warns once after 3 min at 80 % of the limit, keeps the item between 70 and 80 %, resolves after 15 min below 70 % (VM-686)', () => {
    monitor.onHeartbeat(node, hb(200));
    expect(open()).toEqual([]);
    monitor.onHeartbeat(node, hb(210));
    t += AGENT_MEMORY_RAISE_AFTER_MS - 10_000;
    monitor.onHeartbeat(node, hb(220));
    expect(open()).toEqual([]);
    // A GC-like dip below 80 % restarts the window.
    monitor.onHeartbeat(node, hb(150));
    t += 20_000;
    monitor.onHeartbeat(node, hb(210));
    t += AGENT_MEMORY_RAISE_AFTER_MS - 10_000;
    monitor.onHeartbeat(node, hb(210));
    expect(open()).toEqual([]);
    t += 10_000;
    monitor.onHeartbeat(node, hb(210));
    const [item] = open();
    expect(open()).toHaveLength(1);
    expect(item).toMatchObject({ type: 'health', node_id: node.id });
    expect(item!.title).toBe('Node deck: the node agent is near its memory limit');
    expect(item!.context).toContain('On deck (82%, peak 240 MB with file cache, at least 80% for 3 min)');
    expect(item!.context).toContain(
      'The node agent uses 210 MB of its 256 MB memory limit, file cache excluded (its process: RSS 80 MB)',
    );
    expect(item!.context).toContain('stays below 70% for 15 min');
    expect(item!.context).toContain('VIBEM_NODE_MEM_LIMIT');
    expect(item!.context).not.toContain('VIBEM_MEM_LIMIT');
    monitor.onHeartbeat(node, hb(190));
    expect(open()).toHaveLength(1);
    // Below 70 % right after a GC: still open; back up again before 15 min: still the same item.
    monitor.onHeartbeat(node, hb(170));
    t += 5 * MIN;
    monitor.onHeartbeat(node, hb(150));
    expect(open()).toHaveLength(1);
    monitor.onHeartbeat(node, hb(215));
    t += 5 * MIN;
    monitor.onHeartbeat(node, hb(170));
    t += AGENT_MEMORY_CLEAR_AFTER_MS - 1;
    monitor.onHeartbeat(node, hb(170));
    expect(open()).toHaveLength(1);
    t += 1;
    monitor.onHeartbeat(node, hb(170));
    expect(open()).toEqual([]);
    expect(mdb.repos.inbox.list({ type: 'health' })).toHaveLength(1);
  });

  it('a heap that swings with GC between 85 % and 50 % raises nothing (VM-686)', () => {
    const heap = (used: number) => ({
      agent_memory: { rss_mb: 300, used_mb: 400, peak_mb: 700, limit_mb: 1024, heap_used_mb: used, heap_limit_mb: 387 },
    });
    for (let i = 0; i < 120; i++) {
      monitor.onHeartbeat(node, heap(i % 6 === 5 ? 195 : 330));
      t += 30_000;
    }
    expect(mdb.repos.inbox.list({ type: 'health' }).filter((i) => i.dedup_key === agentMemoryKey(node.id))).toEqual([]);
  });

  it('no limit known (unlimited, old node, no cgroup v2): nothing', () => {
    monitor.onHeartbeat(node, hb(250, null));
    monitor.onHeartbeat(node, hb(null));
    monitor.onHeartbeat(node, {});
    expect(open()).toEqual([]);
    expect(agentMemoryShare(undefined)).toBeNull();
  });

  it('the node page lists it as a warning problem', () => {
    const n = {
      ...node,
      status: 'ready',
      cordon_reason: null,
      capacity: { max_temp_c: 80 },
      effective_resources: { disk: null },
      last_heartbeat: { at: new Date().toISOString(), ...hb(230) },
    } as unknown as Node;
    const [p] = nodeProblems(n, { now: Date.now() });
    expect(p).toMatchObject({ code: 'agent_memory_high', severity: 'warning', title: 'Node agent memory high — 90%' });
    expect(
      nodeProblems({ ...n, last_heartbeat: { at: n.last_heartbeat!.at, ...hb(100) } } as Node, { now: Date.now() }),
    ).toEqual([]);
  });

  it('the live heap after the last major GC decides, not garbage waiting for the next GC (VM-726)', () => {
    const heap = (used: number, live?: number) => ({
      agent_memory: {
        rss_mb: 400,
        used_mb: 120,
        peak_mb: 450,
        limit_mb: 512,
        heap_used_mb: used,
        heap_limit_mb: 387,
        ...(live !== undefined ? { heap_live_mb: live } : {}),
      },
    });
    // 320 of 387 MB in use (83 %), but only 90 MB left after the last major GC: the container's share counts.
    expect(agentMemoryShare(heap(320, 90).agent_memory)).toMatchObject({ kind: 'container', used: 120 });
    for (let i = 0; i < 20; i++) {
      monitor.onHeartbeat(node, heap(320, 90));
      t += 30_000;
    }
    expect(mdb.repos.inbox.list({ type: 'health' }).filter((i) => i.dedup_key === agentMemoryKey(node.id))).toEqual([]);
    // A live heap near the limit: the warning names it.
    expect(agentMemoryShare(heap(360, 340).agent_memory)).toMatchObject({ kind: 'heap', used: 340, live: true });
    const n = {
      ...node,
      status: 'ready',
      cordon_reason: null,
      capacity: { max_temp_c: 80 },
      effective_resources: { disk: null },
      last_heartbeat: { at: new Date().toISOString(), ...heap(360, 340) },
    } as unknown as Node;
    const [p] = nodeProblems(n, { now: Date.now() });
    expect(p).toMatchObject({ code: 'agent_memory_high', title: 'Node agent heap high — 88%' });
    expect(p!.message).toContain(
      'holds 340 MB after garbage collection of its 387 MB heap limit (RSS 400 MB · heap 360 of 387 MB, 340 MB live)',
    );
    // Without it (older nodes, before the first major GC): the heap in use, as before.
    expect(agentMemoryShare(heap(360).agent_memory)).toMatchObject({ kind: 'heap', used: 360 });
    expect(agentMemoryShare(heap(360).agent_memory)).not.toHaveProperty('live');
  });

  it('the V8 heap near its own limit warns too, though the container is far from its limit (VM-592)', () => {
    const heap = (used: number) => ({
      agent_memory: { rss_mb: 200, used_mb: 120, peak_mb: 200, limit_mb: 512, heap_used_mb: used, heap_limit_mb: 259 },
    });
    expect(agentMemoryShare(heap(245).agent_memory)).toMatchObject({ kind: 'heap', used: 245, limit: 259 });
    // Below its share the container's share counts.
    expect(agentMemoryShare(heap(50).agent_memory)).toMatchObject({ kind: 'container', used: 120, limit: 512 });
    // An unlimited container (native install): the heap alone.
    expect(agentMemoryShare({ used_mb: 300, limit_mb: null, heap_used_mb: 100, heap_limit_mb: 2096 })).toMatchObject({
      kind: 'heap',
      share: 100 / 2096,
    });
    steady(node, heap(245));
    const [item] = open();
    expect(item!.title).toBe('Node deck: the node agent is near its heap limit');
    expect(item!.context).toContain('holds 245 MB of its 259 MB heap limit (RSS 200 MB · heap 245 of 259 MB)');
    expect(item!.context).toContain('VIBEM_NODE_MEM_LIMIT');
    expect(item!.context).toContain('JavaScript heap out of memory');
    steady(node, heap(100));
    expect(open()).toEqual([]);
    const n = {
      ...node,
      status: 'ready',
      cordon_reason: null,
      capacity: { max_temp_c: 80 },
      effective_resources: { disk: null },
      last_heartbeat: { at: new Date().toISOString(), ...heap(240) },
    } as unknown as Node;
    expect(nodeProblems(n, { now: Date.now() })[0]).toMatchObject({
      code: 'agent_memory_high',
      title: 'Node agent heap high — 93%',
    });
  });

  it('the in-process node of master+node is worded for the master container and VIBEM_MEM_LIMIT (VM-600)', () => {
    const local = { id: '01LOCAL', name: 'master' } as Node;
    const shared = (used: number, heapUsed = 150) => ({
      agent_memory: {
        rss_mb: 330,
        used_mb: used,
        peak_mb: 760,
        limit_mb: 768,
        heap_used_mb: heapUsed,
        heap_limit_mb: 576,
        with_master: true,
      },
    });
    const items = () =>
      mdb.repos.inbox.list({ status: 'open' }).filter((i) => i.dedup_key === agentMemoryKey(local.id));
    steady(local, shared(626));
    const [item] = items();
    expect(item!.title).toBe('Node master: the master container (master + node agent) is near its memory limit');
    expect(item!.context).toContain(
      'The master container (master + node agent, VIBEM_ROLE=master+node) uses 626 MB of its 768 MB memory limit, ' +
        'file cache excluded (VibeMachine process: RSS 330 MB · heap 150 of 576 MB)',
    );
    expect(item!.context).toContain('VIBEM_MEM_LIMIT');
    expect(item!.context).not.toContain('VIBEM_NODE_MEM_LIMIT');
    expect(item!.context).not.toContain('The node agent uses');
    steady(local, shared(300));
    expect(items()).toEqual([]);
    // The shared process's heap near its limit drives the warning too (VM-592).
    steady(local, shared(300, 540));
    const [heapItem] = items();
    // Same check, back within the cool-down: the item reopens with a counter (VM-1619).
    expect(heapItem!.title).toBe('Node master: the master process (master + node agent) is near its heap limit (2×)');
    expect(heapItem!.context).toContain('holds 540 MB of its 576 MB JavaScript heap limit');
    expect(heapItem!.context).toContain('VIBEM_MEM_LIMIT');
    expect(heapItem!.context).not.toContain('VIBEM_NODE_MEM_LIMIT');
    const n = {
      ...local,
      status: 'ready',
      cordon_reason: null,
      capacity: { max_temp_c: 80 },
      effective_resources: { disk: null },
      last_heartbeat: { at: new Date().toISOString(), ...shared(700) },
    } as unknown as Node;
    const [p] = nodeProblems(n, { now: Date.now() });
    expect(p).toMatchObject({ code: 'agent_memory_high', title: 'Master + node memory high — 91%' });
    expect(p!.message).toContain('VIBEM_MEM_LIMIT');
    expect(p!.message).not.toContain('VIBEM_NODE_MEM_LIMIT');
  });

  it('a heap limit sized for another container size, or above the container limit, is one item until a restart (VM-686)', () => {
    // steamdeck: started in a 512 MB container (heap 384), resized live to 1 GiB.
    const deck = (heapLimit: number, sizedFor: number | undefined, limit = 1024) => ({
      agent_memory: {
        rss_mb: 300,
        used_mb: 400,
        peak_mb: 600,
        limit_mb: limit,
        heap_used_mb: 150,
        heap_limit_mb: heapLimit,
        ...(sizedFor !== undefined ? { heap_sized_for_mb: sizedFor } : {}),
      },
    });
    const items = () => mdb.repos.inbox.list({ status: 'open' }).filter((i) => i.dedup_key === agentHeapKey(node.id));
    expect(agentHeapMismatch(deck(387, 512).agent_memory)).toMatchObject({ kind: 'resized', heap: 387, sizedFor: 512 });
    monitor.onHeartbeat(node, deck(387, 512));
    monitor.onHeartbeat(node, deck(387, 512));
    expect(items()).toHaveLength(1);
    expect(items()[0]!.title).toBe(
      "Node deck: the node agent's heap limit does not match its container (restart needed)",
    );
    expect(items()[0]!.context).toContain(
      'started with a 387 MB JavaScript heap limit, sized for a 512 MB node container; the node container has 1024 MB now',
    );
    expect(items()[0]!.context).toContain('docker restart vibem-node');
    const n = {
      ...node,
      status: 'ready',
      cordon_reason: null,
      capacity: { max_temp_c: 80 },
      effective_resources: { disk: null },
      last_heartbeat: { at: new Date().toISOString(), ...deck(387, 512) },
    } as unknown as Node;
    expect(nodeProblems(n, { now: Date.now() })[0]).toMatchObject({
      code: 'agent_heap_mismatch',
      title: 'Heap limit from before a resize',
    });
    // After the restart the entrypoint sized it for 1 GiB: resolved.
    monitor.onHeartbeat(node, deck(771, 1024));
    expect(items()).toEqual([]);
    // Small differences (rounding, a few MB) are no mismatch; a heap set by hand only counts above the container.
    expect(agentHeapMismatch(deck(771, 1000).agent_memory)).toBeNull();
    expect(agentHeapMismatch(deck(600, undefined).agent_memory)).toBeNull();
    expect(agentHeapMismatch(deck(1500, undefined).agent_memory)).toMatchObject({ kind: 'above_limit' });
    monitor.onHeartbeat(node, deck(1500, undefined));
    expect(items()[0]!.context).toContain("above its node container's 1024 MB memory limit");
    // No container limit or no heap figure (older nodes): nothing.
    expect(agentHeapMismatch({ limit_mb: null, heap_limit_mb: 300 })).toBeNull();
    expect(agentHeapMismatch({ limit_mb: 512 })).toBeNull();
  });
});
