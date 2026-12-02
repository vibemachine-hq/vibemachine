/**
 * Node mounts and env rules without zod (task VM-135, SPEC §4.7.2; light clients use them too): host paths and
 * variables a node passes into runs automatically, scoped to projects and/or modes. Read-only by default; a source may be `required` (a run whose node lacks it fails
 * before its container starts, with the reason) or optional (skipped when missing).
 *
 * Safety: {@link nodeMountSourceProblem} refuses sources that would hand a run the host itself, provider logins
 * (hard rule 5: `~/.claude`, `~/.codex`, the node data dir's `accounts/`) or the Docker socket (only via
 * `docker_in_run`); {@link nodeMountTargetProblem} keeps targets off the paths the run image and the node own. The node
 * repeats the source check on the resolved real path before every run (symlinks, its own data dir, home dirs holding a
 * provider login).
 */
import type { NodeRunMode } from './node-settings-meta.js';

export const NODE_MOUNT_MODES = ['ro', 'rw'] as const;
export type NodeMountMode = (typeof NODE_MOUNT_MODES)[number];

/** Limits of the lists (one node). */
export const NODE_MOUNTS_MAX = 50;
export const NODE_ENV_MAX = 100;
export const NODE_ENV_VALUE_MAX = 4096;

/** Paths the node itself mounts into every run (shown read-only in the mount list, not editable). */
export const NODE_BUILTIN_MOUNTS: readonly { target: string; mode: NodeMountMode; description: string }[] = [
  { target: '/vibem/tools', mode: 'ro', description: 'Provider CLIs and tools of the node (node data dir tools/)' },
  { target: '/vibem/cache', mode: 'rw', description: "The project's package caches (node data dir cache/<project>)" },
];

/** Exact sources that are never mounted. */
const FORBIDDEN_EXACT = new Set(['/', '/home', '/root', '/var', '/var/lib', '/var/run', '/run', '/usr', '/opt']);
/** Sources that are never mounted, nor anything below them. */
const FORBIDDEN_TREES = [
  '/etc',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/usr/bin',
  '/usr/sbin',
  '/usr/lib',
  '/var/run/docker.sock',
  '/run/docker.sock',
  '/run/containerd',
  '/var/lib/docker',
  '/var/lib/containerd',
  '/var/lib/vibemachine',
];
/** Path segments that mark a provider login or a node's account store (hard rule 5). */
const FORBIDDEN_SEGMENTS = new Set(['.claude', '.codex', '.ssh', '.gnupg', '.docker', '.config']);

/** Targets the run image and the node own: never mount over them (exact or below). */
const RESERVED_TARGET_TREES = [
  '/vibem',
  '/proc',
  '/sys',
  '/dev',
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/nix',
  '/run',
  '/var/run',
  '/tmp',
  '/home',
  '/root',
  '/workspace',
];

/** `a` equals `b` or lies below it. */
export function pathWithin(a: string, b: string): boolean {
  return a === b || (b === '/' ? a.startsWith('/') : a.startsWith(`${b}/`));
}

/** An absolute path without `.`/`..` segments, doubled or trailing slashes; null when it is not one. */
export function normalMountPath(path: string): string | null {
  if (!path.startsWith('/') || path.length > 1000 || /[\0\n\r:,]/.test(path)) return null;
  const parts = path.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.some((p) => p === '..')) return null;
  return `/${parts.join('/')}`;
}

/**
 * Why `source` may not be mounted into runs, or null. `extraForbidden` = trees the caller knows (the master's data dir,
 * the node's data dir).
 */
export function nodeMountSourceProblem(source: string, extraForbidden: readonly string[] = []): string | null {
  const p = normalMountPath(source);
  if (!p) return `source ${JSON.stringify(source)} must be an absolute path without .. (and without : or ,)`;
  if (FORBIDDEN_EXACT.has(p)) return `source ${p} is forbidden: it would hand runs a whole system tree`;
  for (const tree of [...FORBIDDEN_TREES, ...extraForbidden]) {
    if (pathWithin(p, tree)) return `source ${p} is forbidden (${tree} is never mounted into runs)`;
  }
  for (const tree of extraForbidden) {
    if (pathWithin(tree, p)) return `source ${p} is forbidden: it contains ${tree}, which is never mounted into runs`;
  }
  // `/home/<user>` (and `/root`) hold provider logins and keys: only directories below a home may be mounted.
  if (/^\/home\/[^/]+$/.test(p)) return `source ${p} is forbidden: a whole home dir holds logins (~/.claude, ~/.codex)`;
  const seg = p.split('/').find((s) => FORBIDDEN_SEGMENTS.has(s));
  if (seg) return `source ${p} is forbidden: ${seg} holds logins or keys (hard rule 5)`;
  if (/(^|\/)accounts(\/|$)/.test(p) && /vibem|vibemachine|node/i.test(p)) {
    return `source ${p} is forbidden: a node's accounts/ holds provider logins (hard rule 5)`;
  }
  return null;
}

