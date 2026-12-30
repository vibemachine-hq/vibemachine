/**
 * Node mounts and env (task VM-135, SPEC §4.7.2): the lists' changes (validated, forbidden sources refused with 400)
 * and what of them reaches a run (scope match). The rw confirmation of controller calls is the route's `destructive`
 * flag (confirmations service); the node re-checks every source before a run.
 */
import {
  NODE_ENV_MAX,
  NODE_MOUNTS_MAX,
  NodeEnvInput,
  NodeMountInput,
  nextNodeMountId,
  nodeEnvNameProblem,
  nodeMountSourceProblem,
  nodeMountTargetProblem,
  normalMountPath,
  nodeScopeMatches,
  pathWithin,
  PROJECT_FILES_PROTOCOL,
  type Node,
  type NodeEnvVar,
  type NodeMount,
  type NodeMountScope,
  type NodeRunStartMessage,
  type NodeScopeTarget,
} from '@vibem/shared';
import { HttpError } from '../errors.js';

function cleanScope(scope: NodeMountScope | undefined): NodeMountScope {
  const out: NodeMountScope = {};
  const projects = [...new Set(scope?.projects ?? [])];
  const modes = [...new Set(scope?.modes ?? [])];
  if (projects.length) out.projects = projects;
  if (modes.length) out.modes = modes;
  return out;
}

