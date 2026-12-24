/**
 * Host runtime (SPEC §3.4, task 466): a run executes directly on the node inside a transient systemd **service**
 * `vibem-run-<id>` started with `systemd-run --pipe --wait`, so it gets the same session layout the run image gives a
 * container without Docker:
 *
 * - mounts become `BindPaths=` / `BindReadOnlyPaths=` in the unit's own mount namespace, so the container paths the
 *   executor uses (`/vibem/tools`, `/vibem/account`, `/nix`, workspace paths) stay valid; top-level targets missing on
 *   the host (`/vibem`, `/nix`) get a `TemporaryFileSystem=` first so the mount points live in the namespace (only the
 *   empty top directory appears on the host — verified on the Pi 2026-11-28);
 * - `files` are staged in the node's state dir and bound read-only at their paths (`/tmp` is private per run);
 * - `HOME` is a private tmpfs `/home/vibem` owned by the run user, like the run image's writable home;
 * - secrets go through a 0600 `EnvironmentFile=` that is deleted once the unit runs (never in the unit's properties);
 * - limits: `MemoryMax` + `MemorySwapMax=0`, `CPUQuota`, `TasksMax`, `IOWeight` (disk quotas are not enforced);
 * - user: `User=`/`Group=` from `spec.user` (`uid:gid`), `NoNewPrivileges` for non-root runs (no sudo/setuid) —
 *   except with full machine access (task VM-36): then a sudoers drop-in `vibem-full-<unit>` gives the run user
 *   passwordless sudo while the unit runs; it is removed when the unit ends and by {@link HostRuntime.reapOrphans};
 * - network: `none` → `PrivateNetwork=yes`; restricted egress (allowlists) needs Docker and is refused;
 * - OOM: `OOMPolicy=continue` (a killed build child does not end the agent's session, as in Docker) and a small `sh`
 *   wrapper reports kills of the unit's cgroup with {@link OOM_MARKER}; a kill of the main process shows as
 *   `Result=oom-kill` (the failed unit stays loaded until `reset-failed`, so units are not `--collect`ed).
 *
 * Isolation is weaker than Docker (same kernel namespaces for processes, users and the network): see SPEC §3.4.
 * systemd-run needs root; a node that is not root uses `sudo -n` when `sudo` is set (development).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, open, readdir, readFile, rm, stat, unlink, writeFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  Runtime,
  RuntimeCapabilities,
  RuntimeExit,
  RuntimeHandle,
  RuntimeInstance,
  RuntimeSpec,
} from '@vibem/shared';
import { VIBEM_LABELS } from '@vibem/shared/node';
import { OOM_MARKER, splitStderrTail } from '../docker/runtime.js';
import { LINE_MAX_CHARS } from '../lines.js';
import { FifoInput, STDIN_FIFO, prepareStdinDir, relayArgv } from '../stdin-relay.js';

/** Unit name of a run (`vibem-` prefix, CLAUDE.md rule 2). */
export const hostUnitName = (runId: string) => `vibem-run-${runId.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;

/** The run's private home (tmpfs owned by the run user). */
export const HOST_HOME = '/home/vibem';

export interface HostCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Process access of the host runtime (a fake in unit tests). */
export interface HostCommands {
  /** Starts a long-running command with piped stdio (`systemd-run`, `nsenter`). */
  spawn(argv: readonly string[]): ChildProcess;
  /** Runs a short command to its end (`systemctl …`). */
  run(argv: readonly string[]): Promise<HostCommandResult>;
}

/** Real processes; `sudo` prefixes root commands with `sudo -n` (a node that is not root, development). */
export function hostCommands(opts: { sudo?: boolean } = {}): HostCommands {
  const wrap = (argv: readonly string[]) => (opts.sudo ? ['sudo', '-n', ...argv] : [...argv]);
  return {
    spawn(argv) {
      const full = wrap(argv);
      return spawn(full[0]!, full.slice(1), { stdio: 'pipe' });
    },
    run(argv) {
      const full = wrap(argv);
      return new Promise((resolve) => {
        let stdout = '';
        let stderr = '';
        let child: ChildProcess;
        try {
          child = spawn(full[0]!, full.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (err) {
          // No memory for a process: thrown, not an `error` event (VM-2418).
          resolve({ code: 127, stdout, stderr: (err as Error).message });
          return;
        }
        child.on('error', (err) => resolve({ code: 127, stdout, stderr: stderr + err.message }));
        // Without free file descriptors the process has no pipes.
        child.stdout?.setEncoding('utf8').on('data', (d: string) => (stdout += d));
        child.stderr?.setEncoding('utf8').on('data', (d: string) => (stderr += d));
        child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
      });
    },
  };
}

export interface HostRuntimeOptions {
  /** Node state dir for staged files, secrets and unit labels (e.g. `<data dir>/runtime/host`). */
  stateDir: string;
  commands?: HostCommands;
  /** `IOWeight=` of run units (default 50: below services at 100, so runs cannot starve the node). */
  ioWeight?: number;
  /**
   * Hand read-write mount sources to the run user when they belong to someone else (task 468; a root node, whose
   * session dirs, account dirs and caches are its own). Off for a node that is not root (its runs are itself).
   */
  chownRw?: boolean;
  /**
   * The node's data dir when the run user cannot enter it (a root node's is 0700 root, VM-2711): workspaces are bound
   * at their own paths below it, so a run gets an empty directory there that holds only its mounts.
   */
  closedDir?: string;
  /** How long `start` waits for the unit to run (default 10 s). */
  startTimeoutMs?: number;
  /** How long the output of an ended unit that nobody has read stays readable (default 10 min, VM-2459). */
  unreadOutputMs?: number;
  /** Tells whether a host path exists (tests). */
  exists?: (path: string) => boolean;
  /** Where full-access sudoers drop-ins go (default `/etc/sudoers.d`; tests). */
  sudoersDir?: string;
  /** How often a unit's state is checked while it runs (default 500 ms; tests). */
  pollMs?: number;
  /** Creates the stdin relay's named pipe (default `mkfifo`; tests). */
  mkfifo?: (path: string, mode: number) => Promise<void>;
  log?: (msg: string) => void;
}

/** Name prefix of the sudoers drop-ins of full-access runs (task VM-36). */
export const SUDOERS_PREFIX = 'vibem-full-';

/** Sudoers drop-in of a full-access run's user (`#uid` or a user name; validated before it is installed). */
export function sudoersDropIn(runId: string, user: string): string {
  let who: string;
  if (/^\d+$/.test(user)) who = `#${user}`;
  else if (/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) who = user;
  else throw new Error(`invalid run user ${user} for a sudoers drop-in`);
  return (
    `# VibeMachine: full machine access of run ${runId.replace(/[^A-Za-z0-9_-]/g, '_')} (task VM-36); ` +
    `removed when the run ends.\n${who} ALL=(ALL:ALL) NOPASSWD: ALL\n`
  );
}

