/**
 * Prebuild of the master's node and run images for every joined architecture (task VM-553, part 3 of VM-531;
 * SPEC §17.40): right after a deploy the nodes of other architectures are still connected on the previous protocol
 * (N-1) until the next bump refuses them. Building the master commit's images on them now means the registry already
 * has the update images when a node is later refused or updated, so `node update` does not wait for a build (or fall
 * back to the build-only connection, VM-531).
 *
 * A pass looks at each architecture of a joined node that is not the master's in-process one; for the node image
 * (`vibemachine:<version>-<short sha>-<arch>`) and, when the master has `VIBEM_RUN_IMAGE`, the run image
 * (`vibemachine-run:<tag>-<arch>`) it queues a `node.image_build` job on a connected builder of that architecture
 * when the registry lacks the tag. Never for a master without a commit, never while a build of that architecture and
 * target is active, never twice for the same build (job key `prebuild:<target>:<arch>:<tag>`; one retry after a
 * failure, 30 min later), and at most one queued job per builder per pass (one build at a time on small hosts).
 * The master runs a pass shortly after it starts and then every few minutes (`registry.prebuild_node_images`, default
 * on); `POST /registry/node-images/prebuild` runs one now.
 */
import {
  buildTag,
  type BuildStamp,
  type Job,
  type Node,
  type NodeImagePrebuildItem,
  type NodeImageBuildRequest,
} from '@vibem/shared';
import { HttpError } from '../errors.js';
import { normalArch } from '../nodes/node-image.js';
import { NODE_IMAGE_BUILD_JOB } from './node-image-build.js';

/** Builds of one key: the first try and one retry. */
export const PREBUILD_MAX_ATTEMPTS = 2;
/** A failed prebuild is retried no sooner than this. */
export const PREBUILD_RETRY_AFTER_MS = 30 * 60_000;
/** The first pass after the master starts (nodes reconnect first) and the interval of the later ones. */
export const PREBUILD_FIRST_DELAY_MS = 2 * 60_000;
export const PREBUILD_INTERVAL_MS = 10 * 60_000;

const ACTIVE = new Set(['queued', 'running']);

export type PrebuildTarget = 'node' | 'run';

export interface NodeImagePrebuildDeps {
  /** Joined nodes (the arches that need images). */
  nodes: () => Node[];
  /** The master's in-process node is updated with the master, never through the registry. */
  inProcess: (nodeId: string) => boolean;
  /** Connected nodes of `arch` that can build `target` over a channel credentials may travel on. */
  builders: (arch: string, target: PrebuildTarget) => Node[];
  /** Does `<repo>:<tag>` exist in the registry? `found` null with `error` when the lookup failed. */
  exists: (repo: 'vibemachine' | 'vibemachine-run', tag: string) => Promise<{ found: boolean | null; error?: string }>;
  /** `node.image_build` jobs, newest first. */
  jobs: { list(filter: { kind: string }): Job[] };
  /** Queues a build on the node (`NodeImageBuilds.enqueue`); 409 with a reason when the setup is incomplete. */
  enqueue: (nodeId: string, body: NodeImageBuildRequest, actor: string, opts: { key: string }) => { job_id: string };
  /** The master's build: its commit names the tags (VM-533). */
  build: () => BuildStamp;
  /** The master's run image tag (`prod-<sha>`), null without `VIBEM_RUN_IMAGE`. */
  runTag: () => string | null;
  now?: () => number;
}

export interface PrebuildPass {
  /** Why nothing was looked at (no commit, no registry, …); null when the pass ran. */
  skipped: string | null;
  items: NodeImagePrebuildItem[];
}

/** The job key of one prebuild (idempotent per build, target and arch). */
export function prebuildKey(target: PrebuildTarget, arch: string, tag: string): string {
  return `prebuild:${target}:${arch}:${tag}`;
}

export class NodeImagePrebuild {
  private readonly now: () => number;
  private running: Promise<PrebuildPass> | null = null;

