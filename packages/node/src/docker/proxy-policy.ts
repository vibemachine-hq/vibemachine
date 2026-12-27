/**
 * Docker-in-run policy (SPEC §12/§17.28, tasks 97/181): what a run may ask of the Docker daemon through its socket
 * proxy. Pure functions (the proxy server applies them): which endpoints exist for a run, how listings are scoped to
 * the run's label, and how a container/network/volume create is rewritten — the `vibem.*` labels injected (an attempt
 * to set them differently is refused), host escapes refused (privileged, host namespaces, bind mounts, devices,
 * capabilities, foreign volumes/networks, driver options), memory capped, published ports bound to loopback, the
 * run's network as the default. Images (VM-884): a run removes the images labelled with it and the tags it created
 * (untag only — a shared image is never removed), and never moves a tag that names someone else's image.
 */
import { VIBEM_LABELS } from '@vibem/shared/node';

export interface ProxyRun {
  runId: string;
  projectId: string;
  nodeId?: string | undefined;
  /** The run container's network: siblings join it by default (restricted egress = an internal network). */
  network: string;
  /** Restricted egress (`none`/`allowlist`): networks the run creates are internal too. */
  restricted: boolean;
  /** `docker_in_run.mem_limit_mb`: the memory all of the run's sibling containers may use together. */
  memLimitMb: number;
  /** Per-container pids cap (`docker_in_run.max_pids`, task VM-860: reserved test services); absent = 1024. */
  maxPids?: number | undefined;
}

export class ProxyDenied extends Error {
  constructor(
    message: string,
    readonly status = 403,
  ) {
    super(message);
  }
}

const MB = 1024 * 1024;

/**
 * The fields of an Engine API request body the proxies read or set: `null` = the value is taken as it is, an object = a
 * nested struct, `each` = a list or a map (its own keys are data, e.g. ports) of structs.
 */
export interface BodyShape {
  [field: string]: null | BodyShape;
}

export const CONTAINER_CREATE: BodyShape = {
  Labels: null,
  HostConfig: {
    Privileged: null,
    CapAdd: null,
    Devices: null,
    DeviceCgroupRules: null,
    DeviceRequests: null,
    VolumesFrom: null,
    Links: null,
    PidMode: null,
    IpcMode: null,
    UTSMode: null,
    UsernsMode: null,
    CgroupnsMode: null,
    Cgroup: null,
    CgroupParent: null,
    Runtime: null,
    Sysctls: null,
    OomKillDisable: null,
    SecurityOpt: null,
    MaskedPaths: null,
    ReadonlyPaths: null,
    Binds: null,
    Mounts: { each: { Type: null, Source: null, VolumeOptions: { DriverConfig: null } } },
    NetworkMode: null,
    Memory: null,
    MemorySwap: null,
    PidsLimit: null,
    PublishAllPorts: null,
    PortBindings: { each: { each: { HostIp: null, HostPort: null } } },
    RestartPolicy: null,
  },
  NetworkingConfig: { EndpointsConfig: null },
};
export const NETWORK_CREATE: BodyShape = {
  Name: null,
  Driver: null,
  Options: null,
  ConfigFrom: null,
  ConfigOnly: null,
  Ingress: null,
  Internal: null,
  Labels: null,
};
export const VOLUME_CREATE: BodyShape = { Name: null, Driver: null, DriverOpts: null, Labels: null };
export const EXEC_CREATE: BodyShape = { Privileged: null };
export const NETWORK_ATTACH: BodyShape = { Container: null };

/** Simple case folding as Go's encoding/json does it (upper first: U+017F and U+212A fold to `s` and `k`). */
const fold = (key: string) => key.toUpperCase().toLowerCase();

/**
 * A request body with its field names spelled as the policy reads them: the daemon matches names without regard to
 * case. Two spellings of one field are refused. Checks and the forwarded request must both use the result.
 */
