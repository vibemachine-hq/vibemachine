/**
 * Node auto-update, part A (task VM-438 of VM-199): what a node should run and whether it does. Channels
 * (`maintenance.auto_update`): `off`; `latest` = the master's own build (version + commit); `stable` = the same, but
 * only when that build is a tagged release (`v<version>`, `build-info.json` `release`). A target exists once a node
 * image of that build for the node's arch was pushed to the registry by a node image build job (VM-277; the job
 * result records the commit), or at once when the master runs a published release image (VM-1333). Pure: the caller passes the master's build, the node's hello and the jobs. Applying an
 * update is part B (VM-439) and the trigger part C (VM-440).
 */
import {
  nodeSetting,
  publishedImage,
  type Job,
  type Node,
  type NodeAutoUpdate,
  type NodeImageBuildResult,
} from '@vibem/shared';
import { normalArch } from './node-image.js';
import { NODE_IMAGE_BUILD_JOB } from '../registry/node-image-build.js';

export interface MasterBuild {
  version: string;
  commit: string | null;
  dirty: boolean | null;
  release?: boolean | null;
  /** The image the master runs (`VIBEM_IMAGE`); a published one (VM-1333) is every node's target as it is. */
  image?: string | null;
}

const short = (commit: string) => commit.slice(0, 8);

/**
 * The pushed node image of `commit` for `arch` from the newest succeeded node image build (not a run image build), or
 * null. Jobs come newest first (the repository's order).
 */
export function nodeImageOfBuild(jobs: readonly Job[], arch: string, commit: string): string | null {
  for (const j of jobs) {
    if (j.kind !== NODE_IMAGE_BUILD_JOB || j.status !== 'succeeded') continue;
    if ((j.params as { target?: unknown } | null)?.target === 'run') continue;
    const r = j.result as (Partial<NodeImageBuildResult> & { commit?: unknown }) | null;
    if (!r?.pushed || typeof r.image !== 'string' || typeof r.arch !== 'string') continue;
    if (normalArch(r.arch) !== normalArch(arch) || r.commit !== commit) continue;
    return r.image;
  }
  return null;
}

export interface AutoUpdateInput {
  node: Pick<Node, 'arch' | 'vibem_version' | 'settings'>;
  /** Connected with a hello; `commit` from it (null = unknown: built from sources or an older node). */
  live: { commit: string | null } | null;
  master: MasterBuild;
  /** The node image build jobs, newest first. */
  jobs: readonly Job[];
}

export function autoUpdateState({ node, live, master, jobs }: AutoUpdateInput): NodeAutoUpdate {
  const channel = nodeSetting(node.settings ?? {}, 'maintenance.auto_update');
  const current = { version: node.vibem_version, commit: live?.commit ?? null };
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
  const arch = normalArch(node.arch);
  // A published master image (VM-1333) is multi-arch and public: no node image build needed.
  const image = publishedImage(master.image)?.ref ?? nodeImageOfBuild(jobs, arch, master.commit);
  if (!image) {
    return none(
      `no node image of the master's build ${short(master.commit)} for ${arch} in the registry yet ` +
        '(Settings → Registry → Node images builds one)',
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
  if (!live) return at('not connected', false);
  if (current.version === target.version && current.commit === target.commit) return at('up to date', false);
  const from = current.commit ? `${current.version} (${short(current.commit)})` : `${current.version} (build unknown)`;
  return at(`runs ${from}; ${target.version} (${short(target.commit)}) is available`, true);
}
