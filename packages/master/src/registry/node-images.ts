/**
 * Node images in the platform registry (task VM-279, part 3 of VM-269; SPEC §17.40): `GET /registry/node-images`
 * looks up `<registry>/<ns>/vibemachine:<version>-<short sha>-<arch>` (the master's own build, VM-533) for amd64,
 * arm64 and the architectures of joined nodes, plus the multi-arch tag `<version>-<short sha>`, and combines it with
 * the latest `node.image_build` job of each architecture: building (a job is queued or running) › current (the
 * master's build is there) › older (only the moving alias `<version>-<arch>` is there, from another build — never
 * current) › failed (missing, the latest build failed) › missing; unknown when the lookup itself failed. A master
 * without a commit (from sources) has no build tag: nothing is current. The lookup reads with `registry.pull_secret`,
 * else the write token, else anonymously; credentials never leave the master.
 */
import {
  buildIdent,
  buildTag,
  parseBuildTag,
  shortCommit,
  type BuildStamp,
  type Job,
  type Node,
  type NodeImageBuildResult,
  type NodeImageJobRef,
  type NodeImagesStatus,
} from '@vibem/shared';
import { HttpError } from '../errors.js';
import type { SecretVault } from '../secrets/index.js';
import { normalArch } from '../nodes/node-image.js';
import { NODE_IMAGE_ARCHES, NODE_IMAGE_BUILD_JOB } from './node-image-build.js';
import type { RegistryService } from './service.js';
import { TagLookupError, type RegistryTagLookup, type TagInfo } from './tags.js';

export interface NodeImageStatusDeps {
  registry: Pick<RegistryService, 'locate'>;
  lookup: RegistryTagLookup;
  vault?: Pick<SecretVault, 'get' | 'reveal'>;
  nodes: { list(): Node[] };
  jobs: { list(filter: { kind: string }): Job[] };
  /** The master's build (version + commit: the tags it builds, VM-533). */
  build: () => BuildStamp;
  /** The master's run image tag (`VIBEM_RUN_IMAGE` → `prod-<sha>`, VM-314), null when it has none. */
  runTag?: () => string | null;
}

type Lookup = { info: TagInfo | null; error: string | null };

const ACTIVE = new Set(['queued', 'running']);

export class NodeImageStatus {
  constructor(private readonly deps: NodeImageStatusDeps) {}

  /**
   * Does `<registry>/<ns>/<repo>:<tag>` exist (task VM-448: a node update checks its images)? `info` null = missing;
   * `error` set when the lookup itself failed (no registry, unreachable, unauthorized).
   */
  async exists(repo: 'vibemachine' | 'vibemachine-run', tag: string): Promise<Lookup> {
    let where: ReturnType<RegistryService['locate']>;
    try {
      where = this.deps.registry.locate();
    } catch (err) {
      return { info: null, error: err instanceof Error ? err.message : String(err) };
    }
    return this.lookupIn(where, repo, tag);
  }

  private async lookupIn(where: ReturnType<RegistryService['locate']>, repo: string, tag: string): Promise<Lookup> {
    const name = `${where.namespace}/${repo}`.toLowerCase();
    const secret = [where.pullSecret, where.secret].find((s): s is string => !!s && !!this.deps.vault?.get(s));
    const password = secret ? this.deps.vault!.reveal(secret) : null;
    try {
      const info = await this.deps.lookup.manifest({
        origin: where.origin,
        name,
        tag,
        username: password !== null ? where.username : null,
        password,
      });
      return { info, error: null };
    } catch (err) {
      const message = err instanceof TagLookupError ? err.message : `lookup failed: ${(err as Error).message}`;
      // Never echo a credential back, whatever the registry or the client put in a message.
      return { info: null, error: password ? message.split(password).join('***') : message };
    }
  }