export function canonicalBody(body: Record<string, unknown>, shape: BodyShape): Record<string, unknown> {
  const names = new Map(Object.keys(shape).map((k) => [fold(k), k]));
  const seen = new Set<string>();
  return Object.fromEntries(
    Object.entries(body).map(([key, value]) => {
      const folded = fold(key);
      if (seen.has(folded)) throw new ProxyDenied(`request body: field ${key} is given twice`, 400);
      seen.add(folded);
      const name = names.get(folded);
      return name === undefined ? [key, value] : [name, canonicalValue(value, shape[name]!)];
    }),
  );
}

function canonicalValue(value: unknown, shape: BodyShape | null): unknown {
  if (!shape || !value || typeof value !== 'object') return value;
  if ('each' in shape) {
    const each = shape.each ?? null;
    if (Array.isArray(value)) return value.map((v) => canonicalValue(v, each));
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, canonicalValue(v, each)]));
  }
  return Array.isArray(value) ? value : canonicalBody(value as Record<string, unknown>, shape);
}

/** A list field of a create body; anything but a list is refused (the daemon takes a plain string for some). */
export function listField(from: Record<string, unknown>, key: string): unknown[] {
  const v = from[key];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new ProxyDenied(`container create: ${key} must be a list`, 400);
  return v;
}

/** The daemon's own lists of masked and read-only system paths stay as they are (null = its defaults). */
export function refuseSystemPaths(hc: Record<string, unknown>): void {
  for (const key of ['MaskedPaths', 'ReadonlyPaths']) {
    if (hc[key] !== undefined && hc[key] !== null) throw new ProxyDenied(`container create: ${key} is not allowed`);
  }
}

/** The labels every object a run creates carries (SPEC §17.28 label contract). */
export function runLabels(run: ProxyRun): Record<string, string> {
  return {
    [VIBEM_LABELS.managed]: 'true',
    [VIBEM_LABELS.project]: run.projectId,
    [VIBEM_LABELS.run]: run.runId,
    [VIBEM_LABELS.kind]: 'test_stack',
    [VIBEM_LABELS.createdBy]: 'agent',
    ...(run.nodeId ? { [VIBEM_LABELS.node]: run.nodeId } : {}),
  };
}

/**
 * The label filter of the objects a run owns through its proxy: its run label **and** `kind=test_stack` — the run
 * container itself, its browsers and terminals carry the run label too but are never the run's to touch (tasks
 * 506/507: exec as root into its own container, its memory counted against the stack budget).
 */
export function ownedLabelFilter(runId: string): string[] {
  return [`${VIBEM_LABELS.run}=${runId}`, `${VIBEM_LABELS.kind}=test_stack`];
}

/** Whether labels mark an object the run created through its proxy (see `ownedLabelFilter`). */
export function isOwned(labels: Record<string, string>, runId: string): boolean {
  return labels[VIBEM_LABELS.run] === runId && labels[VIBEM_LABELS.kind] === 'test_stack';
}

/**
 * The one `vibem.*` label a run sets itself (VM-884): `vibem.keep=true` on an image keeps it past the run's end (the
 * master removes it `runtime.run_image_ttl_hours` after the run ended, when no container uses it).
 */
export const KEEP_LABEL = 'vibem.keep';

/** Labels of a create body with the run's injected; a different value for a `vibem.*` label is refused (task 181). */
export function withRunLabels(
  given: unknown,
  run: ProxyRun,
  extra: Record<string, string> = {},
): Record<string, string> {
  const labels: Record<string, string> = {};
  if (given && typeof given === 'object') {
    for (const [k, v] of Object.entries(given as Record<string, unknown>)) labels[k] = String(v);
  }
  const ours = { ...runLabels(run), ...extra };
  for (const [k, v] of Object.entries(labels)) {
    if (k === KEEP_LABEL) {
      if (v !== 'true' && v !== 'false') throw new ProxyDenied(`label ${k} is true or false`);
      continue;
    }
    if (k.startsWith('vibem.') && ours[k] !== v) throw new ProxyDenied(`label ${k} is set by VibeMachine`);
  }
  return { ...labels, ...ours };
}

