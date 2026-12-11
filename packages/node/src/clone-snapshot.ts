/**
 * Clone stall snapshot (VM-1569, proposal VM-1567 §3 C): when a clone step stalls — the node's no-progress backstop or
 * the clone script's own stall kill (its `stall` marker) — the node captures, best-effort and within a few seconds,
 * what the clone container is doing before it is stopped: its processes (`sh` waiting in `read` = the session secrets
 * never arrived, vs `git-remote-http(s)` = a transfer to the master's git proxy that hangs), its TCP sockets (state,
 * send/receive queues), and its networks with their endpoints (an address clash), age and how many of the node's runs
 * use them. The text goes, bounded and redacted, into the output of the failed `workspace` step, which runs and
 * controllers read with `vibem run log --system`. A failing part says so in the text; a failing capture only logs.
 */
import { readdir, readFile, readlink } from 'node:fs/promises';
import { Redactor } from '@vibem/shared/node';

export interface SnapshotProcess {
  pid: string;
  ppid?: string;
  /** ps STAT / the state letter of `/proc/<pid>/stat` (S = sleeping, D = uninterruptible, R = running). */
  stat?: string;
  /** Kernel function it sleeps in (`pipe_read`, `wait_woken`, …), when the reader may see it. */
  wchan?: string;
  elapsed?: string;
  args: string;
}

export interface SnapshotSocket {
  local: string;
  remote: string;
  state: string;
  txQueue: number;
  rxQueue: number;
  inode?: string;
}

export interface SnapshotEndpoint {
  name: string;
  ipv4?: string;
  mac?: string;
}

export interface SnapshotNetwork {
  name: string;
  /** The container's own address and MAC on it. */
  ip?: string;
  mac?: string;
  /** When Docker created the network (ISO). */
  created?: string;
  endpoints?: SnapshotEndpoint[];
  /** How many of this node's sessions hold it (the runtime's user count). */
  users?: number;
}

/** Where a snapshot reads from: a container through Docker, or a host run's process tree through `/proc`. */
export interface CloneSnapshotSource {
  processes(): Promise<SnapshotProcess[]>;
  sockets(): Promise<SnapshotSocket[]>;
  networks?(): Promise<SnapshotNetwork[]>;
}

export interface CloneSnapshotOptions {
  /** Budget of the whole capture (default 5 s); a part that does not answer in time is reported as such. */
  timeoutMs?: number;
  /** Clock for the network's age (tests). */
  now?: () => number;
  /** Exact secret values to redact on top of the well-known token shapes (the session's secrets). */
  secrets?: readonly string[];
}

export const CLONE_SNAPSHOT_TIMEOUT_MS = 5000;
/** Upper bound of the snapshot text in the step output. */
export const CLONE_SNAPSHOT_MAX_CHARS = 6000;
const MAX_PROCESSES = 20;
const MAX_SOCKETS = 20;
const MAX_ENDPOINTS = 15;
const LINE_MAX = 200;

const TCP_STATES: Record<string, string> = {
  '01': 'ESTABLISHED',
  '02': 'SYN_SENT',
  '03': 'SYN_RECV',
  '04': 'FIN_WAIT1',
  '05': 'FIN_WAIT2',
  '06': 'TIME_WAIT',
  '07': 'CLOSE',
  '08': 'CLOSE_WAIT',
  '09': 'LAST_ACK',
  '0A': 'LISTEN',
  '0B': 'CLOSING',
};

/** `0100007F:1F90` → `127.0.0.1:8080`; IPv6 (32 hex digits, four little-endian words) → `[::1]:8080`. */
function procAddr(hex: string): string {
  const [ip = '', port = ''] = hex.split(':');
  const p = Number.parseInt(port, 16);
  if (ip.length === 8) {
    const b = Buffer.from(ip, 'hex').reverse();
    return `${b.join('.')}:${p}`;
  }
  if (ip.length === 32) {
    const words = [0, 8, 16, 24].map((i) => Buffer.from(ip.slice(i, i + 8), 'hex').reverse());
    const b = Buffer.concat(words);
    // An IPv4-mapped address reads as IPv4.
    if (b.subarray(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff) {
      return `${[...b.subarray(12)].join('.')}:${p}`;
    }
    const groups: string[] = [];
    for (let i = 0; i < 16; i += 2) groups.push(b.readUInt16BE(i).toString(16));
    // The longest run of zero groups (two or more) becomes `::`.
    let best = [-1, 0];
    for (let i = 0; i < 8;) {
      let j = i;
      while (j < 8 && groups[j] === '0') j++;
      if (j - i > best[1]!) best = [i, j - i];
      i = j > i ? j : i + 1;
    }
    const text =
      best[1]! >= 2
        ? `${groups.slice(0, best[0]).join(':')}::${groups.slice(best[0]! + best[1]!).join(':')}`
        : groups.join(':');
    return `[${text}]:${p}`;
  }
  return hex;
}

/** The sockets of `/proc/net/tcp` and `/proc/net/tcp6` text (headers and unknown lines skipped). */
export function parseProcNetTcp(text: string): SnapshotSocket[] {
  const out: SnapshotSocket[] = [];
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10 || !/^\d+:$/.test(f[0]!)) continue;
    const [tx = '0', rx = '0'] = f[4]!.split(':');
    out.push({
      local: procAddr(f[1]!),
      remote: procAddr(f[2]!),
      state: TCP_STATES[f[3]!.toUpperCase()] ?? f[3]!,
      txQueue: Number.parseInt(tx, 16) || 0,
      rxQueue: Number.parseInt(rx, 16) || 0,
      inode: f[9]!,
    });
  }
  return out;
}

