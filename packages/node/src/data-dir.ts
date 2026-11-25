/**
 * Node data directory (SPEC §17.30, task 210): one read-write directory per node with everything that must change
 * without an image rebuild — versioned tools, per-account provider credentials, shared configs, skills, MCP bundles,
 * caches and the account single-writer locks.
 *
 * ```
 * <data>/tools/<name>/<version>/   a tool install (npm prefix: bin/<exe>); `current` → <version> (relative symlink)
 * <data>/accounts/<id>/claude|codex provider credentials of one account (0700), owned by VibeMachine
 * <data>/config/ skills/ mcp/       shared defaults, delivered skills, rendered MCP bundles (read-only in sessions)
 * <data>/cache/                     package caches (read-write)
 * <data>/locks/<account>.lock       single-writer lock of an account
 * ```
 *
 * Sessions see it at fixed paths below `/vibem/` ({@link SESSION_PATHS}); the account directory is mounted
 * read-write into **one session at a time** (OAuth CLIs rotate refresh tokens, task 209) and the provider CLIs find
 * their credentials through `CLAUDE_CONFIG_DIR` / `CODEX_HOME`. The host user's own `~/.claude` / `~/.codex` are never
 * mounted ({@link assertNotHostLogin}).
 */
import { constants } from 'node:fs';
import { chmod, cp, lstat, mkdir, open, readdir, readFile, readlink, rename, rm, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import type { RuntimeMount } from '@vibem/shared';

export const NODE_DATA_SUBDIRS = ['tools', 'accounts', 'config', 'skills', 'mcp', 'cache', 'locks'] as const;

/** Where a session sees the parts of the data directory. */
export const SESSION_PATHS = {
  tools: '/vibem/tools',
  account: '/vibem/account',
  config: '/vibem/config',
  skills: '/vibem/skills',
  mcp: '/vibem/mcp',
  cache: '/vibem/cache',
} as const;

/** PATH of a session without data-dir tools (the run image's own fallback CLIs live here). */
export const DEFAULT_SESSION_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

export type ProviderName = 'claude' | 'codex';

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function check(re: RegExp, value: string, what: string): string {
  if (!re.test(value) || value === 'current') throw new Error(`invalid ${what}: ${value}`);
  return value;
}

/** `$VIBEM_NODE_DATA`; else `/var/lib/vibemachine/node` for root, `~/.local/share/vibemachine/node` otherwise. */
export function nodeDataDirPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  uid: number = process.getuid?.() ?? -1,
): string {
  if (env.VIBEM_NODE_DATA) return env.VIBEM_NODE_DATA;
  if (uid === 0) return '/var/lib/vibemachine/node';
  return join(env.HOME || homedir(), '.local', 'share', 'vibemachine', 'node');
}

export interface SessionDataInput {
  /** Account whose credentials the session uses (mounted read-write; hold its lock first). */
  accountId?: string;
  provider?: ProviderName;
}

export interface SessionData {
  mounts: RuntimeMount[];
  /** `PATH` (data-dir tools first) and the provider's credential dir variable. */
  env: Record<string, string>;
}

export class NodeDataDir {
  readonly root: string;
  private readonly hostHome: string;

  constructor(root: string, opts: { hostHome?: string } = {}) {
    this.root = resolve(root);
    this.hostHome = resolve(opts.hostHome ?? homedir());
  }

