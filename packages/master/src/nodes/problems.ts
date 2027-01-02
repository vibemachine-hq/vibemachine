/**
 * What is wrong with a node, in words (task VM-469): derived on read from what the master already stores — status,
 * cordon reason (VM-450), last heartbeat, effective resources and the auto-update state — most serious first, so the
 * Nodes list shows the first one and the node page and `vibem node show` all of them.
 */
import {
  FOLLOW_MASTER_WAIT_MS,
  updatesItself,
  NODE_UNREACHABLE_AFTER_MS,
  nodeDockerState,
  nodeSetting,
  PROTOCOL_VERSION,
  type Node,
  type NodeHeartbeat,
  type NodeProblem,
} from '@vibem/shared';
import { runsMasterBuild } from './auto-update.js';

/** A heartbeat older than this counts as unreachable (as the web's `HEARTBEAT_STALE_MS`). */
export const PROBLEM_STALE_MS = 120_000;

/**
 * How long the master waits for heartbeats from a node whose last one showed overload before it counts the node
 * offline (VM-1043): a starved agent sends them late, and taking the node for gone closed its channel, so its runs
 * could not even be stopped. Five times the normal limit.
 */
export const OVERLOAD_SILENCE_MS = 5 * NODE_UNREACHABLE_AFTER_MS;

/**
 * Whether the node's last heartbeat showed overload (VM-1043): its 1-minute load above cores × `max_load_per_core`
 * (the placement threshold of VM-1042), or a heartbeat whose full collection stalled (`slow_collect_s`). Null = no.
 */
export function overloadedBeat(
  n: Pick<Node, 'last_heartbeat' | 'settings'> & { effective_resources?: { totals?: { cpus?: number | null } } },
): { load: number | null; cores: number | null; loaded: boolean; slow: number | null } | null {
  const hb = n.last_heartbeat;
  if (!hb) return null;
  const cores = hb.cpus ?? n.effective_resources?.totals?.cpus ?? null;
  const load = hb.load?.[0] ?? null;
  const perCore = nodeSetting(n.settings, 'max_load_per_core');
  const loaded = perCore > 0 && load !== null && cores !== null && cores > 0 && load > cores * perCore;
  const slow = typeof hb.slow_collect_s === 'number' ? hb.slow_collect_s : null;
  return loaded || slow !== null ? { load, cores, loaded, slow } : null;
}

export interface NodeProblemsContext {
  now: number;
  /** When the node entered its current status (its last `node.status` event), if known. */
  statusSince?: string | null;
  /** The master's version (VM-1333): a node on another one that is not being updated says why. */
  masterVersion?: string | null;
  /** The master's build commit (VM-1616): a node on the same commit runs its build, whatever the versions say. */
  masterCommit?: string | null;
}

/**
 * When Docker went down (task VM-606): the previous heartbeat's stamp (or, for a heartbeat stored before the stamp
 * existed, its own time) while Docker stays down, `at` on the first failing heartbeat, none once it is back.
 */
export function dockerDownSince(
  prev: Pick<NodeHeartbeat, 'at' | 'docker_ok' | 'docker_down_since'> | null | undefined,
  dockerOk: boolean | undefined,
  at: string,
): string | undefined {
  if (dockerOk !== false) return undefined;
  if (prev?.docker_ok === false) return prev.docker_down_since ?? prev.at ?? at;
  return at;
}

/**
 * When Docker last answered (task VM-2705): `at` while it does, else the previous heartbeat's stamp (or, for a heartbeat
 * stored before the stamp existed, its own time if Docker answered then). None = never on this node.
 */
export function dockerLastOkAt(
  prev: Pick<NodeHeartbeat, 'at' | 'docker_ok' | 'docker_last_ok_at'> | null | undefined,
  dockerOk: boolean | undefined,
  at: string,
): string | undefined {
  if (dockerOk) return at;
  return prev?.docker_last_ok_at ?? (prev?.docker_ok ? prev.at : undefined);
}

const ORDER: Record<NodeProblem['severity'], number> = { error: 0, warning: 1, info: 2 };

/** Share of its memory limit at which the node agent is warned about (task VM-551). */
export const AGENT_MEMORY_WARN = 0.8;

