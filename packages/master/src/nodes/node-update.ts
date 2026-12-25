/**
 * Manual node update (task VM-448, the update part of VM-5; SPEC §4.7.0): the owner moves a node to the master's own
 * image — `POST /nodes/:id/image-update` / `vibem node update <node>` → job `node.update`:
 *
 *   images   the published refs the master itself runs (VM-1333, VM-1581): `VIBEM_IMAGE` (multi-arch,
 *            `ghcr.io/vibemachine-hq/vibemachine:v<x>@sha256:…`) and `VIBEM_RUN_IMAGE`, pulled anonymously by the node.
 *            Nothing is ever built: a master on a local (unpublished) build refuses the update (`local_build`), its
 *            nodes are updated with the deploy scripts;
 *   drain    the node is cordoned and the job waits for its active runs to end (`force` does not wait);
 *   swap     a connected node gets `node.self_update` (with the run image); a node the master refuses for a protocol
 *            mismatch (4426) gets the update offer on the `error` before its next close — the protocol-independent
 *            path (`NodeUpdateOffer`), since its restart policy brings it back within a minute;
 *   verify   the job waits for a new hello on the master's protocol (and build), then runs the smoke: protocol,
 *            build, Docker (a fresh inventory), the master's run image on the node, a tiny hello run without a
 *            provider (`node.smoke_run`, VM-468), GPU/KVM devices it had before;
 *   finish   the node keeps its old container until the smoke passed (VM-465): confirmed → removed; a failed smoke
 *            restores it, and the failed container's last log lines go into the failure item (VM-468);
 *   report   audit event `node.update {from, to, images, result}`, an inbox item (type `node`) with the outcome, and
 *            the node back to ready on success.
 *
 * The master's in-process node runs the master's own image: a no-op.
 *
 * Automatic updates (VM-1593, channel `follow_master`) queue the same job ({@link NodeUpdates.enqueueAuto}, params
 * `auto: true`): a success is a line of the updates digest instead of an inbox item; a failure is one item for the node
 * and that build ("Automatic update of <node> to <version> failed"), which the auto-updater does not retry. Every job
 * records the master build it aimed at (`target_commit`).
 */
