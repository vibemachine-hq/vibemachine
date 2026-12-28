/**
 * Live run monitor, node side (SPEC §17.29, task 183). For a run the node reads, inside the run container's PID and
 * network namespaces (one `docker exec` of a POSIX sh script over `/proc`, so it needs no tools in the image): the
 * process tree with command line, CPU %, RSS and runtime, the listening TCP ports with their process, plus — over the
 * Engine API — the container's own CPU/memory/PIDs and the run's child containers (task 180 labels). CPU % is the
 * delta since the previous snapshot of the same run (within a minute), else the average over the process lifetime.
 * Processes the agent left running in the background (re-parented to the container's init) are flagged.
 */
import type { RunPeaks } from './run-peaks.js';
import type { RunMonitorSnapshot } from '@vibem/shared';
import { VIBEM_LABELS } from '@vibem/shared/node';
import type { DockerEngine } from './docker/engine.js';
import { EGRESS_ROLE_LABEL, runContainerName } from './docker/runtime.js';

export type MonitorEngine = Pick<DockerEngine, 'json' | 'exec'>;

/** Reads `/proc` inside the container; sections are separated by `--<name>` lines. */
export const PROC_SCRIPT = [
  'echo --procs',
  'for d in /proc/[0-9]*; do',
  '  p=${d#/proc/}',
  '  [ -r "$d/stat" ] || continue',
  '  stat=$(cat "$d/stat" 2>/dev/null) || continue',
  // NULs, newlines and tabs become spaces (VM-1302): one line per process, whatever its arguments hold.
  '  cmd=$(tr "\\000\\n\\r\\t" "    " < "$d/cmdline" 2>/dev/null)',
  '  rss=0',
  '  while read -r k v rest; do [ "$k" = "VmRSS:" ] && rss=$v; done < "$d/status" 2>/dev/null',
  '  socks=""',
  '  for f in "$d"/fd/*; do l=$(readlink "$f" 2>/dev/null) || continue; case "$l" in socket:*) socks="$socks ${l#socket:}";; esac; done',
  '  printf "%s\\t%s\\t%s\\t%s\\t%s\\n" "$p" "$stat" "$rss" "$socks" "$cmd"',
  'done',
  'echo --uptime',
  'cat /proc/uptime',
  'echo --tcp',
  'cat /proc/net/tcp /proc/net/tcp6 2>/dev/null',
].join('\n');

export interface ProcSample {
  pid: number;
  ppid: number;
  state: string;
  /** utime + stime in clock ticks. */
  ticks: number;
  /** cutime + cstime: the CPU of its ended children, in clock ticks. */
  child_ticks: number;
  /** Start time in ticks after boot. */
  start: number;
  rss_kb: number;
  sockets: string[];
  /** The whole command line: Claude Code puts ~2000 characters before the command of a Bash call (VM-3090). */
  cmd: string;
}

export interface ListenSocket {
  port: number;
  address: string;
  inode: string;
}

export interface ProcSnapshot {
  procs: ProcSample[];
  uptime_s: number;
  listening: ListenSocket[];
}

/** The section markers {@link PROC_SCRIPT} prints; any other line, even one starting with `--`, is data. */
const SECTIONS = new Set(['--procs', '--uptime', '--tcp']);

/**
 * Parses the output of {@link PROC_SCRIPT}. A line in the procs section that does not start with a pid and a tab is the
 * rest of the previous process's command line (a newline in an argument from a script without VM-1302's `tr`).
 */
export function parseProcSnapshot(text: string): ProcSnapshot {
  const procs: ProcSample[] = [];
  const listening: ListenSocket[] = [];
  let uptime = 0;
  let section = '';
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (SECTIONS.has(line)) {
      section = line.slice(2);
      continue;
    }
    if (!line.trim()) continue;
    if (section === 'procs') {
      const last = procs.at(-1);
      if (!/^\d+\t/.test(line)) {
        if (last) last.cmd = `${last.cmd} ${line.trim()}`.trim();
        continue;
      }
      const [pid, stat, rss, socks, ...rest] = line.split('\t');
      const p = parseStat(Number(pid), stat ?? '');
      if (!p) continue;
      procs.push({
        ...p,
        rss_kb: Number(rss) || 0,
        // `readlink` gives `socket:[12345]`; the script strips `socket:`, the brackets go here (task 261).
        sockets: (socks ?? '')
          .split(/\s+/)
          .map((x) => x.replace(/^\[(\d+)\]$/, '$1'))
          .filter(Boolean),
        cmd: rest.join('\t').trim(),
      });
    } else if (section === 'uptime') {
      uptime = Number(line.split(/\s+/)[0]) || 0;
    } else if (section === 'tcp') {
      const s = parseTcpLine(line);
      if (s) listening.push(s);
    }
  }
  return { procs, uptime_s: uptime, listening };
}