/** The first systemd with `systemd-run --expand-environment=` (VM-714). */
export const EXPAND_ENVIRONMENT_SINCE = 254;

/** The version in `systemctl --version` output (`systemd 252 (252.39-1~deb12u2)`), or null. */
export function parseSystemdVersion(out: string): number | null {
  const m = /^systemd (\d+)/m.exec(out);
  return m ? Number(m[1]) : null;
}

/**
 * The command line systemd runs literally (VM-714): systemd expands `${VAR}` and whole-word `$VAR` in it — the
 * wrapper's shell variables and any `$` in a prompt (task 466). From systemd 254 `--expand-environment=no` turns that
 * off; older ones (Debian 12: 252, Ubuntu 22.04: 249) reject the option, so every `$` is escaped as `$$` instead.
 * `%` needs nothing: transient units get no specifier expansion in their command line (checked on systemd 252).
 * Unknown version: the option (a current systemd).
 */
export function literalCommand(argv: string[], systemd: number | null): { flags: string[]; argv: string[] } {
  if (systemd !== null && systemd < EXPAND_ENVIRONMENT_SINCE) {
    return { flags: [], argv: argv.map((a) => a.replaceAll('$', '$$$$')) };
  }
  return { flags: ['--expand-environment=no'], argv };
}

/** Wrapper that runs the command as a foreground child and reports OOM kills of the unit's cgroup (see the header). */
export const HOST_WRAPPER = [
  // The exit code goes to the io dir too (VM-2285): systemd forgets a unit that exited 0, and every unit at a reboot.
  'exit_file="$1/exit"; shift',
  'cg=$(sed -n "s/^0:://p" /proc/self/cgroup 2>/dev/null)',
  'events="/sys/fs/cgroup${cg}/memory.events"',
  'oom_kills() { while read -r k v; do [ "$k" = oom_kill ] && { echo "$v"; return; }; done <"$events"; echo 0; }',
  'before=""; if [ -n "$cg" ] && [ -r "$events" ]; then before=$(oom_kills); fi',
  'trap : INT TERM HUP; "$@"; status=$?',
  'if [ -n "$before" ]; then',
  '  after=$(oom_kills)',
  `  [ "$after" -gt "$before" ] && echo "${OOM_MARKER}$((after - before)) process(es) killed by the OOM killer (unit memory limit)" >&2`,
  'fi',
  'echo "$status" 2>/dev/null >"$exit_file"',
  'exit "$status"',
].join('\n');

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Executables every host run gets on its PATH (the run image has them in /usr/local/bin). */
export const HOST_BIN = '/vibem/bin';

/** Dead push URLs end with a readable message (task 207; the run image's `git-remote-vibem-push-denied`). */
export const PUSH_DENIED_HELPER = `#!/bin/sh
repo=\${2#vibem-push-denied://}
repo=\${repo%%/*}
echo "vibem: pushing '\${repo:-this repo}' is not allowed in this run (vibem-push-denied, by design)." >&2
echo "vibem: commit on this run's branch; the platform pushes and merges it after the run (reference/read-only repos are not merged). Do not ask for push access." >&2
exit 128
`;

const DEFAULT_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

/** `uid:gid` (or a name) → User=/Group= values. */
function userOf(user: string | undefined): { uid: string; gid: string } | null {
  if (!user) return null;
  const [uid, gid] = user.split(':');
  if (!uid) return null;
  return { uid, gid: gid || uid };
}

const isRoot = (u: { uid: string } | null) => u !== null && (u.uid === '0' || u.uid === 'root');

/** One staged file: its copy on the host and its path in the run. */
export interface StagedFile {
  source: string;
  target: string;
}

