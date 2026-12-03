/**
 * Node image build job (task VM-277, part 1 of VM-269; SPEC §17.40): a master job `node.image_build` asks a chosen
 * node to build `images/vibemachine` natively from the master's own build context (`GET /api/v1/nodes/source.tar.gz`
 * with its node token) and push `<registry>/<ns>/vibemachine:<version>-<short sha>-<arch>` (the master's commit,
 * VM-533; `<version>-<arch>` without one) to the platform registry; the master then points the moving aliases
 * `<version>-<arch>` and `latest-<arch>` at it and writes the multi-arch manifest `<version>-<short sha>` (aliases
 * `<version>`, `latest`) once every architecture's image of that commit is there. The write token comes from the vault
 * when the job runs and travels only to the node over TLS or loopback. Node progress lines become job log lines.
 */
import type { NodeImageBuildResult } from '@vibem/shared';
import {
  IMAGE_BUILD_PROTOCOL,
  buildIdent,
  buildTag,
  nodeImageTags,
  type JsonObject,
  type Node,
  type NodeImageBuildRequest,
  VERSION,
} from '@vibem/shared';
import { HttpError } from '../errors.js';
import type { JobContext, JobRunner, JobService } from '../jobs/service.js';
import type { ImageBuildInput } from '../nodes/service.js';
import type { SecretVault } from '../secrets/index.js';
import type { RegistryManifestLists } from './manifest-list.js';
import type { RegistryService } from './service.js';

export const NODE_IMAGE_BUILD_JOB = 'node.image_build';
/** Architectures the multi-arch manifest needs by default (the ones VibeMachine builds images for). */
export const NODE_IMAGE_ARCHES = ['amd64', 'arm64'] as const;

/** `job.params` of a node image build. */
export interface NodeImageBuildParams {
  node_id: string;
  push: boolean;
  manifest: boolean;
  arches: string[];
  /** `run` (task VM-298): the master's run image instead of the node image; absent = node. */
  target?: 'run';
  /** Over the node's build-only connection (task VM-531: refused for its protocol, building its own update). */
  build_only?: boolean;
}

/** First protocol whose `image.build` knows `target: 'run'` (task VM-298). */
export const RUN_IMAGE_BUILD_PROTOCOL = 31;

/** `vibemachine-run:prod-<sha>` → `prod-<sha>` (no tag = `latest`): the tag of the run image in the registry. */
export function runImageTag(image: string): string {
  const name = image.replace(/@.*$/, '').split('/').at(-1) ?? image;
  const at = name.lastIndexOf(':');
  return at >= 0 ? name.slice(at + 1) : 'latest';
}

export interface NodeImageBuildDeps {
  registry: Pick<RegistryService, 'location' | 'target' | 'nodeFor'> &
    Partial<Pick<RegistryService, 'password' | 'locate'>>;
  nodes: {
    imageBuild(
      nodeId: string,
      input: ImageBuildInput,
      opts: { onProgress?: (percent: number | null, lines: string[]) => void; signal?: AbortSignal },
    ): Promise<NodeImageBuildResult>;
  };
  vault?: Pick<SecretVault, 'reveal'>;
  /** The master's build context on disk, or null (`VIBEM_NODE_SOURCE_TARBALL`, `/app/node-source.tar.gz`). */
  sourceTarball: () => string | null;
  /** Version and commit of the image (the master's own). */
  build: { version?: string; commit: string | null; dirty?: boolean | null };
  /**
   * The node of an open build-only connection (task VM-531), checked like `registry.nodeFor` (protocol, a secure
   * channel when credentials travel); 409 otherwise.
   */
  buildOnlyNode?: (nodeId: string, opts: { minProto: number; what: string; credentials: boolean }) => Node;
  /** The master's own run image (`VIBEM_RUN_IMAGE`, task VM-298): `target: 'run'` builds and pushes its tag. */
  runImage?: string;
  /**
   * Writes the multi-arch manifest on the master (VM-456) with the registry's origin from `registry.locate`. Without
   * it the node pushes the manifest itself (`manifest_arches`), as before.
   */
  manifestLists?: RegistryManifestLists;
}

const conflict = (message: string, reason: string) => HttpError.conflict(message, { reason });

export class NodeImageBuilds {
  constructor(private readonly deps: NodeImageBuildDeps) {}

  private get version(): string {
    return this.deps.build.version ?? VERSION;
  }

  /** The master's build with its version (VM-533). */
  private get stamp() {
    return { version: this.version, commit: this.deps.build.commit, dirty: this.deps.build.dirty ?? null };
  }

  /** The tag stem of node images of the master's build: `<version>-<short sha>`, the bare version without a commit. */
  nodeTag(): string {
    return buildTag(this.stamp) ?? this.version;
  }

