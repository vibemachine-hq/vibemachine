/**
 * Manual node update (task VM-448, the update part of VM-5; SPEC §4.7.0): the owner moves a node to the master's own
 * image — `POST /nodes/:id/image-update` / `vibem node update <node>` → job `node.update`:
 *
 *   images   `<registry>/<ns>/vibemachine:<version>-<arch>` and the master's run image `…/vibemachine-run:<tag>-<arch>`
 *            must be in the registry: present → use; missing → built inline on a connected node of that arch (the
 *            node itself when it can still talk), else the job fails with "no <arch> builder" and the push hint.
 *            A master on published images (VM-1333) hands the node its own published refs instead: nothing to build;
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
 */
import {
  IMAGE_BUILD_PROTOCOL,
  JOB_TERMINAL,
  NODE_UPDATE_LOG_TAIL,
  NODE_UPDATE_OFFER_VERSION,
  PROTOCOL_VERSION,
  imageMatchesRef,
  publishedImage,
  type Device,
  type Job,
  type JsonObject,
  type Node,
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
import { RUN_IMAGE_BUILD_PROTOCOL, runImageTag } from '../registry/node-image-build.js';
import type { MasterBuild } from './auto-update.js';
import { normalArch } from './node-image.js';
import type { NodeService, ProtocolMismatch } from './service.js';

export const NODE_UPDATE_JOB = 'node.update';
/** The node must have picked up the offer / come back on the new image within this time. */
export const NODE_UPDATE_OFFER_WAIT_MS = 20 * 60_000;
export const NODE_UPDATE_RECONNECT_MS = 10 * 60_000;
/** Running runs may take this long to finish before the update gives up (without `force`). */
export const NODE_UPDATE_DRAIN_MAX_MS = 6 * 3_600_000;
/** After the reconnect, the first heartbeat (devices) is awaited this long. */
const DEVICES_WAIT_MS = 45_000;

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
  if (input.node.vibem_version !== master.version) {
    reasons.push(`version ${input.node.vibem_version} ≠ ${master.version}`);
  }
  if (master.commit && live.commit && live.commit !== master.commit) {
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

/** Where the update pulls from (the registry's read-only pull credentials). */
export interface UpdateRefs {
  image: string;
  run_image: string | null;
  run_image_local: string | null;
  registry: string;
  username: string | null;
  password: string | null;
  /**
   * Published release images (VM-1333: the master runs `ghcr.io/vibemachine-hq/vibemachine:<tag>`): multi-arch and
   * public, so they are neither looked up in nor built for the platform registry; the node pulls them itself.
   */
  published?: boolean;
}

/**
 * The refs of a master that runs a published release image (VM-1333): the node takes the master's own image (a
 * multi-arch manifest, so the same ref on every architecture) and the published run image, anonymously. Null when the
 * master runs a local image (a source build): updates then go through the platform registry.
 */
export function publishedNodeRefs(
  masterImage: string | null | undefined,
  runImage: string | null | undefined,
): UpdateRefs | null {
  const node = publishedImage(masterImage);
  if (!node) return null;
  const run = publishedImage(runImage);
  return {
    image: node.ref,
    run_image: run?.ref ?? null,
    run_image_local: run?.ref ?? null,
    registry: node.registry,
    username: null,
    password: null,
    published: true,
  };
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
    | 'channelSecure'
    | 'offerUpdate'
    | 'withdrawOffer'
    | 'helloAt'
    | 'inventory'
    | 'refreshInventory'
    | 'canFinishUpdate'
    | 'updateFinish'
    | 'canSmokeRun'
    | 'smokeRun'
    | 'holdForBuild'
    | 'buildChannel'
    | 'endBuildChannel'
  >;
  build: () => MasterBuild;
  /** The master's `VIBEM_RUN_IMAGE`. */
  runImage?: string;
  /** Image refs and pull credentials for `arch` (null = no registry configured). */
  refs: (arch: string) => UpdateRefs | null;
  /** Does the registry have `<repo>:<tag>`? null = the lookup failed (with why). */
  exists: (repo: 'vibemachine' | 'vibemachine-run', tag: string) => Promise<{ found: boolean | null; error?: string }>;
  /**
   * Builds and pushes the node or run image on `nodeId` (the `node.image_build` runner, inline); returns the ref.
   * `buildOnly`: over the node's build-only connection (task VM-531).
   */
  buildImage: (
    target: 'node' | 'run',
    nodeId: string,
    ctx: JobContext,
    opts?: { buildOnly?: boolean },
  ) => Promise<string>;
  /** Connected nodes that can build images of `target` (protocol, secure channel). */
  builders: (arch: string, target: 'node' | 'run') => Node[];
  events?: Pick<EventBus, 'publish'>;
  allowInsecure?: boolean;
  /**
   * Test only (`VIBEM_TESTING=1` + `VIBEM_TEST_NODE_UPDATE_IMAGES=present`, cluster tests, task VM-466): the images
   * count as present without a registry lookup — the cluster's nodes have no Docker to build or pull them.
   */
  assumeImagesPresent?: boolean;
  /**
   * Test only (`VIBEM_TEST_NODE_UPDATE_MISSING_ARCH`, cluster tests, task VM-531): the images of this architecture are
   * not assumed present — a real registry lookup, then a build (the node's fake one over its build-only connection).
   */
  testMissingArch?: string;
  now?: () => number;
  /** Poll interval (tests). */
  pollMs?: number;
}

const ACTIVE = ['queued', 'starting', 'running'] as const;

class UpdateFailure extends Error {}

/** The node's last log lines for the failure item (task VM-468): what they are and the lines. */
interface FailureLog {
  title: string;
  lines: string[];
}

export class NodeUpdates {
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
      throw HttpError.conflict(`an update of ${node.name} is already running (job ${state.job.id})`, {
        reason: 'update_running',
      });
    }
    const connected = this.deps.nodes.liveBuild(node.id) !== null;
    if (!connected && !state.protocol_mismatch) {
      throw HttpError.conflict(
        `${node.name} is not connected: an update reaches a node that is connected or refused for its protocol`,
        { reason: 'not_connected' },
      );
    }
    if (!state.available && !body.force) {
      throw HttpError.conflict(`${node.name} is up to date (force updates anyway)`, { reason: 'up_to_date' });
    }
    if (!this.deps.refs(normalArch(node.arch))) {
      throw HttpError.conflict(
        'no usable container registry (none configured, or the built-in registry has no address: set registry.url): ' +
          'node updates pull their images from it',
        { reason: 'not_configured' },
      );
    }
    const { job } = jobs.enqueue(
      {
        kind: NODE_UPDATE_JOB,
        scope: 'node',
        node_id: node.id,
        params: { node_id: node.id, force: body.force === true } as JsonObject,
        max_attempts: 1,
        created_by: actor,
      },
      { reuseActive: true },
    );
    return { job_id: job.id, job };
  }

  runner(): JobRunner {
    return async (ctx) => {
      const p = ctx.params as { node_id: string; force?: boolean };
      try {
        return (await this.run(ctx, p.node_id, p.force === true)) as unknown as JsonObject;
      } finally {
        this.deps.nodes.withdrawOffer(p.node_id, 'the update job ended');
        this.deps.nodes.endBuildChannel(p.node_id, 'the update job ended');
      }
    };
  }

  private async run(ctx: JobContext, nodeId: string, force: boolean): Promise<NodeUpdateResult> {
    const { nodes, repos } = this.deps;
    const node = nodes.load(nodeId);
    const master = this.deps.build();
    const mismatch = nodes.mismatchOf(node.id);
    const live = nodes.liveBuild(node.id);
    const from = {
      version: mismatch && !live ? mismatch.vibem_version : node.vibem_version,
      commit: live ? live.commit : (mismatch?.commit ?? null),
      proto: nodes.protocolOf(node.id) ?? mismatch?.proto ?? null,
    };
    const to = { version: master.version, commit: master.commit, proto: PROTOCOL_VERSION };
    const result: NodeUpdateResult = {
      node_id: node.id,
      node_name: node.name,
      result: 'updated',
      from,
      to,
      images: { node: null, run: null },
      built: [],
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
      const arch = normalArch(mismatch && !live ? mismatch.arch : node.arch);
      const refs = this.deps.refs(arch);
      if (!refs) throw new UpdateFailure('no container registry is configured: node updates pull their images from it');
      result.images = { node: refs.image, run: refs.run_image };
      ctx.log(
        `updating ${node.name} from ${buildLabel(from)} to ${buildLabel(to)}: ${refs.image}` +
          (refs.run_image ? ` and run image ${refs.run_image}` : ''),
      );
      if (refs.published) {
        ctx.log(`published images: the node pulls them from ${refs.registry}`);
      } else {
        ctx.progress(5, 'checking the images in the registry');
        await this.ensureImage(ctx, 'node', arch, refs.image, node, result);
        if (refs.run_image) await this.ensureImage(ctx, 'run', arch, refs.run_image, node, result);
      }
      // A build-only connection (VM-531) ends now: the node restarts and takes the update offer below.
      if (nodes.buildChannel(node.id)) {
        nodes.endBuildChannel(node.id, 'the images are built');
        ctx.log(`${node.name} built its images; it reconnects for the update offer`);
      }

      const connected = nodes.liveBuild(node.id) !== null;
      if (connected) await this.drain(ctx, node, force);
      ctx.progress(40, 'replacing the node container');
      since = this.now();
      swapped = true;
      if (nodes.liveBuild(node.id) !== null) {
        if (refs.password && !this.deps.allowInsecure && !nodes.channelSecure(node.id)) {
          throw new UpdateFailure(
            'the node is connected over plain ws://: registry credentials only travel over TLS or loopback ' +
              '(connect it with https:// or set VIBEM_NODE_SECRETS_INSECURE=1)',
          );
        }
        try {
          const r = await nodes.selfUpdate(node.id, {
            image: refs.image,
            registry: refs.registry,
            username: refs.username,
            password: refs.password,
            run_image: refs.run_image,
            run_image_local: refs.run_image_local,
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
          username: refs.username,
          password: refs.password,
          run_image: refs.run_image,
          run_image_local: refs.run_image_local,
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
      this.report(node, result, null, null);
      ctx.progress(100, 'updated');
      return result;
    } catch (err) {
      const why = errText(err);
      // Back to ready when only the update cordoned it; a protocol-mismatch node stays cordoned.
      const now = repos.nodes.get(node.id);
      if (now?.status === 'cordoned' && now.cordon_reason === 'image_update' && nodes.protocolOf(node.id) !== null) {
        repos.nodes.setState(node.id, { status: 'ready' });
      }
      // It did not come back (the helper rolled back, or the new container never stayed up): whatever the node logged
      // since the swap began is the best clue.
      if (!failureLog && swapped) failureLog = this.storedLog(node, since);
      if (failureLog) {
        ctx.log(`${failureLog.title}:`);
        for (const line of failureLog.lines) ctx.log(`  ${line}`);
      }
      if (!ctx.signal.aborted) this.report(node, result, why, failureLog);
      throw new Error(why, { cause: err });
    }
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

  /** Present → use; missing → build on a node of the arch (the node itself first). */
  private async ensureImage(
    ctx: JobContext,
    target: 'node' | 'run',
    arch: string,
    image: string,
    node: Node,
    result: NodeUpdateResult,
  ): Promise<void> {
    const what = target === 'node' ? 'node image' : 'run image';
    if (this.deps.assumeImagesPresent && arch !== this.deps.testMissingArch) {
      ctx.log(`TEST MODE: ${what} ${image} assumed present (VIBEM_TEST_NODE_UPDATE_IMAGES)`);
      return;
    }
    const tag = image.slice(image.lastIndexOf(':') + 1);
    // The node image's tag names the master's commit (`<version>-<short sha>-<arch>`, VM-533), so the registry
    // lookup alone says whether this very build is there; moving aliases are never used.
    const found = await this.deps.exists(target === 'node' ? 'vibemachine' : 'vibemachine-run', tag);
    if (found.found === null) ctx.log(`registry lookup of ${image} failed: ${found.error ?? 'unknown'}; building it`);
    const present = found.found === true;
    if (present) {
      ctx.log(`${what} ${image} is in the registry`);
      return;
    }
    const builders = this.deps.builders(arch, target);
    const builder = builders.find((b) => b.id === node.id) ?? builders[0];
    // No connected builder, but the node itself was refused for its protocol (task VM-531): it builds its own image
    // over a build-only connection on its next hello (its restart policy brings it back within a minute).
    const mismatch = builder ? null : this.deps.nodes.mismatchOf(node.id);
    const minProto = target === 'node' ? IMAGE_BUILD_PROTOCOL : RUN_IMAGE_BUILD_PROTOCOL;
    if (!builder && mismatch && normalArch(mismatch.arch) === arch && mismatch.proto >= minProto) {
      if (!this.deps.nodes.buildChannel(node.id)) {
        ctx.log(
          `${what} ${image} is not in the registry and no connected ${arch} node can build it: ${node.name} ` +
            `(refused for protocol ${mismatch.proto}) builds it itself when it connects again`,
        );
        await this.within(
          ctx,
          this.deps.nodes.holdForBuild(node.id),
          NODE_UPDATE_OFFER_WAIT_MS,
          `${node.name} did not connect within ${NODE_UPDATE_OFFER_WAIT_MS / 60_000} min to build its ${what} ` +
            '(is its container running? docker ps -a on the machine)',
        );
      }
      ctx.log(`building ${what} ${image} on ${node.name} over its build-only connection`);
      const built = await this.deps.buildImage(target, node.id, ctx, { buildOnly: true });
      if (built !== image) ctx.log(`note: the build pushed ${built}`);
      result.built.push({ target, image: built, on: node.name });
      return;
    }
    if (!builder) {
      throw new UpdateFailure(
        `the ${what} ${image} is not in the registry and no connected ${arch} node can build it ("no ${arch} ` +
          `builder"): connect one (vibem node image build <node>${target === 'run' ? ' --run' : ''}) or push it by ` +
          `hand: docker tag <image> ${image} && docker push ${image}`,
      );
    }
    ctx.log(`${what} ${image} is not in the registry: building it on ${builder.name}`);
    const built = await this.deps.buildImage(target, builder.id, ctx);
    if (built !== image) ctx.log(`note: the build pushed ${built}`);
    result.built.push({ target, image: built, on: builder.name });
  }

  private async drain(ctx: JobContext, node: Node, force: boolean): Promise<void> {
    const { repos } = this.deps;
    const current = repos.nodes.get(node.id);
    if (current?.status === 'ready')
      repos.nodes.setState(node.id, { status: 'cordoned', cordon_reason: 'image_update' });
    const active = () => ACTIVE.flatMap((status) => repos.runs.list({ node_id: node.id, status }));
    if (force) {
      const n = active().length;
      if (n) ctx.log(`force: not waiting for ${n} active run(s); they end with the node container`);
      return;
    }
    if (active().length) {
      ctx.log(`cordoned; waiting for ${active().length} active run(s) to end (force skips this)`);
      ctx.progress(20, 'waiting for active runs to end');
    }
    await this.waitFor(
      ctx,
      () => active().length === 0,
      NODE_UPDATE_DRAIN_MAX_MS,
      `the active runs of ${node.name} did not end within ${NODE_UPDATE_DRAIN_MAX_MS / 3_600_000} h`,
    );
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
      ok: version === master.version && (!master.commit || commit === master.commit),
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

  private report(node: Node, result: NodeUpdateResult, error: string | null, log: FailureLog | null): void {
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
        built: result.built,
        result: error ? 'failed' : 'updated',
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
    const item = this.deps.repos.inbox.create({
      type: 'node',
      node_id: node.id,
      dedup_key: key,
      title: (error
        ? `Update of ${node.name} failed`
        : `${node.name} updated ${fromProto} → ${result.to.proto}, smoke ok`
      ).slice(0, 200),
      context: [
        `**${node.name}**: ${buildLabel(result.from)} → ${buildLabel(result.to)}.`,
        `Images: ${result.images.node ?? '—'}${result.images.run ? `, run image ${result.images.run}` : ''}.`,
        ...(result.built.length
          ? [`Built first: ${result.built.map((b) => `${b.image} on ${b.on}`).join(', ')}.`]
          : []),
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