/** Properties and env of the unit; pure (exported for tests). */
export function hostUnitArgs(
  spec: RuntimeSpec,
  staged: { files: readonly StagedFile[]; envFile: string | null; io?: IoPaths },
  opts: {
    ioWeight?: number;
    exists?: (path: string) => boolean;
    volumeDir?: (name: string) => string;
    closedDir?: string;
  } = {},
): string[] {
  if (spec.egress) throw new Error('restricted network egress needs the docker runtime (host runs cannot enforce it)');
  const exists = opts.exists ?? existsSync;
  const p: string[] = [];
  const prop = (v: string) => p.push('-p', v);
  prop(`Description=VibeMachine run ${spec.runId}`);
  prop(`WorkingDirectory=${spec.cwd}`);
  const user = userOf(spec.user);
  if (user) {
    prop(`User=${user.uid}`);
    prop(`Group=${user.gid}`);
  }
  // Full machine access (task VM-36) lets sudo gain privileges; every other non-root run cannot.
  if (!isRoot(user) && !spec.fullAccess) prop('NoNewPrivileges=yes');
  // Limits (SPEC §4.7.1).
  const l = spec.limits ?? {};
  if (l.memoryMb) {
    prop(`MemoryMax=${Math.floor(l.memoryMb)}M`);
    // Swap only as far as the node allows (`runs.swap_mb`, task VM-134).
    prop(l.swapMb ? `MemorySwapMax=${Math.floor(l.swapMb)}M` : 'MemorySwapMax=0');
  }
  if (l.memoryHighMb) prop(`MemoryHigh=${Math.floor(l.memoryHighMb)}M`);
  if (l.cpus) prop(`CPUQuota=${Math.round(l.cpus * 100)}%`);
  // Docker CpuShares → cgroup v2 cpu.weight as runc maps it (1024 → 39; the systemd default is 100).
  if (l.cpuShares) prop(`CPUWeight=${Math.max(1, Math.floor(1 + ((l.cpuShares - 2) * 9999) / 262142))}`);
  if (l.oomScoreAdj !== undefined) prop(`OOMScoreAdjust=${l.oomScoreAdj}`);
  if (l.pids) prop(`TasksMax=${Math.floor(l.pids)}`);
  prop(`IOWeight=${opts.ioWeight ?? 50}`);
  // No core dumps into the checkout (task VM-678, as the docker runtime's core ulimit).
  prop('LimitCORE=0');
  prop('OOMPolicy=continue');
  // Network: `none` is a private network namespace; bridge/project networks are the host's network.
  if (spec.network === 'none') prop('PrivateNetwork=yes');
  // Filesystem layout.
  prop('PrivateTmp=yes');
  const owner = user ? `,uid=${user.uid},gid=${user.gid}` : '';
  prop(`TemporaryFileSystem=${HOST_HOME}:mode=0700${owner}`);
  const targets = [
    ...(spec.mounts ?? []).map((m) => m.target),
    ...staged.files.map((f) => f.target),
    ...(staged.io ? [HOST_IO_DIR] : []),
  ];
  const roots = new Set<string>();
  for (const t of targets) {
    const top = `/${t.split('/').filter(Boolean)[0] ?? ''}`;
    if (top === '/' || top === '/tmp' || t.startsWith(`${HOST_HOME}/`) || t === HOST_HOME) continue;
    // `/vibem` is ours: always a private tmpfs (the first unit leaves an empty /vibem on the host, which must not make
    // later units bind straight onto the host's directory and leave stubs there).
    if (top === '/vibem' || !exists(top)) roots.add(top);
  }
  // Root enters every directory; other users need the way to their mounts opened.
  const closed = opts.closedDir;
  if (closed && user && !isRoot(user) && targets.some((t) => t.startsWith(`${closed}/`))) roots.add(closed);
  for (const r of [...roots].sort()) prop(`TemporaryFileSystem=${r}:ro`);
  for (const m of spec.mounts ?? []) {
    const source = m.type === 'volume' ? (opts.volumeDir?.(m.source) ?? m.source) : m.source;
    prop(`${m.readonly === false ? 'BindPaths' : 'BindReadOnlyPaths'}=${source}:${m.target}`);
  }
  for (const f of staged.files) prop(`BindReadOnlyPaths=${f.source}:${f.target}`);
  // Stdio that outlives the node process (VM-1673): stdin through the relay's pipe, output appended to files.
  if (staged.io) {
    prop(`BindPaths=${staged.io.dir}:${HOST_IO_DIR}`);
    prop('StandardInput=null');
    prop(`StandardOutput=append:${staged.io.out}`);
    prop(`StandardError=append:${staged.io.err}`);
  }
  // Environment: plain env as unit properties (root-only /run/systemd/transient), secrets through the env file.
  const env: Record<string, string> = { HOME: HOST_HOME, ...spec.env };
  env.PATH = `${HOST_BIN}:${env.PATH || DEFAULT_PATH}`;
  for (const [k, v] of Object.entries(env)) {
    if (!ENV_NAME.test(k)) throw new Error(`invalid env name ${k}`);
    p.push('-E', `${k}=${v}`);
  }
  if (staged.envFile) prop(`EnvironmentFile=${staged.envFile}`);
  return p;
}

/** Why a command failed, for the log. */
const failure = (r: HostCommandResult) =>
  `exit code ${r.code}${r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 200)}` : ''}`;

/** `systemctl show` output (`Key=value` lines) as a map. */
function parseShow(out: string): Record<string, string> {
  const r: Record<string, string> = {};
  for (const line of out.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) r[line.slice(0, i)] = line.slice(i + 1);
  }
  return r;
}

/**
 * How a unit ended: a failed one stays loaded with its exit status or signal; one that exited 0 is unloaded, like every
 * unit after a reboot, so then the code its command wrote counts (VM-2285).
 */
function unitExit(
  show: Readonly<Record<string, string>>,
  written: number | null,
): { exitCode: number | null; signal?: string } {
  if (show.LoadState === 'not-found' || !show.ExecMainCode) return { exitCode: written };
  const status = Number(show.ExecMainStatus);
  if (show.ExecMainCode === '1') return { exitCode: status };
  if (show.ExecMainCode === '2' || show.ExecMainCode === '3') {
    return { exitCode: 128 + status, signal: SIGNALS[status] ?? `SIG${status}` };
  }
  return { exitCode: written };
}

/** Unit states that are only reached after the main process started (the EnvironmentFile was read). */
/** Output the macOS host runtime's line buffer holds before a reader's backpressure pauses its pipes (VM-1972). */
export const HOST_OUTPUT_HIGH_WATER = 1024 * 1024;

const STARTED_STATES = new Set(['active', 'reloading', 'deactivating', 'failed']);

/**
 * systemd-quoted env file line (`NAME="value"` with `\`, `"` and `$` escaped). Line breaks stay as they are: inside
 * double quotes systemd reads a real one as part of the value, but keeps `\n` as two characters (VM-2416).
 */
export function envFileLine(name: string, value: string): string {
  const v = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$');
  return `${name}="${v}"`;
}

const SIGNALS: Record<number, string> = { 1: 'SIGHUP', 2: 'SIGINT', 6: 'SIGABRT', 9: 'SIGKILL', 15: 'SIGTERM' };

