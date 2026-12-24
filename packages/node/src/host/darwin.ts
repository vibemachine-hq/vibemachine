/**
 * macOS host runtime (task VM-2167, part of VM-2166): a run executes directly on a Mac node — for Xcode/iOS builds and
 * other macOS-only tools — without Docker and without systemd. A session is a process group in a per-run directory:
 *
 * - **paths**: macOS has no mount namespaces, so the container paths the executor uses (`/vibem/tools`,
 *   `/vibem/account`, `/home/vibem`, …) are mapped to their host sources in argv, env and the working directory (whole
 *   path components only); mounts under the run's home become symlinks there; `files` are written into the run dir;
 * - `HOME` is `<run dir>/home`, `TMPDIR` `<run dir>/tmp`, `/vibem/bin` (the push-denied helper) `<run dir>/bin`;
 * - **user**: a root node (a LaunchDaemon) starts the session as the run user (`spec.user`, `uid:gid`; the run dir and
 *   read-write mounts are handed to it), a node that is not root (a LaunchAgent) as itself;
 * - **secrets** go into the child's environment only (never argv or a file);
 * - full machine access (task VM-36): a sudoers drop-in while the run lives, as on Linux;
 * - `network: none` (the node's internal commit jobs) runs under `sandbox-exec` with network denied except loopback
 *   and Unix sockets; other runs are not sandboxed (Xcode and SwiftPM apply sandboxes of their own, which cannot nest);
 * - no core dumps (`ulimit -c 0`);
 * - **end**: a session ends with its main process; what is left in its group is killed then (VM-2419). After a node
 *   restart a group is killed only when its leader is provably the session's process, not a reused number.
 *
 * What macOS cannot enforce is never skipped silently: {@link darwinIsolationGaps} lists it per run (the run's stamp)
 * and {@link DARWIN_NODE_GAPS} for the node (its system facts). Restricted egress is refused, as on Linux.
 */