/** What the processes say about the stall, in plain words (none when they say nothing clear). */
export function snapshotVerdict(
  procs: readonly SnapshotProcess[],
  sockets: readonly SnapshotSocket[] | null,
): string[] {
  const helper = procs.find((p) => /git-remote-https?\b/.test(p.args));
  const git = procs.some((p) => /(^|\/|\s)git(\s|$)/.test(p.args) || /git-remote-|index-pack/.test(p.args));
  if (helper) {
    const open = sockets?.filter((s) => s.state === 'ESTABLISHED').length ?? 0;
    return [
      `git's remote helper is running (${helper.args.split(/\s+/)[0]}): the transfer to the master's git proxy hangs` +
        (sockets ? `; ${open} established TCP connection(s)` : ''),
    ];
  }
  if (!git && procs.some((p) => /(^|\/)(sh|dash|bash)\b/.test(p.args))) {
    const reading = procs.some((p) => /read/.test(p.wchan ?? ''));
    return [
      `no git process: the entrypoint shell has not started the clone` +
        (reading ? ' and waits in read (the session secrets on stdin never arrived?)' : ''),
    ];
  }
  return [];
}

const cut = (s: string) => (s.length > LINE_MAX ? `${s.slice(0, LINE_MAX - 1)}…` : s);