  /**
   * The image repository without tag: `<registry>/<namespace>/vibemachine` (lower case, as Docker requires), or
   * `…/vibemachine-run` for the run image (task VM-298).
   */
  repository(target?: 'run'): string {
    const where = this.deps.registry.location();
    return `${where.registry}/${where.namespace}/vibemachine${target === 'run' ? '-run' : ''}`.toLowerCase();
  }

  /**
   * Checks everything a build needs before it is queued: the build context, the registry setting (with a token when
   * pushing) and the node (connected, protocol 30+, a secure channel when the token travels). 409 with a reason.
   */
  prepare(nodeRef: string, body: NodeImageBuildRequest): { node: Node; params: NodeImageBuildParams } {
    if (!this.deps.sourceTarball()) {
      throw conflict(
        'this master has no build context to send (it does not run from its image; set VIBEM_NODE_SOURCE_TARBALL)',
        'no_source',
      );
    }
    const run = body.target === 'run';
    if (run && !this.deps.runImage) {
      throw conflict(
        'this master has no run image to build (VIBEM_RUN_IMAGE is not set): it would not tell nodes which one to run',
        'no_run_image',
      );
    }
    const push = body.push ?? true;
    if (push) this.deps.registry.target();
    else this.deps.registry.location();
    const node = this.deps.registry.nodeFor(nodeRef, {
      minProto: run ? RUN_IMAGE_BUILD_PROTOCOL : IMAGE_BUILD_PROTOCOL,
      what: run ? 'build run images' : 'build node images',
      credentials: push,
    });
    const arches = [...new Set(body.arches ?? NODE_IMAGE_ARCHES)];
    return {
      node,
      params: {
        node_id: node.id,
        push,
        manifest: push && (body.manifest ?? true),
        arches,
        ...(run ? { target: 'run' as const } : {}),
      },
    };
  }

  /** `POST /nodes/:id/image-build`: queues the job (one at a time per node; idempotent by `key` when given). */
  enqueue(jobs: JobService, nodeRef: string, body: NodeImageBuildRequest, actor: string, opts: { key?: string } = {}) {
    const { node, params } = this.prepare(nodeRef, body);
    const { job } = jobs.enqueue(
      {
        kind: NODE_IMAGE_BUILD_JOB,
        // The prebuild after a deploy (VM-553) keys its jobs by build, target and arch.
        ...(opts.key ? { key: opts.key } : {}),
        scope: 'node',
        node_id: node.id,
        params: params as unknown as JsonObject,
        max_attempts: 1,
        created_by: actor,
      },
      { reuseActive: true },
    );
    return { job_id: job.id, job };
  }

  /** The master-side manifest writer with the registry's location, when this master has one (VM-456). */
  private masterManifests() {
    const { manifestLists } = this.deps;
    const locate = this.deps.registry.locate?.bind(this.deps.registry);
    return manifestLists && locate ? { manifests: manifestLists, locate } : null;
  }

