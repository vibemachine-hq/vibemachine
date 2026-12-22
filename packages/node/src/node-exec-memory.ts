/**
 * Memory limit of `vibem node exec` commands that run as child processes (task VM-2235, SPEC §17.41). The node may run
 * in a container without systemd and shares its cgroup, so there is no cgroup per command. Instead:
 *
 * - {@link ExecMemoryWatch} adds up the memory the command's processes really use, ten times a second; the executor
 *   kills the command once that passes `memory_mb`;
 * - the wrapper's `ulimit -d` ({@link execDataCapMb}) bounds what one process can take between two looks.
 *
 * Not `ulimit -v`: V8, Go and the JVM reserve far more address space than they use and crash at startup under it.
 * `RLIMIT_DATA` counts only private writable memory, so such reservations are free.
 */
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

/** Time between two looks at the command's memory. */
export const EXEC_MEMORY_POLL_MS = 100;
/** Room above `memory_mb` in the per-process data cap: thread stacks and heaps mapped writable but never touched. */
const DATA_CAP_ROOM_MB = 1024;
/** Processes known as foreign are skipped; every this many looks they are read again (their pid may be reused). */
const FORGET_EVERY = 20;

/** The `ulimit -d` of each process of a command with this memory limit (MB). */
export function execDataCapMb(memoryMb: number): number {
  return memoryMb + DATA_CAP_ROOM_MB;
}

/** What a program prints when an allocation fails. V8's "heap out of memory" is its own heap limit, not ours. */
const ALLOCATION_FAILED =
  /(?<!heap )out of memory|cannot allocate memory|memory exhausted|bad_alloc|MemoryError|allocation failed/i;

/** Notices a failed allocation in a command's stderr, also when the words are split over two chunks. */
export class AllocationFailure {
  seen = false;
  private tail = '';

  write(chunk: Buffer): void {
    if (this.seen) return;
    const text = this.tail + chunk.toString('utf8');
    this.seen = ALLOCATION_FAILED.test(text);
    this.tail = text.slice(-64);
  }
}

interface Proc {
  pid: number;
  ppid: number;
  /** Session id (Linux) or process group (`ps`): the command starts as the leader of both. */
  group: number;
  /** Start time; tells a reused pid apart. Empty from `ps`. */
  start: string;
  /** Only from `ps`; on Linux memory is read for the command's own processes alone. */
  rssKb?: number;
}

/** The memory of one command: its session, and every descendant that left it (`setsid`), also once orphaned. */
export class ExecMemoryWatch {
  private readonly own = new Map<number, string>();
  private readonly foreign = new Set<number>();
  private looks = 0;

  constructor(
    private readonly root: number,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  /** The command's processes as last seen. */
  pids(): number[] {
    return [...this.own.keys()];
  }

  /** Memory the command uses now (MB). */
  async usedMb(): Promise<number> {
    if (this.platform !== 'linux') {
      const procs = await psProcs();
      this.claim(procs, new Set(procs.map((p) => p.pid)));
      return procs.reduce((kb, p) => kb + (this.own.has(p.pid) ? (p.rssKb ?? 0) : 0), 0) / 1024;
    }
    if (this.looks++ % FORGET_EVERY === 0) this.foreign.clear();
    const alive = new Set(
      readdirSync('/proc')
        .filter((n) => /^\d+$/.test(n))
        .map(Number),
    );
    const procs: Proc[] = [];
    for (const pid of alive) {
      const p = this.foreign.has(pid) ? null : readProc(pid);
      if (p) procs.push(p);
    }
    this.claim(procs, alive);
    for (const p of procs) if (!this.own.has(p.pid)) this.foreign.add(p.pid);
    return this.pids().reduce((kb, pid) => kb + memoryKb(pid), 0) / 1024;
  }

  /** Finds the command's processes among `procs`; forgets ended ones. */
  private claim(procs: Proc[], alive: ReadonlySet<number>): void {
    for (const pid of this.own.keys()) if (!alive.has(pid)) this.own.delete(pid);
    for (const p of procs) if (this.own.has(p.pid) && this.own.get(p.pid) !== p.start) this.own.delete(p.pid);
    for (let found = true; found;) {
      found = false;
      for (const p of procs) {
        if (this.own.has(p.pid)) continue;
        if (p.pid !== this.root && p.group !== this.root && !this.own.has(p.ppid)) continue;
        this.own.set(p.pid, p.start);
        found = true;
      }
    }
  }
}

function readProc(pid: number): Proc | null {
  const stat = read(`/proc/${pid}/stat`);
  // The command name is in parentheses and may contain anything; then: state ppid pgrp session … starttime (22nd).
  const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return f.length < 20 ? null : { pid, ppid: Number(f[1]), group: Number(f[3]), start: f[19]! };
}

/**
 * Memory of a process that only it accounts for (kB): anonymous, shared and swapped; file pages can be reclaimed.
 * Shared pages count by their share (`smaps_rollup`), so forked workers are not counted once each; a process of
 * another user (`sudo`) only shows its `status`, which counts them in full.
 */
function memoryKb(pid: number): number {
  const sum = (text: string, keys: RegExp) => [...text.matchAll(keys)].reduce((kb, m) => kb + Number(m[1]), 0);
  const status = sum(read(`/proc/${pid}/status`), /^(?:RssAnon|RssShmem|VmSwap):\s+(\d+)/gm);
  // Walking the page tables costs more than the rest: only for processes big enough to matter.
  if (status < 4096) return status;
  const rollup = read(`/proc/${pid}/smaps_rollup`);
  return /^Pss_Anon:/m.test(rollup) ? sum(rollup, /^(?:Pss_Anon|Pss_Shmem|SwapPss):\s+(\d+)/gm) : status;
}

/** A /proc file; empty when the process is gone or the file is not ours to read. */
function read(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

/** Processes without `/proc` (macOS). */
function psProcs(): Promise<Proc[]> {
  return new Promise((resolve, reject) => {
    execFile('ps', ['-axo', 'pid=,ppid=,pgid=,rss='], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      const rows = stdout.split('\n').map((l) => l.trim().split(/\s+/).map(Number));
      resolve(
        rows
          .filter((r) => r.length === 4)
          .map((r) => ({ pid: r[0]!, ppid: r[1]!, group: r[2]!, start: '', rssKb: r[3]! })),
      );
    });
  });
}