function age(created: string | undefined, now: number): string {
  if (!created) return '';
  const t = Date.parse(created);
  if (!Number.isFinite(t)) return `, created ${created}`;
  const s = Math.max(0, Math.round((now - t) / 1000));
  const text = s < 120 ? `${s} s` : s < 7200 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`;
  return `, created ${created} (${text} ago)`;
}

type Part<T> = { ok: true; value: T } | { ok: false; error: string };

function within<T>(p: Promise<T>, deadline: Promise<'timeout'>): Promise<Part<T>> {
  return Promise.race([
    p.then(
      (value): Part<T> => ({ ok: true, value }),
      (err: unknown): Part<T> => ({ ok: false, error: (err as Error)?.message ?? String(err) }),
    ),
    deadline.then((): Part<T> => ({ ok: false, error: 'no answer in time' })),
  ]);
}

/** Captures and renders a snapshot; every part is best-effort and the whole stays within the budget. */
export async function captureCloneSnapshot(
  source: CloneSnapshotSource,
  opts: CloneSnapshotOptions = {},
): Promise<string> {
  const ms = opts.timeoutMs ?? CLONE_SNAPSHOT_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((r) => {
    timer = setTimeout(() => r('timeout'), ms);
    timer.unref?.();
  });
  try {
    const [procs, socks, nets] = await Promise.all([
      within(
        Promise.resolve().then(() => source.processes()),
        deadline,
      ),
      within(
        Promise.resolve().then(() => source.sockets()),
        deadline,
      ),
      source.networks
        ? within(
            Promise.resolve().then(() => source.networks!()),
            deadline,
          )
        : null,
    ]);
    return renderCloneSnapshot(procs, socks, nets, opts);
  } finally {
    clearTimeout(timer);
  }
}

function renderCloneSnapshot(
  procs: Part<SnapshotProcess[]>,
  socks: Part<SnapshotSocket[]>,
  nets: Part<SnapshotNetwork[]> | null,
  opts: CloneSnapshotOptions,
): string {
  const now = (opts.now ?? Date.now)();
  const lines: string[] = ['Stall snapshot (taken by the node before the clone was stopped):'];
  if (procs.ok) {
    const list = procs.value;
    lines.push(...snapshotVerdict(list, socks.ok ? socks.value : null).map((v) => `- ${v}`));
    lines.push(`processes (${list.length}):`);
    for (const p of list.slice(0, MAX_PROCESSES)) {
      const cols = [p.pid, p.ppid, p.stat, p.wchan && p.wchan !== '-' && p.wchan !== '0' ? p.wchan : '', p.elapsed];
      lines.push(cut(`  ${cols.filter(Boolean).join(' ')}  ${p.args}`));
    }
    if (list.length > MAX_PROCESSES) lines.push(`  … ${list.length - MAX_PROCESSES} more`);
  } else lines.push(`processes: unavailable (${procs.error})`);
  if (socks.ok) {
    // The connections first: listeners say little about a stall.
    const list = [...socks.value].sort((a, b) => Number(a.state === 'LISTEN') - Number(b.state === 'LISTEN'));
    lines.push(`tcp sockets (${list.length}):`);
    for (const s of list.slice(0, MAX_SOCKETS)) {
      lines.push(`  ${s.local} → ${s.remote} ${s.state} send-q ${s.txQueue} recv-q ${s.rxQueue}`);
    }
    if (list.length > MAX_SOCKETS) lines.push(`  … ${list.length - MAX_SOCKETS} more`);
  } else lines.push(`tcp sockets: unavailable (${socks.error})`);
  if (nets && !nets.ok) lines.push(`networks: unavailable (${nets.error})`);
  for (const n of nets?.ok ? nets.value : []) {
    const eps = n.endpoints ?? [];
    lines.push(
      cut(
        `network ${n.name}: ip ${n.ip || '-'}, mac ${n.mac || '-'}${age(n.created, now)}, ${eps.length} endpoint(s)` +
          (n.users !== undefined ? `, held by ${n.users} session(s) of this node` : ''),
      ),
    );
    for (const e of eps.slice(0, MAX_ENDPOINTS)) lines.push(cut(`  ${e.name} ${e.ipv4 ?? '-'} ${e.mac ?? '-'}`));
    if (eps.length > MAX_ENDPOINTS) lines.push(`  … ${eps.length - MAX_ENDPOINTS} more`);
    const ip = (e: SnapshotEndpoint) => e.ipv4?.split('/')[0];
    for (const [what, key] of [
      ['address', ip],
      ['MAC', (e: SnapshotEndpoint) => e.mac],
    ] as const) {
      const seen = new Map<string, number>();
      for (const e of eps) {
        const k = key(e);
        if (k) seen.set(k, (seen.get(k) ?? 0) + 1);
      }
      for (const [k, count] of seen) if (count > 1) lines.push(`  ! ${what} clash: ${k} on ${count} endpoints`);
    }
  }
  const redactor = new Redactor();
  for (const s of opts.secrets ?? []) redactor.addSecret(s);
  let text = redactor.redactString(lines.join('\n'));
  if (text.length > CLONE_SNAPSHOT_MAX_CHARS) text = `${text.slice(0, CLONE_SNAPSHOT_MAX_CHARS - 12)}\n… (cut)`;
  return text;
}

/** The Docker Engine calls a container snapshot needs ({@link DockerEngine} has them). */
export interface SnapshotEngine {
  json<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T>;
  exec(id: string, cmd: readonly string[]): Promise<string>;
}

const PS_ARGS = 'pid,ppid,stat,wchan:24,etime,args';
const TOP_COLUMNS: Record<string, keyof SnapshotProcess> = {
  PID: 'pid',
  PPID: 'ppid',
  STAT: 'stat',
  WCHAN: 'wchan',
  ELAPSED: 'elapsed',
  COMMAND: 'args',
  CMD: 'args',
};

/** A snapshot of a container through the Docker API: `top`, `/proc/net/tcp*` by exec, inspect and its networks. */
export function dockerSnapshotSource(
  engine: SnapshotEngine,
  id: string,
  users: (network: string) => number | undefined = () => undefined,
  timeoutMs = CLONE_SNAPSHOT_TIMEOUT_MS,
): CloneSnapshotSource {
  const c = encodeURIComponent(id);
  return {
    async processes() {
      type Top = { Titles?: string[]; Processes?: string[][] };
      const top = await engine
        .json<Top>('GET', `/containers/${c}/top?ps_args=${encodeURIComponent(`-o ${PS_ARGS}`)}`, undefined, timeoutMs)
        // A host ps without these columns: Docker's default listing.
        .catch(() => engine.json<Top>('GET', `/containers/${c}/top`, undefined, timeoutMs));
      const titles = top.Titles ?? [];
      return (top.Processes ?? []).map((row) => {
        const p: SnapshotProcess = { pid: '', args: '' };
        titles.forEach((t, i) => {
          const key = TOP_COLUMNS[t.toUpperCase()];
          if (key && row[i] !== undefined) p[key] = row[i]!;
        });
        return p;
      });
    },
    async sockets() {
      const text = await engine.exec(id, ['sh', '-c', 'cat /proc/net/tcp /proc/net/tcp6 2>/dev/null']);
      return parseProcNetTcp(text);
    },
    async networks() {
      type Inspect = { NetworkSettings?: { Networks?: Record<string, { IPAddress?: string; MacAddress?: string }> } };
      const info = await engine.json<Inspect>('GET', `/containers/${c}/json`, undefined, timeoutMs);
      const own = Object.entries(info.NetworkSettings?.Networks ?? {});
      return Promise.all(
        own.map(async ([name, ep]): Promise<SnapshotNetwork> => {
          type Net = {
            Created?: string;
            Containers?: Record<string, { Name?: string; IPv4Address?: string; MacAddress?: string }> | null;
          };
          const net = await engine
            .json<Net>('GET', `/networks/${encodeURIComponent(name)}`, undefined, timeoutMs)
            .catch(() => undefined);
          const u = users(name);
          return {
            name,
            ...(ep.IPAddress ? { ip: ep.IPAddress } : {}),
            ...(ep.MacAddress ? { mac: ep.MacAddress } : {}),
            ...(net?.Created ? { created: net.Created } : {}),
            ...(net
              ? {
                  endpoints: Object.entries(net.Containers ?? {}).map(([cid, e]) => ({
                    name: e.Name || cid.slice(0, 12),
                    ...(e.IPv4Address ? { ipv4: e.IPv4Address } : {}),
                    ...(e.MacAddress ? { mac: e.MacAddress } : {}),
                  })),
                }
              : {}),
            ...(u !== undefined ? { users: u } : {}),
          };
        }),
      );
    },
  };
}

/** `/proc/<pid>/stat` fields after the command: state, ppid. */
async function procStat(pid: string): Promise<{ state: string; ppid: string } | undefined> {
  const text = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => undefined);
  if (!text) return undefined;
  const rest = text.slice(text.lastIndexOf(')') + 2).split(' ');
  return { state: rest[0] ?? '?', ppid: rest[1] ?? '' };
}

/**
 * A snapshot of a host run's clone step (a node child process): the process tree under `rootPid` from `/proc`, and
 * only the TCP sockets those processes hold (the host's network namespace has everyone's).
 */
export function hostSnapshotSource(rootPid: number): CloneSnapshotSource {
  const tree = async (): Promise<SnapshotProcess[]> => {
    const pids = (await readdir('/proc')).filter((d) => /^\d+$/.test(d));
    const stats = new Map<string, { state: string; ppid: string }>();
    await Promise.all(
      pids.map(async (p) => {
        const s = await procStat(p);
        if (s) stats.set(p, s);
      }),
    );
    const mine = new Set([String(rootPid)]);
    // Parents before children is not guaranteed: grow the set until it stops changing.
    for (let grew = true; grew;) {
      grew = false;
      for (const [p, s] of stats) {
        if (!mine.has(p) && mine.has(s.ppid)) {
          mine.add(p);
          grew = true;
        }
      }
    }
    const out: SnapshotProcess[] = [];
    for (const p of [...mine].sort((a, b) => Number(a) - Number(b))) {
      const s = stats.get(p);
      if (!s) continue;
      const args = (await readFile(`/proc/${p}/cmdline`, 'utf8').catch(() => '')).split('\0').filter(Boolean).join(' ');
      const wchan = (await readFile(`/proc/${p}/wchan`, 'utf8').catch(() => '')).trim();
      out.push({ pid: p, ppid: s.ppid, stat: s.state, ...(wchan ? { wchan } : {}), args: args || '?' });
    }
    return out;
  };
  return {
    processes: tree,
    async sockets() {
      const procs = await tree();
      const inodes = new Set<string>();
      for (const p of procs) {
        const fds = await readdir(`/proc/${p.pid}/fd`).catch(() => [] as string[]);
        for (const fd of fds) {
          const link = await readlink(`/proc/${p.pid}/fd/${fd}`).catch(() => '');
          const m = /^socket:\[(\d+)\]$/.exec(link);
          if (m) inodes.add(m[1]!);
        }
      }
      const text = (
        await Promise.all(['tcp', 'tcp6'].map((f) => readFile(`/proc/${rootPid}/net/${f}`, 'utf8').catch(() => '')))
      ).join('\n');
      return parseProcNetTcp(text).filter((s) => s.inode && inodes.has(s.inode));
    },
  };
}
