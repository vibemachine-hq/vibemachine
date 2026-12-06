/**
 * Node settings as a ceiling on a run's start message (task VM-134). Project/config values above the node's settings
 * are capped — never left waiting — and each cap becomes a note (run log + `stamps.node_caps`):
 *
 * - `runtime.network_ceiling`: a wider network policy is narrowed (full > allowlist > none);
 * - `runtime.docker_in_run` off drops the Docker socket, `runtime.docker_in_run_max_mb` caps its memory;
 * - `runtime.devices` / `runtime.gpus` off drop host devices / GPUs from the run;
 * - `runtime.run_image`, `runtime.dns`, `runtime.extra_hosts` and the run pressure settings (`runs.swap_mb`,
 *   `runs.memory_high_pct`, `runs.oom_score_adj`, `runs.cpu_shares`) are passed to the node, which builds the
 *   container from them.
 *
 * CPU/memory/disk limits are capped at placement (`resolveRunResources`, per-run max and per-run default).
 * A full-access run (task VM-36) is refused outright by a node without `runtime.allow_full_access` (the owner turned it
 * off after the run was queued): never downgraded silently, never sent.
 */
import { narrowNetwork, nodeSetting, type Node, type NodeRunStartMessage } from '@vibem/shared';

type Payload = NodeRunStartMessage['run'];

/** Applies the node's ceilings to `payload` (mutated) and returns what was capped, one note each. */
export function applyNodeCeilings(node: Pick<Node, 'name' | 'settings'>, payload: Payload): string[] {
  const notes: string[] = [];
  const s = node.settings;
  if (payload.full_access && !nodeSetting(s, 'runtime.allow_full_access')) {
    throw new Error(
      `${node.name} does not allow full machine access (node setting runtime.allow_full_access is off); ` +
        'the run was not started',
    );
  }
  const ceiling = nodeSetting(s, 'runtime.network_ceiling');
  const policy = narrowNetwork(payload.network.policy, ceiling);
  if (policy !== payload.network.policy) {
    notes.push(`network ${payload.network.policy} narrowed to ${policy} by ${node.name}'s network ceiling`);
    payload.network = { policy, allow: policy === 'none' ? [] : payload.network.allow };
  }
  if (payload.docker_in_run) {
    const cap = nodeSetting(s, 'runtime.docker_in_run_max_mb');
    if (!nodeSetting(s, 'runtime.docker_in_run')) {
      delete payload.docker_in_run;
      notes.push(`docker_in_run off: ${node.name} does not allow Docker in runs`);
    } else if (cap !== null && payload.docker_in_run.mem_limit_mb > cap) {
      notes.push(`docker_in_run memory ${payload.docker_in_run.mem_limit_mb} MB capped at ${node.name}'s ${cap} MB`);
      payload.docker_in_run = { ...payload.docker_in_run, mem_limit_mb: cap };
    }
  }
  const devices = filterDevices(node, payload.devices);
  notes.push(...devices.notes);
  if (devices.devices) payload.devices = devices.devices;
  else delete payload.devices;
  const image = nodeSetting(s, 'runtime.run_image');
  if (image) payload.image = image;
  const dns = nodeSetting(s, 'runtime.dns');
  if (dns.length) payload.dns = dns;
  const hosts = nodeSetting(s, 'runtime.extra_hosts');
  if (hosts.length) payload.extra_hosts = hosts;
  payload.resources = {
    ...payload.resources,
    swap_mb: nodeSetting(s, 'runs.swap_mb'),
    memory_high_pct: nodeSetting(s, 'runs.memory_high_pct'),
    oom_score_adj: nodeSetting(s, 'runs.oom_score_adj'),
    cpu_shares: nodeSetting(s, 'runs.cpu_shares'),
    max_load_per_core: nodeSetting(s, 'max_load_per_core'),
  };
  return notes;
}

/** The run's devices the node lets through (`runtime.devices`, `runtime.gpus`), with a note per dropped kind. */
export function filterDevices(
  node: Pick<Node, 'name' | 'settings'>,
  devices: Payload['devices'],
): { devices: Payload['devices']; notes: string[] } {
  if (!devices?.length) return { devices, notes: [] };
  if (!nodeSetting(node.settings, 'runtime.devices')) {
    return {
      devices: undefined,
      notes: [`devices ${devices.map((d) => d.label || d.path).join(', ')} not passed: ${node.name} allows no devices`],
    };
  }
  if (!nodeSetting(node.settings, 'runtime.gpus')) {
    const gpus = devices.filter((d) => d.kind === 'gpu');
    if (gpus.length) {
      const rest = devices.filter((d) => d.kind !== 'gpu');
      return {
        devices: rest.length ? rest : undefined,
        notes: [`GPU ${gpus.map((d) => d.label || d.path).join(', ')} not passed: ${node.name} allows no GPUs`],
      };
    }
  }
  return { devices, notes: [] };
}
