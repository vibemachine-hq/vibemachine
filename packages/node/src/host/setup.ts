/**
 * Host setup scripts (tasks VM-33, VM-35; SPEC §3.4). Before a project's host run the node may run up to three scripts,
 * each once per node and script hash, in a host unit:
 * - `root` — the owner's `host_root_setup` config text (system steps), as root, without the run's mounts or secrets,
 *   whatever the run user; remembered node-wide per hash (the same text in two projects runs once);
 * - `config` — the owner's `host_setup` config text, in a unit like the run's own (same user, mounts, env, limits);
 * - `repo` — the workspace's `.vibemachine/setup.sh`, like `config` (the run user — root only for root runs, so the
 *   repo, which agents write, never gains more than the run itself has); remembered per project and run user kind.
 * A failed script is not remembered (the next host run tries again); concurrent runs share one execution. A stopped run
 * stops waiting at once; the script ends with the last run that waits for it, `config` and `repo` already with the run
 * whose unit they use (its workspace and account go away), and a run still waiting starts it again (VM-2417).
 */
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { Runtime, RuntimeHandle, RuntimeSpec } from '@vibem/shared';

/** Where the `host_setup` script is staged inside the unit (read-only bind). */
export const HOST_SETUP_PATH = '/tmp/vibem-host-setup.sh';
/** Where the repo's `.vibemachine/setup.sh` is staged (a copy: the run cannot change it under the unit). */
export const REPO_SETUP_PATH = '/tmp/vibem-repo-setup.sh';
/** Where the `host_root_setup` script is staged. */
export const ROOT_SETUP_PATH = '/tmp/vibem-root-setup.sh';
/** The repo's setup script, relative to the workspace root (next to `.vibemachine/Dockerfile`). */
export const REPO_SETUP_FILE = '.vibemachine/setup.sh';
/** Lines of output kept for the run log and the failure reason. */
const TAIL_LINES = 40;
/** Time limit of a script when the caller names none. */
export const HOST_SETUP_LIMIT_MS = 60 * 60_000;
/** The longest delay a timer takes. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export type HostSetupKind = 'root' | 'config' | 'repo';

export interface HostSetupScript {
  script: string;
  sha256: string;
}

export interface HostSetupOutcome {
  /** false: this hash already ran on this node. */
  ran: boolean;
  ok: boolean;
  exitCode?: number | null;
  /** Last lines of the script's output. */
  tail?: string;
  /** The run was stopped before the script finished (`ran`: and the script was stopped with it). */
  stopped?: boolean;
}

export interface HostSetupWait {
  /** The run's stop signal. */
  signal?: AbortSignal;
  /** After this long the script is stopped and counts as failed; the limit of the run that starts it counts. */
  limitMs?: number;
  /** Time a stopped script gets between SIGINT and SIGKILL, asked when it is stopped. */
  graceMs?: () => number;
}

/** A script that runs now, with the runs that wait for it. */
interface Execution {
  waiters: number;
  handle?: RuntimeHandle;
  /** Why the node ended the script. */
  ended?: { why: 'stopped' | 'limit'; graceMs: number };
  outcome: Promise<HostSetupOutcome>;
}

const STAGED: Record<HostSetupKind, string> = {
  root: ROOT_SETUP_PATH,
  config: HOST_SETUP_PATH,
  repo: REPO_SETUP_PATH,
};

function isRootUser(user: string | undefined): boolean {
  const uid = user?.split(':')[0];
  return uid === '0' || uid === 'root';
}

export class HostSetups {
  private readonly running = new Map<string, Execution>();

  constructor(private readonly dir: string) {}

  /** State file of a kind: per project (`config`, `repo` + run user kind) or per hash node-wide (`root`). */
  private file(projectId: string, kind: HostSetupKind, base: Pick<RuntimeSpec, 'user'>, sha256: string): string {
    const project = projectId.replace(/[^A-Za-z0-9_-]/g, '_');
    if (kind === 'root') return join(this.dir, 'root', `${sha256.replace(/[^0-9a-f]/g, '')}.ok`);
    if (kind === 'repo') return join(this.dir, `${project}.repo-${isRootUser(base.user) ? 'root' : 'user'}.sha256`);
    return join(this.dir, `${project}.sha256`);
  }

  /**
   * The hash that last ran successfully for the project (`config`, or `repo` for `user`), or null. For `root`: `sha256`
   * when that version already ran on this node.
   */
  async done(
    projectId: string,
    kind: HostSetupKind = 'config',
    opts: { user?: string; sha256?: string } = {},
  ): Promise<string | null> {
    const text = await readFile(this.file(projectId, kind, opts, opts.sha256 ?? ''), 'utf8').catch(() => '');
    return text.trim() || null;
  }