/**
 * The node agent's memory against its limit; null without a limit (unlimited, old node, no cgroup v2). The worse of
 * its container (`used_mb` of `limit_mb`: the kernel kills it at the limit) and its V8 heap (`heap_used_mb` of
 * `heap_limit_mb`, task VM-592: the agent aborts with "JavaScript heap out of memory" at the heap limit). The heap is
 * the live heap after the last major GC when the node reports it (`heap_live_mb`, task VM-726, `live`): garbage the
 * next GC drops is no warning.
 */
export function agentMemoryShare(
  m:
    | {
        used_mb: number | null;
        limit_mb: number | null;
        heap_used_mb?: number;
        heap_limit_mb?: number;
        heap_live_mb?: number;
      }
    | undefined,
): { used: number; limit: number; share: number; kind: 'container' | 'heap'; live?: true } | null {
  if (!m) return null;
  const container =
    m.used_mb !== null && m.limit_mb !== null && m.limit_mb > 0
      ? { used: m.used_mb, limit: m.limit_mb, share: m.used_mb / m.limit_mb, kind: 'container' as const }
      : null;
  const heapUsed = m.heap_live_mb ?? m.heap_used_mb;
  const heap =
    heapUsed !== undefined && m.heap_limit_mb !== undefined && m.heap_limit_mb > 0
      ? {
          used: heapUsed,
          limit: m.heap_limit_mb,
          share: heapUsed / m.heap_limit_mb,
          kind: 'heap' as const,
          ...(m.heap_live_mb !== undefined ? { live: true as const } : {}),
        }
      : null;
  if (!container || !heap) return container ?? heap;
  return heap.share > container.share ? heap : container;
}

type AgentMemory = NonNullable<NodeHeartbeat['agent_memory']>;

/**
 * The process's own memory, shown next to the container's (task VM-600): `RSS 210 MB · heap 120 of 384 MB`, with the
 * live heap after the last major GC when known (task VM-726): `… · heap 120 of 384 MB, 80 MB live`.
 */
export function agentProcessText(
  m: Pick<AgentMemory, 'rss_mb' | 'heap_used_mb' | 'heap_limit_mb' | 'heap_live_mb'>,
): string {
  const live = m.heap_live_mb !== undefined ? `, ${m.heap_live_mb} MB live` : '';
  const heap =
    m.heap_used_mb !== undefined && m.heap_limit_mb !== undefined
      ? ` · heap ${m.heap_used_mb} of ${m.heap_limit_mb} MB${live}`
      : '';
  return `RSS ${m.rss_mb} MB${heap}`;
}

/**
 * What the node agent's memory problem says (container limit or V8 heap, task VM-592). With `with_master` (task
 * VM-600: the in-process node of `VIBEM_ROLE=master+node`) the cgroup and the process are the master's — master,
 * node agent, their children — and the knob is the master container's `VIBEM_MEM_LIMIT`, not `VIBEM_NODE_MEM_LIMIT`.
 */
export function agentMemoryMessage(
  mem: { used: number; limit: number; kind: 'container' | 'heap'; live?: true },
  m?: Pick<AgentMemory, 'rss_mb' | 'heap_used_mb' | 'heap_limit_mb' | 'heap_live_mb' | 'with_master'>,
): string {
  const own = m ? agentProcessText(m) : null;
  // The live heap (VM-726): what is left after garbage collection, not garbage waiting for it.
  const held = `${mem.used} MB${mem.live ? ' after garbage collection' : ''}`;
  if (m?.with_master) {
    const proc = own ? ` (VibeMachine process: ${own})` : '';
    return mem.kind === 'heap'
      ? `The VibeMachine process — the master and its in-process node agent (VIBEM_ROLE=master+node) — holds ` +
          `${held} of its ${mem.limit} MB JavaScript heap limit${own ? ` (${own})` : ''}: at the limit it ` +
          'aborts ("JavaScript heap out of memory"), the master restarts and every run on this node is lost. The heap ' +
          "limit follows the master container's memory limit: raise that (VIBEM_MEM_LIMIT in the master's compose " +
          'file) and recreate the master when no runs are active. A heap that keeps growing over hours is a leak: ' +
          'file a bug with the master log.'
      : `The master container (master + node agent, VIBEM_ROLE=master+node) uses ${mem.used} MB of its ` +
          `${mem.limit} MB memory limit, file cache excluded${proc}: at the limit the kernel kills it, the master ` +
          "restarts and every run on this node is lost. Raise the master container's memory limit (VIBEM_MEM_LIMIT " +
          "in the master's compose file) and recreate it when no runs are active.";
  }
  const proc = own ? ` (its process: ${own})` : '';
  return mem.kind === 'heap'
    ? `The node agent's JavaScript heap holds ${held} of its ${mem.limit} MB heap limit${own ? ` (${own})` : ''}: ` +
        'at the limit the agent aborts ("JavaScript heap out of memory") and every run on the node is lost. The heap ' +
        "limit follows the node container's memory limit: raise that (VIBEM_NODE_MEM_LIMIT, the install script and " +
        'compose file; see INSTALL-NODE.md) and restart the node when no runs are active. A heap that keeps growing ' +
        'over hours is a leak: file a bug with the node log.'
    : `The node agent uses ${mem.used} MB of its ${mem.limit} MB memory limit, file cache excluded${proc}: at the ` +
        "limit the kernel kills it and every run on the node is lost. Raise the node container's memory limit " +
        '(VIBEM_NODE_MEM_LIMIT, the install script and compose file; see INSTALL-NODE.md) and restart the node when ' +
        'no runs are active.';
}