export type Route =
  | { kind: 'pass' }
  | { kind: 'list'; resource: 'containers' | 'networks' | 'volumes' }
  | { kind: 'events' }
  | { kind: 'create'; resource: 'container' | 'network' | 'volume' }
  | { kind: 'container'; id: string; action: string }
  | { kind: 'exec'; id: string }
  | { kind: 'network'; id: string; action: 'inspect' | 'remove' | 'connect' | 'disconnect' }
  | { kind: 'volume'; name: string; action: 'inspect' | 'remove' }
  /** `DELETE /images/{name}` (VM-884): its own images and the tags it created only (the server checks). */
  | { kind: 'image_remove'; ref: string }
  /** `POST /images/{name}/tag`: recorded, so the run may untag it again (VM-884). */
  | { kind: 'image_tag'; ref: string }
  | { kind: 'build' };

/**
 * An image reference as `RepoTags` shows it: `:latest` added to a bare name, Docker Hub's implicit prefixes dropped.
 * Ids and digests stay as they are.
 */
export function normalizeImageRef(ref: string): string {
  let r = ref.trim();
  if (r.includes('@') || /^(sha256:)?[0-9a-f]{12,64}$/i.test(r)) return r;
  r = r.replace(/^(?:docker\.io|index\.docker\.io)\/(?:library\/)?/, '');
  const slash = r.lastIndexOf('/');
  return r.slice(slash + 1).includes(':') ? r : `${r}:latest`;
}

/** The reference a `POST /images/{name}/tag?repo=&tag=` creates (normalized), or null without `repo`. */
export function tagTarget(query: URLSearchParams): string | null {
  const repo = query.get('repo');
  if (!repo) return null;
  return normalizeImageRef(`${repo}:${query.get('tag') || 'latest'}`);
}

/** Container sub-resources a run may use on its own containers. */
const CONTAINER_ACTIONS = new Set([
  'json',
  'start',
  'stop',
  'restart',
  'kill',
  'wait',
  'logs',
  'attach',
  'top',
  'stats',
  'pause',
  'unpause',
  'resize',
  'archive',
  'exec',
  'changes',
  'export',
  'rename',
]);

/** Classifies a request (path without the `/v1.xx` prefix); throws ProxyDenied for anything a run may not do. */
export function classify(method: string, path: string): Route {
  const p = path.replace(/\/+$/, '') || '/';
  const seg = p.split('/').filter(Boolean).map(decodeURIComponent);
  const m = method.toUpperCase();
  const deny = (why = 'not allowed for runs'): never => {
    throw new ProxyDenied(`${m} ${p}: ${why}`);
  };
  if ((m === 'GET' || m === 'HEAD') && (p === '/_ping' || p === '/version' || p === '/info')) return { kind: 'pass' };
  if (m === 'GET' && p === '/events') return { kind: 'events' };
  switch (seg[0]) {
    case 'containers': {
      if (seg.length === 2 && seg[1] === 'json' && m === 'GET') return { kind: 'list', resource: 'containers' };
      if (seg.length === 2 && seg[1] === 'create' && m === 'POST') return { kind: 'create', resource: 'container' };
      if (seg.length === 2 && seg[1] === 'prune') return deny('prune is the owner’s (vibem container prune)');
      if (seg.length === 2 && m === 'DELETE') return { kind: 'container', id: seg[1]!, action: 'remove' };
      if (seg.length === 3 && CONTAINER_ACTIONS.has(seg[2]!))
        return { kind: 'container', id: seg[1]!, action: seg[2]! };
      if (seg.length === 3 && seg[2] === 'update') return deny('limits are VibeMachine’s');
      return deny();
    }
    case 'exec':
      if (seg.length === 3 && ['start', 'json', 'resize'].includes(seg[2]!)) return { kind: 'exec', id: seg[1]! };
      return deny();
    case 'images':
      if (m === 'GET' && (p === '/images/json' || (seg.length >= 3 && seg.at(-1) === 'json'))) return { kind: 'pass' };
      if (m === 'POST' && p === '/images/create') return { kind: 'pass' };
      if (m === 'POST' && seg.length >= 3 && seg.at(-1) === 'tag') {
        return { kind: 'image_tag', ref: seg.slice(1, -1).join('/') };
      }
      if (m === 'DELETE' && seg.length >= 2 && seg[1] !== 'prune') {
        return { kind: 'image_remove', ref: seg.slice(1).join('/') };
      }
      return deny('images are shared by the node (pull, inspect, tag; remove only those the run built or tagged)');
    case 'build':
      if (m === 'POST' && seg.length === 1) return { kind: 'build' };
      return deny();
    case 'session':
      return deny('BuildKit sessions are not supported through the run socket; build with DOCKER_BUILDKIT=0');
    case 'networks': {
      if (seg.length === 1 && m === 'GET') return { kind: 'list', resource: 'networks' };
      if (seg.length === 2 && seg[1] === 'create' && m === 'POST') return { kind: 'create', resource: 'network' };
      if (seg.length === 2 && seg[1] === 'prune') return deny();
      if (seg.length === 2 && m === 'GET') return { kind: 'network', id: seg[1]!, action: 'inspect' };
      if (seg.length === 2 && m === 'DELETE') return { kind: 'network', id: seg[1]!, action: 'remove' };
      if (seg.length === 3 && m === 'POST' && (seg[2] === 'connect' || seg[2] === 'disconnect')) {
        return { kind: 'network', id: seg[1]!, action: seg[2] };
      }
      return deny();
    }
    case 'volumes': {
      if (seg.length === 1 && m === 'GET') return { kind: 'list', resource: 'volumes' };
      if (seg.length === 2 && seg[1] === 'create' && m === 'POST') return { kind: 'create', resource: 'volume' };
      if (seg.length === 2 && seg[1] === 'prune') return deny();
      if (seg.length === 2 && m === 'GET') return { kind: 'volume', name: seg[1]!, action: 'inspect' };
      if (seg.length === 2 && m === 'DELETE') return { kind: 'volume', name: seg[1]!, action: 'remove' };
      return deny();
    }
    default:
      return deny();
  }
}

