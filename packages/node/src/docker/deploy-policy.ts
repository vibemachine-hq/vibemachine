/**
 * Deploy-target Docker policy (VM-230): what a deployment container of a node deploy target (`deploy-targets.ts`) may
 * ask of the host's Docker daemon. Pure functions; `deploy-proxy.ts` applies them. The scope is one compose project:
 * containers, networks and volumes count as the target's when they carry its `com.docker.compose.project` label (a
 * network or volume also by its `<project>_` name, a volume also when the target lists it); listings and events are
 * filtered to that label; creates must belong to the project and stay within the target's ports, bind sources and
 * volumes. Images are shared: build (legacy, never on the host network), pull and inspect; tags written by a build or tag
 * and removed only within the target's image tags (`image_repos`, VM-232). No exec, no prune, no privileged/capabilities/devices/host namespaces.
 * With the project's registry access (task VM-208) a deploy may also push images named `<prefix><image>:<tag>`
 * (`<registry>/<namespace>/<project>-…`); the node logs those pushes and pulls in itself.
 */
import { classify, listField, ProxyDenied, refuseSystemPaths, type Route } from './proxy-policy.js';
import type { DeployTarget } from './deploy-targets.js';

export const COMPOSE_PROJECT_LABEL = 'com.docker.compose.project';

export type DeployRoute =
  | Exclude<Route, { kind: 'exec' }>
  | { kind: 'image-remove'; name: string }
  | { kind: 'image-push'; name: string }
  | { kind: 'image-tag'; name: string };

/** Container sub-resources a deploy may use (compose up/down/logs/ps; no exec, attach or archive). */
const DEPLOY_CONTAINER_ACTIONS = new Set([
  'json',
  'start',
  'stop',
  'restart',
  'kill',
  'wait',
  'logs',
  'top',
  'stats',
  'remove',
  'rename',
]);

/** Classifies a request (path without `/v1.xx`); throws ProxyDenied for anything a deploy may not do. */
export function classifyDeploy(method: string, path: string): DeployRoute {
  const m = method.toUpperCase();
  const seg = (path.replace(/\/+$/, '') || '/').split('/').filter(Boolean).map(decodeURIComponent);
  if (seg[0] === 'images' && m === 'DELETE' && seg.length >= 2)
    return { kind: 'image-remove', name: seg.slice(1).join('/') };
  if (seg[0] === 'images' && m === 'POST' && seg.length >= 3 && seg.at(-1) === 'push')
    return { kind: 'image-push', name: seg.slice(1, -1).join('/') };
  if (seg[0] === 'images' && m === 'POST' && seg.length >= 3 && seg.at(-1) === 'tag')
    return { kind: 'image-tag', name: seg.slice(1, -1).join('/') };
  const route = classify(m, path);
  if (route.kind === 'exec') throw new ProxyDenied(`${m} ${path}: exec is not allowed for deployments`);
  if (route.kind === 'container' && !DEPLOY_CONTAINER_ACTIONS.has(route.action)) {
    throw new ProxyDenied(`${m} ${path}: ${route.action} is not allowed for deployments`);
  }
  if (route.kind === 'network' && route.action !== 'inspect' && route.action !== 'remove') {
    // Connecting is how a container would join another project's network.
    throw new ProxyDenied(`${m} ${path}: network ${route.action} is not allowed for deployments`);
  }
  return route;
}

/** Whether a container's labels make it the target's. */
export function ownContainer(labels: Record<string, string> | null | undefined, t: DeployTarget): boolean {
  return labels?.[COMPOSE_PROJECT_LABEL] === t.composeProject;
}

/** Whether a network (name + labels) is the target's. */
export function ownNetwork(name: string, labels: Record<string, string> | null | undefined, t: DeployTarget): boolean {
  return labels?.[COMPOSE_PROJECT_LABEL] === t.composeProject && name.startsWith(`${t.composeProject}_`);
}

/** Whether a volume (name + labels, `null` labels = it does not exist yet) is the target's. */
export function ownVolume(name: string, labels: Record<string, string> | null | undefined, t: DeployTarget): boolean {
  const named = t.volumes.includes(name) || name.startsWith(`${t.composeProject}_`);
  if (!named) return false;
  // An existing volume of another compose project is not the target's, whatever it is called.
  const project = labels?.[COMPOSE_PROJECT_LABEL];
  return project === undefined || project === t.composeProject;
}