/** `/proc/<pid>/stat`: the command is in parentheses and may contain spaces. */
function parseStat(pid: number, stat: string): Omit<ProcSample, 'rss_kb' | 'sockets' | 'cmd'> | null {
  const close = stat.lastIndexOf(')');
  if (!Number.isInteger(pid) || close < 0) return null;
  const f = stat
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  // After the command: state(3) ppid(4) … utime(14) stime(15) cutime(16) cstime(17) … starttime(22), i.e.
  // indexes 0, 1, 11, 12, 13, 14, 19.
  const num = (i: number) => Number(f[i]) || 0;
  return {
    pid,
    ppid: num(1),
    state: f[0] ?? '?',
    ticks: num(11) + num(12),
    child_ticks: num(13) + num(14),
    start: num(19),
  };
}

/** A LISTEN (state 0A) line of `/proc/net/tcp[6]`. */
function parseTcpLine(line: string): ListenSocket | null {
  const f = line.trim().split(/\s+/);
  if (f.length < 10 || f[3] !== '0A' || !f[1]?.includes(':')) return null;
  const [hexAddr, hexPort] = f[1].split(':') as [string, string];
  return { port: parseInt(hexPort, 16), address: hexAddress(hexAddr), inode: f[9]! };
}

function hexAddress(hex: string): string {
  if (hex.length === 8) {
    // Little-endian IPv4.
    return [6, 4, 2, 0].map((i) => parseInt(hex.slice(i, i + 2), 16)).join('.');
  }
  if (/^0+$/.test(hex)) return '::';
  if (hex === '00000000000000000000000001000000') return '::1';
  if (hex.startsWith('0000000000000000FFFF0000')) return hexAddress(hex.slice(24));
  return hex.toLowerCase();
}

export interface RunMonitorOptions {
  /** Clock ticks per second (`getconf CLK_TCK`; 100 on Linux). */
  hz?: number;
  now?: () => number;
  /** The run's peak memory so far (task VM-441), recorded by the heartbeat's run stats. */
  peaks?: Pick<RunPeaks, 'peak'>;
}

/** A process's command line in the monitor is cut to this length. */
const SHOWN_CMD_CHARS = 1000;

/** A previous sample older than this gives no CPU delta. */
const PREV_FRESH_MS = 60_000;

/** Collects {@link RunMonitorSnapshot}s; keeps the previous sample per run for CPU deltas. */
export class RunMonitor {
  private readonly prev = new Map<string, { at: number; ticks: Map<number, number> }>();
  private readonly hz: number;
  private readonly now: () => number;
  private readonly peaks: Pick<RunPeaks, 'peak'> | undefined;

  constructor(
    private readonly engine: MonitorEngine,
    opts: RunMonitorOptions = {},
  ) {
    this.hz = opts.hz ?? 100;
    this.now = opts.now ?? Date.now;
    this.peaks = opts.peaks;
  }

  /** What the monitor shows: {@link collect} with long command lines cut. */
  async snapshot(runId: string): Promise<RunMonitorSnapshot> {
    const s = await this.collect(runId);
    return { ...s, processes: s.processes.map((p) => ({ ...p, cmd: p.cmd.slice(0, SHOWN_CMD_CHARS) })) };
  }

  /** The processes with their whole command lines, to find a job's command in them; null when they cannot be read. */
  async processes(runId: string): Promise<RunMonitorSnapshot['processes'] | null> {
    const s = await this.collect(runId);
    return s.error || s.container?.state !== 'running' ? null : s.processes;
  }

