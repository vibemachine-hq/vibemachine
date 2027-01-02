/**
 * What a node has to offer a task's requirements (SPEC §8): labels, taints, devices and GPUs. Placement and dispatch on
 * the master and the task form's warning (VM-2826) read the same rules.
 */
import type { TaskRequirements } from './schemas/task.js';
import type { Device, GpuRequest } from './schemas/device.js';
import type { TestDevice, TestDeviceRequirement } from './schemas/test-device.js';
import { attachedDevice, deviceMisfit } from './test-devices.js';
import { formatDeviceRequirement } from './test-device-text.js';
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

/** Why a run cannot have a test device it may use now, null when it can. A run keeps what it holds. */
function testDeviceBusy(
  d: TestDevice,
  runId: string | null,
  runActive: (runId: string) => boolean,
  now: number,
): { why: string; run_id?: string } | null {
  if (runId !== null && d.lock_run_id === runId) return null;
  if (d.lock_run_id && runActive(d.lock_run_id)) {
    return { why: `it is in use by run ${d.lock_run_id}`, run_id: d.lock_run_id };
  }
  if (ownerUses(d, now)) {
    return { why: `the owner is using it${d.owner_use!.until ? ` until ${d.owner_use!.until}` : ''}` };
  }
  if (d.online) return null;
  return {
    why: d.online === null ? 'it was not reached yet' : `it is offline (last seen ${d.last_seen_at ?? 'never'})`,
  };
}

const mayUse = (d: Pick<TestDevice, 'all_projects' | 'allowed_projects'>, projectId: string) =>
  d.all_projects || d.allowed_projects.includes(projectId);

/**
 * One device for each requirement, or the index of the first requirement left without one (bipartite matching with
 * augmenting paths): a requirement that several devices fit never takes the only one another needs. Earlier devices
 * are preferred.
 */
function assign<T extends TestDevice>(
  devices: readonly T[],
  match: readonly TestDeviceRequirement[],
): { given: T[] } | { failed: number } {
  const owner = new Map<T, number>();
  const place = (r: number, seen: Set<T>): boolean => {
    for (const d of devices) {
      if (seen.has(d) || deviceMisfit(d, match[r]!) !== null) continue;
      seen.add(d);
      const other = owner.get(d);
      if (other !== undefined && !place(other, seen)) continue;
      owner.set(d, r);
      return true;
    }
    return false;
  };
  for (let r = 0; r < match.length; r++) if (!place(r, new Set())) return { failed: r };
  const given: T[] = [];
  for (const [d, r] of owner) given[r] = d;
  return { given };
}

/** How many devices a reason names before it only counts them. */
const REASON_DEVICES = 5;

/** What a task asks for by properties (VM-3129), and the node it is for. */
export interface TestDeviceMatch {
  match?: readonly TestDeviceRequirement[];
  /** The devices of the node the run is for: an attached test device counts only there. Absent = any node. */
  nodeDevices?: readonly Pick<Device, 'id'>[];
  /** The run keeps what it took for its requirements, also when the facts read since say otherwise. */
  keepHeld?: boolean;
}