/**
 * A V8 heap limit that no longer fits the container (task VM-686), or null. `resized`: the entrypoint sized the heap
 * for a container of `sized_for` MB at start, the container has another limit now (resized live, e.g. `docker update
 * --memory`, without a restart: V8 keeps the limit it started with). `above_limit`: the heap may outgrow the container,
 * so the kernel kills the agent before V8 collects. A heap set by hand (`VIBEM_HEAP_MB`) only counts for the second.
 */
export function agentHeapMismatch(
  m: Pick<AgentMemory, 'limit_mb' | 'heap_limit_mb' | 'heap_sized_for_mb'> | undefined,
): { kind: 'resized' | 'above_limit'; heap: number; limit: number; sizedFor: number | null } | null {
  if (!m || m.limit_mb === null || m.heap_limit_mb === undefined) return null;
  const sizedFor = m.heap_sized_for_mb ?? null;
  const base = { heap: m.heap_limit_mb, limit: m.limit_mb, sizedFor };
  if (sizedFor !== null && Math.abs(m.limit_mb - sizedFor) > Math.max(32, sizedFor * 0.1)) {
    return { kind: 'resized', ...base };
  }
  return m.heap_limit_mb > m.limit_mb ? { kind: 'above_limit', ...base } : null;
}

/** What a heap limit mismatch means and what to do (task VM-686). */
export function agentHeapMismatchMessage(
  x: NonNullable<ReturnType<typeof agentHeapMismatch>>,
  withMaster: boolean | undefined,
): string {
  const who = withMaster ? 'The VibeMachine process (master + node agent)' : 'The node agent';
  const box = withMaster ? 'master container' : 'node container';
  const restart = withMaster
    ? 'Recreate or restart the master container when no runs are active'
    : 'Restart the node container when no runs are active (docker restart vibem-node, or Update on the node page)';
  return x.kind === 'resized'
    ? `${who} started with a ${x.heap} MB JavaScript heap limit, sized for a ${x.sizedFor} MB ${box}; the ${box} ` +
        `has ${x.limit} MB now (changed without a restart, e.g. docker update --memory). The heap limit is fixed when ` +
        `the process starts, so the agent ${x.limit > (x.sizedFor ?? 0) ? 'cannot use the added memory and aborts with "JavaScript heap out of memory" early' : 'may outgrow the smaller container'}. ${restart}: the entrypoint then sizes the heap for the new limit.`
    : `${who} has a ${x.heap} MB JavaScript heap limit, above its ${box}'s ${x.limit} MB memory limit: the kernel ` +
        `kills it at the container limit before V8 collects, and every run on the node is lost. Remove VIBEM_HEAP_MB ` +
        `or set it below the limit, then ${restart.charAt(0).toLowerCase()}${restart.slice(1)}.`;
}

const UNCORDON = { action: 'uncordon', label: 'Uncordon' } as const;
/** The same action on a node that still drains (VM-3195). */
const CANCEL_DRAIN = { action: 'uncordon', label: 'Cancel drain' } as const;