/** The `filters` query of a listing/events with the run's label added (whatever the caller filtered on). */
export function scopedFilters(raw: string | null, runId: string): string {
  let filters: Record<string, unknown> = {};
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) filters = parsed as Record<string, unknown>;
    } catch {
      throw new ProxyDenied('invalid filters', 400);
    }
  }
  // `label` is a list or a {value: true} map depending on the client.
  const label = filters.label;
  const list = Array.isArray(label)
    ? label.map(String)
    : label && typeof label === 'object'
      ? Object.keys(label as Record<string, unknown>)
      : [];
  return JSON.stringify({ ...filters, label: [...list, ...ownedLabelFilter(runId)] });
}

/** Safe values of namespace modes (anything else joins the host's or another container's namespace). */
const PRIVATE_NS = new Set(['', 'private', 'shareable']);

export interface CreateContext {
  /** Whether a network (name or id) is the run's own (created by it) — the run's default network counts too. */
  ownNetwork(name: string): boolean;
  /** Whether a named volume belongs to the run (or does not exist yet: the proxy creates it labelled first). */
  ownVolume(name: string): boolean;
  /** Memory (bytes) of the run's existing sibling containers. */
  usedMemory: number;
}

/**
 * Rewrites `POST /containers/create` for a run (task 97): labels, the run's network as the default, memory within what
 * is left of `memLimitMb` (a request above it is refused), PIDs capped, published ports on loopback, and refuses
 * anything that reaches past the container (see module doc). `body` is a `canonicalBody`. Returns the new body and the named volumes it mounts.
 */