/** The devices for a run's requirements among those it did not name; the reason names only devices it may use. */
function matchTestDevices<T extends TestDevice>(
  devices: readonly T[],
  projectId: string,
  runId: string | null,
  runActive: (runId: string) => boolean,
  now: number,
  { match = [], nodeDevices, keepHeld }: TestDeviceMatch,
): { given: T[] } | { short: DeviceShortage } {
  const held = runId === null ? [] : devices.filter((d) => d.lock_run_id === runId);
  const kept = assign(held, match);
  if ('given' in kept) return kept;
  if (keepHeld && held.length >= match.length) return { given: held.slice(0, match.length) };

  const allowed = devices.filter((d) => held.includes(d) || mayUse(d, projectId));
  const busy = (d: T): { why: string; run_id?: string } | null => {
    const state = testDeviceBusy(d, runId, runActive, now);
    if (state || held.includes(d)) return state;
    return nodeDevices && attachedElsewhere([d], nodeDevices) ? { why: 'it is attached to another node' } : null;
  };
  const rank = (d: T) => (held.includes(d) ? 0 : attachedDevice(d) === null ? 1 : 2);
  const free = allowed
    .filter((d) => busy(d) === null)
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  const res = assign(free, match);
  if ('given' in res) return res;

  const want = match[res.failed]!;
  const fits = allowed.filter((d) => deviceMisfit(d, want) === null).map((d) => ({ d, state: busy(d) }));
  const reasons = [
    ...fits.map(({ d, state }) => `${d.name}: ${state?.why ?? 'another requirement of the task needs it'}`),
    ...allowed.flatMap((d) => {
      const why = deviceMisfit(d, want);
      return why === null ? [] : [`${d.name}: ${why}`];
    }),
  ];
  const more = reasons.length - REASON_DEVICES;
  const why = reasons.length
    ? `no free device fits (${reasons.slice(0, REASON_DEVICES).join('; ')}${more > 0 ? `; and ${more} more` : ''})`
    : 'this project may use no other test device';
  const run_id = fits.find((f) => f.state?.run_id)?.state?.run_id;
  return {
    short: {
      label: formatDeviceRequirement(want),
      reason: run_id ? 'device_locked' : 'device_unavailable',
      why,
      ...(run_id ? { run_id } : {}),
    },
  };
}

/**
 * The test devices among a run's required labels (task VM-3120) and the labels left for the node's devices.
 * Names of test devices and labels of node devices never overlap (the master refuses it), so a label is one or the
 * other. `short` = the first device the run cannot have now and why; the rules are those of {@link pickDevices}, except
 * that a test device is always exclusive. A run keeps what it holds, also when the owner takes the device next.
 *
 * `more.match` asks for further devices by their properties (VM-3129): each entry gets one of the devices not named.
 */
export function pickTestDevices<T extends TestDevice>(
  all: readonly T[],
  labels: readonly string[],
  projectId: string,
  runId: string | null,
  runActive: (runId: string) => boolean,
  now: number,
  more: TestDeviceMatch = {},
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
    const no = mayUse(d, projectId)
      ? testDeviceBusy(d, runId, runActive, now)
      : { why: 'it is not allowed for this project' };
    if (no) short = { label: d.name, reason: 'run_id' in no ? 'device_locked' : 'device_unavailable', ...no };
  }
  if (!short && more.match?.length) {
    const others = all.filter((d) => !picked.includes(d));
    const res = matchTestDevices(others, projectId, runId, runActive, now, more);
    if ('short' in res) short = res.short;
    else picked.push(...res.given);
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
  return Boolean(
    req && (Object.keys(req.labels ?? {}).length || req.devices?.length || req.test_devices?.length || req.gpu),
  );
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
  // Whatever state the devices are in now: only what they are counts here.
  const idle = testDevices.map((d) => ({ ...d, online: true, lock_run_id: null, owner_use: null }));
  const { devices = [], test_devices: match = [] } = req;
  const pick = (nodeDevices?: readonly Device[]) =>
    pickTestDevices(idle, devices, projectId, null, () => false, 0, { match, ...(nodeDevices ? { nodeDevices } : {}) });
  const wanted = pick();
  const barred = wanted.picked.find((d) => !mayUse(d, projectId));
  if (barred) return [{ node: barred.name, why: 'this test device is not allowed for this project' }];
  if (wanted.short) return [{ node: wanted.short.label, why: wanted.short.why }];
  if (wanted.picked.length) req = { ...req, devices: wanted.rest };
  const out: { node: string; why: string }[] = [];
  for (const node of nodes) {
    if (isTestNode(node)) continue;
    const here = pick(node.devices);
    const why =
      (here.short ? `${here.short.label}: ${here.short.why}` : attachedElsewhere(here.picked, node.devices)) ??
      requirementsShort(req, node, projectId);
    if (why === null) return null;
    out.push({ node: node.name, why });
  }
  return out.length ? out : null;
}