/** The `filters` of a listing/events narrowed to the target's compose project. */
export function deployFilters(raw: string | null, t: DeployTarget): string {
  let filters: Record<string, unknown> = {};
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) filters = parsed as Record<string, unknown>;
    } catch {
      throw new ProxyDenied('invalid filters', 400);
    }
  }
  const label = filters.label;
  const list = Array.isArray(label)
    ? label.map(String)
    : label && typeof label === 'object'
      ? Object.keys(label as Record<string, unknown>)
      : [];
  return JSON.stringify({ ...filters, label: [...list, `${COMPOSE_PROJECT_LABEL}=${t.composeProject}`] });
}

const PRIVATE_NS = new Set(['', 'private', 'shareable']);

/** Whether a host path is one of the target's bind sources (or below one). */
export function bindAllowed(source: string, t: DeployTarget): boolean {
  if (!source.startsWith('/') || source.split('/').includes('..')) return false;
  const p = source.replace(/(.)\/+$/, '$1');
  return t.binds.some((b) => p === b || p.startsWith(`${b}/`));
}

/**
 * Checks `POST /containers/create?name=<name>` of a deploy: the target's compose label and name, a memory limit,
 * published ports from the target's list, bind sources from its list, its own volumes and networks only, nothing that
 * reaches past the container. `body` is a `canonicalBody`. Returns the named volumes it mounts. Throws ProxyDenied.
 */
export function checkContainerCreate(
  body: Record<string, unknown>,
  name: string | null,
  t: DeployTarget,
  ctx: {
    volumeLabels(name: string): Record<string, string> | null;
    networkLabels(name: string): Record<string, string> | null;
  },
): { volumes: string[] } {
  const refuse = (why: string): never => {
    throw new ProxyDenied(`container create: ${why}`);
  };
  const labels = (body.Labels ?? {}) as Record<string, string>;
  if (labels[COMPOSE_PROJECT_LABEL] !== t.composeProject) {
    refuse(`deploy target ${t.name} creates containers of compose project ${t.composeProject} only`);
  }
  // Compose recreates a container as `<12 hex of the old id>_<name>` first and renames it afterwards.
  const base = (name ?? '').replace(/^[0-9a-f]{12}_/, '');
  if (!base.startsWith(`${t.composeProject}-`) && !base.startsWith(`${t.composeProject}_`)) {
    refuse(`container names of deploy target ${t.name} start with ${t.composeProject}-`);
  }
  const hc = (body.HostConfig as Record<string, unknown> | undefined) ?? {};
  if (hc.Privileged) refuse('privileged containers are not allowed');
  for (const key of ['CapAdd', 'Devices', 'DeviceCgroupRules', 'DeviceRequests', 'VolumesFrom', 'Links']) {
    if (listField(hc, key).length > 0) refuse(`${key} is not allowed`);
  }
  for (const key of ['PidMode', 'IpcMode', 'UTSMode', 'UsernsMode', 'CgroupnsMode', 'Cgroup']) {
    const v = String(hc[key] ?? '');
    if (!PRIVATE_NS.has(v)) refuse(`${key}=${v} is not allowed`);
  }
  for (const key of ['CgroupParent', 'Runtime']) if (hc[key]) refuse(`${key} is not allowed`);
  if (hc.Sysctls && Object.keys(hc.Sysctls as object).length) refuse('Sysctls are not allowed');
  const secOpt = listField(hc, 'SecurityOpt').map(String);
  if (secOpt.some((o) => !/^no-new-privileges(?:[:=]true)?$/.test(o)))
    refuse('SecurityOpt other than no-new-privileges');
  refuseSystemPaths(hc);
  if (!(Number(hc.Memory ?? 0) > 0)) refuse('every container needs a memory limit (mem_limit)');
  // Storage: the target's bind sources, its volumes, tmpfs.
  const volumes: string[] = [];
  const useSource = (source: string, bind: boolean) => {
    if (bind || source.startsWith('/')) {
      if (!bindAllowed(source, t)) refuse(`bind mount of ${source} is not in deploy target ${t.name}'s binds`);
      return;
    }
    if (!ownVolume(source, ctx.volumeLabels(source), t)) refuse(`volume ${source} is not deploy target ${t.name}'s`);
    volumes.push(source);
  };
  for (const b of listField(hc, 'Binds').map(String)) {
    const source = b.split(':')[0] ?? '';
    if (!source) refuse(`invalid bind ${b}`);
    useSource(source, false);
  }
  for (const mt of listField(hc, 'Mounts') as Record<string, unknown>[]) {
    const type = String(mt.Type ?? 'volume');
    if (type === 'tmpfs') continue;
    if (type !== 'volume' && type !== 'bind') refuse(`${type} mounts are not allowed`);
    if ((mt.VolumeOptions as { DriverConfig?: unknown } | undefined)?.DriverConfig) {
      refuse('volume driver options are not allowed');
    }
    const source = String(mt.Source ?? '');
    if (source) useSource(source, type === 'bind');
  }
  // Networks: the default bridge, none, or the project's own.
  const netOk = (n: string) =>
    n === '' || n === 'default' || n === 'bridge' || n === 'none' || ownNetwork(n, ctx.networkLabels(n), t);
  const mode = String(hc.NetworkMode ?? '');
  if (!netOk(mode)) refuse(`network ${mode} is not deploy target ${t.name}'s`);
  const ep = (body.NetworkingConfig as { EndpointsConfig?: Record<string, unknown> } | undefined)?.EndpointsConfig;
  for (const n of Object.keys(ep ?? {})) if (!netOk(n)) refuse(`network ${n} is not deploy target ${t.name}'s`);
  // Ports: only the target's host ports, never "publish all" (random ports on every interface).
  if (hc.PublishAllPorts) refuse('publish all ports is not allowed');
  const pb = (hc.PortBindings ?? {}) as Record<string, { HostIp?: string; HostPort?: string }[] | null>;
  for (const [port, list] of Object.entries(pb)) {
    for (const b of list ?? []) {
      const host = Number(b.HostPort ?? '');
      if (!Number.isInteger(host) || !t.ports.includes(host)) {
        refuse(`host port ${b.HostPort || '(random)'} for ${port} is not in deploy target ${t.name}'s ports`);
      }
    }
  }
  return { volumes };
}