  /** Creates the layout (idempotent); credential and lock dirs are 0700. */
  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    for (const d of NODE_DATA_SUBDIRS) {
      const p = join(this.root, d);
      await mkdir(p, { recursive: true, mode: d === 'accounts' || d === 'locks' ? 0o700 : 0o755 });
      if (d === 'accounts' || d === 'locks') await chmod(p, 0o700);
    }
  }

  path(sub: (typeof NODE_DATA_SUBDIRS)[number]): string {
    return join(this.root, sub);
  }

  // ── tools ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /** Directory of one tool version (created); install the tool into it, then {@link activateTool}. */
  async toolVersionDir(name: string, version: string): Promise<string> {
    const dir = join(this.root, 'tools', check(NAME, name, 'tool name'), check(VERSION, version, 'tool version'));
    await mkdir(dir, { recursive: true });
    return dir;
  }

  /** Atomically points `tools/<name>/current` at an installed version (running sessions keep their version's files). */
  async activateTool(name: string, version: string): Promise<void> {
    const toolDir = join(this.root, 'tools', check(NAME, name, 'tool name'));
    const st = await lstat(join(toolDir, check(VERSION, version, 'tool version'))).catch(() => null);
    if (!st?.isDirectory()) throw new Error(`tool ${name} ${version} is not installed`);
    const tmp = join(toolDir, `.current-${process.pid}-${Date.now()}`);
    await symlink(version, tmp); // relative: valid on the host and at SESSION_PATHS.tools in a session
    await rename(tmp, join(toolDir, 'current'));
  }

  /** Active version of a tool, or undefined. */
  async currentTool(name: string): Promise<string | undefined> {
    return readlink(join(this.root, 'tools', check(NAME, name, 'tool name'), 'current')).catch(() => undefined);
  }

  /** Installed tools with their active version (tools without `current` are skipped). */
  async tools(): Promise<{ name: string; version: string; versions: string[] }[]> {
    const out: { name: string; version: string; versions: string[] }[] = [];
    const names = await readdir(join(this.root, 'tools')).catch(() => [] as string[]);
    for (const name of names.sort()) {
      if (!NAME.test(name)) continue;
      const version = await this.currentTool(name);
      if (!version) continue;
      const versions = (await readdir(join(this.root, 'tools', name))).filter(
        (v) => v !== 'current' && VERSION.test(v),
      );
      out.push({ name, version, versions: versions.sort() });
    }
    return out;
  }

  // ── accounts ───────────────────────────────────────────────────────────────────────────────────────────────────

  accountDir(accountId: string): string {
    return join(this.root, 'accounts', check(ACCOUNT, accountId, 'account id'));
  }

  /** Creates `accounts/<id>/<provider>/` (0700) and returns it. */
  async providerDir(accountId: string, provider: ProviderName): Promise<string> {
    const acc = this.accountDir(accountId);
    await mkdir(acc, { recursive: true, mode: 0o700 });
    await chmod(acc, 0o700);
    const dir = join(acc, provider);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    return dir;
  }

  /**
   * Copies an existing login once into the account (`vibem account import --from`, task 41 wires the CLI): the
   * source stays untouched and is never mounted. Files become 0600, directories 0700; symlinks are not followed.
   */
  async importAccount(accountId: string, provider: ProviderName, fromDir: string): Promise<void> {
    const src = resolve(fromDir);
    const st = await lstat(src).catch(() => null);
    if (!st?.isDirectory()) throw new Error(`${fromDir} is not a directory`);
    const dest = await this.providerDir(accountId, provider);
    await cp(src, dest, {
      recursive: true,
      force: true,
      verbatimSymlinks: true,
      filter: async (p) => !(await lstat(p)).isSymbolicLink(),
    });
    await tighten(dest);
  }

  // ── sessions ───────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Mounts and env of a session: tools (read-only, `current/bin` of each on PATH first), config/skills/mcp
   * (read-only), cache (read-write) and — with `accountId` — the account directory read-write at
   * `SESSION_PATHS.account` with `CLAUDE_CONFIG_DIR` or `CODEX_HOME` pointing at the provider's part.
   */
  async sessionData(input: SessionDataInput = {}): Promise<SessionData> {
    const mounts: RuntimeMount[] = [
      { source: this.path('tools'), target: SESSION_PATHS.tools, readonly: true },
      { source: this.path('config'), target: SESSION_PATHS.config, readonly: true },
      { source: this.path('skills'), target: SESSION_PATHS.skills, readonly: true },
      { source: this.path('mcp'), target: SESSION_PATHS.mcp, readonly: true },
      { source: this.path('cache'), target: SESSION_PATHS.cache, readonly: false },
    ];
    const bins = (await this.tools()).map((t) => `${SESSION_PATHS.tools}/${t.name}/current/bin`);
    const env: Record<string, string> = { PATH: [...bins, DEFAULT_SESSION_PATH].join(':') };
    if (input.accountId) {
      if (!input.provider) throw new Error('provider is required with an account');
      await this.providerDir(input.accountId, input.provider);
      // Explicitly writable: the runtime mounts read-only unless told otherwise.
      mounts.push({ source: this.accountDir(input.accountId), target: SESSION_PATHS.account, readonly: false });
      const dir = `${SESSION_PATHS.account}/${input.provider}`;
      if (input.provider === 'claude') env.CLAUDE_CONFIG_DIR = dir;
      else env.CODEX_HOME = dir;
    }
    for (const m of mounts) this.assertNotHostLogin(m.source);
    return { mounts, env };
  }

  /** Refuses a mount source that is (or contains, or lies inside) the host user's own `~/.claude` / `~/.codex`. */
  assertNotHostLogin(source: string): void {
    const src = resolve(source);
    for (const name of ['.claude', '.codex', '.claude.json']) {
      const host = join(this.hostHome, name);
      if (src === host || isInside(src, host) || isInside(host, src)) {
        throw new Error(`refusing to mount ${source}: it contains the host's own ${name} (SPEC §17.30)`);
      }
    }
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep);
}