export function nodeProblems(n: Node, ctx: NodeProblemsContext): NodeProblem[] {
  const out: NodeProblem[] = [];
  const since = ctx.statusSince ?? null;
  const hb = n.last_heartbeat;
  const beat = hb?.at ? Date.parse(hb.at) : NaN;
  const add = (p: Omit<NodeProblem, 'since' | 'fix'> & Partial<Pick<NodeProblem, 'since' | 'fix'>>) =>
    out.push({ since: null, fix: null, ...p });

  if (n.status === 'cordoned') {
    switch (n.cordon_reason) {
      case 'protocol_mismatch':
        add({
          code: 'protocol_mismatch',
          severity: 'error',
          title: 'Protocol mismatch — update needed',
          message:
            `${n.name} runs VibeMachine ${n.vibem_version || '(unknown version)'}, which does not speak this master's ` +
            `node protocol (${PROTOCOL_VERSION - 1}–${PROTOCOL_VERSION}): ` +
            (updatesItself(n.auto_update, ctx.now)
              ? 'its automatic update reaches it when it connects again. '
              : 'update the node. ') +
            'It is uncordoned by itself once it reconnects with a compatible version.',
          since,
          fix: UNCORDON,
        });
        break;
      case 'owner':
        add({
          code: 'cordoned_by_owner',
          severity: 'warning',
          title: 'Cordoned by the owner',
          message: 'It takes no new runs until it is uncordoned; active runs go on.',
          since,
          fix: UNCORDON,
        });
        break;
      case 'auto_update':
      case 'update_plan':
      case 'image_update':
        add({
          code: 'cordoned_for_update',
          severity: 'info',
          title: 'Cordoned for an update',
          message:
            n.cordon_reason === 'auto_update'
              ? 'An automatic update is in progress: it is uncordoned when the node is back on the new build.'
              : n.cordon_reason === 'image_update'
                ? 'A node update is in progress: it is uncordoned when the update ends.'
                : 'An update plan is running on the machine: it is uncordoned when the plan ends.',
          since,
          fix: UNCORDON,
        });
        break;
      default:
        add({
          code: 'cordoned',
          severity: 'warning',
          title: n.cordon_reason === 'drain' ? 'Cordoned after a drain' : 'Cordoned',
          message:
            n.cordon_reason === 'drain'
              ? 'Its runs ended; it takes no new runs until it is uncordoned.'
              : 'It takes no new runs until it is uncordoned; active runs go on.',
          since,
          fix: UNCORDON,
        });
    }
  } else if (n.status === 'draining') {
    add({
      code: 'draining',
      severity: 'warning',
      title: 'Draining',
      message: 'It takes no new runs; it is cordoned once its active runs have ended.',
      since,
      fix: CANCEL_DRAIN,
    });
  }

  // Overloaded (VM-1043): the master waits longer for its heartbeats; until then it is not "offline".
  const overload = n.status !== 'unreachable' ? overloadedBeat(n) : null;
  const waiting = overload !== null && Number.isFinite(beat) && ctx.now - beat <= OVERLOAD_SILENCE_MS;
  if (overload) {
    const age = Number.isFinite(beat) ? Math.round((ctx.now - beat) / 1000) : null;
    const loadText =
      overload.loaded && overload.load !== null && overload.cores !== null
        ? `load ${overload.load.toFixed(1)} on ${overload.cores} cores`
        : null;
    add({
      code: 'overloaded',
      severity: 'warning',
      title: `Overloaded${loadText ? ` — load ${Math.round(overload.load!)}/${overload.cores}` : ' — slow heartbeats'}`,
      message:
        `${[loadText, overload.slow !== null ? `heartbeat collection stalled ${overload.slow} s` : null]
          .filter(Boolean)
          .join('; ')}${age !== null && age > 20 ? `; last heartbeat ${age} s ago` : ''}. It takes no new runs until ` +
        `the load drops; its runs go on. The master waits up to ${OVERLOAD_SILENCE_MS / 60_000} min for heartbeats ` +
        'before it counts the node offline.',
      since: hb?.at ?? null,
    });
  }
  if (n.status === 'unreachable' || !Number.isFinite(beat) || (ctx.now - beat > PROBLEM_STALE_MS && !waiting)) {
    add({
      code: 'unreachable',
      severity: 'error',
      title: Number.isFinite(beat) ? 'Offline — no heartbeat' : 'Never connected',
      message: Number.isFinite(beat)
        ? 'It stopped sending heartbeats: new runs go to other nodes; check the machine and the node service.'
        : 'The node has not sent a heartbeat yet: start the node on the machine (vibem-node).',
      since: Number.isFinite(beat) ? hb!.at : null,
    });
  }
  // A node without Docker that takes host runs has no problem (VM-2705).
  if (hb && nodeDockerState(n) === 'down') {
    add({
      code: 'docker_unavailable',
      severity: 'error',
      title: 'Docker unavailable',
      message: 'The node cannot reach Docker, so container runs cannot start: start Docker on the machine.',
      since: hb.docker_down_since ?? hb.at ?? null,
    });
  }
  const disk = n.effective_resources.disk;
  if (disk && (disk.below_floor || disk.pressure || !disk.accepting_runs)) {
    add({
      code: 'disk_low',
      severity: disk.accepting_runs ? 'warning' : 'error',
      title: disk.accepting_runs ? 'Disk almost full' : 'Disk full — no new runs',
      message:
        `${disk.below_floor ? `Only ${disk.host_free_pct ?? '?'}% of the host disk is free. ` : ''}` +
        `${disk.pressure ? 'VibeMachine data uses more than 90% of its budget. ' : ''}` +
        'Free disk space on its Resources tab (or `vibem node gc`), or raise the disk budget in the node settings.',
      since: hb?.at ?? null,
    });
  }
  const temp = hb?.temperature;
  if (typeof temp === 'number' && temp >= n.capacity.max_temp_c) {
    add({
      code: 'too_hot',
      severity: 'warning',
      title: `Too hot — ${Math.round(temp)} °C`,
      message: `${Math.round(temp)} °C reaches the node's limit of ${n.capacity.max_temp_c} °C: it takes no new runs until it cools down.`,
      since: hb?.at ?? null,
    });
  }
  const mem = agentMemoryShare(hb?.agent_memory);
  if (mem !== null && mem.share >= AGENT_MEMORY_WARN) {
    add({
      code: 'agent_memory_high',
      severity: 'warning',
      title: `${hb?.agent_memory?.with_master ? 'Master + node' : 'Node agent'} ${mem.kind === 'heap' ? 'heap' : 'memory'} high — ${Math.round(mem.share * 100)}%`,
      message: agentMemoryMessage(mem, hb?.agent_memory),
      since: hb?.at ?? null,
    });
  }
  const heapMismatch = agentHeapMismatch(hb?.agent_memory);
  if (heapMismatch) {
    add({
      code: 'agent_heap_mismatch',
      severity: 'warning',
      title: heapMismatch.kind === 'resized' ? 'Heap limit from before a resize' : 'Heap limit above container limit',
      message: agentHeapMismatchMessage(heapMismatch, hb?.agent_memory?.with_master),
      since: hb?.at ?? null,
    });
  }
  // A node left on another version after a master update (VM-1333) that auto-update does not move: say why and how.
  // A follow_master node about to update itself is not behind (VM-1593) — unless it waits over 2 h for its runs.
  const following = updatesItself(n.auto_update, ctx.now);
  const waitingLong = n.auto_update?.channel === 'follow_master' && !!n.auto_update.in_progress && !following;
  const behind =
    !!ctx.masterVersion &&
    !!n.vibem_version &&
    !runsMasterBuild(
      { version: n.vibem_version, commit: n.auto_update?.current?.commit ?? null },
      { version: ctx.masterVersion, commit: ctx.masterCommit ?? null },
    ) &&
    n.role !== 'master+node' &&
    n.cordon_reason !== 'protocol_mismatch' &&
    !following &&
    (waitingLong || (!n.auto_update?.update_available && !n.auto_update?.in_progress));
  if (behind) {
    add({
      code: 'behind_master',
      severity: 'warning',
      title: `Behind the master — ${n.vibem_version}`,
      message: waitingLong
        ? `${n.name} runs VibeMachine ${n.vibem_version}, the master ${ctx.masterVersion}: its automatic update has ` +
          `waited over ${FOLLOW_MASTER_WAIT_MS / 3_600_000} h for its active runs to end (no new runs are placed on ` +
          `it). Stop them, or update it with force on its page.`
        : `${n.name} runs VibeMachine ${n.vibem_version}, the master ${ctx.masterVersion}, and does not update by ` +
          `itself: ${n.auto_update?.reason ?? 'auto-update is off'}. Update it on its page (Update node, or ` +
          `vibem node update ${n.name}), or set its auto-update channel (maintenance.auto_update) to follow_master.`,
    });
  }
  if (n.auto_update?.update_available && !following) {
    add({
      code: 'node_image_outdated',
      severity: 'info',
      title: 'Update available',
      message: n.auto_update.reason,
    });
  }
  return out.sort((a, b) => ORDER[a.severity] - ORDER[b.severity]);
}