/** `POST /networks/create`: a bridge network of the project (compose names it `<project>_<name>` and labels it). */
export function checkNetworkCreate(body: Record<string, unknown>, t: DeployTarget): void {
  const name = String(body.Name ?? '');
  if (!ownNetwork(name, (body.Labels ?? {}) as Record<string, string>, t)) {
    throw new ProxyDenied(`network create: deploy target ${t.name} creates ${t.composeProject}_* networks only`);
  }
  const driver = String(body.Driver || 'bridge');
  if (driver !== 'bridge') throw new ProxyDenied(`network driver ${driver} is not allowed (bridge only)`);
  if (body.Options && Object.keys(body.Options as object).length) {
    throw new ProxyDenied('network driver options are not allowed');
  }
  if (body.ConfigFrom || body.ConfigOnly || body.Ingress) {
    throw new ProxyDenied('network config sources are not allowed');
  }
}

/** `POST /volumes/create`: one of the target's volumes, local driver without options (options can bind host paths). */
export function checkVolumeCreate(body: Record<string, unknown>, t: DeployTarget): void {
  const name = String(body.Name ?? '');
  if (!name || !ownVolume(name, (body.Labels ?? {}) as Record<string, string>, t)) {
    throw new ProxyDenied(`volume create: ${name || '(anonymous)'} is not deploy target ${t.name}'s`);
  }
  const driver = String(body.Driver || 'local');
  if (driver !== 'local') throw new ProxyDenied(`volume driver ${driver} is not allowed`);
  if (body.DriverOpts && Object.keys(body.DriverOpts as object).length) {
    throw new ProxyDenied('volume driver options are not allowed (they can mount host paths)');
  }
}