import {
  JOB_TERMINAL,
  NODE_UPDATE_LOG_TAIL,
  NODE_UPDATE_OFFER_VERSION,
  NODE_UPDATE_WAITING_PERCENT,
  PROTOCOL_VERSION,
  imageMatchesRef,
  publishedImage,
  type Device,
  type Job,
  type JsonObject,
  type Node,
  type Run,
  type NodeSmokeRunResult,
  type NodeUpdateCheck,
  type NodeUpdateOffer,
  type NodeUpdateRequest,
  type NodeUpdateResult,
  type NodeUpdateState,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { JobContext, JobRunner, JobService } from '../jobs/service.js';
import { sameCommit, sameVersion, type MasterBuild } from './auto-update.js';
import type { NodeService, ProtocolMismatch } from './service.js';
import type { UpdateDigest } from '../updates/digest.js';

export const NODE_UPDATE_JOB = 'node.update';
/** The node must have picked up the offer / come back on the new image within this time. */
export const NODE_UPDATE_OFFER_WAIT_MS = 20 * 60_000;
export const NODE_UPDATE_RECONNECT_MS = 10 * 60_000;
/** Running runs may take this long to finish before the update gives up (without `force`). */
export const NODE_UPDATE_DRAIN_MAX_MS = 6 * 3_600_000;
/** After the reconnect, the first heartbeat (devices) is awaited this long. */
const DEVICES_WAIT_MS = 45_000;

/** `vibemachine-run:prod-<sha>` → `prod-<sha>` (no tag = `latest`): the run image's tag. */
export function runImageTag(image: string): string {
  const name = image.replace(/@.*$/, '').split('/').at(-1) ?? image;
  const at = name.lastIndexOf(':');
  return at >= 0 ? name.slice(at + 1) : 'latest';
}

/** Why a master on a local build updates no node (VM-1581): the 409 message and the job's failure. */
export const LOCAL_BUILD_MESSAGE =
  'this master runs a local build, not a published image (VIBEM_IMAGE is not a registry ref like ' +
  'ghcr.io/vibemachine-hq/vibemachine:v<version>@sha256:…): node updates only pull the published images the master ' +
  'runs, nothing is built — update the nodes of a dev build with the deploy scripts';

const short = (commit: string | null | undefined) => (commit ? commit.slice(0, 8) : null);

/** `0.4.0 (5ff28402, protocol 33)`; parts that are unknown are left out. */
export function buildLabel(b: { version: string; commit?: string | null; proto?: number | null }): string {
  const parts = [short(b.commit), b.proto ? `protocol ${b.proto}` : null].filter(Boolean);
  return parts.length ? `${b.version} (${parts.join(', ')})` : b.version;
}

export interface UpdateOfferInput {
  node: Pick<Node, 'vibem_version'>;
  /** Connected with a hello; null otherwise. */
  live: { proto: number; commit: string | null; in_process: boolean } | null;
  mismatch: ProtocolMismatch | null;
  master: MasterBuild;
  /** The master's `VIBEM_RUN_IMAGE` (null = none: the run image is not part of updates). */
  runImage: string | null;
  /**
   * The node's run images from its last inventory: tags of images with the `vibem.run-image` label (`prod-<sha>`)
   * and whether the master's own run image is among its images; null = no inventory.
   */
  runImages: { tags: string[]; hasMaster: boolean } | null;
  /** The latest `node.update` job of the node. */
  job: Pick<Job, 'id' | 'status' | 'created_at' | 'ended_at'> | null;
  /** The master runs published images (VM-1581); false = a local build: nothing to update to. Default true. */
  published?: boolean;
}

/** Whether `POST /nodes/:id/image-update` has something to do (pure, task VM-448). */
export function updateOffer(input: UpdateOfferInput): NodeUpdateState {
  const { live, mismatch, master } = input;
  const to = buildLabel({ version: master.version, commit: master.commit, proto: PROTOCOL_VERSION });
  const job = input.job
    ? {
        id: input.job.id,
        status: input.job.status,
        created_at: input.job.created_at,
        ended_at: input.job.ended_at ?? null,
      }
    : null;
  const base = {
    node: null,
    run_image: null,
    protocol_mismatch:
      mismatch && !live ? { proto: mismatch.proto, master_proto: PROTOCOL_VERSION, at: mismatch.at } : null,
    in_process: live?.in_process === true,
    job,
  };
  if (live?.in_process) {
    return { ...base, available: false, reason: "the master's own node runs the master's image" };
  }
  if (job && !(JOB_TERMINAL as readonly string[]).includes(job.status)) {
    return { ...base, available: false, reason: 'an update is in progress' };
  }
  if (input.published === false) {
    return {
      ...base,
      available: false,
      reason: 'the master runs a local build, not a published image: update nodes with the deploy scripts',
    };
  }
  if (!live) {
    if (!mismatch) return { ...base, available: false, reason: 'not connected' };
    return {
      ...base,
      available: true,
      reason: `cordoned: protocol ${mismatch.proto} ≠ ${PROTOCOL_VERSION}`,
      node: { from: buildLabel({ version: mismatch.vibem_version, ...mismatch }), to },
      run_image: input.runImage ? { from: null, to: runImageTag(input.runImage) } : null,
    };
  }
  const reasons: string[] = [];
  if (live.proto !== PROTOCOL_VERSION) reasons.push(`protocol ${live.proto} ≠ ${PROTOCOL_VERSION}`);
  if (!sameVersion(input.node.vibem_version, master.version)) {
    reasons.push(`version ${input.node.vibem_version} ≠ ${master.version}`);
  }
  if (master.commit && live.commit && !sameCommit(live.commit, master.commit)) {
    reasons.push(`build ${short(live.commit)} ≠ ${short(master.commit)}`);
  }
  const node = reasons.length
    ? { from: buildLabel({ version: input.node.vibem_version, commit: live.commit, proto: live.proto }), to }
    : null;
  let run_image: NodeUpdateState['run_image'] = null;
  if (input.runImage && input.runImages && !input.runImages.hasMaster) {
    const tag = runImageTag(input.runImage);
    const from = input.runImages.tags.find((t) => t !== tag) ?? null;
    run_image = { from, to: tag };
    reasons.push(`run image ${from ?? 'missing'} ≠ ${tag}`);
  }
  if (!reasons.length) return { ...base, available: false, reason: 'up to date' };
  return { ...base, available: true, reason: reasons.join('; '), node, run_image };
}

/** The run images a node has (task VM-448): from its inventory. */
export function nodeRunImages(
  inventory: { images: { tags: string[]; digests?: string[]; labels: Record<string, string> }[] } | null | undefined,
  masterRunImage: string | null,
): { tags: string[]; hasMaster: boolean } | null {
  if (!inventory) return null;
  const tags = inventory.images
    .map((i) => i.labels['vibem.run-image'])
    .filter((t): t is string => typeof t === 'string' && t.length > 0);
  const hasMaster = !!masterRunImage && inventory.images.some((i) => imageMatchesRef(i, masterRunImage));
  return { tags: [...new Set(tags)], hasMaster };
}

/** `dedup_key` prefix of a node's update outcome item (task VM-532): one open item per node. */
export const NODE_UPDATE_ITEM_KEY = 'node-update:';

/**
 * What the update pulls (VM-1333, VM-1581): the published release images the master runs (`ghcr.io/vibemachine-hq/…`),
 * multi-arch and public, so the node pulls them itself, anonymously.
 */
export interface UpdateRefs {
  image: string;
  run_image: string | null;
  registry: string;
}

/**
 * The refs of a master that runs a published release image (VM-1333): the node takes the master's own image (a
 * multi-arch manifest, so the same ref on every architecture) and the published run image. Null when the master runs a
 * local image (a source or dev build): nothing to update to (VM-1581).
 */
export function publishedNodeRefs(
  masterImage: string | null | undefined,
  runImage: string | null | undefined,
): UpdateRefs | null {
  const node = publishedImage(masterImage);
  if (!node) return null;
  const run = publishedImage(runImage);
  return { image: node.ref, run_image: run?.ref ?? null, registry: node.registry };
}

export interface NodeUpdatesDeps {
  repos: Pick<Repositories, 'nodes' | 'runs' | 'inbox'> & Partial<Pick<Repositories, 'jobs' | 'devices' | 'nodeLogs'>>;
  nodes: Pick<
    NodeService,
    | 'load'
    | 'connected'
    | 'protocolOf'
    | 'liveBuild'
    | 'mismatchOf'
    | 'inProcess'
    | 'selfUpdate'
    | 'offerUpdate'
    | 'withdrawOffer'
    | 'helloAt'
    | 'inventory'
    | 'refreshInventory'
    | 'canFinishUpdate'
    | 'updateFinish'
    | 'canSmokeRun'
    | 'smokeRun'
  >;
  build: () => MasterBuild;
  /** The master's `VIBEM_RUN_IMAGE`. */
  runImage?: string;
  /** The published images the master runs; null = a local build (nothing to update to, VM-1581). */
  refs: () => UpdateRefs | null;
  events?: Pick<EventBus, 'publish'>;
  allowInsecure?: boolean;
  now?: () => number;
  /** The updates digest (VM-486): a successful automatic update is a line of it (VM-1593). */
  digest?: Pick<UpdateDigest, 'applied'>;
  /** Poll interval (tests). */
  pollMs?: number;
  /** "Finish and stop" of one run (VM-1713): an update with `finish` asks it of each running task run while draining. */
  finishRun?: (run: Run, actor: string, why: string) => Promise<Run>;
}

const ACTIVE = ['queued', 'starting', 'running'] as const;

class UpdateFailure extends Error {}

/** The node's last log lines for the failure item (task VM-468): what they are and the lines. */
interface FailureLog {
  title: string;
  lines: string[];
}

export class NodeUpdates {
  /** Jobs that wait for the node's active runs now (VM-2830): "start at once" sets `now` with who asked. */
  private readonly waiting = new Map<string, { now: string | null }>();

  constructor(private readonly deps: NodeUpdatesDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** The latest `node.update` job of a node. */
  latestJob(nodeId: string): Job | null {
    return this.deps.repos.jobs?.list({ kind: NODE_UPDATE_JOB }).find((j) => j.node_id === nodeId) ?? null;
  }

  /** `Node.update` for the node views. */
  state(node: Node): NodeUpdateState {
    const live = this.deps.nodes.liveBuild(node.id);
    const runImage = this.deps.runImage ?? null;
    return updateOffer({
      node,
      live: live
        ? {
            proto: this.deps.nodes.protocolOf(node.id) ?? PROTOCOL_VERSION,
            commit: live.commit,
            in_process: this.deps.nodes.inProcess(node.id),
          }
        : null,
      mismatch: this.deps.nodes.mismatchOf(node.id),
      master: this.deps.build(),
      runImage,
      runImages: nodeRunImages(this.deps.nodes.inventory(node.id).inventory, runImage),
      job: this.latestJob(node.id),
      published: this.deps.refs() !== null,
    });
  }

  /** `POST /nodes/:id/image-update`: checks and queues the job. 409 up_to_date / in_process / not_connected / update_running. */
  enqueue(jobs: JobService, ref: string, body: NodeUpdateRequest, actor: string) {
    const node = this.deps.nodes.load(ref);
    const state = this.state(node);
    if (state.in_process) {
      throw HttpError.conflict(`${node.name} is the master's own node: it runs the master's image`, {
        reason: 'in_process',
      });
    }
    if (state.job && !(JOB_TERMINAL as readonly string[]).includes(state.job.status)) {
      // Force on an update that waits for runs starts that one at once (VM-2830).
      const waits = body.force ? this.waiting.get(state.job.id) : undefined;
      const job = waits ? this.latestJob(node.id) : null;
      if (waits && job) {
        waits.now ??= actor;
        return { job_id: job.id, job };
      }
      throw HttpError.conflict(`an update of ${node.name} is already running (job ${state.job.id})`, {
        reason: 'update_running',
      });
    }
    if (!this.deps.refs()) throw HttpError.conflict(LOCAL_BUILD_MESSAGE, { reason: 'local_build' });
    const connected = this.deps.nodes.liveBuild(node.id) !== null;
    if (!connected && !state.protocol_mismatch) {
      throw HttpError.conflict(
        `${node.name} is not connected: an update reaches a node that is connected or refused for its protocol`,
        { reason: 'not_connected' },
      );
    }
    if (!state.available && !body.force && !body.reinstall) {
      throw HttpError.conflict(`${node.name} is up to date (force updates anyway)`, { reason: 'up_to_date' });
    }
    const { job } = jobs.enqueue(
      {
        kind: NODE_UPDATE_JOB,
        scope: 'node',
        node_id: node.id,
        params: {
          node_id: node.id,
          force: body.force === true,
          ...(body.finish === true ? { finish: true } : {}),
          target_commit: this.deps.build().commit,
        } as JsonObject,
        max_attempts: 1,
        created_by: actor,
      },
      { reuseActive: true },
    );
    return { job_id: job.id, job };
  }

  /**
   * The automatic update of a `follow_master` node (VM-1593): the same job, `auto: true`, created by `system`. Throws
   * like {@link enqueue} (an update already running, not connected, a local build).
   */
  enqueueAuto(jobs: Pick<JobService, 'enqueue'>, nodeId: string, target: { version: string; commit: string }): Job {
    const node = this.deps.nodes.load(nodeId);
    if (!this.deps.refs()) throw HttpError.conflict(LOCAL_BUILD_MESSAGE, { reason: 'local_build' });
    if (this.deps.nodes.inProcess(node.id)) throw HttpError.conflict('in-process node', { reason: 'in_process' });
    const { job } = jobs.enqueue(
      {
        kind: NODE_UPDATE_JOB,
        scope: 'node',
        node_id: node.id,
        params: {
          node_id: node.id,
          force: false,
          auto: true,
          target_version: target.version,
          target_commit: target.commit,
        } as JsonObject,
        max_attempts: 1,
        created_by: 'system',
      },
      { reuseActive: true },
    );
    return job;
  }

  runner(): JobRunner {
    return async (ctx) => {
      const p = ctx.params as { node_id: string; force?: boolean; auto?: boolean; finish?: boolean };
      try {
        return (await this.run(
          ctx,
          p.node_id,
          p.force === true,
          p.auto === true,
          p.finish === true,
        )) as unknown as JsonObject;
      } finally {
        this.deps.nodes.withdrawOffer(p.node_id, 'the update job ended');
      }
    };
  }

  private async run(
    ctx: JobContext,
    nodeId: string,
    force: boolean,
    auto = false,
    finish = false,
  ): Promise<NodeUpdateResult> {
    const { nodes, repos } = this.deps;
    const node = nodes.load(nodeId);
    const master = this.deps.build();
    const reachable = () => nodes.liveBuild(node.id) !== null || nodes.mismatchOf(node.id) !== null;
    const buildOf = () => {
      const mismatch = nodes.mismatchOf(node.id);
      const live = nodes.liveBuild(node.id);
      return {
        version: mismatch && !live ? mismatch.vibem_version : nodes.load(node.id).vibem_version,
        commit: live ? live.commit : (mismatch?.commit ?? null),
        proto: nodes.protocolOf(node.id) ?? mismatch?.proto ?? null,
      };
    };
    const from = buildOf();
    const to = { version: master.version, commit: master.commit, proto: PROTOCOL_VERSION };
    const result: NodeUpdateResult = {
      node_id: node.id,
      node_name: node.name,
      result: 'updated',
      from,
      to,
      images: { node: null, run: null },
      smoke: [],
    };
    if (nodes.inProcess(node.id)) {
      ctx.log(`${node.name} is the master's own node: it already runs the master's image — nothing to do`);
      return { ...result, result: 'no_op' };
    }
    const devicesBefore = this.devices(node.id);
    // A node without Docker before the update (e.g. a host-runtime node) is not expected to have it afterwards.
    const dockerBefore = node.last_heartbeat?.docker_ok !== false;
    let failureLog: FailureLog | null = null;
    let since = this.now();
    let swapped = false;
    try {
      const refs = this.deps.refs();
      if (!refs) throw new UpdateFailure(LOCAL_BUILD_MESSAGE);
      result.images = { node: refs.image, run: refs.run_image };
      ctx.log(
        `updating ${node.name} from ${buildLabel(from)} to ${buildLabel(to)}: ${refs.image}` +
          (refs.run_image ? ` and run image ${refs.run_image}` : ''),
      );
      ctx.log(`published images: the node pulls them from ${refs.registry}`);

      if (!reachable()) {
        // An update a master shutdown queued again (VM-2260) starts before its node is back.
        ctx.log(`${node.name} is not connected: waiting for it`);
        ctx.progress(10, 'waiting for the node to connect');
        await this.waitFor(ctx, reachable, NODE_UPDATE_RECONNECT_MS, `${node.name} is not connected`);
        result.from = buildOf();
      }
      const connected = nodes.liveBuild(node.id) !== null;
      if (connected) await this.drain(ctx, node, force, finish);
      ctx.progress(40, 'replacing the node container');
      since = this.now();
      swapped = true;
      if (nodes.liveBuild(node.id) !== null) {
        try {
          const r = await nodes.selfUpdate(node.id, {
            image: refs.image,
            registry: refs.registry,
            username: null,
            password: null,
            run_image: refs.run_image,
            run_image_local: refs.run_image,
            keep_old: true,
          });
          ctx.log(`the node pulled ${r.to_image}; helper ${r.helper} replaces ${r.container} (was ${r.from_image})`);
        } catch (err) {
          const reason = err instanceof HttpError ? (err.details as { reason?: string } | undefined)?.reason : null;
          if (reason !== 'up_to_date') throw new UpdateFailure(errText(err), { cause: err });
          ctx.log(`the node already runs ${refs.image}${refs.run_image ? '; the run image was pulled' : ''}`);
          swapped = false;
        }
      } else if (nodes.mismatchOf(node.id)) {
        ctx.log(
          `${node.name} was refused for protocol ${nodes.mismatchOf(node.id)!.proto}: the update offer goes out when it ` +
            'connects again (its restart policy brings it back within a minute)',
        );
        const offer: NodeUpdateOffer = {
          v: NODE_UPDATE_OFFER_VERSION,
          image: refs.image,
          registry: refs.registry,
          username: null,
          password: null,
          run_image: refs.run_image,
          run_image_local: refs.run_image,
          keep_old: true,
        };
        await this.within(
          ctx,
          nodes.offerUpdate(node.id, offer, { allowInsecure: this.deps.allowInsecure === true }),
          NODE_UPDATE_OFFER_WAIT_MS,
          `${node.name} did not connect within ${NODE_UPDATE_OFFER_WAIT_MS / 60_000} min to take the update offer ` +
            '(is its container running? docker ps -a on the machine)',
        );
        ctx.log('the update offer went out: the node pulls the images and replaces its container');
      } else {
        throw new UpdateFailure(`${node.name} is not connected`);
      }

      ctx.progress(60, 'waiting for the node to come back');
      await this.waitFor(
        ctx,
        () => {
          const at = nodes.helloAt(node.id);
          return (
            at !== null &&
            (!swapped || at > since) &&
            nodes.protocolOf(node.id) === PROTOCOL_VERSION &&
            (!master.commit || nodes.liveBuild(node.id)?.commit === master.commit)
          );
        },
        NODE_UPDATE_RECONNECT_MS,
        `${node.name} was not back on ${buildLabel(to)} within ${NODE_UPDATE_RECONNECT_MS / 60_000} min: the update ` +
          'helper rolled back (the new container did not stay up) or the node is down — docker logs vibem-node on ' +
          'the machine says which',
      );
      ctx.log(`${node.name} is back on ${buildLabel(to)}`);
      ctx.progress(80, 'smoke test');
      result.smoke = await this.smoke(ctx, node, devicesBefore, dockerBefore);
      for (const c of result.smoke) ctx.log(`smoke ${c.ok ? 'ok' : 'FAILED'}: ${c.name} — ${c.detail}`);
      const failed = result.smoke.filter((c) => !c.ok);
      if (failed.length) {
        const why = `smoke failed: ${failed.map((c) => `${c.name} (${c.detail})`).join('; ')}`;
        // What the node logged since it came back, in case the node sends no log of its own (read before the restore
        // brings the old container's lines).
        failureLog = this.storedLog(node, since);
        let note = '';
        if (swapped) {
          const restored = await this.restore(ctx, node);
          note = restored.note;
          if (restored.log?.length) {
            failureLog = { title: "Last lines of the failed container's log", lines: restored.log };
          }
        }
        throw new UpdateFailure(`${why}${note}`);
      }
      if (swapped) await this.confirm(ctx, node);
      const now = repos.nodes.get(node.id);
      // Only the update's own cordon and the protocol cordon (the node is back on a compatible build) lift (task
      // VM-450); the owner's or a drain's cordon stays.
      if (
        now?.status === 'cordoned' &&
        (now.cordon_reason === 'image_update' || now.cordon_reason === 'protocol_mismatch')
      ) {
        repos.nodes.setState(node.id, { status: 'ready' });
      }
      this.report(node, result, null, null, auto ? (ctx.job?.id ?? 'auto') : null);
      ctx.progress(100, 'updated');
      return result;
    } catch (err) {
      const why = errText(err);
      // A master shutdown queues the job again, and it keeps its cordon until then (VM-2260).
      if (ctx.signal.reason !== 'shutdown') this.liftCordon(node.id);
      // It did not come back (the helper rolled back, or the new container never stayed up): whatever the node logged
      // since the swap began is the best clue.
      if (!failureLog && swapped) failureLog = this.storedLog(node, since);
      if (failureLog) {
        ctx.log(`${failureLog.title}:`);
        for (const line of failureLog.lines) ctx.log(`  ${line}`);
      }
      if (!ctx.signal.aborted) this.report(node, result, why, failureLog, auto ? (ctx.job?.id ?? 'auto') : null);
      throw new Error(why, { cause: err });
    }
  }

  /**
   * The update ended: back to ready when only it cordoned the node, connected or not (an offline one becomes
   * `unreachable` with the next sweep); one refused for its protocol stays cordoned for that (VM-450).
   */
  private liftCordon(nodeId: string): Node | undefined {
    const { nodes, repos } = this.deps;
    const now = repos.nodes.get(nodeId);
    if (now?.status !== 'cordoned' || now.cordon_reason !== 'image_update') return undefined;
    const refused = nodes.protocolOf(nodeId) === null && nodes.mismatchOf(nodeId) !== null;
    return repos.nodes.setState(
      nodeId,
      refused ? { status: 'cordoned', cordon_reason: 'protocol_mismatch' } : { status: 'ready' },
    );
  }

  /**
   * Lifts update cordons nothing will lift any more (VM-2260): `image_update` without a queued or running job of the
   * node (a master crash fails the job without its runner, a queued one can be cancelled). `atStart`: also
   * `update_plan`, since a plan is a call of the master process that a restart ended. Called at the master's start, once
   * the job queue has settled what the last process left, and with every auto-update tick.
   */
  releaseOrphanedCordons(atStart = false): Node[] {
    const { repos } = this.deps;
    const cordoned = repos.nodes.list().filter((n) => n.status === 'cordoned');
    const released: Node[] = [];
    for (const node of cordoned) {
      let after: Node | undefined;
      if (node.cordon_reason === 'image_update' && repos.jobs) {
        const updating = repos.jobs
          .list({ kind: NODE_UPDATE_JOB })
          .some((j) => j.node_id === node.id && !(JOB_TERMINAL as readonly string[]).includes(j.status));
        if (!updating) after = this.liftCordon(node.id);
      } else if (node.cordon_reason === 'update_plan' && atStart) {
        after = repos.nodes.setState(node.id, { status: 'ready' });
      }
      if (!after) continue;
      released.push(after);
      this.deps.events?.publish({
        type: 'node.status',
        actor: 'system',
        node_id: node.id,
        summary:
          `node ${node.name} ${after.status === 'ready' ? 'uncordoned' : 'stays cordoned for its protocol'}: ` +
          'the update that cordoned it no longer runs',
        data: {
          node_id: node.id,
          name: node.name,
          status: after.status,
          ...(after.cordon_reason ? { cordon_reason: after.cordon_reason } : {}),
        },
      });
    }
    return released;
  }

  /** The smoke passed: the node removes the old container it kept (task VM-465); best effort. */
  private async confirm(ctx: JobContext, node: Node): Promise<void> {
    const { nodes } = this.deps;
    if (!nodes.canFinishUpdate(node.id)) return;
    try {
      const r = await nodes.updateFinish(node.id, true);
      ctx.log(`confirmed: ${r.detail}`);
    } catch (err) {
      ctx.log(`could not remove the old container (${errText(err)}): docker rm vibem-node-old on the machine`);
    }
  }

  /**
   * The smoke failed: the node restores the old container it kept (task VM-465) and the job waits for it to come
   * back. Returns the note for the failure message and the failed container's last log lines the node sent (VM-468).
   */
  private async restore(ctx: JobContext, node: Node): Promise<{ note: string; log: string[] | null }> {
    const { nodes } = this.deps;
    if (!nodes.canFinishUpdate(node.id)) return { note: '', log: null };
    const since = this.now();
    let log: string[] | null = null;
    try {
      const r = await nodes.updateFinish(node.id, false);
      log = r.log_tail ?? null;
      ctx.log(`restoring the old container: ${r.detail}`);
      if (r.action !== 'restoring') return { note: `; the old container could not be restored: ${r.detail}`, log };
    } catch (err) {
      return { note: `; the old container could not be restored: ${errText(err)}`, log };
    }
    const note = await this.waitRestored(ctx, node, since);
    return { note, log };
  }

  private async waitRestored(ctx: JobContext, node: Node, since: number): Promise<string> {
    const { nodes } = this.deps;
    try {
      await this.waitFor(ctx, () => (nodes.helloAt(node.id) ?? 0) > since, NODE_UPDATE_RECONNECT_MS, 'not back');
      const back = buildLabel({
        version: this.deps.repos.nodes.get(node.id)?.vibem_version ?? '?',
        commit: nodes.liveBuild(node.id)?.commit ?? null,
        proto: nodes.protocolOf(node.id),
      });
      ctx.log(`the old container is back: ${back}`);
      return `; the old container was restored (${back})`;
    } catch {
      return '; the old container is being restored but the node is not back yet (docker ps -a on the machine)';
    }
  }

  /** The node's own log lines the master stored since `since` (task VM-470), newest {@link NODE_UPDATE_LOG_TAIL}. */
  private storedLog(node: Node, since: number): FailureLog | null {
    const lines = this.deps.repos.nodeLogs
      ?.list(node.id, { tail: NODE_UPDATE_LOG_TAIL, notBefore: new Date(since).toISOString() })
      .map((l) => l.text);
    return lines?.length ? { title: "The node's log since the update began (last lines)", lines } : null;
  }

  private async drain(ctx: JobContext, node: Node, force: boolean, finish = false): Promise<void> {
    const { repos } = this.deps;
    const current = repos.nodes.get(node.id);
    if (current?.status === 'ready')
      repos.nodes.setState(node.id, { status: 'cordoned', cordon_reason: 'image_update' });
    // Docker runs the node re-adopts after its restart (VM-1661, reported in its heartbeat) go on across the update;
    // the others (browser sessions, interactive sessions without a stdin relay, older nodes; VM-1673) are waited for.
    const adoptable = () => new Set(repos.nodes.get(node.id)?.last_heartbeat?.adoptable_runs ?? []);
    const all = () => ACTIVE.flatMap((status) => repos.runs.list({ node_id: node.id, status }));
    const active = () => {
      const keep = adoptable();
      return all().filter((r) => !keep.has(r.id));
    };
    const across = all().length - active().length;
    if (across > 0)
      ctx.log(`${across} run(s) go on across the update: the restarted node re-adopts their containers and units`);
    if (force) {
      const n = active().length;
      if (n) ctx.log(`force: not waiting for ${n} active run(s); they end with the node container`);
      return;
    }
    // Drain with "Finish and stop" (VM-1713): the running task runs finish their current task and end.
    if (finish && this.deps.finishRun) {
      let asked = 0;
      for (const run of active().filter((r) => r.status === 'running' && !r.stamps?.finish_request)) {
        const done = await this.deps
          .finishRun(run, 'system', `requested for the update of node ${node.name}`)
          .then(() => true)
          .catch(() => false); // a controller or chat session is waited for as before
        if (done) asked++;
      }
      if (asked) ctx.log(`asked ${asked} running run(s) to finish their current task and end`);
    }
    if (active().length) {
      ctx.log(`cordoned; waiting for ${active().length} active run(s) to end (force skips this)`);
      ctx.progress(NODE_UPDATE_WAITING_PERCENT, 'waiting for active runs to end');
    }
    const waits: { now: string | null } = { now: null };
    const jobId = ctx.job?.id;
    if (jobId) this.waiting.set(jobId, waits);
    try {
      await this.waitFor(
        ctx,
        () => waits.now !== null || active().length === 0,
        NODE_UPDATE_DRAIN_MAX_MS,
        `the active runs of ${node.name} did not end within ${NODE_UPDATE_DRAIN_MAX_MS / 3_600_000} h`,
      );
    } finally {
      if (jobId) this.waiting.delete(jobId);
    }
    if (waits.now !== null && active().length) {
      ctx.log(
        `started at once by ${waits.now}: not waiting for ${active().length} active run(s); they end with the node container`,
      );
    }
  }

  private devices(nodeId: string): Device[] {
    return (this.deps.repos.devices?.list(nodeId) ?? []).filter(
      (d) => (d.kind === 'gpu' || d.kind === 'kvm') && d.connected,
    );
  }

  private async smoke(
    ctx: JobContext,
    node: Node,
    devicesBefore: Device[],
    dockerBefore: boolean,
  ): Promise<NodeUpdateCheck[]> {
    const { nodes } = this.deps;
    const master = this.deps.build();
    const checks: NodeUpdateCheck[] = [];
    const proto = nodes.protocolOf(node.id);
    checks.push({
      name: 'connected',
      ok: proto === PROTOCOL_VERSION,
      detail: proto === null ? 'not connected' : `protocol ${proto}`,
    });
    const commit = nodes.liveBuild(node.id)?.commit ?? null;
    const version = this.deps.repos.nodes.get(node.id)?.vibem_version ?? '';
    checks.push({
      name: 'build',
      // A nightly master's version carries its date, the node's not (VM-1616): the commit is the build.
      ok: sameVersion(version, master.version) && (!master.commit || (!!commit && sameCommit(commit, master.commit))),
      detail: buildLabel({ version, commit }),
    });
    if (!dockerBefore) {
      checks.push({ name: 'docker', ok: true, detail: 'skipped: the node had no Docker before the update' });
      checks.push(await this.helloRun(node, dockerBefore));
      return checks.concat(await this.deviceCheck(ctx, node, devicesBefore));
    }
    const fresh = await nodes.refreshInventory(node.id).catch(() => false);
    const inv = nodes.inventory(node.id).inventory;
    checks.push({
      name: 'docker',
      ok: fresh && !!inv,
      detail: fresh && inv ? `${inv.containers.length} containers, ${inv.images.length} images` : 'no fresh inventory',
    });
    if (this.deps.runImage) {
      const has = !!inv?.images.some((i) => imageMatchesRef(i, this.deps.runImage!));
      checks.push({ name: 'run image', ok: has, detail: has ? this.deps.runImage : `${this.deps.runImage} missing` });
    }
    checks.push(await this.helloRun(node, dockerBefore));
    return checks.concat(await this.deviceCheck(ctx, node, devicesBefore));
  }

  /**
   * A tiny run without a provider (task VM-468): `echo hello` in a one-off container of the run image through the
   * node (the replay runtime in test mode). A node that had no Docker before is not failed for having none now.
   */
  private async helloRun(node: Node, dockerBefore: boolean): Promise<NodeUpdateCheck> {
    const { nodes } = this.deps;
    const name = 'hello run';
    if (!nodes.canSmokeRun(node.id)) {
      return { name, ok: true, detail: 'skipped: the node cannot start a hello run (no smoke_run capability)' };
    }
    let r: NodeSmokeRunResult;
    try {
      r = await nodes.smokeRun(node.id, this.deps.runImage ?? null);
    } catch (err) {
      return dockerBefore
        ? { name, ok: false, detail: errText(err) }
        : { name, ok: true, detail: `skipped: no Docker before the update (${errText(err)})` };
    }
    const what = `${r.runtime}${r.image ? ` ${r.image}` : ''}`;
    if (r.ok) return { name, ok: true, detail: `${what}: exit 0 in ${(r.duration_ms / 1000).toFixed(1)} s` };
    if (!dockerBefore && r.runtime === 'docker') {
      return { name, ok: true, detail: `skipped: no Docker before the update (${r.error ?? 'failed'})` };
    }
    const out = r.output.slice(-3).join(' | ');
    return {
      name,
      ok: false,
      detail: `${what}: ${r.error ?? 'failed'}${out ? ` — output: ${out.slice(0, 300)}` : ''}`,
    };
  }

  /** GPU/KVM devices that were connected before must be connected again (after the first heartbeat). */
  private async deviceCheck(ctx: JobContext, node: Node, devicesBefore: Device[]): Promise<NodeUpdateCheck[]> {
    const checks: NodeUpdateCheck[] = [];
    if (devicesBefore.length) {
      const want = devicesBefore.map((d) => d.id);
      await this.waitFor(
        ctx,
        () => want.every((id) => this.devices(node.id).some((d) => d.id === id)),
        DEVICES_WAIT_MS,
        null,
      ).catch(() => undefined);
      const after = new Set(this.devices(node.id).map((d) => d.id));
      const missing = devicesBefore.filter((d) => !after.has(d.id));
      checks.push({
        name: 'devices',
        ok: missing.length === 0,
        detail: missing.length
          ? `missing: ${missing.map((d) => `${d.kind} ${d.label || d.name}`).join(', ')}`
          : devicesBefore.map((d) => `${d.kind} ${d.label || d.name}`).join(', '),
      });
    }
    return checks;
  }

  private report(
    node: Node,
    result: NodeUpdateResult,
    error: string | null,
    log: FailureLog | null,
    /** The job of an automatic update (VM-1593); null = by hand. */
    autoJob: string | null = null,
  ): void {
    const auto = autoJob !== null;
    const fromProto = result.from.proto ?? '?';
    const summary = error
      ? `update of ${node.name} to ${buildLabel(result.to)} failed: ${error}`
      : `${node.name} updated ${fromProto} → ${result.to.proto}, smoke ok`;
    this.deps.events?.publish({
      type: 'node.update',
      actor: 'system',
      node_id: node.id,
      summary: summary.slice(0, 500),
      data: {
        node_id: node.id,
        name: node.name,
        from: result.from,
        to: result.to,
        images: result.images,
        result: error ? 'failed' : 'updated',
        auto,
        ...(error ? { error: error.slice(0, 2000) } : {}),
      } as unknown as JsonObject,
    });
    // One open outcome item per node (task VM-532): a new attempt closes the earlier one, so failed retries do not pile up.
    const key = `${NODE_UPDATE_ITEM_KEY}${node.id}`;
    // Items from before the key (same node, the failure title, no key) are closed the same way.
    const earlier = this.deps.repos.inbox
      .list({ status: 'open', type: 'node' })
      .filter(
        (i) =>
          i.dedup_key === key ||
          (i.dedup_key === null && i.node_id === node.id && i.title === `Update of ${node.name} failed`),
      );
    for (const old of earlier) {
      const note = error ? 'superseded by a later update attempt' : `${node.name} has been updated since`;
      if (error && auto && old.title === autoFailTitle(node, result)) continue; // the same build failed again
      const r = this.deps.repos.inbox.update(old.id, {
        status: 'resolved',
        context: `${old.context}\n\nResolved: ${note}.`.slice(0, 20_000),
      });
      if (r) {
        this.deps.events?.publish({
          type: 'inbox.resolved',
          actor: 'system',
          node_id: node.id,
          summary: `${old.title} (${note})`,
          data: r as unknown as JsonObject,
        });
      }
    }
    // An automatic update that worked is a line of the day's digest, not an item (VM-1593).
    if (auto && !error) {
      this.deps.digest?.applied(node, [
        `node agent ${buildLabel(result.from)} → ${buildLabel(result.to)} (follows the master)`,
      ]);
      return;
    }
    // One item per node and build for automatic failures: the auto-updater does not retry that build by itself.
    if (auto && earlier.some((i) => i.title === autoFailTitle(node, result))) return;
    const item = this.deps.repos.inbox.create({
      type: 'node',
      node_id: node.id,
      dedup_key: key,
      title: (error
        ? auto
          ? autoFailTitle(node, result)
          : `Update of ${node.name} failed`
        : `${node.name} updated ${fromProto} → ${result.to.proto}, smoke ok`
      ).slice(0, 200),
      context: [
        `**${node.name}**: ${buildLabel(result.from)} → ${buildLabel(result.to)}.`,
        `Images: ${result.images.node ?? '—'}${result.images.run ? `, run image ${result.images.run}` : ''}.`,
        ...(result.smoke.length
          ? ['Smoke:', ...result.smoke.map((c) => `- ${c.ok ? 'ok' : 'FAILED'} ${c.name}: ${c.detail}`)]
          : []),
        ...(error
          ? [
              '',
              `Failed: ${error}`,
              ...(log?.lines.length
                ? ['', `${log.title}:`, '```', ...log.lines.map((l) => l.replace(/`{3,}/g, "'''").slice(0, 300)), '```']
                : []),
              '',
              'The job log on the node page has every step; `docker logs vibem-node` on the machine has the node side.',
              ...(auto
                ? [
                    '',
                    `This was an automatic update (\`maintenance.auto_update: follow_master\`, job ${autoJob}). It is not tried ` +
                      'again for this build: the next attempt comes with a new master version, or update the node by ' +
                      'hand (Update node / `vibem node update`) to retry now. `off` stops automatic updates.',
                  ]
                : []),
            ]
          : []),
      ]
        .join('\n')
        .slice(0, 20_000),
      urgency: error ? 'normal' : 'low',
      created_by: 'system',
    });
    this.deps.events?.publish({
      type: 'inbox.created',
      actor: 'system',
      node_id: node.id,
      summary: item.title,
      data: item as unknown as JsonObject,
    });
  }

  private sleep(ctx: JobContext, ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (ctx.signal.aborted) return reject(new Error('cancelled'));
      const t = setTimeout(() => {
        ctx.signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(t);
        reject(new Error('cancelled'));
      };
      ctx.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async waitFor(ctx: JobContext, ok: () => boolean, maxMs: number, failure: string | null): Promise<void> {
    const start = this.now();
    for (;;) {
      if (ok()) return;
      if (this.now() - start >= maxMs) throw new UpdateFailure(failure ?? 'timed out');
      await this.sleep(ctx, this.deps.pollMs ?? 2000);
    }
  }

  private async within<T>(ctx: JobContext, promise: Promise<T>, maxMs: number, failure: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new UpdateFailure(failure)), maxMs);
          onAbort = () => reject(new Error('cancelled'));
          ctx.signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) ctx.signal.removeEventListener('abort', onAbort);
    }
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The item of a failed automatic update (VM-1593): one per node and build. */
function autoFailTitle(node: Node, result: NodeUpdateResult): string {
  return `Automatic update of ${node.name} to ${result.to.version} failed`.slice(0, 200);
}