/** The node's mounts with `raw` added; 400 for a forbidden source/target or a target that is taken. */
export function withMount(
  mounts: readonly NodeMount[],
  raw: unknown,
  extraForbidden: readonly string[] = [],
): { mounts: NodeMount[]; added: NodeMount } {
  const parsed = NodeMountInput.safeParse(raw);
  if (!parsed.success) {
    throw HttpError.badRequest(parsed.error.issues[0]?.message ?? 'invalid mount', {
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  const input = parsed.data;
  const problem =
    nodeMountSourceProblem(input.source, extraForbidden) ?? nodeMountTargetProblem(input.target ?? input.source);
  if (problem) throw HttpError.badRequest(problem);
  const source = normalMountPath(input.source)!;
  const target = normalMountPath(input.target ?? input.source)!;
  if (mounts.length >= NODE_MOUNTS_MAX) throw HttpError.badRequest(`a node has at most ${NODE_MOUNTS_MAX} mounts`);
  const clash = mounts.find((m) => pathWithin(target, m.target) || pathWithin(m.target, target));
  if (clash) throw HttpError.conflict(`target ${target} overlaps mount ${clash.id} (${clash.target})`);
  const added: NodeMount = {
    id: nextNodeMountId(mounts),
    source,
    target,
    mode: input.mode,
    scope: cleanScope(input.scope),
    required: input.required,
    ...(input.description ? { description: input.description } : {}),
  };
  return { mounts: [...mounts, added], added };
}

/** The node's mounts without the one named by id, target or source; 404 when none matches. */
export function withoutMount(mounts: readonly NodeMount[], ref: string): { mounts: NodeMount[]; removed: NodeMount } {
  const path = normalMountPath(ref);
  const removed =
    mounts.find((m) => m.id === ref) ??
    mounts.find((m) => m.target === path) ??
    (path ? mounts.filter((m) => m.source === path) : []).at(0);
  if (!removed) throw HttpError.notFound(`no mount ${ref} on this node`);
  return { mounts: mounts.filter((m) => m !== removed), removed };
}

/** The node's env with `name` set (replaced when present); 400 for a reserved/invalid name or input. */
export function withEnv(
  env: readonly NodeEnvVar[],
  name: string,
  raw: unknown,
): { env: NodeEnvVar[]; set: NodeEnvVar } {
  const problem = nodeEnvNameProblem(name);
  if (problem) throw HttpError.badRequest(problem);
  const parsed = NodeEnvInput.safeParse(raw);
  if (!parsed.success) throw HttpError.badRequest(parsed.error.issues[0]?.message ?? 'invalid env var');
  const set: NodeEnvVar = {
    name,
    ...(parsed.data.secret !== undefined ? { secret: parsed.data.secret } : { value: parsed.data.value ?? '' }),
    scope: cleanScope(parsed.data.scope),
  };
  const rest = env.filter((e) => e.name !== name);
  if (rest.length >= NODE_ENV_MAX) throw HttpError.badRequest(`a node has at most ${NODE_ENV_MAX} env vars`);
  return { env: [...rest, set].sort((a, b) => a.name.localeCompare(b.name)), set };
}

export function withoutEnv(env: readonly NodeEnvVar[], name: string): { env: NodeEnvVar[]; removed: NodeEnvVar } {
  const removed = env.find((e) => e.name === name);
  if (!removed) throw HttpError.notFound(`no env var ${name} on this node`);
  return { env: env.filter((e) => e !== removed), removed };
}

type Payload = NodeRunStartMessage['run'];

/** What of the node's mounts and plain env reaches a run of `target`, as start-message fields plus the stamp. */
export function runNodeMounts(
  node: { mounts?: readonly NodeMount[] | undefined; env?: readonly NodeEnvVar[] | undefined },
  target: NodeScopeTarget,
): {
  node_mounts?: NonNullable<Payload['node_mounts']>;
  node_env?: NonNullable<Payload['node_env']>;
  /** Env names backed by vault secrets (resolved with `secrets.request`). */
  secret_env: { name: string; secret: string }[];
  stamp: { node_mounts?: { source: string; target: string; mode: 'ro' | 'rw' }[]; node_env?: string[] };
} {
  const mounts = (node.mounts ?? []).filter((m) => nodeScopeMatches(m.scope, target));
  const env = (node.env ?? []).filter((e) => nodeScopeMatches(e.scope, target));
  const plain: Record<string, string> = {};
  const secret_env: { name: string; secret: string }[] = [];
  for (const e of env) {
    if (e.secret) secret_env.push({ name: e.name, secret: e.secret });
    else plain[e.name] = e.value ?? '';
  }
  return {
    ...(mounts.length
      ? {
          node_mounts: mounts.map((m) => ({
            source: m.source,
            target: m.target,
            readonly: m.mode !== 'rw',
            required: m.required,
          })),
        }
      : {}),
    ...(Object.keys(plain).length ? { node_env: plain } : {}),
    secret_env,
    stamp: {
      ...(mounts.length
        ? { node_mounts: mounts.map((m) => ({ source: m.source, target: m.target, mode: m.mode })) }
        : {}),
      ...(env.length ? { node_env: env.map((e) => e.name) } : {}),
    },
  };
}

/** Placement (VM-3075): a node too old to bring the project's files gets no run of a project that has some. */
export function projectFilesRefusal(hasFiles: boolean, protocol: number | null): string | null {
  if (!hasFiles || protocol === null || protocol >= PROJECT_FILES_PROTOCOL) return null;
  return (
    `the project has files, which this node's version cannot fetch ` +
    `(protocol ${protocol} < ${PROJECT_FILES_PROTOCOL}); update the node`
  );
}

/** Forbidden-tree check for stored mounts too (a master data dir configured later): kept as a helper. */
export function mountSourceStillAllowed(m: NodeMount, extraForbidden: readonly string[]): boolean {
  return nodeMountSourceProblem(m.source, extraForbidden) === null && nodeMountTargetProblem(m.target) === null;
}

/**
 * Placement (task VM-226): the first required mount of the run's scope whose source the node reported missing in its
 * last heartbeat (`mount_sources`), as the node's refusal line; null when none is (or the node never reported).
 */
export function requiredMountRefusal(
  node: Pick<Node, 'mounts' | 'last_heartbeat'>,
  target: NodeScopeTarget,
): string | null {
  const reported = node.last_heartbeat?.mount_sources;
  if (!reported?.length) return null;
  const byPath = new Map(reported.map((r) => [r.source, r]));
  for (const m of node.mounts ?? []) {
    if (!m.required || !nodeScopeMatches(m.scope, target)) continue;
    const seen = byPath.get(m.source);
    if (seen && !seen.present) return `required mount ${m.source} missing (${seen.problem ?? 'not present'})`;
  }
  return null;
}