/** Docker Hub's long form (`docker.io/library/x`, as the CLI sends `docker tag` targets) → the short one (`x`). */
function shortRepo(repo: string): string {
  return repo.replace(/^(?:docker\.io|index\.docker\.io)\//, '').replace(/^library\/(?=[^/]+$)/, '');
}

/** Splits an image reference into repository and tag (`latest` when it names none; null for ids and digests). */
export function imageRefParts(ref: string): { repo: string; tag: string } | null {
  if (!ref || ref.includes('@') || /^(sha256:)?[0-9a-f]{12,64}$/.test(ref)) return null;
  const m = /^(.*?)(?::([^/:]+))?$/.exec(ref);
  if (!m?.[1]) return null;
  return { repo: shortRepo(m[1]), tag: m[2] ?? 'latest' };
}

/**
 * Whether a deploy target may write (build `-t`, tag) or remove the tag `ref` (VM-232): its `image_repos` entries are
 * a repository (every tag) or `<repository>:<tag prefix>*` (e.g. `vibemachine:deploy-*`, so dev never touches
 * `vibemachine:prod-*`).
 */
export function imageTagAllowed(ref: string, t: DeployTarget): boolean {
  const parts = imageRefParts(ref);
  if (!parts) return false;
  return t.imageRepos.some((entry) => {
    const star = /^(.*):([^/:]*)\*$/.exec(entry);
    if (!star) return shortRepo(entry) === parts.repo;
    return shortRepo(star[1]!) === parts.repo && parts.tag.startsWith(star[2]!);
  });
}

/** Query of a legacy `POST /build`: never on the host network; every `t` a tag of the target's image repositories. */
export function checkBuildQuery(q: URLSearchParams, t: DeployTarget): void {
  const net = q.get('networkmode') ?? '';
  if (net && net !== 'default' && net !== 'bridge' && net !== 'none') {
    throw new ProxyDenied(`build networkmode ${net} is not allowed`);
  }
  for (const tag of q.getAll('t')) {
    if (!imageTagAllowed(tag, t)) {
      throw new ProxyDenied(`build tag ${tag} is not in deploy target ${t.name}'s image_repos`);
    }
  }
}

/** `POST /images/<ref>/tag?repo=…&tag=…`: the new tag must be one of the target's. */
export function checkImageTag(q: URLSearchParams, t: DeployTarget): void {
  const repo = q.get('repo') ?? '';
  const ref = `${repo}:${q.get('tag') || 'latest'}`;
  if (!repo || !imageTagAllowed(ref, t)) {
    throw new ProxyDenied(`image tag ${ref} is not in deploy target ${t.name}'s image_repos`);
  }
}

/** `DELETE /images/<ref>`: a tag of one of the target's image repositories (not an id: ids reach every repo). */
export function checkImageRemove(ref: string, t: DeployTarget): void {
  if (!/:[^/:]+$/.test(ref) || !imageTagAllowed(ref, t)) {
    throw new ProxyDenied(`image remove: ${ref} is not a tag of deploy target ${t.name}'s image repositories`);
  }
}

/** Whether `ref` (with or without tag/digest) is one of the project's registry images `<prefix>…` (task VM-208). */
export function inRegistryPrefix(ref: string, prefix: string | undefined): boolean {
  if (!prefix) return false;
  // The docker CLI names Docker Hub's images without the host (`team/web-api`, VM-2393).
  if (prefix.startsWith('docker.io/')) return inRegistryPrefix(shortRepo(ref), shortRepo(prefix));
  const name = ref.toLowerCase();
  return name.startsWith(prefix) && /^[a-z0-9][a-z0-9._-]*([:@].+)?$/.test(name.slice(prefix.length));
}

/** A push only to the project's registry images (task VM-208); anything else stays the node's. */
export function checkImagePush(name: string, prefix: string | undefined): void {
  if (!prefix) {
    throw new ProxyDenied(
      `image push: ${name}: no container registry is configured for this project (Settings › Registry)`,
    );
  }
  if (!inRegistryPrefix(name, prefix)) {
    throw new ProxyDenied(`image push: ${name} is not one of the project's registry images (${prefix}<image>:<tag>)`);
  }
}