  /**
   * Runs the script when its hash has not run successfully yet (see the module comment for the kinds). `base` = the
   * run's own spec (user, mounts, env, limits). A run stopped meanwhile gets `stopped`; when the script ends with it,
   * only after it is gone, so that nothing uses the run's workspace any more.
   */
  async ensure(
    projectId: string,
    setup: HostSetupScript,
    runtime: Runtime,
    base: RuntimeSpec,
    kind: HostSetupKind = 'config',
    wait: HostSetupWait = {},
  ): Promise<HostSetupOutcome> {
    const file = this.file(projectId, kind, base, setup.sha256);
    const key = `${file}:${setup.sha256}`;
    for (;;) {
      const known = (await readFile(file, 'utf8').catch(() => '')).trim() === setup.sha256;
      if (wait.signal?.aborted) return { ran: false, ok: false, stopped: true };
      if (known) return { ran: false, ok: true };
      let x = this.running.get(key);
      const starter = !x;
      if (!x) {
        const own = (x = { waiters: 0 } as Execution);
        const limitMs = Math.min(wait.limitMs ?? HOST_SETUP_LIMIT_MS, MAX_TIMER_MS);
        x.outcome = this.execute(x, file, setup, runtime, setupSpec(kind, setup, base), limitMs).finally(() => {
          if (this.running.get(key) === own) this.running.delete(key);
        });
        this.running.set(key, x);
      }
      const outcome = await this.join(x, starter && kind !== 'root', wait);
      // It ended with another run: this one starts it again.
      if (outcome.stopped && !wait.signal?.aborted) continue;
      return outcome;
    }
  }

  /** Waits for a script until the run is stopped; the script ends with its last waiter, or with `owner`. */
  private async join(x: Execution, owner: boolean, { signal, graceMs }: HostSetupWait): Promise<HostSetupOutcome> {
    x.waiters++;
    let waits = true;
    // At once, not when the caller gets its answer: runs stopped together must see each other gone.
    const leave = () => {
      if (waits) x.waiters--;
      waits = false;
    };
    let onAbort: (() => void) | undefined;
    const left = new Promise<HostSetupOutcome>((resolve, reject) => {
      onAbort = () => {
        leave();
        if (!owner && x.waiters > 0) return resolve({ ran: false, ok: false, stopped: true });
        this.end(x, 'stopped', graceMs?.() ?? 10_000);
        x.outcome.then(resolve, reject);
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([x.outcome, left]);
    } finally {
      leave();
      signal?.removeEventListener('abort', onAbort!);
    }
  }

  private end(x: Execution, why: 'stopped' | 'limit', graceMs: number): void {
    if (x.ended) return;
    x.ended = { why, graceMs };
    // Not started yet: execute() stops it once it has.
    void x.handle?.stop(graceMs).catch(() => undefined);
  }

  private async execute(
    x: Execution,
    file: string,
    setup: HostSetupScript,
    runtime: Runtime,
    spec: RuntimeSpec,
    limitMs: number,
  ): Promise<HostSetupOutcome> {
    const lines: string[] = [];
    let exit;
    const timer = setTimeout(() => this.end(x, 'limit', 10_000), limitMs);
    timer.unref?.();
    try {
      const handle = (x.handle = await runtime.start(spec));
      if (x.ended) void handle.stop(x.ended.graceMs).catch(() => undefined);
      for await (const line of handle.output()) {
        lines.push(line);
        if (lines.length > TAIL_LINES) lines.shift();
      }
      exit = await handle.wait();
    } catch (err) {
      const stopped = x.ended?.why === 'stopped' ? { stopped: true } : {};
      return { ran: true, ok: false, exitCode: null, tail: (err as Error).message, ...stopped };
    } finally {
      clearTimeout(timer);
    }
    const tail = lines.join('\n');
    // Never remembered, whatever its exit code: a script may catch the signal and end with 0.
    if (x.ended?.why === 'stopped') return { ran: true, ok: false, exitCode: exit.exitCode, tail, stopped: true };
    if (x.ended) {
      const note = `stopped: not finished after ${Math.round(limitMs / 60_000)} min`;
      return { ran: true, ok: false, exitCode: exit.exitCode, tail: tail ? `${tail}\n${note}` : note };
    }
    if (exit.exitCode !== 0) return { ran: true, ok: false, exitCode: exit.exitCode, tail };
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, `${setup.sha256}\n`);
    return { ran: true, ok: true, exitCode: 0, tail };
  }
}

/**
 * The unit of a setup script. `config`/`repo`: the run's own spec with the script staged read-only. `root`: as root,
 * in `/`, without the run's mounts, secrets or files — owner text that only needs the host system.
 */
export function setupSpec(kind: HostSetupKind, setup: HostSetupScript, base: RuntimeSpec): RuntimeSpec {
  const path = STAGED[kind];
  const spec: RuntimeSpec = {
    ...base,
    runId: `${base.runId}-${kind === 'config' ? 'setup' : `${kind}-setup`}`,
    argv: ['/bin/sh', '-e', path],
    files: { [path]: setup.script },
  };
  delete spec.stdin;
  delete spec.stdinOpen;
  if (kind === 'root') {
    spec.user = '0:0';
    spec.cwd = '/';
    spec.mounts = [];
    delete spec.secretEnv;
    delete spec.fullAccess;
  }
  return spec;
}

/** Largest repo setup script read (as the config scripts). */
const REPO_SETUP_MAX = 20_000;

/**
 * The workspace's `.vibemachine/setup.sh`, or null. The node reads it as itself (often root) while an agent wrote the
 * repo, so only a regular file that resolves inside the workspace counts: a symlink (to `/etc/shadow`, say) would
 * otherwise stage a file the run user cannot read and leak it through the script's error output.
 */
export async function readRepoSetup(workspaceDir: string): Promise<string | null> {
  const path = join(workspaceDir, REPO_SETUP_FILE);
  try {
    const st = await lstat(path);
    if (!st.isFile() || st.size > REPO_SETUP_MAX) return null;
    const [root, real] = await Promise.all([realpath(workspaceDir), realpath(path)]);
    if (!real.startsWith(root + sep)) return null;
    return await readFile(real, 'utf8');
  } catch {
    return null;
  }
}
