/**
 * Commands on this node (task VM-347, protocol 35 `node.exec`; SPEC §17.41). The owner or the global controller runs
 * one shell command (`sh -c`) here to diagnose or fix the node, without a provisioning probe:
 *
 * - `as: node` — as the node's own service user in the node's own environment (the node container, or the host
 *   service of a native install). A node running as root drops to its run user (`VIBEM_HOST_RUN_USER`, default
 *   `vibem`; `nobody` when that user is missing): never root. Its own process group, a clean environment (no node token,
 *   no `VIBEM_*`), a limit on the memory it really uses (`node-exec-memory.ts`, VM-2235) and a time limit (TERM, then
 *   KILL the group).
 * - `as: host` — root on the machine. A container node starts a short-lived privileged helper container of its own
 *   image that enters the host's namespaces (`nsenter -t 1 -m -u -i -n -p`), with a Docker memory limit and the same
 *   time limit; a native root node runs it itself; a native non-root node uses `sudo -n` when its host runtime is in
 *   `sudo` mode. The master sends it only for nodes whose owner set `runtime.allow_host_exec`; a machine's admin can
 *   refuse it here regardless with `VIBEM_HOST_EXEC=off`.
 *
 * Output streams back line by line (`command.progress` with `stream`), redacted (the node token and known secret
 * patterns), each stream capped at {@link NODE_EXEC_OUTPUT_MAX} bytes.
 */
