/**
 * What a node has to offer a task's requirements (SPEC §8): labels, taints, devices and GPUs. Placement and dispatch on
 * the master and the task form's warning (VM-2826) read the same rules.
 */
import type { TaskRequirements } from './schemas/task.js';
import type { Device, GpuRequest } from './schemas/device.js';
import type { TestDevice } from './schemas/test-device.js';
import { attachedDevice } from './test-devices.js';
import type { Node } from './schemas/node.js';
import { isTestNode } from './schemas/test-machines.js';

/** `key=value:Effect` (value optional). */
export function parseTaint(t: string): { key: string; value: string | null; effect: string } | null {
  const m = /^([^=:\s]+)(?:=([^:\s]*))?:(NoSchedule|PreferNoSchedule|NoExecute)$/.exec(t.trim());
  return m ? { key: m[1]!, value: m[2] ?? null, effect: m[3]! } : null;
}

/**
 * The node's labels plus `arch` and `name` from its own fields and, from its last system facts (VM-2167), `os` (the
 * node's platform: `linux`, `darwin`) and on a Mac with Xcode `xcode` (its version), so a task can target a Mac node
 * with `requirements.labels`. Owner labels win.
 */
export function nodeLabels(
  node: Pick<Node, 'labels' | 'arch' | 'name'> & { last_heartbeat?: Node['last_heartbeat'] },
): Record<string, string> {
  // Facts may be partial (an older node, a heartbeat without the collector's os block): read every level optionally.
  const system = node.last_heartbeat?.system as
    { os?: { platform?: string | null } | null; macos?: { xcode?: string | null } | null } | null | undefined;
  const facts: Record<string, string> = {};
  if (system?.os?.platform) facts.os = system.os.platform;
  if (system?.macos?.xcode) facts.xcode = system.macos.xcode;
  return { arch: node.arch, name: node.name, ...facts, ...node.labels };
}

/** `gpu0` or the owner's label. */
export function gpuName(d: Device): string {
  return d.label || (d.gpu?.index != null ? `gpu${d.gpu.index}` : d.name || d.id);
}

/** Why a node cannot give a run the devices it requires (first missing label). */
export interface DeviceShortage {
  label: string;
  reason: 'device_unavailable' | 'device_locked';
  /** `no device has that label`, `it is not plugged in`, `it is in use by run …`. */
  why: string;
  run_id?: string;
}

/**
 * The devices of one node a run gets for its required labels (task 519; shared by dispatch, placement and next-task
 * selection, VM-2): per label (case-insensitive) an exposed, connected device the project may use (`all_projects` or
 * listed in `allowed_projects`) that no other active run holds (`exclusive` + `lock_run_id`; a lock of an ended run is
 * stale). `runId` = the run asking (its own locks are free); null = a run that does not exist yet.
 */