  /** `target: 'run'` (VM-314): the master's run image `vibemachine-run:<tag>` instead of the node image. */
  async status(target: 'node' | 'run' = 'node'): Promise<NodeImagesStatus> {
    const run = target === 'run';
    const runTag = run ? (this.deps.runTag?.() ?? null) : null;
    if (run && !runTag) {
      // An expected state, not an error (VM-616): 200 with the reason, so the Settings page logs no failed request.
      return {
        configured: false,
        reason: 'no_run_image',
        message: 'this master has no run image (VIBEM_RUN_IMAGE is not set)',
        version: '',
        repository: null,
        manifest: { image: null, state: 'unknown', error: null },
        arches: [],
      };
    }
    const build = this.deps.build();
    // The tag stem of the master's own build (VM-533); null = no commit: only the moving aliases can be found.
    const stem = run ? runTag! : buildTag(build);
    const version = stem ?? build.version;
    const ident = run ? undefined : buildIdent(build);
    const nodes = this.deps.nodes.list();
    const arches = [...new Set([...NODE_IMAGE_ARCHES, ...nodes.map((n) => normalArch(n.arch))])].sort();
    const byId = new Map(nodes.map((n) => [n.id, n]));
    // The newest job first (the repository's order); the arch from the result, else from the node.
    // Run image builds (`target: 'run'`, task VM-298) share the job kind: each view takes its own.
    const jobs = this.deps.jobs
      .list({ kind: NODE_IMAGE_BUILD_JOB })
      .filter((j) => ((j.params as { target?: unknown } | null)?.target === 'run') === run);
    const archOf = (j: Job): string | null => {
      const r = j.result as Partial<NodeImageBuildResult> | null;
      if (typeof r?.arch === 'string') return normalArch(r.arch);
      const n = j.node_id ? byId.get(j.node_id) : undefined;
      return n ? normalArch(n.arch) : null;
    };
    const nodeName = (j: Job): string | null => {
      const r = j.result as { node_name?: unknown } | null;
      if (typeof r?.node_name === 'string') return r.node_name;
      return (j.node_id && byId.get(j.node_id)?.name) || null;
    };
    const ref = (j: Job): NodeImageJobRef => ({
      id: j.id,
      status: j.status,
      node_id: j.node_id,
      node_name: nodeName(j),
      created_at: j.created_at,
      ended_at: j.ended_at,
      error: j.error,
    });
    const nodesOf = (arch: string) =>
      nodes.filter((n) => normalArch(n.arch) === arch).map((n) => ({ id: n.id, name: n.name }));

    let where: ReturnType<RegistryService['locate']>;
    try {
      where = this.deps.registry.locate();
    } catch (err) {
      const details = err instanceof HttpError ? (err.details as { reason?: string } | undefined) : undefined;
      if (!details?.reason) throw err;
      return {
        configured: false,
        reason: details.reason,
        message: err instanceof Error ? err.message : String(err),
        version,
        ...(ident ? { build: ident } : {}),
        repository: null,
        manifest: { image: null, state: 'unknown', error: null },
        arches: arches.map((arch) => {
          const latest = jobs.find((j) => archOf(j) === arch);
          return {
            arch,
            image: null,
            state: latest && ACTIVE.has(latest.status) ? 'building' : 'unknown',
            commit: null,
            digest: null,
            size_bytes: null,
            error: null,
            built_on: null,
            built_at: null,
            job: latest ? ref(latest) : null,
            nodes: nodesOf(arch),
          };
        }),
      };
    }

    const repo = run ? 'vibemachine-run' : 'vibemachine';
    const repository = `${where.registry}/${where.namespace}/${repo}`.toLowerCase();
    const lookup = (tag: string) => this.lookupIn(where, repo, tag);
    const none: Lookup = { info: null, error: null };
    // The master's own build first; the moving alias `<version>[-<arch>]` only where that is missing (node image).
    const [manifest, ...found] = await Promise.all([
      stem ? lookup(stem) : Promise.resolve(none),
      ...arches.map((arch) => (stem ? lookup(`${stem}-${arch}`) : Promise.resolve(none))),
    ]);
    const alias = async (l: Lookup, tag: string): Promise<Lookup | null> =>
      run || l.info || l.error ? null : lookup(tag);
    const [manifestAlias, ...aliases] = await Promise.all([
      alias(manifest!, build.version),
      ...arches.map((arch, i) => alias(found[i]!, `${build.version}-${arch}`)),
    ]);
    // The build an alias points at: the build job that pushed the same digest (its commit or its build tag).
    const commitOf = (digest: string | null | undefined): string | null => {
      if (!digest) return null;
      for (const j of jobs) {
        const r = j.result as (Partial<NodeImageBuildResult> & { commit?: unknown }) | null;
        if (j.status !== 'succeeded' || r?.digest !== digest) continue;
        if (typeof r.commit === 'string' && shortCommit(r.commit)) return shortCommit(r.commit);
        const tag = typeof r.image === 'string' ? r.image.slice(r.image.lastIndexOf(':') + 1) : '';
        const parsed = parseBuildTag(tag, build.version);
        if (parsed) return parsed.commit.slice(0, 8);
      }
      return null;
    };
    const masterCommit = run ? null : shortCommit(build.commit);

    return {
      configured: true,
      kind: where.kind,
      reason: null,
      message: null,
      version,
      ...(ident ? { build: ident } : {}),
      repository,
      manifest: (() => {
        if (manifest!.error)
          return { image: `${repository}:${version}`, state: 'unknown' as const, error: manifest!.error };
        if (manifest!.info) return { image: `${repository}:${version}`, state: 'current' as const, error: null };
        if (manifestAlias?.info) {
          return { image: `${repository}:${build.version}`, state: 'older' as const, error: null };
        }
        return {
          image: `${repository}:${version}`,
          state: manifestAlias?.error ? ('unknown' as const) : ('missing' as const),
          error: manifestAlias?.error ?? null,
        };
      })(),
      arches: arches.map((arch, i) => {
        const own = `${repository}:${version}-${arch}`;
        const l = found[i]!;
        const a = aliases[i];
        const older = !l.info && !l.error && !!a?.info;
        const image = older ? `${repository}:${build.version}-${arch}` : own;
        const info = l.info ?? (older ? a!.info : null);
        const error = l.error ?? (l.info ? null : (a?.error ?? null));
        const ofArch = jobs.filter((j) => archOf(j) === arch);
        const latest = ofArch[0];
        const built = ofArch.find((j) => {
          const r = j.result as { image?: unknown; digest?: unknown } | null;
          return (
            j.status === 'succeeded' && (r?.image === own || (older && !!info?.digest && r?.digest === info.digest))
          );
        });
        const state =
          latest && ACTIVE.has(latest.status)
            ? 'building'
            : error
              ? 'unknown'
              : l.info
                ? 'current'
                : older
                  ? 'older'
                  : latest?.status === 'failed'
                    ? 'failed'
                    : 'missing';
        return {
          arch,
          image,
          state,
          commit: l.info ? masterCommit : older ? commitOf(info?.digest) : null,
          digest: info?.digest ?? null,
          size_bytes: info?.size_bytes ?? null,
          error,
          built_on: built ? nodeName(built) : null,
          built_at: built?.ended_at ?? null,
          job: latest ? ref(latest) : null,
          nodes: nodesOf(arch),
        };
      }),
    };
  }
}