import { execFileSync, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { userInfo } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import type { NodeExecAs, NodeExecResult } from '@vibem/shared';
import { NODE_EXEC_MEMORY_MAX_MB, NODE_EXEC_OUTPUT_MAX, VIBEM_LABELS } from '@vibem/shared/node';
import { AllocationFailure, EXEC_MEMORY_POLL_MS, ExecMemoryWatch, execDataCapMb } from './node-exec-memory.js';

/** One command as the node gets it (`node.exec` without the envelope). */
export interface NodeExecInput {
  command: string;
  as: NodeExecAs;
  timeout_s: number;
  memory_mb: number;
  cwd?: string | undefined;
}

export type NodeExecStream = 'stdout' | 'stderr';
/** Receives complete output lines (long lines split) as they come. */
export type NodeExecOutput = (stream: NodeExecStream, lines: string[]) => void;

/** How this node gets root for `as: host`. */
export type HostExecMode =
  { kind: 'container'; selfContainer: string } | { kind: 'root' } | { kind: 'sudo' } | { kind: 'none'; why: string };

/** The Docker calls of the host helper (a fake in unit tests). */
export interface NodeExecDocker {
  json<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T>;
  /** Follows a container's output split by stream until it ends. */
  followSplit(id: string, onData: (stream: NodeExecStream, chunk: Buffer) => void): Promise<void>;
}

export type NodeExecSpawn = (cmd: string, args: readonly string[], opts: SpawnOptions) => ChildProcess;

export interface NodeExecutorOptions {
  /** `as: node` when the node runs as root: who the command runs as instead (`uid`, `gid`, name, home). */
  dropTo?: { uid: number; gid: number; name: string; home: string } | null;
  /** This process's uid (tests). */
  uid?: () => number;
  /** The node user's name and home (shown in the result; HOME of `as: node`). */
  self?: { name: string; home: string };
  host: HostExecMode;
  /** `VIBEM_HOST_EXEC=off`: the machine's admin refuses root commands whatever the master's setting. */
  hostAllowed?: boolean;
  docker?: NodeExecDocker;
  /** Image of the host helper (the node container's own image; it has `nsenter`). */
  helperImage?: () => Promise<string>;
  nodeId?: string;
  spawn?: NodeExecSpawn;
  /** Redacts output before it leaves the node (node token, secret patterns). */
  redact?: (text: string) => string;
  /** Output kept per stream (default {@link NODE_EXEC_OUTPUT_MAX}). */
  maxOutput?: number;
  /** Grace between TERM and KILL (default 5 s). */
  killGraceMs?: number;
  log?: (msg: string) => void;
  now?: () => number;
}

/** Typed refusal (`command.result.error.code`). */
export class NodeExecError extends Error {
  constructor(
    readonly code: 'host_exec_refused' | 'host_exec_unavailable' | 'failed',
    message: string,
  ) {
    super(message);
  }
}

/** An unfinished line longer than this is handed on up to its last redraw (`\r`). */
const REDRAW_MIN = 4000;
const FLUSH_MS = 200;
const FLUSH_LINES = 100;
const MB = 1024 * 1024;
const PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

/**
 * The shell wrapper: caps the data of each process at `$1` KiB (refuses to run when the shell cannot), then runs the command
 * (`$0`) in a fresh `sh -c`. Positional so the command is never spliced into the wrapper.
 */
export const EXEC_WRAPPER =
  'ulimit -d "$1" || { echo "vibem: cannot set the memory limit" >&2; exit 125; }; exec sh -c "$0"';

/** The `sh` argv of a command with its memory cap. */
export function execArgv(command: string, memoryMb: number): string[] {
  return ['sh', '-c', EXEC_WRAPPER, command, String(execDataCapMb(memoryMb) * 1024)];
}

const raiseMemory = `raise it with --memory (memory_mb, at most ${NODE_EXEC_MEMORY_MAX_MB})`;

/** Why a command that hit its memory limit ended (the job error). */
function memoryError(limitMb: number, usedMb?: number): string {
  const used = usedMb === undefined ? '' : ` (it used ${Math.ceil(usedMb)} MB)`;
  return `stopped at its memory limit of ${limitMb} MB${used}; ${raiseMemory}`;
}

/** The error of a command that failed by itself after an allocation was refused, likely by the per-process cap. */
function allocationError(limitMb: number, ended: string): string {
  return (
    `${ended}; an allocation failed: with the memory limit of ${limitMb} MB one process gets at most ` +
    `${execDataCapMb(limitMb)} MB of data; ${raiseMemory}`
  );
}

/** The privileged helper of `as: host` on a container node (exported for tests: every setting in one place). */
export function hostHelperBody(image: string, input: NodeExecInput, nodeId?: string) {
  const argv = execArgv(input.command, input.memory_mb);
  return {
    Image: image,
    User: '0:0',
    // Into PID 1's namespaces: the host's filesystem, hostname, IPC, network and processes; the cgroup (memory
    // limit below) stays the helper's.
    Entrypoint: ['nsenter', '-t', '1', '-m', '-u', '-i', '-n', '-p', '--'],
    Cmd: input.cwd ? ['sh', '-c', 'cd "$0" && exec "$@"', input.cwd, ...argv] : argv,
    Env: [`PATH=${PATH}`, 'HOME=/root', 'LANG=C.UTF-8'],
    Labels: {
      [VIBEM_LABELS.managed]: 'true',
      [VIBEM_LABELS.kind]: 'node-exec',
      [VIBEM_LABELS.createdBy]: 'system',
      ...(nodeId ? { [VIBEM_LABELS.node]: nodeId } : {}),
    },
    HostConfig: {
      Privileged: true,
      PidMode: 'host',
      NetworkMode: 'host',
      Memory: input.memory_mb * MB,
      MemorySwap: input.memory_mb * MB,
      PidsLimit: 512,
      RestartPolicy: { Name: 'no' },
    },
  };
}

/** `text` without the word its end was cut in (at most 4 KiB; up to three characters stay). */
function wholeWords(text: string): string {
  const word = /\S*$/.exec(text.slice(-4096))![0].length;
  return word > 3 ? text.slice(0, -word) : text;
}

/**
 * Splits a byte stream into lines (UTF-8 characters split across chunks are decoded whole, VM-2326), caps it, redacts
 * and hands complete lines on (flushed every 200 ms). A line is handed on whole, however long: who stores it redacts it
 * before it is cut (VM-2342). A long line that is redrawn (a progress bar, `\r`) counts as a line per redraw.
 */
export class LineSink {
  private readonly decoder = new StringDecoder('utf8');
  private partial = '';
  private pending: string[] = [];
  private timer: NodeJS.Timeout | undefined;
  bytes = 0;
  kept = 0;
  truncated = false;

  constructor(
    private readonly stream: NodeExecStream,
    private readonly out: NodeExecOutput,
    private readonly max: number,
    private readonly redact: (s: string) => string,
  ) {}

  write(chunk: Buffer): void {
    this.bytes += chunk.length;
    const room = this.max - this.kept;
    if (room <= 0) {
      this.truncated = true;
      return;
    }
    const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
    if (part.length < chunk.length) this.truncated = true;
    this.kept += part.length;
    this.partial += this.decoder.write(part);
    const lines = this.partial.split('\n');
    this.partial = lines.pop() ?? '';
    for (const line of lines) this.push(line);
    if (this.partial.length > REDRAW_MIN) {
      // Not the last character: a `\n` may follow.
      const cr = this.partial.lastIndexOf('\r', this.partial.length - 2);
      if (cr >= 0) {
        this.push(this.partial.slice(0, cr));
        this.partial = this.partial.slice(cr + 1);
      }
    }
    if (this.pending.length >= FLUSH_LINES) this.flush();
    else this.timer ??= setTimeout(() => this.flush(), FLUSH_MS);
  }

  private push(line: string): void {
    this.pending.push(this.redact(line.replace(/\r$/, '')));
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    while (this.pending.length > 0) this.out(this.stream, this.pending.splice(0, FLUSH_LINES));
  }

  end(): void {
    // What is left of a character is the command's own, unless the output was cut in it.
    if (!this.truncated) this.partial += this.decoder.end();
    else this.partial = wholeWords(this.partial);
    if (this.partial) this.push(this.partial);
    this.partial = '';
    if (this.truncated) this.pending.push(`… output cut at ${this.max} bytes`);
    this.flush();
  }
}

export class NodeExecutor {
  constructor(private readonly opts: NodeExecutorOptions) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** Runs one command; the command's own failure is in the result, refusals throw {@link NodeExecError}. */
  async run(input: NodeExecInput, out: NodeExecOutput, signal?: AbortSignal): Promise<NodeExecResult> {
    if (input.as === 'host') {
      if (this.opts.hostAllowed === false) {
        throw new NodeExecError('host_exec_refused', 'this machine refuses root commands (VIBEM_HOST_EXEC=off)');
      }
      const mode = this.opts.host;
      if (mode.kind === 'none') throw new NodeExecError('host_exec_unavailable', `no root on this node: ${mode.why}`);
      if (mode.kind === 'container') return this.runHelper(input, out, signal);
      return this.runProcess(input, out, signal, mode.kind === 'sudo' ? 'sudo' : 'root');
    }
    return this.runProcess(input, out, signal, 'node');
  }

  private sinks(out: NodeExecOutput) {
    const redact = this.opts.redact ?? ((s: string) => s);
    const max = this.opts.maxOutput ?? NODE_EXEC_OUTPUT_MAX;
    return { stdout: new LineSink('stdout', out, max, redact), stderr: new LineSink('stderr', out, max, redact) };
  }

  /** `as: node` (and root on a native node): a child process group. */
  private runProcess(
    input: NodeExecInput,
    out: NodeExecOutput,
    signal: AbortSignal | undefined,
    how: 'node' | 'root' | 'sudo',
  ): Promise<NodeExecResult> {
    const spawn = this.opts.spawn ?? nodeSpawn;
    const uid = (this.opts.uid ?? (() => (typeof process.getuid === 'function' ? process.getuid() : -1)))();
    const self = this.opts.self ?? { name: 'node', home: '/tmp' };
    // Never root as `node`: a root node drops to its run user (nobody when it has none).
    const drop =
      how === 'node' && uid === 0
        ? (this.opts.dropTo ?? { uid: 65534, gid: 65534, name: 'nobody', home: '/tmp' })
        : null;
    const user =
      how === 'node'
        ? drop
          ? `${drop.name} (uid ${drop.uid})`
          : `${self.name} (uid ${uid})`
        : how === 'sudo'
          ? 'root (sudo)'
          : 'root';
    const home = how === 'node' ? (drop?.home ?? self.home) : '/root';
    const argv = execArgv(input.command, input.memory_mb);
    const full = how === 'sudo' ? ['sudo', '-n', '--', ...argv] : argv;
    const sinks = this.sinks(out);
    const started = this.now();
    return new Promise<NodeExecResult>((resolve) => {
      let child: ChildProcess;
      let timedOut = false;
      let cancelled = false;
      let killTimer: NodeJS.Timeout | undefined;
      let settled = false;
      let memoryTimer: NodeJS.Timeout | undefined;
      let overMemory: string | undefined;
      const allocation = new AllocationFailure();
      const finish = (r: Partial<NodeExecResult>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(killTimer);
        clearTimeout(memoryTimer);
        signal?.removeEventListener('abort', onAbort);
        sinks.stdout.end();
        sinks.stderr.end();
        resolve({
          exit_code: null,
          signal: null,
          timed_out: timedOut,
          cancelled,
          duration_ms: Math.max(0, Math.round(this.now() - started)),
          stdout_bytes: sinks.stdout.bytes,
          stderr_bytes: sinks.stderr.bytes,
          truncated: sinks.stdout.truncated || sinks.stderr.truncated,
          user,
          ...r,
          error:
            overMemory ??
            (timedOut ? `took longer than ${input.timeout_s} s` : cancelled ? 'cancelled' : (r.error ?? null)),
        });
      };
      const kill = (sig: NodeJS.Signals) => {
        if (how === 'sudo' && child.pid) {
          // Root's processes: this user may not signal them.
          const script = `kill -s ${sig.slice(3)} -- -${child.pid}`;
          spawn('sudo', ['-n', '--', 'sh', '-c', script], { stdio: 'ignore' }).on('error', () => undefined);
          return;
        }
        try {
          // The whole group: a shell's children go too.
          if (child.pid) process.kill(-child.pid, sig);
        } catch {
          try {
            child.kill(sig);
          } catch {
            /* gone */
          }
        }
      };
      const stop = () => {
        kill('SIGTERM');
        killTimer = setTimeout(() => kill('SIGKILL'), this.opts.killGraceMs ?? 5000);
      };
      const onAbort = () => {
        cancelled = true;
        stop();
      };
      const watchMemory = (watch: ExecMemoryWatch) => {
        const look = async () => {
          const used = await watch.usedMb();
          if (settled) return;
          if (used > input.memory_mb) {
            // At once and without TERM: it may be growing fast. Processes that left the group go too.
            overMemory ??= memoryError(input.memory_mb, used);
            kill('SIGKILL');
            for (const pid of watch.pids()) {
              try {
                process.kill(pid, 'SIGKILL');
              } catch {
                /* gone, or root's under sudo (killed with its group) */
              }
            }
          }
          next();
        };
        const next = () => {
          memoryTimer = setTimeout(() => {
            look().catch((err: unknown) => {
              this.opts.log?.(`node exec: the command's memory is not watched (${message(err)})`);
            });
          }, EXEC_MEMORY_POLL_MS);
        };
        next();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, input.timeout_s * 1000);
      try {
        child = spawn(full[0]!, full.slice(1), {
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
          cwd: input.cwd ?? home,
          // A clean environment: nothing of the node's (its token, VIBEM_*) reaches the command.
          env: { PATH, HOME: home, LANG: 'C.UTF-8', USER: how === 'node' ? (drop?.name ?? self.name) : 'root' },
          ...(drop ? { uid: drop.uid, gid: drop.gid } : {}),
        });
      } catch (err) {
        finish({ error: `the command did not start: ${message(err)}` });
        return;
      }
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout?.on('data', (c: Buffer) => sinks.stdout.write(c));
      child.stderr?.on('data', (c: Buffer) => {
        allocation.write(c);
        sinks.stderr.write(c);
      });
      if (child.pid) watchMemory(new ExecMemoryWatch(child.pid));
      child.on('error', (err) => finish({ error: `the command did not start: ${message(err)}` }));
      child.on('close', (code, sig) => {
        finish({
          exit_code: sig ? null : code,
          signal: sig ?? null,
          error:
            allocation.seen && (sig || code)
              ? allocationError(input.memory_mb, sig ? `killed (${sig})` : `exit ${code}`)
              : null,
        });
      });
    });
  }

  /** `as: host` on a container node: the privileged nsenter helper. */
  private async runHelper(input: NodeExecInput, out: NodeExecOutput, signal?: AbortSignal): Promise<NodeExecResult> {
    const docker = this.opts.docker;
    if (!docker || !this.opts.helperImage) {
      throw new NodeExecError('host_exec_unavailable', 'no Docker access on this node for the root helper');
    }
    const sinks = this.sinks(out);
    const started = this.now();
    const base = {
      exit_code: null,
      signal: null,
      timed_out: false,
      cancelled: false,
      stdout_bytes: 0,
      stderr_bytes: 0,
      truncated: false,
      user: 'root (host namespaces)',
    };
    const failed = (error: string): NodeExecResult => ({
      ...base,
      duration_ms: Math.max(0, Math.round(this.now() - started)),
      error,
    });
    const name = `vibem-node-exec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    let id: string;
    try {
      const image = await this.opts.helperImage();
      ({ Id: id } = await docker.json<{ Id: string }>(
        'POST',
        `/containers/create?name=${name}`,
        hostHelperBody(image, input, this.opts.nodeId),
      ));
    } catch (err) {
      return failed(`the root helper was not created: ${message(err)}`);
    }
    let timedOut = false;
    let cancelled = false;
    const allocation = new AllocationFailure();
    const kill = () => void docker.json('POST', `/containers/${id}/kill`).catch(() => undefined);
    const onAbort = () => {
      cancelled = true;
      kill();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, input.timeout_s * 1000);
    try {
      try {
        await docker.json('POST', `/containers/${id}/start`);
      } catch (err) {
        return failed(`the command did not start: ${message(err)}`);
      }
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
      const following = docker
        .followSplit(id, (stream, chunk) => {
          if (stream === 'stderr') allocation.write(chunk);
          sinks[stream].write(chunk);
        })
        .catch((err: unknown) => this.opts.log?.(`node exec: output of ${name} lost (${message(err)})`));
      let status: number;
      try {
        ({ StatusCode: status } = await docker.json<{ StatusCode: number }>(
          'POST',
          `/containers/${id}/wait`,
          undefined,
          (input.timeout_s + 30) * 1000,
        ));
      } catch (err) {
        kill();
        return failed(`lost the root helper: ${message(err)}`);
      }
      await Promise.race([following, new Promise((r) => setTimeout(r, 5000).unref())]);
      sinks.stdout.end();
      sinks.stderr.end();
      const killed = timedOut || cancelled || status === 137;
      let error = timedOut ? `took longer than ${input.timeout_s} s` : cancelled ? 'cancelled' : null;
      if (!error && status !== 0) {
        // The kernel enforces the helper's memory limit; Docker knows whether it did.
        const state = await docker
          .json<{ State?: { OOMKilled?: boolean } }>('GET', `/containers/${id}/json`)
          .catch(() => null);
        if (state?.State?.OOMKilled) error = memoryError(input.memory_mb);
        else if (allocation.seen)
          error = allocationError(input.memory_mb, killed ? 'killed (SIGKILL)' : `exit ${status}`);
      }
      return {
        ...base,
        exit_code: killed ? null : status,
        signal: killed ? 'SIGKILL' : null,
        timed_out: timedOut,
        cancelled,
        duration_ms: Math.max(0, Math.round(this.now() - started)),
        stdout_bytes: sinks.stdout.bytes,
        stderr_bytes: sinks.stderr.bytes,
        truncated: sinks.stdout.truncated || sinks.stderr.truncated,
        error,
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      await docker
        .json('DELETE', `/containers/${id}?force=1&v=1`)
        .catch((err: unknown) => this.opts.log?.(`node exec: helper ${name} not removed (${message(err)})`));
    }
  }
}

/**
 * How this node gets root (`as: host`): a container node through the nsenter helper, a native root node itself, a
 * native node in `VIBEM_HOST_RUNTIME=sudo` mode with `sudo -n`; otherwise none.
 */
export function hostExecMode(
  env: Readonly<Record<string, string | undefined>>,
  selfContainer: string | null,
  uid: number = typeof process.getuid === 'function' ? process.getuid() : -1,
): HostExecMode {
  if (selfContainer) return { kind: 'container', selfContainer };
  if (uid === 0) return { kind: 'root' };
  if (env.VIBEM_HOST_RUNTIME?.trim().toLowerCase() === 'sudo') return { kind: 'sudo' };
  return { kind: 'none', why: 'the node runs natively without root (VIBEM_HOST_RUNTIME=sudo allows sudo -n)' };
}

/** `as: node` on a root node: the host run user (`VIBEM_HOST_RUN_USER`, default `vibem`), else nobody. */
export function execDropUser(
  env: Readonly<Record<string, string | undefined>>,
  lookup: (name: string) => { uid: number; gid: number } | null = lookupUser,
): { uid: number; gid: number; name: string; home: string } | null {
  if (typeof process.getuid === 'function' && process.getuid() !== 0) return null;
  const name = env.VIBEM_HOST_RUN_USER?.trim() || 'vibem';
  const found = name === 'root' ? null : lookup(name);
  return found ? { ...found, name, home: '/tmp' } : { uid: 65534, gid: 65534, name: 'nobody', home: '/tmp' };
}

/** The node process's own user name and home. */
export function execSelf(): { name: string; home: string } {
  try {
    const u = userInfo();
    return { name: u.username, home: u.homedir || '/tmp' };
  } catch {
    return { name: 'node', home: '/tmp' };
  }
}

function lookupUser(name: string): { uid: number; gid: number } | null {
  try {
    const opts = { encoding: 'utf8' as const, stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'] };
    const uid = Number(execFileSync('id', ['-u', name], opts).trim());
    const gid = Number(execFileSync('id', ['-g', name], opts).trim());
    return Number.isInteger(uid) && Number.isInteger(gid) && uid > 0 ? { uid, gid } : null;
  } catch {
    return null;
  }
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 500);
