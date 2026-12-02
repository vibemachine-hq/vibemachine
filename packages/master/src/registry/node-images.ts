/**
 * Node images in the platform registry (task VM-279, part 3 of VM-269; SPEC §17.40): `GET /registry/node-images`
 * looks up `<registry>/<ns>/vibemachine:<version>-<arch>` for amd64, arm64 and the architectures of joined nodes,
 * plus the multi-arch tag `<version>`, and combines it with the latest `node.image_build` job of each architecture:
 * building (a job is queued or running) › current (the tag exists) › failed (missing, the latest build failed) ›
 * missing; unknown when the lookup itself failed. The lookup reads with `registry.pull_secret`, else the write token,
 * else anonymously; credentials never leave the master.
 */
import type { Job, Node, NodeImageBuildResult, NodeImageJobRef, NodeImagesStatus } from '@vibem/shared';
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
  /** The master's version (the tags it builds). */
  version: () => string;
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
      throw HttpError.conflict('this master has no run image (VIBEM_RUN_IMAGE is not set)', {
        reason: 'no_run_image',
      });
    }
    const version = runTag ?? this.deps.version();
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
        repository: null,
        manifest: { image: null, state: 'unknown', error: null },
        arches: arches.map((arch) => {
          const latest = jobs.find((j) => archOf(j) === arch);
          return {
            arch,
            image: null,
            state: latest && ACTIVE.has(latest.status) ? 'building' : 'unknown',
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
    const [manifest, ...found] = await Promise.all([
      lookup(version),
      ...arches.map((arch) => lookup(`${version}-${arch}`)),
    ]);

    return {
      configured: true,
      kind: where.kind,
      reason: null,
      message: null,
      version,
      repository,
      manifest: {
        image: `${repository}:${version}`,
        state: manifest!.error ? 'unknown' : manifest!.info ? 'current' : 'missing',
        error: manifest!.error,
      },
      arches: arches.map((arch, i) => {
        const image = `${repository}:${version}-${arch}`;
        const l = found[i]!;
        const ofArch = jobs.filter((j) => archOf(j) === arch);
        const latest = ofArch[0];
        const built = ofArch.find(
          (j) => j.status === 'succeeded' && (j.result as { image?: unknown } | null)?.image === image,
        );
        const state =
          latest && ACTIVE.has(latest.status)
            ? 'building'
            : l.error
              ? 'unknown'
              : l.info
                ? 'current'
                : latest?.status === 'failed'
                  ? 'failed'
                  : 'missing';
        return {
          arch,
          image,
          state,
          digest: l.info?.digest ?? null,
          size_bytes: l.info?.size_bytes ?? null,
          error: l.error,
          built_on: built ? nodeName(built) : null,
          built_at: built?.ended_at ?? null,
          job: latest ? ref(latest) : null,
          nodes: nodesOf(arch),
        };
      }),
    };
  }
}