/** What a unit's state file keeps: its labels and what a re-adopting process needs for `exec` (no secrets). */
interface UnitState {
  runId: string;
  labels: Record<string, string>;
  cwd: string;
  user?: string;
  env?: Record<string, string>;
  fullAccess?: boolean;
}

const RUNNING_STATES = new Set(['active', 'activating', 'deactivating', 'reloading']);

/**
 * Whether a unit runs by systemd's answer; no answer (null) says nothing about it, so it counts as running. Not by its
 * LoadState: after a `daemon-reload` a unit that runs on can be `error` (systemd 252 cannot read a transient unit's
 * command line of several lines back, VM-2418). A unit that is gone is `inactive`.
 */
const isRunning = (show: Readonly<Record<string, string>> | null) =>
  !show || RUNNING_STATES.has(show.ActiveState ?? '');

/** What {@link unitExit} reads. */
const EXIT_PROPS = ['Result', 'ExecMainCode', 'ExecMainStatus'];

/** How often a call is made again, `pollMs` apart, before it counts as unanswered (10 s; systemd re-executing takes 1–2 s). */
const ANSWER_TRIES = 20;

/** Default of {@link HostRuntimeOptions.unreadOutputMs}: far beyond any wait between a start and its first read. */
const UNREAD_OUTPUT_MS = 10 * 60_000;

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Where a unit sees its io dir (the stdin relay's pipe, VM-1673). */
export const HOST_IO_DIR = '/vibem/io';

/** A unit's stdio on the host: the relay's io dir and the output files systemd appends to. */
export interface IoPaths {
  dir: string;
  fifo: string;
  out: string;
  err: string;
  /** The command's exit code, written by {@link HOST_WRAPPER}; empty while it runs and after it was cut off. */
  exit: string;
}

function ioPaths(runDir: string): IoPaths {
  const dir = join(runDir, 'io');
  return {
    dir,
    fifo: join(dir, STDIN_FIFO),
    out: join(runDir, 'out.log'),
    err: join(runDir, 'err.log'),
    exit: join(dir, 'exit'),
  };
}

/** The exit code the unit's command left (VM-2285): null = cut off before it ended; units of older nodes left none. */
async function writtenExit(path: string): Promise<number | null> {
  const text = await readFile(path, 'utf8').catch(() => '0');
  return /^\d+\s*$/.test(text) ? Number(text) : null;
}

/** Bytes of each output file a node process consumed, up to a line end (`<out>:<err>`, VM-1673). */
interface OutputCursor {
  out: number;
  err: number;
  /** An older adoption state without a cursor: lines to skip instead. */
  lines?: number;
}

function formatCursor(c: OutputCursor): string {
  return `${c.out}:${c.err}`;
}

function parseCursor(cursor: string | undefined, skipLines?: number): OutputCursor {
  const m = cursor ? /^(\d+):(\d+)$/.exec(cursor) : null;
  if (m) return { out: Number(m[1]), err: Number(m[2]) };
  return { out: 0, err: 0, ...(skipLines ? { lines: skipLines } : {}) };
}

/** The last `max` bytes of a file as latin1 text ('' when it is gone). */
async function readTail(path: string, max: number): Promise<string> {
  const fh = await open(path, 'r').catch(() => null);
  if (!fh) return '';
  try {
    const { size } = await fh.stat();
    const len = Math.min(size, max);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    return buf.toString('latin1');
  } finally {
    await fh.close();
  }
}

/** Chunk read from an output file at a time. */
const TAIL_CHUNK = 64 * 1024;

/**
 * Lines of a growing output file from a byte offset (VM-1673): `\n` ends a line (a `\r` before it is dropped), a
 * line longer than {@link LINE_MAX_CHARS} keeps its start; `consumed` is the offset after the last line returned.
 */
export class FileTail {
  consumed: number;
  private pos: number;
  private buf: Buffer = Buffer.alloc(0);
  /** Bytes of the line in progress dropped beyond the cap. */
  private dropped = 0;

  constructor(
    private readonly fh: FileHandle,
    from: number,
  ) {
    this.consumed = from;
    this.pos = from;
  }

  /** The next complete line, or null when none is there yet; `final` also returns a last line without a break. */
  async next(final: boolean): Promise<string | null> {
    for (;;) {
      const nl = this.buf.indexOf(10);
      if (nl >= 0) {
        const raw = this.buf.subarray(0, nl);
        this.buf = this.buf.subarray(nl + 1);
        this.consumed += raw.length + this.dropped + 1;
        this.dropped = 0;
        return lineText(raw);
      }
      const chunk = Buffer.alloc(TAIL_CHUNK);
      const { bytesRead } = await this.fh.read(chunk, 0, TAIL_CHUNK, this.pos);
      if (bytesRead === 0) {
        if (!final || this.buf.length + this.dropped === 0) return null;
        const raw = this.buf;
        this.consumed += raw.length + this.dropped;
        this.buf = Buffer.alloc(0);
        this.dropped = 0;
        return lineText(raw);
      }
      this.pos += bytesRead;
      let next = Buffer.concat([this.buf, chunk.subarray(0, bytesRead)]);
      // A runaway line keeps its start only (as streamLines does); its end still moves `consumed` on.
      const nlAt = next.indexOf(10);
      const cap = LINE_MAX_CHARS * 4;
      if (nlAt < 0 && next.length > cap) {
        this.dropped += next.length - cap;
        next = next.subarray(0, cap);
      }
      this.buf = next;
    }
  }
}

function lineText(raw: Buffer): string {
  const text = raw.toString('utf8');
  const line = text.endsWith('\r') ? text.slice(0, -1) : text;
  return line.length > LINE_MAX_CHARS ? line.slice(0, LINE_MAX_CHARS) : line;
}

export class HostRuntime implements Runtime {
  readonly name = 'host';
  readonly capabilities: RuntimeCapabilities = {
    isolation: 'process',
    resourceLimits: true,
    networkPolicy: false,
    gpu: false,
    inspect: true,
  };
  private readonly cmd: HostCommands;

  constructor(private readonly opts: HostRuntimeOptions) {
    this.cmd = opts.commands ?? hostCommands();
  }

  private unitsDir(): string {
    return join(this.opts.stateDir, 'units');
  }

  private runDir(unit: string): string {
    return join(this.opts.stateDir, 'runs', unit);
  }

  /** Named volumes (per-project caches in Docker) are plain directories on the host. */
  volumeDir(name: string): string {
    return join(this.opts.stateDir, 'volumes', name.replace(/[^A-Za-z0-9_.-]/g, '_'));
  }

  private systemd?: Promise<number | null>;

  /** The host's systemd version (once; null when `systemctl --version` says nothing usable). */
  private systemdVersion(): Promise<number | null> {
    this.systemd ??= this.systemctl('--version').then(
      (r) => parseSystemdVersion(r.stdout),
      () => null,
    );
    return this.systemd;
  }

  private async systemctl(...args: string[]): Promise<HostCommandResult> {
    return this.cmd.run(['systemctl', ...args]);
  }

  private get pollMs(): number {
    return this.opts.pollMs ?? 500;
  }

  /** Units whose last status call got no answer (logged once until systemd answers again). */
  private readonly unanswered = new Set<string>();

  /**
   * A unit's properties and its LoadState, or null when systemd gave no answer (VM-2418): the call failed (systemd
   * re-executes itself in a package update, answers too late, no process could be started). That says nothing about the
   * unit; one that is really gone is answered with `LoadState=not-found`.
   */
  private async show(unit: string, props: readonly string[]): Promise<Record<string, string> | null> {
    const args = ['LoadState', ...props].flatMap((p) => ['-p', p]);
    const r = await this.systemctl('show', `${unit}.service`, ...args);
    const show = parseShow(r.stdout);
    if (r.code === 0 && show.LoadState) {
      this.unanswered.delete(unit);
      return show;
    }
    if (!this.unanswered.has(unit)) {
      this.unanswered.add(unit);
      this.opts.log?.(`host runtime: no status of ${unit} from systemd (${failure(r)}); asking again`);
    }
    return null;
  }

  /** {@link show}, asked again for a while; null = still no answer. */
  private async showRetried(unit: string, props: readonly string[]): Promise<Record<string, string> | null> {
    for (let i = 1; ; i++) {
      const show = await this.show(unit, props);
      if (show || i >= ANSWER_TRIES) return show;
      await delay(this.pollMs);
    }
  }

  private sudoersFile(unit: string): string {
    return join(this.opts.sudoersDir ?? '/etc/sudoers.d', `${SUDOERS_PREFIX}${unit}`);
  }

  /**
   * Passwordless sudo for a full-access run's user (task VM-36): the drop-in is staged in the run dir, checked with
   * `visudo -cf` (where installed) and installed root-owned 0440 — a broken file would lock sudo for the whole host.
   */
  private async grantSudo(unit: string, dir: string, spec: RuntimeSpec): Promise<void> {
    const user = userOf(spec.user);
    if (!user || isRoot(user)) return;
    const staged = join(dir, 'sudoers');
    await writeFile(staged, sudoersDropIn(spec.runId, user.uid), { mode: 0o440 });
    const check = await this.cmd.run(['visudo', '-cf', staged]);
    if (check.code !== 0 && check.code !== 127) {
      throw new Error(`sudoers drop-in rejected by visudo: ${(check.stderr || check.stdout).trim().slice(0, 300)}`);
    }
    const r = await this.cmd.run(['install', '-o', 'root', '-g', 'root', '-m', '0440', staged, this.sudoersFile(unit)]);
    if (r.code !== 0) throw new Error(`cannot install the sudoers drop-in: ${r.stderr.trim().slice(0, 300)}`);
    this.opts.log?.(`host runtime: passwordless sudo for ${spec.user} while ${unit} runs (full machine access)`);
  }

  /** Removes a unit's sudoers drop-in (no-op without one). */
  private async revokeSudo(unit: string): Promise<void> {
    await this.cmd.run(['rm', '-f', this.sudoersFile(unit)]);
  }

  /** Drop-ins of units that no longer run (crashed node, task VM-36): removed. Returns the removed unit names. */
  private async sweepSudoers(running: ReadonlySet<string>): Promise<string[]> {
    const dir = this.opts.sudoersDir ?? '/etc/sudoers.d';
    const ls = await this.cmd.run(['ls', '-1', dir]);
    if (ls.code !== 0) return [];
    const stale = ls.stdout
      .split('\n')
      .map((f) => f.trim())
      .filter((f) => f.startsWith(SUDOERS_PREFIX) && !running.has(f.slice(SUDOERS_PREFIX.length)));
    for (const f of stale) {
      await this.cmd.run(['rm', '-f', join(dir, f)]);
      this.opts.log?.(`host runtime: removed stale sudoers drop-in ${f}`);
    }
    return stale.map((f) => f.slice(SUDOERS_PREFIX.length));
  }

  /** Stops and forgets a leftover unit of the same name (crashed node); false = it may still run (no answer). */
  private async clearUnit(unit: string): Promise<boolean> {
    let stopped = false;
    for (let i = 1; !stopped && i <= ANSWER_TRIES; i++) {
      if (i > 1) await delay(this.pollMs);
      // A stop also fails for a unit systemd does not know: then its status says so.
      stopped =
        (await this.systemctl('stop', `${unit}.service`)).code === 0 ||
        !isRunning(await this.show(unit, ['ActiveState']));
    }
    await this.systemctl('reset-failed', `${unit}.service`);
    return stopped;
  }

  async start(spec: RuntimeSpec): Promise<RuntimeHandle> {
    const unit = hostUnitName(spec.runId);
    const dir = this.runDir(unit);
    await this.clearUnit(unit);
    await rm(dir, { recursive: true, force: true });
    await mkdir(join(dir, 'files'), { recursive: true, mode: 0o700 });
    const files: StagedFile[] = [];
    let n = 0;
    const builtin = { [`${HOST_BIN}/git-remote-vibem-push-denied`]: PUSH_DENIED_HELPER };
    for (const [target, content] of Object.entries({ ...builtin, ...spec.files })) {
      const source = join(dir, 'files', String(n++));
      const mode = target.startsWith(`${HOST_BIN}/`) ? 0o755 : 0o644;
      await writeFile(source, content, { mode });
      await chmod(source, mode);
      files.push({ source, target });
    }
    if (this.opts.chownRw) await this.chownRw(spec);
    let envFile: string | null = null;
    if (spec.secretEnv && Object.keys(spec.secretEnv).length > 0) {
      envFile = join(dir, 'secrets.env');
      const lines = Object.entries(spec.secretEnv).map(([k, v]) => {
        if (!ENV_NAME.test(k)) throw new Error(`invalid secret name ${k}`);
        return envFileLine(k, v);
      });
      await writeFile(envFile, `${lines.join('\n')}\n`, { mode: 0o600 });
      await chmod(envFile, 0o600);
    }
    for (const m of spec.mounts ?? []) {
      if (m.type === 'volume') await mkdir(this.volumeDir(m.source), { recursive: true });
    }
    // The session's stdin relay and output files (VM-1673): nothing of the unit's stdio is a pipe of this process.
    const io = ioPaths(dir);
    await prepareStdinDir(io.dir, {
      noInput: spec.stdin === undefined && spec.stdinOpen !== true,
      ...(this.opts.mkfifo ? { make: this.opts.mkfifo } : {}),
    });
    await writeFile(io.out, '');
    await writeFile(io.err, '');
    await writeFile(io.exit, '');
    await chmod(io.exit, 0o666); // the unit's command runs as the run's user
    const props = hostUnitArgs(
      spec,
      { files, envFile, io },
      {
        ...(this.opts.ioWeight !== undefined ? { ioWeight: this.opts.ioWeight } : {}),
        ...(this.opts.exists ? { exists: this.opts.exists } : {}),
        volumeDir: (name) => this.volumeDir(name),
        ...(this.opts.closedDir ? { closedDir: this.opts.closedDir } : {}),
      },
    );
    if (spec.fullAccess) await this.grantSudo(unit, dir, spec);
    await mkdir(this.unitsDir(), { recursive: true });
    const state: UnitState = {
      runId: spec.runId,
      labels: { [VIBEM_LABELS.managed]: 'true', [VIBEM_LABELS.kind]: 'run', ...spec.labels },
      cwd: spec.cwd,
      ...(spec.user ? { user: spec.user } : {}),
      ...(spec.env ? { env: spec.env } : {}),
      ...(spec.fullAccess ? { fullAccess: true } : {}),
    };
    await writeFile(join(this.unitsDir(), `${unit}.json`), JSON.stringify(state), { mode: 0o600 });
    const command = literalCommand(
      ['/bin/sh', '-c', HOST_WRAPPER, 'vibem-run', HOST_IO_DIR, ...relayArgv(HOST_IO_DIR, spec.argv)],
      await this.systemdVersion(),
    );
    // Without `--wait`/`--pipe` (VM-1673): the unit outlives this process; its output goes to files read below.
    const started = await this.cmd.run([
      'systemd-run',
      '--unit',
      unit,
      '--service-type=exec',
      '--quiet',
      // The command line is passed literally (task 466, VM-714): see literalCommand.
      ...command.flags,
      ...props,
      '--',
      ...command.argv,
    ]);
    const dropSecrets = async () => {
      if (envFile) await unlink(envFile).catch(() => undefined);
    };
    if (started.code !== 0) {
      await dropSecrets();
      if (spec.fullAccess) await this.revokeSudo(unit);
      // A unit that may run after all keeps its state file: the next node process reaps it.
      if (await this.clearUnit(unit)) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        await rm(join(this.unitsDir(), `${unit}.json`), { force: true }).catch(() => undefined);
      }
      throw new Error(`systemd-run failed for ${unit}: ${(started.stderr || started.stdout).trim().slice(0, 500)}`);
    }
    // Like a container start: return once the unit runs (its limits are in place and the env file was read, so the
    // secrets file goes now) or the command already ended. A transient unit is `loaded` + `inactive` *before* systemd
    // starts it, so only states after the start count: with `--service-type=exec` the unit turns `active` once the
    // main process exec'd, i.e. after the EnvironmentFile was read (task 466: deleting it on `inactive` made ~50 % of
    // host runs fail with "Failed to load environment files").
    const deadline = Date.now() + (this.opts.startTimeoutMs ?? 10_000);
    let up = false;
    while (Date.now() < deadline) {
      const s = await this.show(unit, ['ActiveState']);
      // Gone again: it ran and ended (exit 0 unloads it).
      if (s && (s.LoadState === 'not-found' || STARTED_STATES.has(s.ActiveState ?? ''))) {
        up = true;
        break;
      }
      await delay(50);
    }
    if (up) await dropSecrets();
    // Not up in time: the secrets file goes when the unit ends at the latest.
    const handle = await this.attach(unit, state, { out: 0, err: 0 }, envFile && !up ? [envFile] : []);
    // Stdin (VM-1673): the prompt and, for a session with live input, everything after it through the relay.
    if (spec.stdin === undefined && !spec.stdinOpen) return handle;
    const input = handle.input!;
    if (spec.stdin !== undefined) input.write(spec.stdin);
    if (!spec.stdinOpen) {
      input.end();
      const { write: _w, endInput: _e, ...plain } = handle;
      return plain;
    }
    return handle;
  }

  /**
   * Re-adopts a unit a previous node process started (VM-1673, SPEC §6.1 step 4): running, or ended while no node
   * watched it (a failed unit keeps its result; the exit code of one that is gone is in its io dir). Output continues
   * after `cursor` (what the previous process consumed, {@link RuntimeHandle.cursor}); a session whose input is still
   * open takes input again through its stdin relay. Throws for a unit this runtime does not know.
   */
  async adopt(
    id: string,
    opts: { skipLines?: number; cursor?: string } = {},
  ): Promise<RuntimeHandle & { running: boolean }> {
    const state = await readFile(join(this.unitsDir(), `${id}.json`), 'utf8')
      .then((t) => JSON.parse(t) as UnitState)
      .catch(() => null);
    if (!state || state.labels[VIBEM_LABELS.kind] !== 'run' || hostUnitName(state.runId) !== id) {
      throw new Error(`unit ${id} is not a VibeMachine run unit of this node`);
    }
    const running = isRunning(await this.showRetried(id, ['ActiveState']));
    const handle = await this.attach(id, state, parseCursor(opts.cursor, opts.skipLines), []);
    return { ...handle, running };
  }

  /** The handle of a started or re-adopted unit: output from its files, exit from systemd, input through the relay. */
  private async attach(
    unit: string,
    state: UnitState,
    from: OutputCursor,
    leftovers: string[],
  ): Promise<RuntimeHandle & { input?: FifoInput; cursor(): string }> {
    const dir = this.runDir(unit);
    const io = ioPaths(dir);
    const out = await open(io.out, 'r');
    const err = await open(io.err, 'r').catch(async (e: unknown) => {
      await out.close();
      throw e;
    });
    const tails = [new FileTail(out, from.out), new FileTail(err, from.err)];
    // A re-adopted unit of an older format had no cursor: skip its first lines instead.
    let skip = from.lines ?? 0;
    const input = existsSync(io.fifo) ? new FifoInput(io.dir, { log: this.opts.log }) : undefined;
    const pollMs = this.pollMs;
    let finished = false;
    let wake: (() => void) | undefined;
    // Its end and how it ended are one answer of systemd; a call without an answer is made again (VM-2418).
    const ended = (async () => {
      for (;;) {
        const show = await this.show(unit, ['ActiveState', ...EXIT_PROPS]);
        if (show && !isRunning(show)) {
          finished = true;
          wake?.();
          return show;
        }
        await delay(pollMs);
      }
    })();
    let readers = 0;
    let read = false;
    let closed = false;
    let unreadTimer: NodeJS.Timeout | undefined;
    const closeFiles = async () => {
      clearTimeout(unreadTimer);
      if (closed) return;
      closed = true;
      await Promise.all([out.close().catch(() => undefined), err.close().catch(() => undefined)]);
    };

    let killedByUs = false;
    let signal: string | undefined;
    const done = (async (): Promise<RuntimeExit> => {
      const show = await ended;
      input?.detach();
      const stderrTail = await readTail(io.err, 4096);
      const written = await writtenExit(io.exit);
      await this.systemctl('reset-failed', `${unit}.service`);
      for (const f of leftovers) await unlink(f).catch(() => undefined);
      if (state.fullAccess) await this.revokeSudo(unit);
      // The output files stay readable through the open handles: for a reader that is not done yet, and for one that
      // comes only now (VM-2459: a session that ended at once). Without any reader they close after a while.
      if (read && readers === 0) await closeFiles();
      else if (!read) {
        unreadTimer = setTimeout(() => void closeFiles(), this.opts.unreadOutputMs ?? UNREAD_OUTPUT_MS);
        unreadTimer.unref?.();
      }
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      await rm(join(this.unitsDir(), `${unit}.json`), { force: true }).catch(() => undefined);
      const end = unitExit(show, written);
      const exitCode = end.exitCode;
      const sig = signal ?? end.signal;
      const oom = show.Result === 'oom-kill' || (exitCode !== 0 && stderrTail.includes(OOM_MARKER));
      // The command's last stderr lines for a crash's reason (VM-758); the run image's markers dropped.
      const { rest } = splitStderrTail(stderrTail);
      return {
        exitCode,
        killed: killedByUs,
        ...(sig ? { signal: sig } : {}),
        ...(oom ? { oom: true } : {}),
        ...(rest ? { stderrTail: rest } : {}),
      };
    })();

    /** Signals the unit's whole cgroup; a call that failed is made again until `over` or the unit ended (VM-2418). */
    const kill = async (sig: 'SIGINT' | 'SIGKILL', over: () => boolean = () => false) => {
      for (let logged = false; ;) {
        // Without `--kill-whom=all`: the default of every version, and before systemd 252 the option had another name.
        const r = await this.systemctl('kill', `--signal=${sig}`, `${unit}.service`);
        if (r.code === 0 || finished || over()) return;
        if (!logged) this.opts.log?.(`host runtime: ${sig} to ${unit} failed (${failure(r)}); trying again`);
        logged = true;
        await delay(pollMs);
        if (finished || over()) return;
      }
    };
    const spec = { runId: state.runId, cwd: state.cwd, ...(state.user ? { user: state.user } : {}), env: state.env };
    const exec = (argv: readonly string[]) => this.exec(unit, spec as RuntimeSpec, argv);
    const handle: RuntimeHandle & { input?: FifoInput; cursor(): string } = {
      id: unit,
      // Pulled line by line (VM-1917, VM-1972): a chunk of a file is read only when the reader asks for more, so a
      // stalled reader holds nothing in memory; the command never waits for it (its output goes to the files).
      async *output() {
        if (closed) return;
        read = true;
        clearTimeout(unreadTimer);
        readers++;
        try {
          for (;;) {
            const last = finished;
            let got = false;
            for (const t of tails) {
              let line: string | null;
              while ((line = await t.next(last)) !== null) {
                got = true;
                if (skip > 0) {
                  skip--;
                  continue;
                }
                yield line;
              }
            }
            if (last) return;
            if (got) continue;
            await new Promise<void>((r) => {
              wake = r;
              setTimeout(r, Math.min(pollMs, 200)).unref?.();
            });
            wake = undefined;
          }
        } finally {
          if (--readers === 0 && finished) await closeFiles();
        }
      },
      cursor: () => formatCursor({ out: tails[0]!.consumed, err: tails[1]!.consumed }),
      wait: () => done,
      async stop(graceMs: number) {
        signal = 'SIGINT';
        let graceOver = false;
        void kill('SIGINT', () => graceOver);
        const graceful = await Promise.race([
          done.then(() => true),
          new Promise<false>((r) => setTimeout(() => r(false), graceMs).unref()),
        ]);
        if (!graceful) {
          graceOver = true;
          killedByUs = true;
          signal = 'SIGKILL';
          await kill('SIGKILL');
        }
        return done;
      },
      // As the run's user, in the unit's mount namespace (its binds), with the run's plain env (task 439).
      exec,
    };
    if (!input?.open) return handle;
    return {
      ...handle,
      input,
      write: (data: string) => input.write(data),
      endInput: () => input.end(),
    };
  }

  private async exec(unit: string, spec: RuntimeSpec, argv: readonly string[]): Promise<string> {
    const show = await this.showRetried(unit, ['MainPID']);
    if (!show) throw new Error(`systemd gives no status of ${unit}`);
    const pid = Number(show.MainPID);
    if (!pid) throw new Error(`${unit} is not running`);
    const user = userOf(spec.user);
    // The env goes through `env -i` inside the namespace: `sudo` (development nodes) would drop a spawn env.
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: HOST_HOME, ...spec.env };
    const child = this.cmd.spawn([
      'nsenter',
      '-t',
      String(pid),
      '-m',
      ...(user && !isRoot(user) ? ['-S', user.uid, '-G', user.gid] : []),
      `--wd=${spec.cwd}`,
      '--',
      'env',
      '-i',
      ...Object.entries(env).map(([k, v]) => `${k}=${v}`),
      ...argv,
    ]);
    child.stdin?.end();
    let out = '';
    let err = '';
    child.stdout?.setEncoding('utf8').on('data', (d: string) => (out += d));
    child.stderr?.setEncoding('utf8').on('data', (d: string) => (err += d));
    const code = await new Promise<number>((resolve) => {
      child.on('close', (c) => resolve(c ?? 1));
      child.on('error', () => resolve(127));
    });
    if (code !== 0) throw new Error(`exec in ${unit} failed (${code}): ${(err || out).slice(0, 500)}`);
    return out;
  }

  /** Read-write mounts the run user must write: handed over (recursively) when their top belongs to someone else. */
  private async chownRw(spec: RuntimeSpec): Promise<void> {
    const user = userOf(spec.user);
    if (!user || isRoot(user) || !/^\d+$/.test(user.uid) || !/^\d+$/.test(user.gid)) return;
    for (const m of spec.mounts ?? []) {
      if (m.readonly !== false || m.keepOwner) continue;
      const source = m.type === 'volume' ? this.volumeDir(m.source) : m.source;
      const st = await stat(source).catch(() => null);
      if (!st || (String(st.uid) === user.uid && String(st.gid) === user.gid)) continue;
      const r = await this.cmd.run(['chown', '-R', `${user.uid}:${user.gid}`, source]);
      if (r.code !== 0) throw new Error(`cannot hand ${source} to the run user: ${r.stderr.trim().slice(0, 300)}`);
    }
  }

  async list(): Promise<RuntimeInstance[]> {
    const names = await readdir(this.unitsDir()).catch(() => [] as string[]);
    const out: RuntimeInstance[] = [];
    for (const f of names.filter((x) => x.endsWith('.json'))) {
      const unit = f.slice(0, -5);
      const state = await readFile(join(this.unitsDir(), f), 'utf8')
        .then((t) => JSON.parse(t) as UnitState)
        .catch(() => null);
      if (!state) continue;
      // No answer: running, so its run is taken over and watched, never finished or cleaned up on a guess.
      const running = isRunning(await this.showRetried(unit, ['ActiveState']));
      out.push({ id: unit, runId: state.runId, state: running ? 'running' : 'exited', labels: state.labels });
    }
    return out;
  }

  /** How an ended unit ended (VM-2285), without touching it; exit code null = cut off, e.g. by a reboot. */
  async exitOf(id: string): Promise<Pick<RuntimeExit, 'exitCode' | 'oom'>> {
    const show = await this.showRetried(id, EXIT_PROPS);
    if (!show) throw new Error(`systemd gives no status of ${id}`);
    const { exitCode } = unitExit(show, await writtenExit(ioPaths(this.runDir(id)).exit));
    return { exitCode, ...(show.Result === 'oom-kill' ? { oom: true } : {}) };
  }

  /**
   * Stops units of runs that are not active (after a node restart nothing is attached to them) and this node's job
   * and browser units, like {@link DockerRuntime.reapOrphans}. Returns the removed instances.
   */
  async reapOrphans(activeRunIds: ReadonlySet<string>, nodeId?: string): Promise<RuntimeInstance[]> {
    const mine = (labels: Readonly<Record<string, string>>) =>
      nodeId === undefined || labels[VIBEM_LABELS.node] === nodeId;
    const orphans = (await this.list()).filter((u) => {
      const kind = u.labels[VIBEM_LABELS.kind];
      if (kind === 'run') return mine(u.labels) && (!u.runId || !activeRunIds.has(u.runId));
      return nodeId !== undefined && u.labels[VIBEM_LABELS.node] === nodeId;
    });
    const removed: RuntimeInstance[] = [];
    for (const u of orphans) {
      if (!(await this.clearUnit(u.id))) {
        this.opts.log?.(`host runtime: orphan unit ${u.id} could not be stopped; kept for the next start of the node`);
        continue;
      }
      removed.push(u);
      await this.revokeSudo(u.id);
      await rm(this.runDir(u.id), { recursive: true, force: true }).catch(() => undefined);
      await rm(join(this.unitsDir(), `${u.id}.json`), { force: true }).catch(() => undefined);
      this.opts.log?.(`host runtime: removed orphan unit ${u.id}`);
    }
    // Drop-ins whose unit is gone without a state file (task VM-36).
    const gone = new Set(removed.map((u) => u.id));
    const live = new Set((await this.list()).filter((u) => !gone.has(u.id)).map((u) => u.id));
    await this.sweepSudoers(live);
    return removed;
  }
}
