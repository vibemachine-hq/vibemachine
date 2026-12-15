/**
 * Stuck placement (task VM-948): ready work of a mode or lane that no node takes for `cluster.placement_wait_minutes`
 * (default 15) raises one health item per project and mode/lane — also when the reason is not the owner's alone to fix
 * (a node only busy with reservations, another refusing the mode), which the VM-117/VM-770 items do not cover. The
 * item lists each node's reason, offers fixes as options (allow the mode on a node, start now on a node) and resolves
 * itself when a run of its mode/lane starts.
 */
import { configModeOf, isSideMode, type Project } from '@vibem/shared';
import { utcStamp } from './side-stuck.js';

export const PLACEMENT_WAIT_PREFIX = 'placement-wait:';
/** Option keys: `allow:<node id>` adds the mode to the node's `runtime.allowed_modes`; `start:<node id>` starts now. */
export const ALLOW_OPTION = 'allow:';
export const START_OPTION = 'start:';

/** The stream a waiting run belongs to: its mode and, for dev runs of a lane, the lane. */
export interface WaitStream {
  mode: string;
  lane?: { id: string; key: string } | null;
}

/** `placement-wait:<project id>:<mode>` or `…:dev:<lane id>`. */
export const placementWaitKey = (projectId: string, s: WaitStream) =>
  `${PLACEMENT_WAIT_PREFIX}${projectId}:${s.mode}${s.lane ? `:${s.lane.id}` : ''}`;

/** `{ project, mode, lane }` of a key, or null for another key. */
export function parsePlacementWaitKey(key: string): { projectId: string; mode: string; laneId: string | null } | null {
  if (!key.startsWith(PLACEMENT_WAIT_PREFIX)) return null;
  const [projectId, mode, laneId] = key.slice(PLACEMENT_WAIT_PREFIX.length).split(':');
  if (!projectId || !mode) return null;
  return { projectId, mode, laneId: laneId ?? null };
}

/** A placement refusal: `no node can take the run: <node>: <why>; …` (RunService.place). */
export const NO_PLACEMENT = /^no node can take the run: /;

export type NodeBlock = 'mode_not_allowed' | 'resources' | 'run_limit' | 'cordoned' | 'accounts' | 'offline' | 'other';

export interface NodeRefusal {
  node: string;
  reason: string;
  block: NodeBlock;
}

/** Per node: its name and refusal, classified for the fixes. Empty when the message is not a placement refusal. */
export function nodeRefusals(message: string): NodeRefusal[] {
  if (!NO_PLACEMENT.test(message)) return [];
  return message
    .replace(NO_PLACEMENT, '')
    .split('; ')
    .map((part) => {
      const at = part.indexOf(': ');
      const node = at > 0 ? part.slice(0, at) : part;
      const reason = at > 0 ? part.slice(at + 2) : '';
      return { node, reason, block: classify(reason) };
    })
    .filter((r) => r.node && r.reason);
}