export function rewriteContainerCreate(
  body: Record<string, unknown>,
  run: ProxyRun,
  ctx: CreateContext,
): { body: Record<string, unknown>; volumes: string[] } {
  const hc = { ...((body.HostConfig as Record<string, unknown> | undefined) ?? {}) };
  const refuse = (why: string): never => {
    throw new ProxyDenied(`container create: ${why}`);
  };
  if (hc.Privileged) refuse('privileged containers are not allowed');
  for (const key of ['CapAdd', 'Devices', 'DeviceCgroupRules', 'DeviceRequests', 'VolumesFrom', 'Links']) {
    if (listField(hc, key).length > 0) refuse(`${key} is not allowed`);
  }
  for (const key of ['PidMode', 'IpcMode', 'UTSMode', 'UsernsMode', 'CgroupnsMode', 'Cgroup']) {
    const v = String(hc[key] ?? '');
    if (!PRIVATE_NS.has(v) && !(key === 'CgroupnsMode' && v === 'private')) refuse(`${key}=${v} is not allowed`);
  }
  for (const key of ['CgroupParent', 'Runtime']) if (hc[key]) refuse(`${key} is not allowed`);
  if (hc.Sysctls && Object.keys(hc.Sysctls as object).length) refuse('Sysctls are not allowed');
  if (hc.OomKillDisable) refuse('OomKillDisable is not allowed');
  const secOpt = listField(hc, 'SecurityOpt').map(String);
  if (secOpt.some((o) => !/^no-new-privileges(?:[:=]true)?$/.test(o)))
    refuse('SecurityOpt other than no-new-privileges');
  refuseSystemPaths(hc);
  // Storage: named volumes of this run and tmpfs only — no host paths.
  const volumes: string[] = [];
  const binds = listField(hc, 'Binds').map(String);
  for (const b of binds) {
    const source = b.split(':')[0] ?? '';
    if (!source || source.startsWith('/') || source.startsWith('.') || source.includes('/')) {
      refuse(`bind mount of a host path (${source || b}) is not allowed; use a named volume`);
    }
    if (!ctx.ownVolume(source)) refuse(`volume ${source} belongs to someone else`);
    volumes.push(source);
  }
  const mounts = listField(hc, 'Mounts') as Record<string, unknown>[];
  for (const mt of mounts) {
    const type = String(mt.Type ?? 'volume');
    if (type === 'tmpfs') continue;
    if (type !== 'volume') refuse(`${type} mounts are not allowed; use a named volume or tmpfs`);
    const vo = mt.VolumeOptions as { DriverConfig?: unknown } | undefined;
    if (vo?.DriverConfig) refuse('volume driver options are not allowed');
    const source = String(mt.Source ?? '');
    if (source) {
      if (!ctx.ownVolume(source)) refuse(`volume ${source} belongs to someone else`);
      volumes.push(source);
    }
  }
  // Network: the run's network unless it names one of its own.
  const mode = String(hc.NetworkMode ?? '');
  if (mode === '' || mode === 'default' || mode === 'bridge') hc.NetworkMode = run.network;
  else if (mode !== 'none' && !ctx.ownNetwork(mode)) refuse(`network ${mode} is not allowed`);
  // `docker run` names the default network `default`/`bridge` in its endpoints: that is the run's network here.
  const ep = (body.NetworkingConfig as { EndpointsConfig?: Record<string, unknown> } | undefined)?.EndpointsConfig;
  let endpoints: Record<string, unknown> | undefined;
  if (ep) {
    endpoints = {};
    for (const [name, cfg] of Object.entries(ep)) {
      const target = name === 'default' || name === 'bridge' ? run.network : name;
      if (!ctx.ownNetwork(target)) refuse(`network ${name} is not allowed`);
      endpoints[target] = cfg;
    }
  }
  // Memory: within what is left of the run's budget; unspecified = all of what is left.
  const budget = run.memLimitMb * MB;
  const left = budget - ctx.usedMemory;
  const asked = Number(hc.Memory ?? 0);
  if (left < 6 * MB) refuse(`docker_in_run.mem_limit_mb (${run.memLimitMb} MB) is used up by the run's containers`);
  if (asked > left) {
    refuse(
      `memory ${Math.round(asked / MB)} MB is above what is left of docker_in_run.mem_limit_mb (${Math.floor(left / MB)} MB)`,
    );
  }
  const memory = asked > 0 ? asked : left;
  hc.Memory = memory;
  hc.MemorySwap = memory;
  const pids = Number(hc.PidsLimit ?? 0);
  hc.PidsLimit = pids > 0 ? Math.min(pids, Math.max(run.maxPids ?? 1024, 1024)) : 512;
  // Published ports stay on the node's loopback (never the LAN); "publish all" would bind every interface.
  hc.PublishAllPorts = false;
  const pb = hc.PortBindings as Record<string, { HostIp?: string; HostPort?: string }[] | null> | undefined;
  if (pb) {
    hc.PortBindings = Object.fromEntries(
      Object.entries(pb).map(([port, list]) => [port, (list ?? []).map((b) => ({ ...b, HostIp: '127.0.0.1' }))]),
    );
  }
  hc.RestartPolicy = { Name: 'no' };
  return {
    body: {
      ...body,
      Labels: withRunLabels(body.Labels, run, { [VIBEM_LABELS.container]: 'true' }),
      HostConfig: hc,
      ...(endpoints ? { NetworkingConfig: { ...(body.NetworkingConfig as object), EndpointsConfig: endpoints } } : {}),
    },
    volumes,
  };
}

