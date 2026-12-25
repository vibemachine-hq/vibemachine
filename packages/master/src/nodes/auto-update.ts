/**
 * Node auto-update, part A (task VM-438 of VM-199): what a node should run and whether it does. Channels
 * (`maintenance.auto_update`): `off`; `latest` and `follow_master` (VM-1593, the default) = the master's own build
 * (version + commit); `stable` = the same, but
 * only when that build is a tagged release (`v<version>`, `build-info.json` `release`). A target exists only when the
 * master runs a published release image (VM-1333): that multi-arch ref is every node's target. A master on a local
 * build has none — VibeMachine images are never built on nodes (VM-1581). Pure: the caller passes the master's build
 * and the node's hello. Applying an update is part B (VM-439) and the trigger part C (VM-440).
 */
import {
  JOB_TERMINAL,
  PROTOCOL_VERSION,
  nodeSetting,
  publishedImage,
  type Job,
  type Node,
  type NodeAutoUpdate,
} from '@vibem/shared';

export interface MasterBuild {
  version: string;
  commit: string | null;
  dirty: boolean | null;
  release?: boolean | null;
  /** The image the master runs (`VIBEM_IMAGE`); a published one (VM-1333) is every node's target as it is. */
  image?: string | null;
}

const short = (commit: string) => commit.slice(0, 8);

/** Two commits are the same one, also when one is abbreviated (a build stamp keeps 7–40 hex digits). */
export function sameCommit(a: string, b: string): boolean {
  const n = Math.min(a.length, b.length);
  return n >= 7 && a.slice(0, n).toLowerCase() === b.slice(0, n).toLowerCase();
}

/**
 * Whether a node runs the master's build (VM-1616). A node reports package.json's version (`X.Y.Z`, its hello) and
 * its build commit; a master on a nightly image reports the nightly's (`X.Y.Z-nightly.YYYYMMDD`). So the commits
 * decide when both are known; else the versions, the master's without its nightly suffix.
 */
export function runsMasterBuild(
  node: { version: string; commit: string | null },
  master: { version: string; commit: string | null },
): boolean {
  if (node.commit && master.commit) return sameCommit(node.commit, master.commit);
  return sameVersion(node.version, master.version);
}

/**
 * A node's version (package.json's) is the master's, a nightly master's without its `-nightly.YYYYMMDD[.N]` (VM-1616,
 * VM-1949).
 */
export function sameVersion(nodeVersion: string, masterVersion: string): boolean {
  return nodeVersion === masterVersion || nodeVersion === masterVersion.replace(/-nightly\.\d{8}(?:\.[1-9]\d*)?$/, '');
}

export interface AutoUpdateInput {
  node: Pick<Node, 'arch' | 'vibem_version' | 'settings'>;
  /** Connected with a hello; `commit` from it (null = unknown: built from sources or an older node). */
  live: { commit: string | null } | null;
  /** Not connected because the master refused its protocol ({@link refusedForProtocol}); `commit` from that hello. */
  refused?: { proto: number; commit: string | null } | null;
  master: MasterBuild;
}

/**
 * The mismatch of a node that is out of service only for its protocol (VM-2320): the `node.update` job reaches it on its
 * next connect. Null for a node someone else cordoned: that cordon keeps its reason, and the node stays as it is.
 */
export function refusedForProtocol<T>(node: Pick<Node, 'status' | 'cordon_reason'>, mismatch: T | null): T | null {
  return node.status === 'cordoned' && node.cordon_reason === 'protocol_mismatch' ? mismatch : null;
}

export function autoUpdateState({ node, live, refused, master }: AutoUpdateInput): NodeAutoUpdate {
  const channel = nodeSetting(node.settings ?? {}, 'maintenance.auto_update');
  const current = { version: node.vibem_version, commit: (live ?? refused)?.commit ?? null };
  const none = (reason: string): NodeAutoUpdate => ({
    channel,
    current,
    target: null,
    update_available: false,
    reason,
  });
  if (channel === 'off') return none('auto-update is off (maintenance.auto_update)');
  if (!master.commit) return none('the master runs without a build stamp (from sources): nothing to update to');
  if (master.dirty) {
    return none(`the master runs an uncommitted build of ${short(master.commit)}: nothing to update to`);
  }
  if (channel === 'stable' && master.release !== true) {
    return none(`no stable release yet: the master's build ${short(master.commit)} is not tagged v${master.version}`);
  }
  // A published master image (VM-1333) is multi-arch and public; a local build has nothing nodes could pull.
  const image = publishedImage(master.image)?.ref;
  if (!image) {
    return none(
      `the master runs a local build of ${short(master.commit)}, not a published image: update nodes with the ` +
        'deploy scripts',
    );
  }
  const target = { version: master.version, commit: master.commit, image };
  const at = (reason: string, update_available: boolean): NodeAutoUpdate => ({
    channel,
    current,
    target,
    update_available,
    reason,
  });
  if (!live && !refused) return at('not connected', false);
  // Only the `node.update` job of `follow_master` reaches a refused node (VM-2320); the others need a connection.
  if (!live && channel !== 'follow_master') {
    return at(
      `refused for its protocol ${refused!.proto} (the master speaks ${PROTOCOL_VERSION}): update it by hand`,
      false,
    );
  }
  // The commit is the build: a nightly master's version is not the one its nodes report (VM-1616).
  if (current.commit && sameCommit(current.commit, target.commit)) return at('up to date', false);
  const from = current.commit ? `${current.version} (${short(current.commit)})` : `${current.version} (build unknown)`;
  return at(`runs ${from}; ${target.version} (${short(target.commit)}) is available`, true);
}

/**
 * The state a node view shows for `follow_master` (VM-1593), from the node's latest `node.update` job: a job in flight
 * aimed at the target is the update in progress (since the job was queued: it may still wait for active runs); a failed
 * or cancelled one aimed at the target blocks it (no update offered by itself, so the node counts as behind).
 */
export function withUpdateJob(state: NodeAutoUpdate, job: Job | null): NodeAutoUpdate {
  if (state.channel !== 'follow_master' || !state.target || !job) return state;
  const aimed = (job.params as { target_commit?: unknown }).target_commit === state.target.commit;
  if (!(JOB_TERMINAL as readonly string[]).includes(job.status)) {
    return aimed || state.update_available
      ? {
          ...state,
          in_progress: state.in_progress ?? {
            version: state.target.version,
            commit: state.target.commit,
            since: job.created_at,
          },
        }
      : state;
  }
  if (aimed && job.status !== 'succeeded' && state.update_available) {
    return {
      ...state,
      update_available: false,
      reason:
        `the automatic update to ${state.target.version} (${short(state.target.commit)}) failed (job ${job.id}): it ` +
        'is tried again with the next master version, or update the node by hand',
    };
  }
  return state;
}