function classify(reason: string): NodeBlock {
  if (/runs not allowed \(node setting runtime\.allowed_modes\)/.test(reason)) return 'mode_not_allowed';
  if (/^(cordoned|draining)\b/.test(reason)) return 'cordoned';
  if (/^(not connected|unreachable)\b/.test(reason)) return 'offline';
  if (/run limit \(/.test(reason)) return 'run_limit';
  if (/not enough allocatable resources|free RAM .* MB <|fits these run limits/.test(reason)) return 'resources';
  if (/no usable (\w+ )?account/.test(reason)) return 'accounts';
  return 'other';
}

const BLOCK_LABEL: Record<NodeBlock, string> = {
  mode_not_allowed: 'mode not allowed',
  resources: 'resources',
  run_limit: 'run limit',
  cordoned: 'cordoned',
  accounts: 'accounts',
  offline: 'offline',
  other: 'other',
};

export interface PlacementWaitInput {
  project: Pick<Project, 'id' | 'name'>;
  stream: WaitStream;
  /** The last refusal message (`no node can take the run: …`). */
  reason: string;
  since: number;
  /** Ids of the nodes by name (for the fix options); a node missing here gets no option. */
  nodeIds: ReadonlyMap<string, string>;
  /** The node placement would take with `force` (VM-177: only its reservations are short), if any. */
  forceNode?: string | null;
  /** A live fact per node shown beside its reason, e.g. `free RAM now 2.1 GB of 7.6 GB` (reserved vs used). */
  usage?: (node: string) => string | null;
  /** Keys of the waiting tasks, when known. */
  waiting?: readonly string[];
}

export interface PlacementWaitItem {
  key: string;
  title: string;
  context: string;
  options: { key: string; label: string; description?: string }[];
}

const what = (s: WaitStream) =>
  s.lane ? `${s.mode} runs of lane ${s.lane.key}` : isSideMode(s.mode) ? `${s.mode} variant runs` : `${s.mode} runs`;

/** The item: title, per-node reasons, the fixes as options. */
export function placementWaitItem(i: PlacementWaitInput): PlacementWaitItem {
  const refusals = nodeRefusals(i.reason);
  // A side stream's runs (design variants) are dev runs (VM-1839): the mode a node allows is `dev` (VM-2041).
  const runMode = configModeOf(i.stream.mode);
  const startWhat = isSideMode(i.stream.mode) ? `${i.stream.mode} variant run` : `${i.stream.mode} run`;
  const options: PlacementWaitItem['options'] = [];
  const seen = new Set<string>();
  const add = (key: string, label: string, description: string) => {
    if (seen.has(key) || options.length >= 8) return;
    seen.add(key);
    options.push({ key, label: label.slice(0, 200), description });
  };
  for (const r of refusals) {
    const id = i.nodeIds.get(r.node);
    if (!id) continue;
    if (r.block === 'mode_not_allowed') {
      add(
        `${ALLOW_OPTION}${id}`,
        `Allow ${runMode} runs on ${r.node}`,
        `Adds ${runMode} to runtime.allowed_modes of ${r.node}; the scheduler starts the run on its next pass if the node has room.`,
      );
    }
  }
  const startOn = (node: string, why: string) => {
    const id = i.nodeIds.get(node);
    if (id) add(`${START_OPTION}${id}`, `Start a ${startWhat} now on ${node}`, why);
  };
  if (i.forceNode) {
    startOn(i.forceNode, `Starts it on ${i.forceNode} although its allocatable resources are reserved (force).`);
  }
  // A manual start does not count toward `capacity.max_runs` (only the scheduler's starts do).
  for (const r of refusals) {
    if (r.block === 'run_limit' && /capacity\.max_runs/.test(r.reason)) {
      startOn(r.node, `A manual start is not held by ${r.node}'s run limit (capacity.max_runs).`);
    }
  }
  const lines = refusals.length
    ? refusals.map((r) => {
        const fact = i.usage?.(r.node);
        return `- **${r.node}** (${BLOCK_LABEL[r.block]}): ${r.reason}${fact ? ` — ${fact}` : ''}`;
      })
    : [`> ${i.reason.slice(0, 2000)}`];
  const hints: string[] = [];
  const blocks = new Set(refusals.map((r) => r.block));
  if (blocks.has('mode_not_allowed')) {
    hints.push(`allow ${runMode} runs on a node (node page → Placement → Allowed modes)`);
  }
  if (blocks.has('resources')) {
    hints.push('free a node (stop an idle chat or controller), lower the run limits, or start it anyway (force)');
  }
  if (blocks.has('cordoned')) hints.push('uncordon a node (node page)');
  if (blocks.has('accounts')) hints.push('log an account in again or wait for its limit (Accounts)');
  if (blocks.has('run_limit')) hints.push("raise a node's run limit or start the run by hand");
  return {
    key: placementWaitKey(i.project.id, i.stream),
    title: `${what(i.stream)[0]!.toUpperCase()}${what(i.stream).slice(1)} wait for a node in ${i.project.name}`,
    context: [
      `Since ${utcStamp(i.since)} ready ${i.stream.mode} work of ${i.project.name}${i.stream.lane ? ` (lane ${i.stream.lane.key})` : ''} could not start: no node takes the run.`,
      ...(i.waiting?.length
        ? [
            `Waiting: ${i.waiting.slice(0, 10).join(', ')}${i.waiting.length > 10 ? ` and ${i.waiting.length - 10} more` : ''}.`,
          ]
        : []),
      '',
      'Per node:',
      ...lines,
      '',
      ...(hints.length ? [`Fix: ${hints.join('; ')}.`, ''] : []),
      `This item resolves itself when a ${what(i.stream).replace(/ runs/, ' run')} starts.`,
    ].join('\n'),
    options,
  };
}