import { spawn as spawnChild, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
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
import { streamLines } from '../lines.js';
import {
  HOST_BIN,
  HOST_HOME,
  HOST_OUTPUT_HIGH_WATER,
  hostUnitName,
  PUSH_DENIED_HELPER,
  SUDOERS_PREFIX,
  sudoersDropIn,
  type HostCommandResult,
} from './runtime.js';

/** Where a session's process starts. */
export interface DarwinSpawnOptions {
  cwd: string;
  env: Record<string, string>;
  /** Numeric ids to switch to (a root node only). */
  uid?: number;
  gid?: number;
}

/** Process access of the macOS host runtime (a fake in unit tests). */
export interface DarwinCommands {
  /** Starts a session as the leader of a new process group, stdio piped. */
  spawn(argv: readonly string[], opts: DarwinSpawnOptions): ChildProcess;
  /** Runs a short command to its end (`chown`, `visudo`, `install`, `rm`, `ls`, `ps`, `sysctl`). */
  run(argv: readonly string[]): Promise<HostCommandResult>;
  /** Signals a whole process group; false when it is gone. */
  killGroup(pgid: number, signal: NodeJS.Signals): boolean;
  /** Whether a process group still has a member. */
  alive(pgid: number): boolean;
}

export function darwinCommands(): DarwinCommands {
  const killGroup = (pgid: number, signal: NodeJS.Signals | 0) => {
    try {
      process.kill(-pgid, signal);
      return true;
    } catch {
      return false;
    }
  };
  return {
    spawn(argv, opts) {
      return spawnChild(argv[0]!, argv.slice(1), {
        cwd: opts.cwd,
        env: opts.env,
        stdio: 'pipe',
        detached: true,
        ...(opts.uid !== undefined ? { uid: opts.uid } : {}),
        ...(opts.gid !== undefined ? { gid: opts.gid } : {}),
      });
    },
    run(argv) {
      return new Promise((resolve) => {
        const child = spawnChild(argv[0]!, argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
        child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
        child.on('error', (err) => resolve({ code: 127, stdout, stderr: stderr + err.message }));
        child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
      });
    },
    killGroup: (pgid, signal) => killGroup(pgid, signal),
    alive: (pgid) => killGroup(pgid, 0),
  };
}

/** macOS's `sandbox-exec` (deprecated by Apple, still shipped): used only for `network: none`. */
export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/** Sandbox profile of a `network: none` session: everything but the network; loopback and Unix sockets stay. */
export const NO_NETWORK_PROFILE = [
  '(version 1)',
  '(allow default)',
  '(deny network*)',
  '(allow network* (local ip "localhost:*"))',
  '(allow network* (remote ip "localhost:*"))',
  '(allow network* (remote unix-socket))',
].join('\n');

/** The session wrapper: no core dumps into the checkout (VM-678), then the command itself. */
export const DARWIN_WRAPPER = 'ulimit -c 0 2>/dev/null; exec "$@"';

/** PATH of a session when the run sets none: Homebrew (Apple Silicon, Intel) before the system's. */
export const DARWIN_PATH = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';

/** What the macOS host runtime never enforces, for the node's system facts (`host.isolation_gaps`). */
export const DARWIN_NODE_GAPS: readonly string[] = [
  'no cgroups: memory, CPU and process limits are not enforced',
  'no NoNewPrivileges: setuid programs and sudo rules of the run user apply',
  'no mount namespace: container paths are mapped to host paths, read-only mounts are not enforced, /tmp is shared',
  'no network namespace: runs share the Mac network (network none only through sandbox-exec)',
  'no device or GPU passthrough',
];

const isRootUser = (u: { uid: string } | null) => u !== null && (u.uid === '0' || u.uid === 'root');

function userOf(user: string | undefined): { uid: string; gid: string } | null {
  if (!user) return null;
  const [uid, gid] = user.split(':');
  if (!uid) return null;
  return { uid, gid: gid || uid };
}

/**
 * What a run on the macOS host runtime does not get of what it asked for (VM-2167), for its stamp: limits without
 * cgroups, privileges, read-only mounts, the network. `root`: the node runs as root (a node that is not root also
 * cannot switch to a run user); `sandbox`: `sandbox-exec` exists.
 */
export function darwinIsolationGaps(spec: RuntimeSpec, opts: { root: boolean; sandbox: boolean }): string[] {
  const gaps: string[] = [];
  const l = spec.limits ?? {};
  if (l.memoryMb) gaps.push(`memory limit ${Math.floor(l.memoryMb)} MB not enforced (no cgroups on macOS)`);
  if (l.cpus) gaps.push(`CPU limit ${l.cpus} not enforced (no cgroups on macOS)`);
  if (l.pids) gaps.push(`process limit ${Math.floor(l.pids)} not enforced (no cgroups on macOS)`);
  const user = userOf(spec.user);
  if (!opts.root) gaps.push('runs as the node user (the node is not root: no separate run user)');
  else if (user && !isRootUser(user) && !spec.fullAccess) gaps.push('NoNewPrivileges not available on macOS');
  if ((spec.mounts ?? []).some((m) => m.readonly !== false)) {
    gaps.push('read-only mounts not enforced (mapped paths, Unix permissions only)');
  }
  gaps.push('no private /tmp or mount namespace (container paths mapped to host paths)');
  if (spec.network === 'none' && !opts.sandbox) gaps.push('network none not enforced (no sandbox-exec)');
  if (spec.network !== 'none') gaps.push('shares the Mac network (no network namespace)');
  return gaps;
}

/**
 * Replaces container paths by host paths in a string: whole path components only (`/vibem/tools` maps in
 * `/vibem/tools/bin` and `PATH=/vibem/tools/bin:…`, never in `/vibem/toolsx`), the longest target first.
 */
export function pathMapper(pairs: readonly (readonly [string, string])[]): (s: string) => string {
  const sorted = [...pairs].filter(([t, s]) => t && t !== s).sort((a, b) => b[0].length - a[0].length);
  if (!sorted.length) return (s) => s;
  const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?<![\\w.~/-])(${sorted.map(([t]) => esc(t)).join('|')})(?=$|[/:;,\\s"'=)\\]}])`, 'g');
  const to = new Map(sorted);
  return (s) => s.replace(re, (m) => to.get(m) ?? m);
}

export interface DarwinRuntimeOptions {
  /** Node state dir for run dirs and state files (e.g. `<data dir>/runtime/host`). */
  stateDir: string;
  commands?: DarwinCommands;
  /** The node runs as root (default: `process.getuid() === 0`). */
  root?: boolean;
  /** `sandbox-exec` exists (default: probed). */
  sandbox?: boolean;
  /** Where full-access sudoers drop-ins go (default `/etc/sudoers.d`; tests). */
  sudoersDir?: string;
  /** How long output may stay open after a session's end (default 3 s; tests). */
  outputGraceMs?: number;
  log?: (msg: string) => void;
}

/** How long a session's output may stay open after its end, held by a program that left its process group. */
const OUTPUT_GRACE_MS = 3000;

/** More than the pipes can hold: once this much was read after the end, the session's own output is through. */
const OUTPUT_AFTER_EXIT_MAX = 1 << 20;

/** What tells a session's process from a later one with the same number (VM-2419). */
interface ProcessIdentity {
  /** The boot it runs in; empty when the system does not tell. */
  boot: string;
  /** Its start time, in seconds since the epoch. */
  startedAt: number;
}

interface RunState {
  runId: string;
  labels: Record<string, string>;
  pgid: number | null;
  /** The group's leader; absent when it was gone at once (or in files older than VM-2419). */
  leader?: ProcessIdentity;
}

export class DarwinHostRuntime implements Runtime {
  readonly name = 'host';
  readonly capabilities: RuntimeCapabilities = {
    isolation: 'process',
    resourceLimits: false,
    networkPolicy: false,
    gpu: false,
    inspect: true,
  };
  private readonly cmd: DarwinCommands;
  private readonly root: boolean;
  private readonly sandbox: boolean;

  constructor(private readonly opts: DarwinRuntimeOptions) {
    this.cmd = opts.commands ?? darwinCommands();
    this.root = opts.root ?? (typeof process.getuid === 'function' && process.getuid() === 0);
    this.sandbox = opts.sandbox ?? existsSync(SANDBOX_EXEC);
  }

  isolationGaps(spec: RuntimeSpec): string[] {
    return darwinIsolationGaps(spec, { root: this.root, sandbox: this.sandbox });
  }

  private statesDir(): string {
    return join(this.opts.stateDir, 'units');
  }

  /** A run's directory: home, tmp, bin and staged files. */
  runDir(unit: string): string {
    return join(this.opts.stateDir, 'runs', unit);
  }

  /** Named volumes (per-project caches in Docker) are plain directories on the host. */
  volumeDir(name: string): string {
    return join(this.opts.stateDir, 'volumes', name.replace(/[^A-Za-z0-9_.-]/g, '_'));
  }

  private sudoersFile(unit: string): string {
    return join(this.opts.sudoersDir ?? '/etc/sudoers.d', `${SUDOERS_PREFIX}${unit}`);
  }

  /** The numeric ids to start the session as; none = the node's own user. */
  private identity(spec: RuntimeSpec): { uid: number; gid: number } | null {
    const user = userOf(spec.user);
    if (!user || !/^\d+$/.test(user.uid) || !/^\d+$/.test(user.gid)) return null;
    const own = typeof process.getuid === 'function' ? process.getuid() : -1;
    if (!this.root) {
      if (Number(user.uid) !== own) {
        throw new Error(`the node is not root and cannot start a run as ${spec.user} (macOS host runtime)`);
      }
      return null;
    }
    return { uid: Number(user.uid), gid: Number(user.gid) };
  }

  async start(spec: RuntimeSpec): Promise<RuntimeHandle> {
    if (spec.egress)
      throw new Error('restricted network egress needs the docker runtime (host runs cannot enforce it)');
    const unit = hostUnitName(spec.runId);
    const dir = this.runDir(unit);
    await this.killLeftover(unit);
    await rm(dir, { recursive: true, force: true });
    const home = join(dir, 'home');
    const tmp = join(dir, 'tmp');
    const bin = join(dir, 'bin');
    for (const d of [home, tmp, bin, join(dir, 'files')]) await mkdir(d, { recursive: true, mode: 0o700 });
    const pairs: [string, string][] = [
      [HOST_HOME, home],
      [HOST_BIN, bin],
    ];
    const under = (p: string, root: string) => p === root || p.startsWith(`${root}/`);
    // Mounts: paths elsewhere are mapped; the run's home is a real directory, so mounts in it are symlinks there.
    for (const m of spec.mounts ?? []) {
      const source = m.type === 'volume' ? this.volumeDir(m.source) : m.source;
      if (m.type === 'volume') await mkdir(source, { recursive: true });
      if (under(m.target, HOST_HOME) && m.target !== HOST_HOME) {
        const link = join(home, m.target.slice(HOST_HOME.length + 1));
        await mkdir(dirname(link), { recursive: true });
        await rm(link, { recursive: true, force: true });
        await symlink(source, link);
      } else if (m.target !== source) pairs.push([m.target, source]);
    }
    // Files: in the home and bin directly, anywhere else under files/ with their path mapped.
    const builtin = { [`${HOST_BIN}/git-remote-vibem-push-denied`]: PUSH_DENIED_HELPER };
    for (const [target, content] of Object.entries({ ...builtin, ...spec.files })) {
      let path: string;
      if (under(target, HOST_HOME)) path = join(home, target.slice(HOST_HOME.length));
      else if (under(target, HOST_BIN)) path = join(bin, target.slice(HOST_BIN.length));
      else {
        path = join(dir, 'files', target);
        pairs.push([target, path]);
      }
      const mode = under(target, HOST_BIN) ? 0o755 : 0o644;
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content, { mode });
      await chmod(path, mode);
    }
    const map = pathMapper(pairs);
    const id = this.identity(spec);
    if (id && id.uid !== 0) {
      await this.chown(dir, id);
      await this.chownRw(spec, id);
    }
    if (spec.fullAccess) await this.grantSudo(unit, dir, spec);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(spec.env ?? {})) env[k] = map(v);
    env.HOME = home;
    env.TMPDIR = `${tmp}/`;
    env.PATH = `${bin}:${env.PATH || DARWIN_PATH}`;
    // Secrets: only in the child's environment, unmapped (tokens, not paths).
    Object.assign(env, spec.secretEnv ?? {});
    const command = ['/bin/sh', '-c', DARWIN_WRAPPER, 'vibem-run', ...spec.argv.map(map)];
    const argv =
      spec.network === 'none' && this.sandbox ? [SANDBOX_EXEC, '-p', NO_NETWORK_PROFILE, ...command] : command;
    const cwd = map(spec.cwd);
    const child = this.cmd.spawn(argv, { cwd, env, ...(id ? id : {}) });
    const pgid = child.pid ?? null;

    // Output with backpressure, as the Linux host runtime (VM-1972).
    const lines = new PassThrough({ highWaterMark: HOST_OUTPUT_HIGH_WATER });
    const pipes = [child.stdout, child.stderr].filter((p): p is NonNullable<typeof p> => !!p);
    let readers = 0;
    const resumePipes = () => {
      for (const p of pipes) p.resume();
    };
    let ended = false;
    let readAfterEnd = 0;
    const push = (d: Buffer) => {
      if (ended) readAfterEnd += d.length;
      if (!lines.write(d) && readers > 0) for (const p of pipes) p.pause();
    };
    lines.on('drain', resumePipes);
    let stderrTail = '';
    let open = 2;
    const closeOne = () => {
      if (--open === 0) lines.end();
    };
    child.stdout?.on('data', push);
    child.stderr?.on('data', (d: Buffer) => {
      stderrTail = (stderrTail + d.toString('latin1')).slice(-4096);
      push(d);
    });
    // `close`, not `end`: it also comes when the pipe is closed by hand below, and always after the last data.
    child.stdout?.on('close', closeOne);
    child.stderr?.on('close', closeOne);
    child.stdin?.on('error', () => undefined);
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: string }>((resolve) => {
      child.on('close', (code, signal) => resolve({ code, signal }));
      child.on('error', (err) => {
        lines.write(`host runtime: ${err.message}\n`);
        resolve({ code: 127, signal: null, error: err.message });
      });
    });
    // The session ends with its main process: what it left running in its group goes with it, as with a unit's cgroup.
    // Here and not after `close`, which waits for everybody who holds the output (VM-2419); and never later, when the
    // group's number may be somebody else's.
    const outputGraceMs = this.opts.outputGraceMs ?? OUTPUT_GRACE_MS;
    let outputTimer: NodeJS.Timeout | undefined;
    const closeOutput = () => {
      // A slow reader is still taking the session's own output.
      if (pipes.some((p) => p.isPaused()) && readAfterEnd < OUTPUT_AFTER_EXIT_MAX) {
        outputTimer = setTimeout(closeOutput, outputGraceMs);
        return;
      }
      this.opts.log?.(`host runtime: a program that left the process group of ${unit} still held its output: closed`);
      for (const p of pipes) p.destroy();
    };
    child.once('exit', () => {
      ended = true;
      if (pgid) this.cmd.killGroup(pgid, 'SIGKILL');
      outputTimer = setTimeout(closeOutput, outputGraceMs);
    });
    child.once('close', () => clearTimeout(outputTimer));
    let stdinOpen = spec.stdinOpen === true;
    if (spec.stdin !== undefined) child.stdin?.write(spec.stdin);
    if (!stdinOpen) child.stdin?.end();
    // The session's state file (list, reaping after a node restart), once every listener is in place.
    await mkdir(this.statesDir(), { recursive: true });
    const leader = pgid ? await this.identify(pgid) : null;
    const state: RunState = {
      runId: spec.runId,
      labels: { [VIBEM_LABELS.managed]: 'true', [VIBEM_LABELS.kind]: 'run', ...spec.labels },
      pgid,
      ...(leader ? { leader } : {}),
    };
    await writeFile(join(this.statesDir(), `${unit}.json`), JSON.stringify(state));

    let killedByUs = false;
    let stopSignal: string | undefined;
    const done = (async (): Promise<RuntimeExit> => {
      const res = await closed;
      if (spec.fullAccess) await this.revokeSudo(unit);
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      await rm(join(this.statesDir(), `${unit}.json`), { force: true }).catch(() => undefined);
      const signal = res.signal ?? undefined;
      const signo = signal ? (constants.signals as Record<string, number>)[signal] : undefined;
      const exitCode = res.code ?? (signo ? 128 + signo : null);
      const { rest } = splitStderrTail(stderrTail);
      return {
        exitCode,
        killed: killedByUs,
        ...(signal || stopSignal ? { signal: signal ?? stopSignal } : {}),
        ...(exitCode !== 0 && stderrTail.includes(OOM_MARKER) ? { oom: true } : {}),
        ...(rest ? { stderrTail: rest } : {}),
      };
    })();

    const cmd = this.cmd;
    const handle: RuntimeHandle = {
      id: unit,
      async *output() {
        readers++;
        try {
          yield* streamLines(lines);
        } finally {
          if (--readers === 0) resumePipes();
        }
      },
      wait: () => done,
      async stop(graceMs: number) {
        if (ended) return done;
        stopSignal = 'SIGINT';
        if (pgid) cmd.killGroup(pgid, 'SIGINT');
        const graceful = await Promise.race([
          done.then(() => true),
          new Promise<false>((r) => setTimeout(() => r(false), graceMs).unref()),
        ]);
        if (!graceful && !ended) {
          killedByUs = true;
          stopSignal = 'SIGKILL';
          if (pgid) cmd.killGroup(pgid, 'SIGKILL');
        }
        return done;
      },
      // As the run's user, in its working directory, with its plain env (task 439).
      exec: (args: readonly string[]) => this.exec(unit, { cwd, env: { ...env }, ...(id ? id : {}) }, args, map),
    };
    if (!spec.stdinOpen) return handle;
    return {
      ...handle,
      write: (data: string) =>
        stdinOpen && !!child.stdin && !child.stdin.destroyed && child.stdin.write(data) !== undefined,
      endInput: () => {
        if (!stdinOpen) return;
        stdinOpen = false;
        child.stdin?.end();
      },
    };
  }

  private async exec(
    unit: string,
    opts: DarwinSpawnOptions,
    argv: readonly string[],
    map: (s: string) => string,
  ): Promise<string> {
    const child = this.cmd.spawn(argv.map(map), opts);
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

  private async chown(path: string, id: { uid: number; gid: number }): Promise<void> {
    const r = await this.cmd.run(['chown', '-R', `${id.uid}:${id.gid}`, path]);
    if (r.code !== 0) throw new Error(`cannot hand ${path} to the run user: ${r.stderr.trim().slice(0, 300)}`);
  }

  /** Read-write mounts the run user must write: handed over when their top belongs to someone else. */
  private async chownRw(spec: RuntimeSpec, id: { uid: number; gid: number }): Promise<void> {
    for (const m of spec.mounts ?? []) {
      if (m.readonly !== false || m.keepOwner) continue;
      const source = m.type === 'volume' ? this.volumeDir(m.source) : m.source;
      const st = await stat(source).catch(() => null);
      if (!st || (st.uid === id.uid && st.gid === id.gid)) continue;
      await this.chown(source, id);
    }
  }

  /** Passwordless sudo for a full-access run's user (task VM-36), checked with `visudo -cf`, root-owned 0440. */
  private async grantSudo(unit: string, dir: string, spec: RuntimeSpec): Promise<void> {
    const user = userOf(spec.user);
    if (!user || isRootUser(user)) return;
    if (!this.root) throw new Error('full machine access needs a root node on macOS (a LaunchDaemon install)');
    const staged = join(dir, 'sudoers');
    await writeFile(staged, sudoersDropIn(spec.runId, user.uid), { mode: 0o440 });
    const check = await this.cmd.run(['visudo', '-cf', staged]);
    if (check.code !== 0 && check.code !== 127) {
      throw new Error(`sudoers drop-in rejected by visudo: ${(check.stderr || check.stdout).trim().slice(0, 300)}`);
    }
    const r = await this.cmd.run([
      'install',
      '-o',
      'root',
      '-g',
      'wheel',
      '-m',
      '0440',
      staged,
      this.sudoersFile(unit),
    ]);
    if (r.code !== 0) throw new Error(`cannot install the sudoers drop-in: ${r.stderr.trim().slice(0, 300)}`);
    this.opts.log?.(`host runtime: passwordless sudo for ${spec.user} while ${unit} runs (full machine access)`);
  }

  private async revokeSudo(unit: string): Promise<void> {
    await this.cmd.run(['rm', '-f', this.sudoersFile(unit)]);
  }

  private async readState(unit: string): Promise<RunState | null> {
    return readFile(join(this.statesDir(), `${unit}.json`), 'utf8')
      .then((t) => JSON.parse(t) as RunState)
      .catch(() => null);
  }

  /** What the process with this number is now; null when there is none. */
  private async identify(pid: number): Promise<ProcessIdentity | null> {
    const [ps, boot] = await Promise.all([
      this.cmd.run(['env', 'LC_ALL=C', 'TZ=UTC', 'ps', '-o', 'lstart=', '-p', String(pid)]),
      this.cmd.run(['sysctl', '-n', 'kern.bootsessionuuid']),
    ]);
    const startedAt = Date.parse(`${ps.stdout.trim()} UTC`) / 1000;
    if (ps.code !== 0 || !Number.isFinite(startedAt)) return null;
    return { boot: boot.code === 0 ? boot.stdout.trim() : '', startedAt };
  }

  /**
   * Whether the group in a state file is still the session's (VM-2419): numbers are given out again, after a reboot
   * from the start, so its leader must be the process that was started then. In doubt it is not ours: a group whose
   * leader is gone, a file without the leader's identity.
   */
  private async ownGroup(state: RunState): Promise<boolean> {
    if (!state.pgid || !state.leader || !this.cmd.alive(state.pgid)) return false;
    const now = await this.identify(state.pgid);
    // One second of tolerance: some `ps` compute the start time from the uptime.
    return !!now && now.boot === state.leader.boot && Math.abs(now.startedAt - state.leader.startedAt) <= 1;
  }

  /** A previous session of the same run or an orphan (crashed node): its process group is killed, if it is still its. */
  private async killLeftover(unit: string): Promise<void> {
    const state = await this.readState(unit);
    if (!state?.pgid) return;
    if (await this.ownGroup(state)) this.cmd.killGroup(state.pgid, 'SIGKILL');
    else if (this.cmd.alive(state.pgid)) {
      this.opts.log?.(`host runtime: process group ${state.pgid} is not provably ${unit}'s any more: left alone`);
    }
  }

  async list(): Promise<RuntimeInstance[]> {
    const names = await readdir(this.statesDir()).catch(() => [] as string[]);
    const out: RuntimeInstance[] = [];
    for (const f of names.filter((x) => x.endsWith('.json'))) {
      const unit = f.slice(0, -5);
      const state = await this.readState(unit);
      if (!state) continue;
      const running = await this.ownGroup(state);
      out.push({ id: unit, runId: state.runId, state: running ? 'running' : 'exited', labels: state.labels });
    }
    return out;
  }

  /** Sessions of runs that are not active (after a node restart) and this node's jobs: killed and removed. */
  async reapOrphans(activeRunIds: ReadonlySet<string>, nodeId?: string): Promise<RuntimeInstance[]> {
    const mine = (labels: Readonly<Record<string, string>>) =>
      nodeId === undefined || labels[VIBEM_LABELS.node] === nodeId;
    const all = await this.list();
    const orphans = all.filter((u) => {
      const kind = u.labels[VIBEM_LABELS.kind];
      if (kind === 'run') return mine(u.labels) && (!u.runId || !activeRunIds.has(u.runId));
      return nodeId !== undefined && u.labels[VIBEM_LABELS.node] === nodeId;
    });
    for (const u of orphans) {
      await this.killLeftover(u.id);
      await this.revokeSudo(u.id);
      await rm(this.runDir(u.id), { recursive: true, force: true }).catch(() => undefined);
      await rm(join(this.statesDir(), `${u.id}.json`), { force: true }).catch(() => undefined);
      this.opts.log?.(`host runtime: removed orphan session ${u.id}`);
    }
    // Drop-ins of sessions that are gone (task VM-36).
    const gone = new Set(orphans.map((u) => u.id));
    const live = new Set(all.filter((u) => !gone.has(u.id)).map((u) => u.id));
    const dir = this.opts.sudoersDir ?? '/etc/sudoers.d';
    const ls = await this.cmd.run(['ls', '-1', dir]);
    if (ls.code === 0) {
      for (const f of ls.stdout.split('\n').map((x) => x.trim())) {
        if (!f.startsWith(SUDOERS_PREFIX) || live.has(f.slice(SUDOERS_PREFIX.length))) continue;
        await this.cmd.run(['rm', '-f', join(dir, f)]);
        this.opts.log?.(`host runtime: removed stale sudoers drop-in ${f}`);
      }
    }
    return orphans;
  }
}