  private async collect(runId: string): Promise<RunMonitorSnapshot> {
    const at = this.now();
    const name = runContainerName(runId);
    const containers = await this.engine.json<ApiContainer[]>(
      'GET',
      `/containers/json?all=true&filters=${encodeURIComponent(JSON.stringify({ label: [`${VIBEM_LABELS.run}=${runId}`] }))}`,
    );
    const main = containers.find((c) => (c.Names ?? []).includes(`/${name}`));
    const children = containers
      .filter((c) => c !== main && c.Labels?.[EGRESS_ROLE_LABEL] === undefined)
      .map((c) => ({
        id: c.Id.slice(0, 12),
        name: (c.Names?.[0] ?? '').replace(/^\//, ''),
        image: c.Image ?? '',
        state: c.State ?? 'unknown',
        kind: c.Labels?.[VIBEM_LABELS.kind] ?? null,
      }));
    const base: RunMonitorSnapshot = {
      run_id: runId,
      collected_at: new Date(at).toISOString(),
      container: null,
      processes: [],
      ports: [],
      children,
      error: null,
    };
    if (!main) return { ...base, error: 'the run container does not exist on this node' };
    const running = main.State === 'running';
    const stats = running ? await this.stats(main.Id).catch(() => null) : null;
    base.container = {
      id: main.Id.slice(0, 12),
      name,
      state: main.State ?? 'unknown',
      memory_mb: stats ? round1(stats.memory / 1024 / 1024) : null,
      memory_limit_mb: stats?.limit ? round1(stats.limit / 1024 / 1024) : null,
      pids: stats?.pids ?? null,
    };
    // The highest memory so far (task VM-441): the recorded peak, or this sample when higher.
    if (this.peaks) {
      const now = base.container.memory_mb;
      const recorded = this.peaks.peak(runId);
      if (recorded !== null || now !== null) base.container.memory_peak_mb = Math.max(recorded ?? 0, now ?? 0);
    }
    if (!running) return base;
    let snap: ProcSnapshot;
    try {
      // As the container's own user (task 261): run containers drop every capability (task 236), so root without
      // CAP_SYS_PTRACE cannot read the fds of the run user's processes and sockets would map to no process.
      const user = await this.containerUser(main.Id);
      snap = parseProcSnapshot(await this.engine.exec(main.Id, ['sh', '-c', PROC_SCRIPT], { user }));
    } catch (err) {
      return { ...base, error: `cannot read processes: ${String((err as Error)?.message ?? err).slice(0, 300)}` };
    }
    // The exec'd script itself (and its subshells) is not part of the run.
    const own = new Set<number>();
    for (const p of snap.procs) if (p.cmd.includes('echo --procs')) own.add(p.pid);
    for (let changed = true; changed;) {
      changed = false;
      for (const p of snap.procs) {
        if (!own.has(p.pid) && own.has(p.ppid)) {
          own.add(p.pid);
          changed = true;
        }
      }
    }
    const procs = snap.procs.filter((p) => !own.has(p.pid));
    const prev = this.prev.get(runId);
    const fresh = prev && at - prev.at > 0 && at - prev.at < PREV_FRESH_MS ? prev : undefined;
    // Older samples are never used again (VM-688): without this every run whose monitor was ever opened stayed here.
    for (const [id, p] of this.prev) if (at - p.at >= PREV_FRESH_MS) this.prev.delete(id);
    this.prev.set(runId, { at, ticks: new Map(procs.map((p) => [p.pid, p.ticks])) });
    // The main process: the oldest child of PID 1 (the init the runtime adds); other children of PID 1 are leftovers.
    const init = procs.find((p) => p.pid === 1);
    const top = procs.filter((p) => p.ppid === 1).sort((a, b) => a.start - b.start)[0];
    const byInode = new Map<string, number>();
    for (const p of procs) for (const s of p.sockets) byInode.set(s, p.pid);
    base.processes = [...procs]
      .sort((a, b) => a.pid - b.pid)
      .map((p) => {
        const lifetime = Math.max(0, snap.uptime_s - p.start / this.hz);
        const before = fresh?.ticks.get(p.pid);
        const cpu =
          before !== undefined && fresh
            ? ((p.ticks - before) / this.hz / ((at - fresh.at) / 1000)) * 100
            : lifetime > 0
              ? (p.ticks / this.hz / lifetime) * 100
              : 0;
        return {
          pid: p.pid,
          ppid: p.ppid,
          state: p.state,
          cpu_pct: round1(Math.max(0, cpu)),
          rss_mb: round1(p.rss_kb / 1024),
          elapsed_s: Math.round(lifetime),
          cmd: p.cmd || `[${p.pid}]`,
          background: init !== undefined && p.ppid === 1 && p.pid !== top?.pid,
        };
      });
    const seen = new Set<string>();
    base.ports = snap.listening
      .filter((l) => {
        const key = `${l.address}:${l.port}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map((l) => ({ port: l.port, address: l.address, pid: byInode.get(l.inode) ?? null }))
      .sort((a, b) => a.port - b.port);
    return base;
  }

  /** `Config.User` of the container (the uid:gid the run's processes have); root when unset. */
  private async containerUser(id: string): Promise<string> {
    const info = await this.engine
      .json<{ Config?: { User?: string } }>('GET', `/containers/${id}/json`)
      .catch(() => undefined);
    return info?.Config?.User?.trim() || '0';
  }

  /** Forgets the CPU baseline of a run. */
  /** Runs with a kept sample (tests). */
  get tracked(): number {
    return this.prev.size;
  }

  forget(runId: string): void {
    this.prev.delete(runId);
  }

  private async stats(id: string): Promise<{ memory: number; limit: number; pids: number | null }> {
    const s = await this.engine.json<ApiStats>('GET', `/containers/${id}/stats?stream=false&one-shot=true`);
    const cache = s.memory_stats?.stats?.inactive_file ?? 0;
    return {
      memory: Math.max(0, (s.memory_stats?.usage ?? 0) - cache),
      limit: s.memory_stats?.limit ?? 0,
      pids: s.pids_stats?.current ?? null,
    };
  }
}

const round1 = (n: number) => Math.round(n * 10) / 10;

interface ApiContainer {
  Id: string;
  Names?: string[];
  Image?: string;
  State?: string;
  Labels?: Record<string, string> | null;
}
interface ApiStats {
  memory_stats?: { usage?: number; limit?: number; stats?: { inactive_file?: number } };
  pids_stats?: { current?: number };
}