  constructor(private readonly deps: NodeImagePrebuildDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** One pass; concurrent callers share the pass in flight. */
  pass(actor = 'system'): Promise<PrebuildPass> {
    if (!this.running) {
      this.running = this.doPass(actor).finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  private async doPass(actor: string): Promise<PrebuildPass> {
    const stem = buildTag(this.deps.build());
    if (!stem) return { skipped: 'this master has no build commit: its images have no tag of their own', items: [] };
    const runTag = this.deps.runTag();
    const nodes = this.deps.nodes();
    const arches = [...new Set(nodes.filter((n) => !this.deps.inProcess(n.id)).map((n) => normalArch(n.arch)))].sort();
    const targets: Array<{ target: PrebuildTarget; repo: 'vibemachine' | 'vibemachine-run'; tag: string }> = [
      { target: 'node', repo: 'vibemachine', tag: stem },
      ...(runTag ? [{ target: 'run' as const, repo: 'vibemachine-run' as const, tag: runTag }] : []),
    ];
    const jobs = this.deps.jobs.list({ kind: NODE_IMAGE_BUILD_JOB });
    const busy = new Set(jobs.filter((j) => ACTIVE.has(j.status) && j.node_id).map((j) => j.node_id as string));
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const archOfJob = (j: Job) => {
      const n = j.node_id ? byId.get(j.node_id) : undefined;
      return n ? normalArch(n.arch) : null;
    };
    const items: NodeImagePrebuildItem[] = [];
    for (const { target, repo, tag } of targets) {
      for (const arch of arches) {
        const image = `${repo}:${tag}-${arch}`;
        const item = (state: NodeImagePrebuildItem['state'], extra: Partial<NodeImagePrebuildItem> = {}) =>
          items.push({ target, arch, image, state, job_id: null, node_name: null, reason: null, ...extra });
        const key = prebuildKey(target, arch, tag);
        const active = jobs.find(
          (j) =>
            ACTIVE.has(j.status) &&
            archOfJob(j) === arch &&
            ((j.params as { target?: unknown } | null)?.target === 'run') === (target === 'run'),
        );
        if (active) {
          item('building', {
            job_id: active.id,
            node_name: active.node_id ? (byId.get(active.node_id)?.name ?? null) : null,
          });
          continue;
        }
        const tries = jobs.filter((j) => j.key === key);
        const lastFailed = tries.find((j) => j.status === 'failed' || j.status === 'cancelled');
        const found = await this.deps.exists(repo, `${tag}-${arch}`);
        if (found.found === null) {
          item('unknown', { reason: found.error ?? 'the registry lookup failed' });
          continue;
        }
        if (found.found) {
          item('present');
          continue;
        }
        if (tries.some((j) => j.status === 'succeeded')) {
          // Built and pushed for this build, but gone now (a cleanup): the owner builds it by hand.
          item('failed', { reason: 'built before for this build but not in the registry now' });
          continue;
        }
        if (tries.length >= PREBUILD_MAX_ATTEMPTS) {
          item('failed', { job_id: lastFailed?.id ?? null, reason: lastFailed?.error ?? 'prebuild attempts used up' });
          continue;
        }
        if (
          lastFailed &&
          this.now() - Date.parse(lastFailed.ended_at ?? lastFailed.created_at) < PREBUILD_RETRY_AFTER_MS
        ) {
          item('failed', { job_id: lastFailed.id, reason: `retried later: ${lastFailed.error ?? 'failed'}` });
          continue;
        }
        const candidates = this.deps.builders(arch, target);
        if (!candidates.length) {
          item('no_builder', { reason: `no connected ${arch} node can build the ${target} image` });
          continue;
        }
        const free = candidates
          .filter((n) => !busy.has(n.id))
          .sort((a, b) => Number(this.deps.inProcess(a.id)) - Number(this.deps.inProcess(b.id)));
        const builder = free[0];
        if (!builder) {
          item('waiting', { reason: `every ${arch} builder is busy with another build` });
          continue;
        }
        try {
          const { job_id } = this.deps.enqueue(
            builder.id,
            { push: true, ...(target === 'run' ? { target: 'run' as const } : {}) },
            actor,
            { key },
          );
          busy.add(builder.id);
          item('queued', { job_id, node_name: builder.name });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          // The registry or the build context is not there: the same for every arch.
          if (err instanceof HttpError && err.statusCode === 409) {
            const why = (err.details as { reason?: string } | undefined)?.reason;
            if (why === 'no_source' || why === 'not_configured' || why === 'incomplete' || why === 'no_run_image') {
              item('unknown', { reason });
              continue;
            }
          }
          item('no_builder', { node_name: builder.name, reason });
        }
      }
    }
    return { skipped: null, items };
  }
}
