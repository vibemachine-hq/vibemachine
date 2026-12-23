/**
 * Node auto-update, part C (task VM-440 of VM-199): applies `maintenance.auto_update`. Every tick (5 min, like the
 * scheduled prunes) a ready, connected node whose auto-update state (part A, `auto-update.ts`) has an update available
 * gets `node.self_update` (part B) when it is idle — no queued/starting/running run — and inside its window: the
 * `maintenance.prune_window` when set, else its work windows (none = any time). It is cordoned for the call, so no run
 * is placed on it meanwhile; at most one attempt per target build per 6 h.
 *
 * The target is the published image the master runs (VM-1333), pulled anonymously (VM-1581: no registry credentials).
 * Success = the node reconnects on the target build (checked every tick and on its hello): uncordoned, event
 * `node.auto_update.finished`, its health item resolved. Failure — the node refused (pull, no socket, …) or it is not
 * back on the target within 10 min (the helper rolled back or the node is down) — leaves the old version running, uncordons it, records `node.auto_update.failed` and raises the
 * health item `node-auto-update:<node id>`.
 *
 * `follow_master` (VM-1593, the default channel) instead queues the `node.update` job as soon as the master's build
 * differs, at any time: the job cordons the node (no new runs) and waits for its active runs, pulls the master's
 * published images, swaps the container, smoke-tests it and restores the old container on failure; its outcome is an
 * inbox item only when it failed. A target build whose automatic job failed is not tried again by itself: the next
 * attempt comes with a new master build, or after someone updates the node by hand.
 * It also takes a node the master refused for its protocol (VM-2320): the job hands it the update on its next connect.
 */
import { JOB_TERMINAL, isTestNode, inWorkWindows, nodeSetting, type Job, type Node } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { HealthItems } from '../inbox/health.js';
import { autoUpdateState, refusedForProtocol, type MasterBuild } from './auto-update.js';
import type { NodeService } from './service.js';
import type { UpdateDigest } from '../updates/digest.js';

/** Attempts of one target build on one node are this far apart. */
export const AUTO_UPDATE_RETRY_MS = 6 * 3_600_000;
/** A node that is not back on the target build after this long failed. */
export const AUTO_UPDATE_PENDING_MS = 10 * 60_000;

export const autoUpdateKey = (nodeId: string) => `node-auto-update:${nodeId}`;

export interface NodeAutoUpdaterDeps {
  repos: Pick<Repositories, 'nodes' | 'runs' | 'inbox'> & Partial<Pick<Repositories, 'jobs'>>;
  nodes: Pick<NodeService, 'liveBuild' | 'selfUpdate' | 'connected' | 'mismatchOf'>;
  build: () => MasterBuild;
  events?: Pick<EventBus, 'publish'>;
  now?: () => number;
  /** The updates digest (VM-486): a finished auto-update is a line of the day's summary, not an item of its own. */
  digest?: Pick<UpdateDigest, 'applied'>;
  /** The `node.update` jobs (VM-1593, channel `follow_master`); without them `follow_master` acts like `latest`. */
  updateJobs?: {
    latestJob(nodeId: string): Job | null;
    enqueueAuto(nodeId: string, target: { version: string; commit: string }): Job;
  };
}

/** What a node's latest `node.update` job means for an automatic update to `targetCommit` (VM-1593). */
export interface AutoJobState {
  /** A job of the node is queued or running. */
  active: Job | null;
  /** The latest job aimed at this build failed (or was cancelled): not retried by itself. */
  failed: Job | null;
}

export function autoJobState(job: Job | null, targetCommit: string): AutoJobState {
  if (!job) return { active: null, failed: null };
  if (!(JOB_TERMINAL as readonly string[]).includes(job.status)) return { active: job, failed: null };
  const aimed = (job.params as { target_commit?: unknown }).target_commit === targetCommit;
  return { active: null, failed: aimed && job.status !== 'succeeded' ? job : null };
}

interface Pending {
  /** The version the node ran before. */
  from?: string;
  version: string;
  commit: string;
  image: string;
  at: number;
}