/** `POST /networks/create`: bridge only, labelled, internal when the run's egress is restricted. */
export function rewriteNetworkCreate(body: Record<string, unknown>, run: ProxyRun): Record<string, unknown> {
  const driver = String(body.Driver || 'bridge');
  if (driver !== 'bridge') throw new ProxyDenied(`network driver ${driver} is not allowed (bridge only)`);
  if (body.Options && Object.keys(body.Options as object).length) {
    throw new ProxyDenied('network driver options are not allowed');
  }
  // These reach other networks' configuration (or swarm ingress).
  if (body.ConfigFrom || body.ConfigOnly || body.Ingress)
    throw new ProxyDenied('network config sources are not allowed');
  return {
    ...body,
    Driver: 'bridge',
    Labels: withRunLabels(body.Labels, run),
    ...(run.restricted ? { Internal: true } : {}),
  };
}

/** `POST /volumes/create`: local driver without options (options can bind host paths), labelled. */
export function rewriteVolumeCreate(body: Record<string, unknown>, run: ProxyRun): Record<string, unknown> {
  const driver = String(body.Driver || 'local');
  if (driver !== 'local') throw new ProxyDenied(`volume driver ${driver} is not allowed`);
  if (body.DriverOpts && Object.keys(body.DriverOpts as object).length) {
    throw new ProxyDenied('volume driver options are not allowed (they can mount host paths)');
  }
  return { ...body, Driver: 'local', Labels: withRunLabels(body.Labels, run) };
}

/**
 * A body that is passed on unread must not be a form: the daemon merges form fields with the query parameters, which
 * are what the policy checks.
 */
export function refuseFormBody(contentType: string | undefined): void {
  if (/x-www-form-urlencoded|multipart\//i.test(contentType ?? '')) {
    throw new ProxyDenied('form-encoded request bodies are not supported; use query parameters', 415);
  }
}

/** Query of a legacy `POST /build`: labelled, never the host network, memory within the budget. */
export function rewriteBuildQuery(query: URLSearchParams, run: ProxyRun): URLSearchParams {
  const q = new URLSearchParams(query);
  const net = q.get('networkmode') ?? '';
  if (net && net !== 'default' && net !== 'bridge' && net !== 'none') {
    throw new ProxyDenied(`build networkmode ${net} is not allowed`);
  }
  let labels: Record<string, unknown>;
  try {
    labels = q.get('labels') ? (JSON.parse(q.get('labels')!) as Record<string, unknown>) : {};
  } catch {
    throw new ProxyDenied('invalid build labels', 400);
  }
  q.set('labels', JSON.stringify(withRunLabels(labels, run)));
  // The containers of build steps carry no label: a failed build must not leave its last one behind (VM-3077).
  q.set('rm', '1');
  q.set('forcerm', '1');
  const cap = run.memLimitMb * MB;
  const mem = Number(q.get('memory') ?? 0);
  q.set('memory', String(mem > 0 ? Math.min(mem, cap) : cap));
  q.set('memswap', q.get('memory')!);
  return q;
}
