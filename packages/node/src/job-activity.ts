/**
 * Whether a background job a finished turn left is still working (SPEC §6.1, VM-3090). During a hold the node samples the
 * session's processes through the runtime handle's `exec` (container or host unit): the job's process tree is found by
 * its command line, and it works when the tree used CPU or its output files grew since the previous sample. A process
 * that listens on a port, and what it started, is a server: its CPU does not count, and with one in the tree growing
 * output is its log.
 */
import { PROC_SCRIPT, parseProcSnapshot, type ProcSnapshot } from './run-monitor.js';

const FILES = '--files';
const GROUPS = '--cgroups';

/** {@link PROC_SCRIPT}, then the regular files behind stdout, stderr and fd 3 (`tee`) with their size, and the cgroups. */
export const ACTIVITY_SCRIPT = [
  PROC_SCRIPT,
  `echo ${FILES}`,
  'for d in /proc/[0-9]*; do',
  '  for n in 1 2 3; do',
  '    f="$d/fd/$n"',
  '    [ -f "$f" ] || continue',
  '    s=$(stat -L -c "%s %d:%i" "$f" 2>/dev/null) || continue',
  '    echo "${d#/proc/} $s"',
  '  done',
  'done',
  `echo ${GROUPS}`,
  'for d in /proc/[0-9]*; do',
  '  while read -r g; do echo "${d#/proc/} $g"; done < "$d/cgroup" 2>/dev/null',
  'done',
  // A process that ended meanwhile is no failure of the script.
  'true',
].join('\n');

export interface ActivitySample extends ProcSnapshot {
  at: number;
  /** Regular files a process writes its output to: size by file. */
  files: { pid: number; size: number; file: string }[];
}

/**
 * Parses the output of {@link ACTIVITY_SCRIPT}; null without processes (no `/proc`: macOS). `unit` keeps only the
 * processes of that systemd unit: a host run sees every process of the machine, also another run's same command.
 */
export function parseActivity(text: string, at: number, unit?: string): ActivitySample | null {
  const [head = '', tail = ''] = split(text, FILES);
  const [files, groups] = split(tail, GROUPS);
  const snap = parseProcSnapshot(head);
  if (snap.procs.length === 0) return null;
  let procs = snap.procs;
  if (unit) {
    const mine = new Set<number>();
    for (const line of (groups ?? '').split('\n')) {
      const at = line.indexOf(' ');
      if (at > 0 && line.slice(at).split('/').includes(`${unit}.service`)) mine.add(Number(line.slice(0, at)));
    }
    procs = procs.filter((p) => mine.has(p.pid));
  }
  return {
    ...snap,
    procs,
    at,
    files: (files ?? '').split('\n').flatMap((line) => {
      const m = /^(\d+) (\d+) (\S+)$/.exec(line.trim());
      return m ? [{ pid: Number(m[1]), size: Number(m[2]), file: m[3]! }] : [];
    }),
  };
}

function split(text: string, marker: string): [string, string?] {
  // Also right at the start: the section before it was empty.
  const at = `\n${text}`.indexOf(`\n${marker}\n`);
  return at < 0 ? [text] : [text.slice(0, at), text.slice(at + marker.length + 1)];
}

/** A tree that used at least this share of one CPU between two samples works; an idle watcher stays below it. */
export const WORKING_CPU_SHARE = 0.05;
/** Clock ticks per second (`getconf CLK_TCK`; 100 on Linux). */
const HZ = 100;

/** Whether the job whose processes `isJob` recognizes by their command line worked between the two samples. */
export function jobWorked(prev: ActivitySample, now: ActivitySample, isJob: (cmd: string) => boolean): boolean {
  const seconds = (now.at - prev.at) / 1000;
  if (seconds <= 0) return false;
  const children = new Map<number, number[]>();
  for (const p of now.procs) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p.pid]);
  const treeOf = (roots: number[]) => {
    const tree = new Set<number>();
    const todo = [...roots];
    for (let pid = todo.pop(); pid !== undefined; pid = todo.pop()) {
      if (tree.has(pid)) continue;
      tree.add(pid);
      todo.push(...(children.get(pid) ?? []));
    }
    return tree;
  };
  const tree = treeOf(now.procs.filter((p) => isJob(p.cmd)).map((p) => p.pid));
  if (tree.size === 0) return false;
  const listening = new Set(now.listening.map((l) => l.inode));
  const listeners = now.procs.filter((p) => tree.has(p.pid) && p.sockets.some((s) => listening.has(s)));
  const servers = treeOf(listeners.map((p) => p.pid));

  const before = new Map(prev.procs.map((p) => [`${p.pid}:${p.start}`, p.ticks + p.child_ticks]));
  let ticks = 0;
  for (const p of now.procs) {
    if (!tree.has(p.pid) || servers.has(p.pid)) continue;
    ticks += Math.max(0, p.ticks + p.child_ticks - (before.get(`${p.pid}:${p.start}`) ?? 0));
  }
  if (ticks / HZ >= seconds * WORKING_CPU_SHARE) return true;

  if (servers.size > 0) return false;
  const sizes = new Map(prev.files.map((f) => [f.file, f.size]));
  return now.files.some((f) => tree.has(f.pid) && f.size > (sizes.get(f.file) ?? 0));
}
