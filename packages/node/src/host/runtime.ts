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
import { chmod, mkdir, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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
        const child = spawn(full[0]!, full.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
        child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
        child.on('error', (err) => resolve({ code: 127, stdout, stderr: stderr + err.message }));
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
  /** How long `start` waits for the unit to run (default 10 s). */
  startTimeoutMs?: number;
  /** Tells whether a host path exists (tests). */
  exists?: (path: string) => boolean;
  /** Where full-access sudoers drop-ins go (default `/etc/sudoers.d`; tests). */
  sudoersDir?: string;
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
  'cg=$(sed -n "s/^0:://p" /proc/self/cgroup 2>/dev/null)',
  'events="/sys/fs/cgroup${cg}/memory.events"',
  'oom_kills() { while read -r k v; do [ "$k" = oom_kill ] && { echo "$v"; return; }; done <"$events"; echo 0; }',
  'if [ -n "$cg" ] && [ -r "$events" ]; then',
  '  before=$(oom_kills); trap : INT TERM HUP; "$@"; status=$?; after=$(oom_kills)',
  `  [ "$after" -gt "$before" ] && echo "${OOM_MARKER}$((after - before)) process(es) killed by the OOM killer (unit memory limit)" >&2`,
  '  exit "$status"',
  'fi',
  'exec "$@"',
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
  staged: { files: readonly StagedFile[]; envFile: string | null },
  opts: { ioWeight?: number; exists?: (path: string) => boolean; volumeDir?: (name: string) => string } = {},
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
  const targets = [...(spec.mounts ?? []).map((m) => m.target), ...staged.files.map((f) => f.target)];
  const roots = new Set<string>();
  for (const t of targets) {
    const top = `/${t.split('/').filter(Boolean)[0] ?? ''}`;
    if (top === '/' || top === '/tmp' || t.startsWith(`${HOST_HOME}/`) || t === HOST_HOME) continue;
    // `/vibem` is ours: always a private tmpfs (the first unit leaves an empty /vibem on the host, which must not make
    // later units bind straight onto the host's directory and leave stubs there).
    if (top === '/vibem' || !exists(top)) roots.add(top);
  }
  for (const r of [...roots].sort()) prop(`TemporaryFileSystem=${r}:ro`);
  for (const m of spec.mounts ?? []) {
    const source = m.type === 'volume' ? (opts.volumeDir?.(m.source) ?? m.source) : m.source;
    prop(`${m.readonly === false ? 'BindPaths' : 'BindReadOnlyPaths'}=${source}:${m.target}`);
  }
  for (const f of staged.files) prop(`BindReadOnlyPaths=${f.source}:${f.target}`);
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

/** `systemctl show` output (`Key=value` lines) as a map. */
function parseShow(out: string): Record<string, string> {
  const r: Record<string, string> = {};
  for (const line of out.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) r[line.slice(0, i)] = line.slice(i + 1);
  }
  return r;
}

/** systemd-quoted env file line (`NAME="value"` with `\`, `"`, `$` and newlines escaped). */
/** Unit states that are only reached after the main process started (the EnvironmentFile was read). */
/** Output a host run's line buffer holds before a reader's backpressure pauses its pipes (VM-1972). */
export const HOST_OUTPUT_HIGH_WATER = 1024 * 1024;

const STARTED_STATES = new Set(['active', 'reloading', 'deactivating', 'failed']);

export function envFileLine(name: string, value: string): string {
  const v = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$').replace(/\n/g, '\\n');
  return `${name}="${v}"`;
}

const SIGNALS: Record<number, string> = { 1: 'SIGHUP', 2: 'SIGINT', 6: 'SIGABRT', 9: 'SIGKILL', 15: 'SIGTERM' };

interface UnitState {
  runId: string;
  labels: Record<string, string>;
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

  /** Stops and forgets a leftover unit of the same name (crashed node). */
  private async clearUnit(unit: string): Promise<void> {
    await this.systemctl('stop', `${unit}.service`);
    await this.systemctl('reset-failed', `${unit}.service`);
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
    const props = hostUnitArgs(
      spec,
      { files, envFile },
      {
        ...(this.opts.ioWeight !== undefined ? { ioWeight: this.opts.ioWeight } : {}),
        ...(this.opts.exists ? { exists: this.opts.exists } : {}),
        volumeDir: (name) => this.volumeDir(name),
      },
    );
    if (spec.fullAccess) await this.grantSudo(unit, dir, spec);
    await mkdir(this.unitsDir(), { recursive: true });
    const state: UnitState = {
      runId: spec.runId,
      labels: { [VIBEM_LABELS.managed]: 'true', [VIBEM_LABELS.kind]: 'run', ...spec.labels },
    };
    await writeFile(join(this.unitsDir(), `${unit}.json`), JSON.stringify(state));
    const command = literalCommand(
      ['/bin/sh', '-c', HOST_WRAPPER, 'vibem-run', ...spec.argv],
      await this.systemdVersion(),
    );
    const argv = [
      'systemd-run',
      '--unit',
      unit,
      '--service-type=exec',
      '--wait',
      '--pipe',
      '--quiet',
      // The command line is passed literally (task 466, VM-714): see literalCommand.
      ...command.flags,
      ...props,
      '--',
      ...command.argv,
    ];
    const child = this.cmd.spawn(argv);
    // Backpressure (VM-1972, as the Docker runtime's VM-592): while a reader pulls the lines, both pipes pause once
    // the buffer is full and resume when it drained, so a stalled reader holds the command (blocked on its pipe)
    // instead of queueing all its output here. Output nobody reads keeps flowing: the command never blocks on a reader
    // that is gone, and its end (cleanup, the exit code) never waits for one.
    const lines = new PassThrough({ highWaterMark: HOST_OUTPUT_HIGH_WATER });
    const pipes = [child.stdout, child.stderr].filter((p): p is NonNullable<typeof p> => !!p);
    let readers = 0;
    const resumePipes = () => {
      for (const p of pipes) p.resume();
    };
    const push = (d: Buffer) => {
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
    child.stdout?.on('end', closeOne);
    child.stderr?.on('end', closeOne);
    child.stdin?.on('error', () => undefined);
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.on('close', (code, signal) => resolve({ code, signal }));
      child.on('error', () => resolve({ code: 127, signal: null }));
    });
    let stdinOpen = spec.stdinOpen === true;
    if (spec.stdin !== undefined) child.stdin?.write(spec.stdin);
    if (!stdinOpen) child.stdin?.end();

    const dropSecrets = async () => {
      if (envFile) await unlink(envFile).catch(() => undefined);
    };
    // Like a container start: return once the unit runs (its limits are in place and the env file was read, so the
    // secrets file goes now) or the command already ended. A transient unit is `loaded` + `inactive` *before* systemd
    // starts it, so only states after the start count: with `--service-type=exec` the unit turns `active` once the
    // main process exec'd, i.e. after the EnvironmentFile was read (task 466: deleting it on `inactive` made ~50 % of
    // host runs fail with "Failed to load environment files").
    let ended = false;
    void closed.then(() => (ended = true));
    const deadline = Date.now() + (this.opts.startTimeoutMs ?? 10_000);
    while (!ended && Date.now() < deadline) {
      const s = parseShow(
        (await this.systemctl('show', `${unit}.service`, '-p', 'ActiveState', '-p', 'LoadState')).stdout,
      );
      if (s.LoadState === 'loaded' && STARTED_STATES.has(s.ActiveState ?? '')) {
        await dropSecrets();
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    let killedByUs = false;
    let signal: string | undefined;
    const done = (async (): Promise<RuntimeExit> => {
      const res = await closed;
      const show = parseShow(
        (
          await this.systemctl(
            'show',
            `${unit}.service`,
            '-p',
            'Result',
            '-p',
            'ExecMainCode',
            '-p',
            'ExecMainStatus',
            '-p',
            'LoadState',
          )
        ).stdout,
      );
      await this.systemctl('reset-failed', `${unit}.service`);
      await dropSecrets();
      if (spec.fullAccess) await this.revokeSudo(unit);
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      await rm(join(this.unitsDir(), `${unit}.json`), { force: true }).catch(() => undefined);
      // Unloaded (success, collected) → systemd-run's exit code is the command's; failed units keep their result.
      let exitCode: number | null = res.code;
      let sig = signal;
      if (show.LoadState === 'loaded' && show.ExecMainCode) {
        const status = Number(show.ExecMainStatus);
        if (show.ExecMainCode === '1') exitCode = status;
        else if (show.ExecMainCode === '2' || show.ExecMainCode === '3') {
          exitCode = 128 + status;
          sig ??= SIGNALS[status] ?? `SIG${status}`;
        }
      }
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

    const systemctl = (...args: string[]) => this.systemctl(...args);
    const exec = (argv: readonly string[]) => this.exec(unit, spec, argv);
    const handle: RuntimeHandle = {
      id: unit,
      async *output() {
        // Pulled line by line (VM-1917): readline's iterator queued up to 1024 lines of any size.
        readers++;
        try {
          yield* streamLines(lines);
        } finally {
          // The last reader went (VM-1972): nothing holds the command any more.
          if (--readers === 0) resumePipes();
        }
      },
      wait: () => done,
      async stop(graceMs: number) {
        signal = 'SIGINT';
        await systemctl('kill', '--kill-whom=all', '--signal=SIGINT', `${unit}.service`);
        const graceful = await Promise.race([
          done.then(() => true),
          new Promise<false>((r) => setTimeout(() => r(false), graceMs).unref()),
        ]);
        if (!graceful) {
          killedByUs = true;
          signal = 'SIGKILL';
          await systemctl('kill', '--kill-whom=all', '--signal=SIGKILL', `${unit}.service`);
        }
        return done;
      },
      // As the run's user, in the unit's mount namespace (its binds), with the run's plain env (task 439).
      exec,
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

  private async exec(unit: string, spec: RuntimeSpec, argv: readonly string[]): Promise<string> {
    const show = parseShow((await this.systemctl('show', `${unit}.service`, '-p', 'MainPID')).stdout);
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
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr?.on('data', (d: Buffer) => (err += d.toString()));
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
      const s = parseShow((await this.systemctl('show', `${unit}.service`, '-p', 'ActiveState')).stdout);
      const running = s.ActiveState === 'active' || s.ActiveState === 'activating' || s.ActiveState === 'deactivating';
      out.push({ id: unit, runId: state.runId, state: running ? 'running' : 'exited', labels: state.labels });
    }
    return out;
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
    for (const u of orphans) {
      await this.clearUnit(u.id);
      await this.revokeSudo(u.id);
      await rm(this.runDir(u.id), { recursive: true, force: true }).catch(() => undefined);
      await rm(join(this.unitsDir(), `${u.id}.json`), { force: true }).catch(() => undefined);
      this.opts.log?.(`host runtime: removed orphan unit ${u.id}`);
    }
    // Drop-ins whose unit is gone without a state file (task VM-36).
    const gone = new Set(orphans.map((u) => u.id));
    const live = new Set((await this.list()).filter((u) => !gone.has(u.id)).map((u) => u.id));
    await this.sweepSudoers(live);
    return orphans;
  }
}
