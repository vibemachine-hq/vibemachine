// The node agent's own memory (task VM-551): a problem and one health item per episode near the container limit.
import type { Node } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { agentMemoryKey, NodeAgentMemoryMonitor } from './agent-memory.js';
import { agentMemoryShare, nodeProblems } from './problems.js';

let mdb: MasterDatabase;
let monitor: NodeAgentMemoryMonitor;
const node = { id: '01NODE', name: 'deck' } as Node;
const hb = (used: number | null, limit: number | null = 256) => ({
  agent_memory: { rss_mb: 80, used_mb: used, peak_mb: 240, limit_mb: limit },
});
const open = () => mdb.repos.inbox.list({ status: 'open' }).filter((i) => i.dedup_key === agentMemoryKey(node.id));

beforeEach(() => {
  mdb = memoryDb();
  monitor = new NodeAgentMemoryMonitor({ repos: mdb.repos });
});
afterEach(() => mdb.close());

describe('node agent memory (VM-551)', () => {
  it('warns once at 80 % of the limit, keeps the item between 70 and 80 %, resolves below 70 %', () => {
    monitor.onHeartbeat(node, hb(200));
    expect(open()).toEqual([]);
    monitor.onHeartbeat(node, hb(210));
    monitor.onHeartbeat(node, hb(220));
    const [item] = open();
    expect(open()).toHaveLength(1);
    expect(item).toMatchObject({ type: 'health', node_id: node.id });
    expect(item!.title).toBe('Node deck: the node agent is near its memory limit');
    expect(item!.context).toContain('On deck (82 %, peak 240 MB with file cache)');
    expect(item!.context).toContain(
      'The node agent uses 210 MB of its 256 MB memory limit, file cache excluded (its process: RSS 80 MB)',
    );
    expect(item!.context).toContain('VIBEM_NODE_MEM_LIMIT');
    expect(item!.context).not.toContain('VIBEM_MEM_LIMIT');
    monitor.onHeartbeat(node, hb(190));
    expect(open()).toHaveLength(1);
    monitor.onHeartbeat(node, hb(170));
    expect(open()).toEqual([]);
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
    expect(p).toMatchObject({ code: 'agent_memory_high', severity: 'warning', title: 'Node agent memory high — 90 %' });
    expect(
      nodeProblems({ ...n, last_heartbeat: { at: n.last_heartbeat!.at, ...hb(100) } } as Node, { now: Date.now() }),
    ).toEqual([]);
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
    monitor.onHeartbeat(node, heap(245));
    const [item] = open();
    expect(item!.title).toBe('Node deck: the node agent is near its heap limit');
    expect(item!.context).toContain('holds 245 MB of its 259 MB heap limit (RSS 200 MB · heap 245 of 259 MB)');
    expect(item!.context).toContain('VIBEM_NODE_MEM_LIMIT');
    expect(item!.context).toContain('JavaScript heap out of memory');
    monitor.onHeartbeat(node, heap(100));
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
      title: 'Node agent heap high — 93 %',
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
    monitor.onHeartbeat(local, shared(626));
    const [item] = items();
    expect(item!.title).toBe('Node master: the master container (master + node agent) is near its memory limit');
    expect(item!.context).toContain(
      'The master container (master + node agent, VIBEM_ROLE=master+node) uses 626 MB of its 768 MB memory limit, ' +
        'file cache excluded (VibeMachine process: RSS 330 MB · heap 150 of 576 MB)',
    );
    expect(item!.context).toContain('VIBEM_MEM_LIMIT');
    expect(item!.context).not.toContain('VIBEM_NODE_MEM_LIMIT');
    expect(item!.context).not.toContain('The node agent uses');
    monitor.onHeartbeat(local, shared(300));
    expect(items()).toEqual([]);
    // The shared process's heap near its limit drives the warning too (VM-592).
    monitor.onHeartbeat(local, shared(300, 540));
    const [heapItem] = items();
    expect(heapItem!.title).toBe('Node master: the master process (master + node agent) is near its heap limit');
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
    expect(p).toMatchObject({ code: 'agent_memory_high', title: 'Master + node memory high — 91 %' });
    expect(p!.message).toContain('VIBEM_MEM_LIMIT');
    expect(p!.message).not.toContain('VIBEM_NODE_MEM_LIMIT');
  });
});