export function pickDevices(
  all: readonly Device[],
  labels: readonly string[],
  projectId: string,
  runId: string | null,
  runActive?: (runId: string) => boolean,
): { picked: Device[] } | { short: DeviceShortage } {
  const wanted = [...new Set(labels.map((l) => l.trim().toLowerCase()).filter(Boolean))];
  const picked: Device[] = [];
  for (const label of wanted) {
    const candidates = all.filter((d) => d.label.trim().toLowerCase() === label);
    const allowed = candidates.filter((d) => d.all_projects || d.allowed_projects.includes(projectId));
    const usable = allowed.filter((d) => d.expose && d.connected && d.dev_path);
    if (!usable.length) {
      const why = !candidates.length
        ? 'no device has that label'
        : !allowed.length
          ? 'it is not allowed for this project'
          : allowed.some((d) => !d.expose)
            ? 'it is not exposed'
            : 'it is not plugged in';
      return { short: { label, reason: 'device_unavailable', why } };
    }
    const free = usable.find(
      (d) => !d.exclusive || !d.lock_run_id || d.lock_run_id === runId || !runActive?.(d.lock_run_id),
    );
    if (!free) {
      const holder = usable[0]!.lock_run_id!;
      return { short: { label, reason: 'device_locked', why: `it is in use by run ${holder}`, run_id: holder } };
    }
    picked.push(free);
  }
  return { picked };
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Whether the owner has the device now ("in use by me"; over once `until` passed). */
export function ownerUses(d: Pick<TestDevice, 'owner_use'>, now: number): boolean {
  return !!d.owner_use && (d.owner_use.until === null || Date.parse(d.owner_use.until) > now);
}

/**
 * The test devices among a run's required labels (task VM-3120) and the labels left for the node's devices.
 * Names of test devices and labels of node devices never overlap (the master refuses it), so a label is one or the
 * other. `short` = the first device the run cannot have now and why; the rules are those of {@link pickDevices}, except
 * that a test device is always exclusive. A run keeps what it holds, also when the owner takes the device next.
 */
export function pickTestDevices<T extends TestDevice>(
  all: readonly T[],
  labels: readonly string[],
  projectId: string,
  runId: string | null,
  runActive: (runId: string) => boolean,
  now: number,
): { picked: T[]; rest: string[]; short?: DeviceShortage } {
  const picked: T[] = [];
  const rest: string[] = [];
  let short: DeviceShortage | undefined;
  for (const label of labels) {
    const d = all.find((x) => sameName(x.name, label));
    if (!d) {
      rest.push(label);
      continue;
    }
    if (picked.includes(d)) continue;
    picked.push(d);
    if (short || (runId !== null && d.lock_run_id === runId)) continue;
    const unavailable = (why: string): DeviceShortage => ({ label: d.name, reason: 'device_unavailable', why });
    if (!d.all_projects && !d.allowed_projects.includes(projectId)) {
      short = unavailable('it is not allowed for this project');
    } else if (d.lock_run_id && runActive(d.lock_run_id)) {
      const why = `it is in use by run ${d.lock_run_id}`;
      short = { label: d.name, reason: 'device_locked', why, run_id: d.lock_run_id };
    } else if (ownerUses(d, now)) {
      short = unavailable(`the owner is using it${d.owner_use!.until ? ` until ${d.owner_use!.until}` : ''}`);
    } else if (!d.online) {
      short = unavailable(
        d.online === null ? 'it was not reached yet' : `it is offline (last seen ${d.last_seen_at ?? 'never'})`,
      );
    }
  }
  return { picked, rest, ...(short ? { short } : {}) };
}

/**
 * Why a node cannot serve the picked test devices: one of them is attached to another node. Null when it can; devices on
 * the network are any node's.
 */
export function attachedElsewhere(
  picked: readonly Pick<TestDevice, 'name' | 'connection'>[],
  nodeDevices: readonly Pick<Device, 'id'>[],
): string | null {
  const away = picked.find((d) => {
    const id = attachedDevice(d);
    return id !== null && !nodeDevices.some((n) => n.id === id);
  });
  return away ? `device "${away.name}": it is attached to another node` : null;
}

/** `1 nvidia GPU with ≥ 8192 MB VRAM` — a GPU request in words. */
export function describeGpuRequest(req: GpuRequest): string {
  const vram = Math.max(req.min_vram_mb ?? 0, req.vram_mb ?? 0);
  return `${req.count}${req.vendor ? ` ${req.vendor}` : ''} GPU${req.count === 1 ? '' : 's'}${vram ? ` with ≥ ${vram} MB VRAM` : ''}`;
}

/** The runs on a shared GPU that are still active (an ended run's entry is stale). */
export function sharedHolders(d: Device, runId: string | null, runActive?: (runId: string) => boolean): string[] {
  return d.shared_run_ids.filter((id) => id !== runId && (runActive ? runActive(id) : true));
}

/**
 * The GPUs of one node a run gets for its request (task VM-271; shared by placement and dispatch): `count` devices of
 * kind `gpu` of the vendor and with the VRAM asked for that the run's project may use, exposed, plugged in, usable on
 * this node (`gpu.unavailable` null), and free: an `exclusive` GPU when no other active run holds its lock, a `shared`
 * one while fewer than `max_shared_runs` (default 1) other active runs use it. Free GPUs are taken in index order,
 * exclusive ones before shared ones only when they tie on index. `runId` = the run asking (what it holds is free);
 * null = a run that does not exist yet. The shortage says why, naming the first reason that left too few GPUs.
 */
export function pickGpus(
  all: readonly Device[],
  req: GpuRequest,
  projectId: string,
  runId: string | null,
  runActive?: (runId: string) => boolean,
): { picked: Device[] } | { short: string } {
  const want = describeGpuRequest(req);
  let left = all.filter((d) => d.kind === 'gpu');
  const steps: [string, (d: Device) => boolean][] = [
    ['no GPU', () => true],
    [`not ${req.vendor}`, (d) => !req.vendor || d.gpu?.vendor === req.vendor],
    [
      'too little VRAM',
      (d) => {
        const need = Math.max(req.min_vram_mb ?? 0, req.vram_mb ?? 0);
        return !need || (d.gpu?.vram_mb ?? 0) >= need;
      },
    ],
    ['not allowed for this project', (d) => d.all_projects || d.allowed_projects.includes(projectId)],
    ['not exposed', (d) => d.expose],
    ['not plugged in', (d) => d.connected && !!d.dev_path],
    ['unusable here', (d) => !d.gpu?.unavailable],
  ];
  for (const [why, keep] of steps) {
    const next = left.filter(keep);
    if (next.length < req.count) {
      const dropped = left.filter((d) => !keep(d));
      const detail =
        why === 'unusable here'
          ? dropped
              .map((d) => d.gpu?.unavailable)
              .filter(Boolean)
              .slice(0, 2)
              .join('; ')
          : '';
      const plural = (n: number) => `${n} GPU${n === 1 ? '' : 's'}`;
      return {
        short: `needs ${want}: ${
          why === 'no GPU'
            ? left.length
              ? `the node has only ${plural(left.length)}`
              : 'the node has no GPU'
            : `${dropped.length} of ${plural(left.length)} ${why}${detail ? ` (${detail})` : ''}`
        }`,
      };
    }
    left = next;
  }
  const free = left.filter((d) =>
    d.share === 'shared'
      ? sharedHolders(d, runId, runActive).length < (d.max_shared_runs ?? 1)
      : !d.lock_run_id || d.lock_run_id === runId || !runActive?.(d.lock_run_id),
  );
  if (free.length < req.count) {
    const busy = left.filter((d) => !free.includes(d));
    const users = busy
      .slice(0, 3)
      .map((d) =>
        d.share === 'shared'
          ? `${gpuName(d)} shared by ${sharedHolders(d, runId, runActive).length}/${d.max_shared_runs ?? 1} runs`
          : `${gpuName(d)} in use by run ${d.lock_run_id}`,
      );
    return { short: `needs ${want}: ${free.length ? `only ${free.length} free` : 'none free'} (${users.join('; ')})` };
  }
  const order = (d: Device) => d.gpu?.index ?? Number.MAX_SAFE_INTEGER;
  const picked = [...free]
    .sort((a, b) => order(a) - order(b) || Number(a.share === 'shared') - Number(b.share === 'shared'))
    .slice(0, req.count);
  return { picked };
}

/** Whether a task asks for anything of its node. */
export function hasRequirements(req: TaskRequirements | null | undefined): boolean {
  return Boolean(req && (Object.keys(req.labels ?? {}).length || req.devices?.length || req.gpu));
}

/**
 * Why a node can never run a task with these requirements as it is set up now, or null when it can. What passes by
 * itself does not count: a node that is offline, cordoned or full, a device another run holds.
 */
export function requirementsShort(
  req: TaskRequirements,
  node: Pick<Node, 'labels' | 'arch' | 'name' | 'taints' | 'devices' | 'last_heartbeat'>,
  projectId: string,
): string | null {
  const want = req.labels ?? {};
  const has = nodeLabels(node);
  const missing = Object.entries(want).filter(([k, v]) => has[k] !== v);
  if (missing.length) return `no label ${missing.map(([k, v]) => `${k}=${v}`).join(', ')}`;
  const taint = node.taints
    .map(parseTaint)
    .find(
      (t) => t && t.effect !== 'PreferNoSchedule' && !(t.key in want && (t.value === null || want[t.key] === t.value)),
    );
  if (taint) return `kept for tasks that need the label ${taint.key}${taint.value !== null ? `=${taint.value}` : ''}`;
  const free = () => false;
  const devices = pickDevices(node.devices, req.devices ?? [], projectId, null, free);
  if ('short' in devices) return `device ${devices.short.label}: ${devices.short.why}`;
  if (req.gpu) {
    const gpus = pickGpus(node.devices, req.gpu, projectId, null, free);
    if ('short' in gpus) return gpus.short;
  }
  return null;
}

/**
 * The nodes with why each cannot meet a task's requirements, when none of them can; null when one can, when the task
 * asks for nothing or when no node has joined yet. Test machines of runs take no tasks and are left out.
 */
export function unmetRequirements(
  req: TaskRequirements | null | undefined,
  nodes: readonly Node[],
  projectId: string,
  /** Test devices (VM-3120): a node counts only for those attached to it, a project only when it may use them. */
  testDevices: readonly TestDevice[] = [],
): { node: string; why: string }[] | null {
  if (!req || !hasRequirements(req)) return null;
  const wanted = pickTestDevices(testDevices, req.devices ?? [], projectId, null, () => false, 0);
  const barred = wanted.picked.find((d) => !d.all_projects && !d.allowed_projects.includes(projectId));
  if (barred) return [{ node: barred.name, why: 'this test device is not allowed for this project' }];
  if (wanted.picked.length) req = { ...req, devices: wanted.rest };
  const out: { node: string; why: string }[] = [];
  for (const node of nodes) {
    if (isTestNode(node)) continue;
    const why = attachedElsewhere(wanted.picked, node.devices) ?? requirementsShort(req, node, projectId);
    if (why === null) return null;
    out.push({ node: node.name, why });
  }
  return out.length ? out : null;
}