  /** The job runner: resolves the registry and token now, sends `image.build` and relays the node's progress. */
  runner(): JobRunner {
    return async (ctx: JobContext) => {
      const p = ctx.params as unknown as NodeImageBuildParams;
      const fail = (err: unknown): never => {
        if (ctx.signal.aborted) throw err;
        throw new Error(err instanceof Error ? err.message : String(err));
      };
      const run = p.target === 'run';
      let input: ImageBuildInput;
      let node: Node;
      try {
        if (!this.deps.sourceTarball()) throw new Error('this master has no build context to send');
        const where = this.deps.registry.location();
        let username: string | null = null;
        let password: string | null = null;
        if (p.push) {
          const target = this.deps.registry.target();
          username = target.username;
          if (target.kind === 'builtin' && this.deps.registry.password) {
            // A token the master signs for this build: push of the node and run image repositories, 3 h (VM-292).
            password = this.deps.registry.password(target, {
              sub: `image-build:${p.node_id}`,
              repos: ['vibemachine', 'vibemachine-run'],
              ttlMs: 3 * 3_600_000,
            });
          } else {
            if (!this.deps.vault) throw new Error('the secrets vault is not available on this master');
            password = this.deps.vault.reveal(target.secret);
          }
        }
        if (run && !this.deps.runImage) throw new Error('this master has no run image to build (VIBEM_RUN_IMAGE)');
        const want = {
          minProto: run ? RUN_IMAGE_BUILD_PROTOCOL : IMAGE_BUILD_PROTOCOL,
          what: run ? 'build run images' : 'build node images',
          credentials: password !== null,
        };
        if (p.build_only && !this.deps.buildOnlyNode) throw new Error('build-only connections are not available');
        node = p.build_only ? this.deps.buildOnlyNode!(p.node_id, want) : this.deps.registry.nodeFor(p.node_id, want);
        input = {
          image: this.repository(p.target),
          // The run image is tagged like the master's own (`prod-<sha>`), so nodes find exactly that one (VM-298);
          // the node image by the master's commit (`<version>-<short sha>`, VM-533).
          version: run ? runImageTag(this.deps.runImage!) : this.nodeTag(),
          build_version: buildIdent(this.stamp),
          dirty: this.stamp.dirty === true,
          ...(run ? { target: 'run' as const } : {}),
          commit:
            this.deps.build.commit && /^[A-Za-z0-9._/-]{1,100}$/.test(this.deps.build.commit)
              ? this.deps.build.commit
              : '',
          push: p.push,
          registry: where.registry,
          username,
          password,
          // The master writes the manifest itself when it can (VM-456); older setups let the node do it.
          manifest_arches: p.push && p.manifest && !this.masterManifests() ? p.arches : null,
        };
      } catch (err) {
        return fail(err);
      }
      ctx.log(
        `node ${node.name}: building ${input.image}:${input.version}-<arch>${p.push ? ` and pushing to ${input.registry}` : ''}`,
      );
      ctx.progress(0, `building on ${node.name}`);
      let result: NodeImageBuildResult;
      try {
        result = await this.deps.nodes.imageBuild(node.id, input, {
          signal: ctx.signal,
          onProgress: (percent, lines) => {
            for (const line of lines) ctx.log(line);
            if (percent !== null) ctx.progress(percent, lines.at(-1));
          },
        });
      } catch (err) {
        return fail(err);
      }
      const lists = this.masterManifests();
      // Moving aliases of the node image (VM-533): `<version>-<arch>` and `latest-<arch>` now name this build.
      const aliases: string[] = [];
      if (lists?.manifests.retag && result.pushed && !run) {
        const where = lists.locate();
        const name = input.image.slice(input.image.indexOf('/') + 1);
        const from = `${input.version}-${result.arch}`;
        const to = nodeImageTags(this.stamp, result.arch).aliases.filter((t) => t !== from);
        const r = await lists.manifests.retag({
          origin: where.origin,
          name,
          from,
          to,
          username: input.username,
          password: input.password,
        });
        if (r.status === 'pushed') aliases.push(...to.map((t) => `${input.image}:${t}`));
        ctx.log(r.status === 'pushed' ? `aliases ${to.join(', ')} → ${from}` : `aliases ${to.join(', ')}: ${r.reason}`);
      }
      if (lists && p.push && p.manifest) {
        if (!result.pushed) {
          result.manifest = { status: 'skipped', image: null, reason: 'the image was not pushed' };
        } else {
          const where = lists.locate();
          const list = `${input.image}:${input.version}`;
          const name = input.image.slice(input.image.indexOf('/') + 1);
          const arches = [...new Set([...p.arches, result.arch])];
          ctx.progress(97, `manifest ${list}`);
          const r = await lists.manifests.push({
            origin: where.origin,
            name,
            version: input.version,
            arches,
            username: input.username,
            password: input.password,
          });
          result.manifest = { status: r.status, image: list, reason: r.reason };
          ctx.log(
            r.status === 'pushed'
              ? `pushed manifest ${list} (${arches.sort().join(', ')}; ${r.digest})`
              : `manifest ${list} ${r.status}: ${r.reason}`,
          );
          // The multi-arch aliases (VM-533): `<version>` and `latest` follow the newest complete build.
          if (r.status === 'pushed' && !run && lists.manifests.retag) {
            const to = [this.version, 'latest'].filter((t) => t !== input.version);
            const a = await lists.manifests.retag({
              origin: where.origin,
              name,
              from: input.version,
              to,
              username: input.username,
              password: input.password,
            });
            if (a.status === 'pushed') aliases.push(...to.map((t) => `${input.image}:${t}`));
            else ctx.log(`manifest aliases ${to.join(', ')}: ${a.reason}`);
          }
        }
      }
      ctx.log(
        `${result.pushed ? 'pushed' : 'built'} ${result.image}` +
          (result.manifest.status === 'not_requested'
            ? ''
            : `; manifest ${result.manifest.status}${result.manifest.reason ? `: ${result.manifest.reason}` : ''}`),
      );
      // The commit it was built from: node auto-update takes a pushed image of the master's own build (VM-438).
      return {
        ...result,
        node_id: node.id,
        node_name: node.name,
        registry: input.registry,
        commit: input.commit || null,
        // The moving aliases now naming this build (VM-533).
        aliases,
      } as unknown as JsonObject;
    };
  }
}
