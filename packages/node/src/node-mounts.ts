/**
 * The node's automatic mounts of a run (task VM-135, SPEC §4.7.2), checked on the node right before the run starts:
 * the master already refused forbidden paths, the node repeats the check on the **real** path (a symlink must not lead
 * to `/etc` or a login), refuses its own data dir (it holds `accounts/`, other sessions and caches) and home dirs that
 * hold a provider login (`~/.claude`, `~/.codex`, hard rule 5). A missing or refused `required` source fails the run
 * with the reason; an optional one is skipped with a note. A containerised node looks at the Docker host's filesystem
 * (`host-mounts.ts`, task VM-3074), a native one at its own.
 */
import { readdir, realpath, stat } from 'node:fs/promises';
import type { NodeRunStartMessage, RuntimeMount } from '@vibem/shared';
import { nodeMountSourceProblem, nodeMountTargetProblem, normalMountPath, pathWithin } from '@vibem/shared/node';

type NodeMounts = NonNullable<NodeRunStartMessage['run']['node_mounts']>;

/** Entries that mark a directory holding provider logins or keys. */
export const LOGIN_ENTRIES = new Set(['.claude', '.codex', '.claude.json', '.ssh', '.gnupg']);

/** A source the lookup could not read: not the same as missing. */
export class MountUnreadable extends Error {}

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

/** The filesystem the sources are checked on, and its paths that are never mounted besides the node's data dir. */
export interface MountSourceView {
  fs: NodeMountFs;
  forbidden: readonly string[];
}

export interface NodeMountCheckOptions {
  dataDir?: string | undefined;
  fs?: NodeMountFs | undefined;
  /** Looks the sources up where Docker resolves them (a containerised node); default: this process's filesystem. */
  view?: ((sources: readonly string[]) => Promise<MountSourceView>) | undefined;
}

export interface SkippedNodeMount {
  source: string;
  target: string;
  problem: string;
}

export interface CheckedNodeMounts {
  mounts: RuntimeMount[];
  /** Optional mounts left out, with the reason. */
  skipped: SkippedNodeMount[];
  /** Why the run cannot start (a required mount is missing or refused); null = it can. */
  refused: string | null;
}

/** `<source> → <target>: <problem>; …` for logs. */
export const skippedMountsText = (skipped: readonly SkippedNodeMount[]) =>
  skipped.map((s) => `${s.source} → ${s.target}: ${s.problem}`).join('; ');

/** Where to check, or why the sources cannot be checked now. */
async function lookAt(
  sources: readonly string[],
  opts: NodeMountCheckOptions,
): Promise<{ fs: NodeMountFs; extra: string[]; failed?: string }> {
  const extra = opts.dataDir ? [opts.dataDir] : [];
  const fs = opts.fs ?? nodeMountFs;
  if (!opts.view || sources.length === 0) return { fs, extra };
  try {
    const view = await opts.view(sources);
    return { fs: view.fs, extra: [...new Set([...extra, ...view.forbidden])] };
  } catch (err) {
    return { fs, extra, failed: (err instanceof Error ? err.message : String(err)).slice(0, 300) };
  }
}

/** Checks the run's node mounts; `dataDir` = this node's data dir (never mounted, nor targeted). */
export async function checkNodeMounts(
  list: NodeMounts | undefined,
  opts: NodeMountCheckOptions = {},
): Promise<CheckedNodeMounts> {
  const { fs, extra, failed } = await lookAt(
    (list ?? []).map((m) => m.source),
    opts,
  );
  const out: CheckedNodeMounts = { mounts: [], skipped: [], refused: null };
  for (const m of list ?? []) {
    const problem = failed
      ? `source ${m.source} could not be checked on the host: ${failed}`
      : await mountProblem(m, extra, fs);
    if (!problem) {
      out.mounts.push({ source: m.source, target: normalMountPath(m.target)!, readonly: m.readonly, keepOwner: true });
      continue;
    }
    if (m.required) {
      out.refused = `required mount ${m.source} → ${m.target}: ${problem}`;
      return out;
    }
    out.skipped.push({ source: m.source, target: m.target, problem });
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

/** The same for several sources at once, by a view; rejects when they cannot be looked up. */
export async function mountSourceProblems(
  sources: readonly string[],
  view: NonNullable<NodeMountCheckOptions['view']>,
  dataDir: string,
): Promise<Map<string, string | null>> {
  const { fs, forbidden } = await view(sources);
  const extra = [...new Set([dataDir, ...forbidden])];
  return new Map(await Promise.all(sources.map(async (s) => [s, await sourceProblem(s, extra, fs)] as const)));
}

async function sourceProblem(source: string, extra: readonly string[], fs: NodeMountFs): Promise<string | null> {
  const m = { source };
  const given = nodeMountSourceProblem(m.source, extra);
  if (given) return given;
  let unreadable: string | null = null;
  const real = await fs.realpath(m.source).catch((err: unknown) => {
    if (err instanceof MountUnreadable) unreadable = err.message;
    return null;
  });
  if (unreadable) return `source ${m.source} cannot be read on this node (${unreadable})`;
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