const ACTIVE = ['queued', 'starting', 'running'] as const;

export class NodeAutoUpdater {
  private readonly attempts = new Map<string, { commit: string; at: number }>();
  private readonly pending = new Map<string, Pending>();
  private readonly health: HealthItems;
  private running = false;

  constructor(private readonly deps: NodeAutoUpdaterDeps) {
    this.health = new HealthItems({ repos: deps.repos, events: deps.events, now: deps.now });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** The node's update in flight (for the node page), if any. */
  pendingOf(nodeId: string): { version: string; commit: string; since: string } | null {
    const p = this.pending.get(nodeId);
    return p ? { version: p.version, commit: p.commit, since: new Date(p.at).toISOString() } : null;
  }

  /** One pass: settle updates in flight, then start the due ones (one tick at a time). */
  async tick(timeZone: string): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      this.settle();
      for (const node of this.deps.repos.nodes.list()) {
        if (this.pending.has(node.id)) continue;
        await this.maybeUpdate(node, timeZone);
      }
    } finally {
      this.running = false;
    }
  }

  /** Updates in flight: back on the target → finished; too long → failed. Also called on a node's hello. */
  settle(): void {
    this.adopt();
    for (const [nodeId, p] of this.pending) {
      const node = this.deps.repos.nodes.get(nodeId);
      if (!node) {
        this.pending.delete(nodeId);
        continue;
      }
      if (this.deps.nodes.liveBuild(nodeId)?.commit === p.commit) {
        this.pending.delete(nodeId);
        this.uncordon(node);
        this.publish('node.auto_update.finished', node, `node ${node.name} auto-updated to ${label(p)}`, {
          version: p.version,
          commit: p.commit,
          image: p.image,
        });
        this.health.resolve(autoUpdateKey(nodeId), `${node.name} runs ${label(p)}`);
        this.deps.digest?.applied(node, [`node agent ${p.from ? `${p.from} → ` : ''}${label(p)}`]);
      } else if (this.now() - p.at > AUTO_UPDATE_PENDING_MS) {
        this.pending.delete(nodeId);
        this.uncordon(node);
        this.fail(
          node,
          p,
          `it was not back on ${label(p)} within ${AUTO_UPDATE_PENDING_MS / 60_000} min: the update helper rolled ` +
            'back to the old container (the new one did not stay up), or the node is down — docker logs vibem-node ' +
            'on the machine says which',
        );
      }
    }
  }

  /**
   * Nodes this updater cordoned before a master restart (VM-1801): the update in flight lived only in memory. Each
   * node still cordoned `auto_update` without an entry is followed again: back on the target → finished; else it gets
   * a fresh window, then fails and is uncordoned like any other.
   */
  private adopt(): void {
    for (const node of this.deps.repos.nodes.list()) {
      if (node.status !== 'cordoned' || node.cordon_reason !== 'auto_update' || this.pending.has(node.id)) continue;
      const live = this.deps.nodes.liveBuild(node.id);
      const master = this.deps.build();
      const state = autoUpdateState({ node, live, master });
      const target = state.target;
      if (!target) {
        // Nothing to update to any more (channel off, a local master build): nothing will finish it.
        this.uncordon(node);
        continue;
      }
      this.pending.set(node.id, {
        from: node.vibem_version,
        version: target.version,
        commit: target.commit,
        image: target.image,
        at: this.now(),
      });
    }
  }

  private async maybeUpdate(node: Node, timeZone: string): Promise<void> {
    const connected = this.deps.nodes.connected(node.id);
    const refused = connected ? null : refusedForProtocol(node, this.deps.nodes.mismatchOf(node.id));
    if (!refused && (node.status !== 'ready' || !connected)) return;
    // A run's test machine joined as a node (VM-667) lives as long as its run: never auto-updated.
    if (isTestNode(node)) return;
    const state = autoUpdateState({
      node,
      live: this.deps.nodes.liveBuild(node.id),
      refused,
      master: this.deps.build(),
    });
    const target = state.target;
    if (!state.update_available || !target) return;
    if (state.channel === 'follow_master' && this.deps.updateJobs) {
      this.follow(node, target, state.current);
      return;
    }
    if (refused) return;
    const now = this.now();
    const last = this.attempts.get(node.id);
    if (last && last.commit === target.commit && now - last.at < AUTO_UPDATE_RETRY_MS) return;
    if (ACTIVE.some((status) => this.deps.repos.runs.list({ node_id: node.id, status }).length > 0)) return;
    const prune = nodeSetting(node.settings ?? {}, 'maintenance.prune_window');
    const windows = prune ? [prune] : node.work_windows;
    try {
      if (windows.length && !inWorkWindows(now, windows, timeZone)) return;
    } catch {
      return;
    }
    this.attempts.set(node.id, { commit: target.commit, at: now });
    const p: Pending = {
      from: node.vibem_version,
      version: target.version,
      commit: target.commit,
      image: target.image,
      at: now,
    };
    this.deps.repos.nodes.setState(node.id, { status: 'cordoned', cordon_reason: 'auto_update' });
    this.publish('node.auto_update.started', node, `node ${node.name} auto-updates to ${label(p)} (${state.channel})`, {
      channel: state.channel,
      from: state.current,
      version: target.version,
      commit: target.commit,
      image: target.image,
    });
    try {
      await this.deps.nodes.selfUpdate(node.id, {
        image: target.image,
        registry: null,
        username: null,
        password: null,
      });
      this.pending.set(node.id, { ...p, at: this.now() });
    } catch (err) {
      this.uncordon(this.deps.repos.nodes.get(node.id) ?? node);
      this.fail(node, p, err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * `follow_master` (VM-1593): queue the `node.update` job (it drains the node itself) unless one runs or the latest one
   * for this build failed.
   */
  private follow(node: Node, target: { version: string; commit: string; image: string }, from: object): void {
    const jobs = this.deps.updateJobs!;
    const { active, failed } = autoJobState(jobs.latestJob(node.id), target.commit);
    if (active || failed) return;
    try {
      const job = jobs.enqueueAuto(node.id, target);
      this.publish('node.auto_update.started', node, `node ${node.name} follows the master to ${label(target)}`, {
        channel: 'follow_master',
        from,
        version: target.version,
        commit: target.commit,
        image: target.image,
        job_id: job.id,
      });
    } catch {
      // A manual update queued meanwhile, the node gone: the next tick looks again (no event per tick).
    }
  }

  /** Back to ready when the update cordoned it (an owner's own cordon meanwhile is the owner's to lift). */
  private uncordon(node: Node): void {
    const current = this.deps.repos.nodes.get(node.id);
    if (current?.status === 'cordoned' && current.cordon_reason === 'auto_update') {
      this.deps.repos.nodes.setState(node.id, { status: 'ready' });
    }
  }

  private fail(node: Node, p: Pending, why: string): void {
    this.publish('node.auto_update.failed', node, `auto-update of ${node.name} to ${label(p)} failed: ${why}`, {
      version: p.version,
      commit: p.commit,
      image: p.image,
      error: why.slice(0, 2000),
    });
    this.health.raise({
      key: autoUpdateKey(node.id),
      node_id: node.id,
      title: `Auto-update of ${node.name} failed`,
      context:
        `VibeMachine tried to update **${node.name}** to ${label(p)} (\`${p.image}\`): ${why}.\n\n` +
        `The node keeps running ${node.vibem_version}. The next attempt of this build is in ` +
        `${AUTO_UPDATE_RETRY_MS / 3_600_000} h; set \`maintenance.auto_update\` to \`off\` on the node to stop them.`,
      urgency: 'normal',
    });
  }

  private publish(type: string, node: Node, summary: string, data: Record<string, unknown>): void {
    this.deps.events?.publish({
      type,
      actor: 'system',
      node_id: node.id,
      summary,
      data: { node_id: node.id, name: node.name, ...data } as never,
    });
  }
}

const label = (p: { version: string; commit: string }) => `${p.version} (${p.commit.slice(0, 8)})`;