/** Why `target` may not be a mount target in runs, or null. */
export function nodeMountTargetProblem(target: string): string | null {
  const p = normalMountPath(target);
  if (!p) return `target ${JSON.stringify(target)} must be an absolute path without .. (and without : or ,)`;
  if (p === '/' || p === '/var' || p === '/opt' || p === '/srv' || p === '/mnt' || p === '/media') {
    return `target ${p} is too broad: use a directory below it`;
  }
  for (const tree of RESERVED_TARGET_TREES) {
    if (pathWithin(p, tree)) return `target ${p} is reserved (${tree} belongs to the run image or the node)`;
  }
  return null;
}

/** Env names the node, the master or the provider CLIs set: never from a node's env list. */
const RESERVED_ENV =
  /^(VIBEM_.*|PATH|HOME|USER|LOGNAME|SHELL|PWD|HOSTNAME|TERM|LD_.*|DOCKER_.*|ANTHROPIC_.*|CLAUDE_.*|OPENAI_.*|CODEX_.*|GIT_.*|SSH_.*|HTTPS?_PROXY|NO_PROXY|https?_proxy|no_proxy)$/;

/** Why `name` may not be a node env var, or null. */
export function nodeEnvNameProblem(name: string): string | null {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) return `env name ${JSON.stringify(name)} is not a valid name`;
  if (RESERVED_ENV.test(name)) return `env name ${name} is reserved (set by VibeMachine, git or the provider CLIs)`;
  return null;
}

/** Which runs a mount or env var reaches (schema: `NodeMountScope`). */
export interface NodeMountScopeValue {
  projects?: string[] | undefined;
  modes?: NodeRunMode[] | undefined;
}

/** The run a mount or env var is matched against. */
export interface NodeScopeTarget {
  projectId: string;
  projectSlug?: string | undefined;
  mode: NodeRunMode;
}

export function nodeScopeMatches(scope: NodeMountScopeValue | undefined, target: NodeScopeTarget): boolean {
  const projects = scope?.projects ?? [];
  if (projects.length && !projects.some((p) => p === target.projectId || p === target.projectSlug)) return false;
  const modes = scope?.modes ?? [];
  return !modes.length || modes.includes(target.mode);
}

/** Human scope: `all`, `projects shop, lib · modes dev, test`. */
export function nodeScopeLabel(scope: NodeMountScopeValue | undefined): string {
  const parts: string[] = [];
  if (scope?.projects?.length) parts.push(`projects ${scope.projects.join(', ')}`);
  if (scope?.modes?.length) parts.push(`modes ${scope.modes.join(', ')}`);
  return parts.length ? parts.join(' · ') : 'all';
}

/** The next free mount id (`m<n>`). */
export function nextNodeMountId(mounts: readonly { id: string }[]): string {
  let n = 1;
  for (const m of mounts) {
    const k = /^m(\d+)$/.exec(m.id);
    if (k) n = Math.max(n, Number(k[1]) + 1);
  }
  return `m${n}`;
}

/**
 * How the node last reported a mount source (task VM-226): `present`, `missing` (with the node's reason) or
 * `unknown` (not reported yet, or an older node).
 */
export function nodeMountPresence(
  heartbeat:
    { mount_sources?: readonly { source: string; present: boolean; problem: string | null }[] } | null | undefined,
  source: string,
): { state: 'present' | 'missing' | 'unknown'; problem: string | null } {
  const r = heartbeat?.mount_sources?.find((x) => x.source === source);
  if (!r) return { state: 'unknown', problem: null };
  return r.present ? { state: 'present', problem: null } : { state: 'missing', problem: r.problem };
}