async function tighten(dir: string): Promise<void> {
  await chmod(dir, 0o700);
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) await tighten(p);
    else if (ent.isFile()) await chmod(p, 0o600);
  }
}

// ── account single-writer locks ───────────────────────────────────────────────────────────────────────────────────

export interface AccountLockInfo {
  holder: string;
  pid: number;
  at: string;
}

/**
 * Single-writer locks of accounts (SPEC §17.30): a lock file `locks/<account>.lock` (O_EXCL) names the holding
 * session and the node process. A lock of a process that is gone (node restart, crash) is stale and taken over.
 * `acquire` waits (polling, FIFO within this process) until the account is free or the timeout passes.
 */
export class AccountLocks {
  private readonly waiters = new Map<string, Promise<unknown>>();

  constructor(
    private readonly dir: string,
    private readonly opts: {
      pid?: number;
      isAlive?: (pid: number) => boolean;
      now?: () => Date;
      pollMs?: number;
    } = {},
  ) {}

  private get pid(): number {
    return this.opts.pid ?? process.pid;
  }

  private file(accountId: string): string {
    return join(this.dir, `${check(ACCOUNT, accountId, 'account id')}.lock`);
  }

  /** Current holder (stale locks are reported as free). */
  async holder(accountId: string): Promise<AccountLockInfo | undefined> {
    const info = await this.read(accountId);
    return info && this.alive(info.pid) ? info : undefined;
  }

  /** Takes the lock without waiting; false when another live session holds it. */
  async tryAcquire(accountId: string, holder: string): Promise<boolean> {
    const path = this.file(accountId);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const info: AccountLockInfo = { holder, pid: this.pid, at: (this.opts.now?.() ?? new Date()).toISOString() };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fh = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
        try {
          await fh.writeFile(`${JSON.stringify(info)}\n`);
        } finally {
          await fh.close();
        }
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        const cur = await this.read(accountId);
        if (cur && this.alive(cur.pid)) return cur.holder === holder && cur.pid === this.pid;
        await rm(path, { force: true }); // stale (or unreadable) → take over
      }
    }
    return false;
  }

  /**
   * Waits until the account is free and takes it; rejects after `timeoutMs` (the caller then picks another account
   * or keeps the run queued). Waiters of this process are served in order.
   */
  async acquire(accountId: string, holder: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}) {
    const deadline = Date.now() + (opts.timeoutMs ?? 0);
    const prev = this.waiters.get(accountId) ?? Promise.resolve();
    const mine = prev
      .catch(() => undefined)
      .then(async () => {
        for (;;) {
          if (opts.signal?.aborted) throw new Error(`waiting for account ${accountId} aborted`);
          if (await this.tryAcquire(accountId, holder)) return;
          if (Date.now() >= deadline) {
            const cur = await this.holder(accountId);
            throw new AccountBusyError(accountId, cur?.holder);
          }
          await new Promise((r) => setTimeout(r, this.opts.pollMs ?? 500));
        }
      });
    this.waiters.set(accountId, mine);
    try {
      await mine;
    } finally {
      if (this.waiters.get(accountId) === mine) this.waiters.delete(accountId);
    }
  }

  /** Releases the lock if `holder` has it. */
  async release(accountId: string, holder: string): Promise<void> {
    const cur = await this.read(accountId);
    if (cur && cur.holder === holder) await rm(this.file(accountId), { force: true });
  }

  private async read(accountId: string): Promise<AccountLockInfo | undefined> {
    try {
      const info = JSON.parse(await readFile(this.file(accountId), 'utf8')) as AccountLockInfo;
      return typeof info.holder === 'string' && typeof info.pid === 'number' ? info : undefined;
    } catch {
      return undefined;
    }
  }

  private alive(pid: number): boolean {
    if (this.opts.isAlive) return this.opts.isAlive(pid);
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
  }
}

export class AccountBusyError extends Error {
  constructor(
    readonly accountId: string,
    readonly holder: string | undefined,
  ) {
    super(`account ${accountId} is in use by ${holder ?? 'another session'}`);
    this.name = 'AccountBusyError';
  }
}
