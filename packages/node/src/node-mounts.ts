/**
 * The node's automatic mounts of a run (task VM-135, SPEC §4.7.2), checked on the node right before the run starts:
 * the master already refused forbidden paths, the node repeats the check on the **real** path (a symlink must not lead
 * to `/etc` or a login), refuses its own data dir (it holds `accounts/`, other sessions and caches) and home dirs that
 * hold a provider login (`~/.claude`, `~/.codex`, hard rule 5). A missing or refused `required` source fails the run
 * with the reason; an optional one is skipped with a note.
 */
import { readdir, realpath, stat } from 'node:fs/promises';
import type { NodeRunStartMessage, RuntimeMount } from '@vibem/shared';
import { nodeMountSourceProblem, nodeMountTargetProblem, normalMountPath, pathWithin } from '@vibem/shared/node';

type NodeMounts = NonNullable<NodeRunStartMessage['run']['node_mounts']>;

/** Entries that mark a directory holding provider logins or keys. */
const LOGIN_ENTRIES = new Set(['.claude', '.codex', '.claude.json', '.ssh', '.gnupg']);

export interface NodeMountFs {
  realpath(path: string): Promise<string>;
  isDirectoryOrFile(path: string): Promise<boolean>;
  entries(path: string): Promise<string[]>;
}

export const nodeMountFs: NodeMountFs = {
  realpath: (p) => realpath(p),
  isDirectoryOrFile: async (p) => {
    const st = await stat(p).catch(() => null);
    return !!st && (st.isDirectory() || st.isFile());
  },
  entries: (p) => readdir(p).catch(() => []),
};

export interface CheckedNodeMounts {
  mounts: RuntimeMount[];
  /** Optional mounts left out, with the reason. */
  skipped: string[];
  /** Why the run cannot start (a required mount is missing or refused); null = it can. */
  refused: string | null;
}

/** Checks the run's node mounts; `dataDir` = this node's data dir (never mounted, nor targeted). */
export async function checkNodeMounts(
  list: NodeMounts | undefined,
  opts: { dataDir?: string | undefined; fs?: NodeMountFs } = {},
): Promise<CheckedNodeMounts> {
  const fs = opts.fs ?? nodeMountFs;
  const extra = opts.dataDir ? [opts.dataDir] : [];
  const out: CheckedNodeMounts = { mounts: [], skipped: [], refused: null };
  for (const m of list ?? []) {
    const problem = await mountProblem(m, extra, fs);
    if (!problem) {
      out.mounts.push({ source: m.source, target: normalMountPath(m.target)!, readonly: m.readonly, keepOwner: true });
      continue;
    }
    if (m.required) {
      out.refused = `required mount ${m.source} → ${m.target}: ${problem}`;
      return out;
    }
    out.skipped.push(`${m.source} → ${m.target}: ${problem}`);
  }
  return out;
}

async function mountProblem(m: NodeMounts[number], extra: readonly string[], fs: NodeMountFs): Promise<string | null> {
  const given = nodeMountTargetProblem(m.target);
  if (given) return given;
  const target = normalMountPath(m.target)!;
  for (const d of extra) {
    if (pathWithin(target, d) || pathWithin(d, target)) return `target ${target} is the node's data dir`;
  }
  return sourceProblem(m.source, extra, fs);
}

/**
 * Whether a configured mount source could be mounted now (task VM-226: the heartbeat's `mount_sources`), by the same
 * rules as at run start; null = present and allowed.
 */
export function mountSourceProblem(
  source: string,
  opts: { dataDir?: string | undefined; fs?: NodeMountFs } = {},
): Promise<string | null> {
  return sourceProblem(source, opts.dataDir ? [opts.dataDir] : [], opts.fs ?? nodeMountFs);
}

async function sourceProblem(source: string, extra: readonly string[], fs: NodeMountFs): Promise<string | null> {
  const m = { source };
  const given = nodeMountSourceProblem(m.source, extra);
  if (given) return given;
  const real = await fs.realpath(m.source).catch(() => null);
  if (!real || !(await fs.isDirectoryOrFile(real))) return `source ${m.source} is missing on this node`;
  if (real !== normalMountPath(m.source)) {
    const p = nodeMountSourceProblem(real, extra);
    if (p) return `source ${m.source} resolves to ${real}: ${p}`;
  }
  // A directory holding a login (a home dir mounted under another name, a parent of ~/.claude).
  for (const d of extra) {
    if (pathWithin(d, real)) return `source ${real} contains the node's data dir`;
  }
  const inside = (await fs.entries(real)).filter((e) => LOGIN_ENTRIES.has(e));
  if (inside.length) return `source ${real} holds ${inside.join(', ')} (logins and keys are never mounted)`;
  return null;
}
