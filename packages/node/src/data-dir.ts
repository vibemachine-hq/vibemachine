/**
 * Node data directory (SPEC §17.30, task 210): one read-write directory per node with everything that must change
 * without an image rebuild — versioned tools, per-account provider credentials, shared configs, skills, MCP bundles,
 * caches and the account single-writer locks.
 *
 * ```
 * <data>/tools/<name>/<version>/   a tool install (npm prefix: bin/<exe>); `current` → <version> (relative symlink)
 * <data>/tools-darwin-<arch>/…      the same for macOS host runs (task VM-2169): darwin builds installed natively; the
 *                                   Linux `tools/` stays for the container runs of a Mac with Docker
 * <data>/accounts/<id>/claude|codex provider credentials of one account (0700), owned by VibeMachine
 * <data>/config/ skills/ mcp/       shared defaults, delivered skills, rendered MCP bundles (read-only in sessions)
 * <data>/cache/                     package caches (read-write)
 * <data>/cli/<hash>/                the node's own vibem CLI bundle + vibem-mcp (read-only at /vibem/cli, first on PATH; tasks 302, 350)
 * <data>/nix/                       Nix store + package profiles (read-only at /nix in sessions; SPEC §17.32, nix.ts)
 * <data>/locks/<account>.lock       single-writer lock of an account
 * ```
 *
 * Sessions see it at fixed paths below `/vibem/` ({@link SESSION_PATHS}); the account directory is mounted
 * read-write into **one session at a time** (OAuth CLIs rotate refresh tokens, task 209) and the provider CLIs find
 * their credentials through `CLAUDE_CONFIG_DIR` / `CODEX_HOME`. The host user's own `~/.claude` / `~/.codex` are never
 * mounted ({@link assertNotHostLogin}).
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants, existsSync, readFileSync, realpathSync } from 'node:fs';
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RuntimeMount } from '@vibem/shared';
import { pidReused, processIdentity } from '@vibem/shared/node';
import { NIX_MOUNT, nixSessionPaths } from './nix.js';
import { packageCacheEnv } from './package-caches.js';
import { toolSessionEnv } from './tools.js';

/** `workspaces` holds the session repos and the file browser's copies (node-only, never mounted as a whole; task 132). */
export const NODE_DATA_SUBDIRS = [
  'tools',
  'accounts',
  'config',
  'skills',
  'mcp',
  'cache',
  'locks',
  'workspaces',
  'cli',
  'nix',
  'browser-profiles',
  /** Copies of the projects' files (VM-3075), mounted read-only into their runs. */
  'files',
  /** Host runtime state (task 467): staged files, secrets, unit labels. */
  'runtime',
  /** Open workspace terminals' bookkeeping and ended ones not reported yet (task 498); live runs' in `runs/` (VM-155). */
  'terminals',
  /** Master-down watchdog: push credentials, queued outages, alert log (task VM-144; node-only, private). */
  'watchdog',
  /** Docker-in-run sockets when the session dir is too deep for a unix socket path (task VM-109; private). */
  'sock',
  /** The node process's own marker and crash record: why the previous process ended (task VM-528; private). */
  'process',
] as const;

/**
 * The platform a tool set is built for (task VM-2169): `linux` = `tools/` (container runs, Linux host runs); a macOS
 * node's host runs use darwin builds in `tools-darwin-<arch>/`, mounted at the same session path.
 */
export type ToolPlatform = 'linux' | 'darwin-arm64' | 'darwin-amd64';

/** The data-dir subdirectory of a tool set. */
export function toolsSubdir(platform: ToolPlatform = 'linux'): string {
  return platform === 'linux' ? 'tools' : `tools-${platform}`;
}

/** The tool set host runs of this machine use: darwin builds on macOS, else the Linux `tools/`. */
export function hostToolPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): ToolPlatform {
  if (platform !== 'darwin') return 'linux';
  if (arch === 'arm64') return 'darwin-arm64';
  if (arch === 'x64') return 'darwin-amd64';
  throw new Error(`no darwin tool set for ${arch}`);
}

/** Where a session sees the parts of the data directory. */
export const SESSION_PATHS = {
  tools: '/vibem/tools',
  account: '/vibem/account',
  config: '/vibem/config',
  skills: '/vibem/skills',
  mcp: '/vibem/mcp',
  cache: '/vibem/cache',
  cacheSeed: '/vibem/cache-seed',
  cli: '/vibem/cli',
} as const;

/** CLI bundles kept in `cli/` (the installed one plus older ones running sessions may still use). */
const CLI_KEEP = 3;

/** PATH of a session without data-dir tools (the run image's system tools; no provider CLI, task 259). */
export const DEFAULT_SESSION_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

/**
 * PATH tail of a macOS host session (task VM-2169; = `DARWIN_PATH` of host/darwin.ts): the darwin tools are npm
 * packages whose bins start with `#!/usr/bin/env node`, so the node's own Node.js (the native bundle's) comes first.
 */
export function darwinSessionPath(nodeBin: string = dirname(process.execPath)): string {
  return `${nodeBin}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
}

export type ProviderName = 'claude' | 'codex';

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** Suffix of the mark file of a tool version being installed (`tools/<name>/.<version>.installing`; task VM-2266). */
const INSTALLING = '.installing';
const unfinishedVersions = (entries: readonly string[]) =>
  entries.filter((e) => e.startsWith('.') && e.endsWith(INSTALLING)).map((e) => e.slice(1, -INSTALLING.length));
/** Read-only cache seed shared by every project (`cache/shared/`, owner-filled). */
const SHARED_CACHE = 'shared';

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
  /**
   * Lease of the account whose credentials the session uses (mounted read-write). Only {@link AccountLocks.acquire}
   * hands out leases, so a caller cannot mount an account without holding its single-writer lock (task 243, G12).
   */
  account?: AccountLease;
  provider?: ProviderName;
  /**
   * Project of the session: its own cache `cache/<project id>/` is mounted read-write at `/vibem/cache`. Without a
   * project the session gets no cache — caches are never shared across projects (a poisoned npm/pip/uv entry of one
   * project must not reach another; task 237, SECURITY.md G4). `cache/shared/` (owner-filled seed) is mounted
   * read-only at `/vibem/cache-seed` when it exists.
   */
  projectId?: string;
  /** Tool versions to put on PATH instead of `current` (project pins, task 280); each must be installed. */
  pins?: Readonly<Record<string, string>>;
  /** The tool set mounted at `/vibem/tools` (task VM-2169; default `linux`): darwin builds for macOS host runs. */
  toolPlatform?: ToolPlatform;
  /**
   * A host run (task VM-2711): there is no run image with a Node.js, and the npm tools and the vibem CLI start with
   * `#!/usr/bin/env node`, so the node's own one ends the PATH (the machine's, when it has one, comes first).
   */
  host?: boolean;
}

/** Proof that this process holds an account's single-writer lock (from {@link AccountLocks.acquire}). */
export class AccountLease {
  /** @internal */
  constructor(
    readonly accountId: string,
    readonly holder: string,
    private readonly locks: AccountLocks,
    token: symbol,
  ) {
    if (token !== LEASE_TOKEN) throw new Error('account leases come from AccountLocks.acquire');
  }

  /** Whether the lock file still names this holder and process (not released, not taken over). */
  held(): Promise<boolean> {
    return this.locks.holds(this.accountId, this.holder);
  }

  release(): Promise<void> {
    return this.locks.release(this.accountId, this.holder);
  }
}

const LEASE_TOKEN = Symbol('account lease');

export interface SessionData {
  mounts: RuntimeMount[];
  /** `PATH` (data-dir tools first) and the provider's credential dir variable. */
  env: Record<string, string>;
  /** Tool versions on the session's PATH (name → version): the session keeps them even when `current` moves. */
  tools: Record<string, string>;
  /** Hash of the node's vibem CLI bundle on the session's PATH (task 302); absent: the run image's own `vibem`. */
  cli?: string;
}

/** Subdirectory of the CLI bundle with the chunks `main.mjs` imports lazily (VM-1127, `packages/cli/build.mjs`). */
const CLI_CHUNKS = 'chunks';

/**
 * Directory with the node's own vibem CLI bundle (`vibem.mjs` + `main.mjs` + `chunks/`, task 302, VM-1127; `vibem-mcp.mjs`, task 350): `$VIBEM_CLI_BUNDLE`, else the
 * workspace build next to this package (`packages/cli/dist/bundle`) when it exists.
 */
export function cliBundleSource(env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  if (env.VIBEM_CLI_BUNDLE) return env.VIBEM_CLI_BUNDLE;
  const dev = fileURLToPath(new URL('../../cli/dist/bundle', import.meta.url));
  return existsSync(join(dev, 'main.mjs')) ? dev : undefined;
}

export class NodeDataDir {
  readonly root: string;
  /** Home directories whose login dirs are never mounted (the node user's, root's and every passwd home). */
  private readonly hostHomes: string[];

  constructor(root: string, opts: { hostHome?: string; homes?: readonly string[] } = {}) {
    this.root = resolve(root);
    const homes = opts.homes ?? [opts.hostHome ?? homedir(), '/root', ...passwdHomes()];
    this.hostHomes = [...new Set(homes.filter(Boolean).flatMap((h) => [resolve(h), real(resolve(h))]))];
  }

  /** Creates the layout (idempotent); credential and lock dirs are 0700. */
  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    for (const d of NODE_DATA_SUBDIRS) {
      const p = join(this.root, d);
      const private_ =
        d === 'accounts' ||
        d === 'locks' ||
        d === 'workspaces' ||
        d === 'browser-profiles' ||
        d === 'runtime' ||
        d === 'terminals' ||
        d === 'watchdog' ||
        d === 'sock';
      await mkdir(p, { recursive: true, mode: private_ ? 0o700 : 0o755 });
      if (private_) await chmod(p, 0o700);
    }
  }

  path(sub: (typeof NODE_DATA_SUBDIRS)[number]): string {
    return join(this.root, sub);
  }

  // ── tools ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /** The directory of a tool set (`tools/`, `tools-darwin-<arch>/`; task VM-2169). */
  toolsPath(platform?: ToolPlatform): string {
    return join(this.root, toolsSubdir(platform));
  }

  /** Directory of one tool version (created); install the tool into it, then {@link activateTool}. */
  async toolVersionDir(name: string, version: string, platform?: ToolPlatform): Promise<string> {
    const dir = join(this.toolsPath(platform), check(NAME, name, 'tool name'), check(VERSION, version, 'tool version'));
    await mkdir(dir, { recursive: true });
    return dir;
  }

  /**
   * How far the install of a tool version got (task VM-2266), from empty mark files beside its directory
   * (`.<version>.installing`, `.<version>.installed`): a node that restarts during an install leaves the first one.
   * `unknown` = a directory without a mark (installed before the marks existed, or by hand).
   */
  async toolInstallState(
    name: string,
    version: string,
    platform?: ToolPlatform,
  ): Promise<'absent' | 'installing' | 'installed' | 'unknown'> {
    const p = this.toolInstallPaths(name, version, platform);
    if (!(await lstat(p.dir).catch(() => null))?.isDirectory()) return 'absent';
    if (await lstat(p.installing).catch(() => null)) return 'installing';
    return (await lstat(p.installed).catch(() => null)) ? 'installed' : 'unknown';
  }

  /** Starts an install: marks the version as being installed and returns its directory, emptied of any leftovers. */
  async beginToolInstall(name: string, version: string, platform?: ToolPlatform): Promise<string> {
    const p = this.toolInstallPaths(name, version, platform);
    await mkdir(dirname(p.dir), { recursive: true });
    await writeFile(p.installing, '');
    await rm(p.installed, { force: true });
    await rm(p.dir, { recursive: true, force: true });
    return this.toolVersionDir(name, version, platform);
  }

  /** Marks a version as completely installed (its install and check passed). */
  async finishToolInstall(name: string, version: string, platform?: ToolPlatform): Promise<void> {
    const p = this.toolInstallPaths(name, version, platform);
    await writeFile(p.installed, '');
    await rm(p.installing, { force: true });
  }

  /** Removes a tool version (and `current` when it names it); cut off half-way it counts as not installed. */
  async removeToolVersion(name: string, version: string, platform?: ToolPlatform): Promise<void> {
    const p = this.toolInstallPaths(name, version, platform);
    if ((await this.currentTool(name, platform)) === version) await rm(join(dirname(p.dir), 'current'));
    if (await lstat(p.dir).catch(() => null)) await writeFile(p.installing, '');
    await rm(p.dir, { recursive: true, force: true });
    await rm(p.installed, { force: true });
    await rm(p.installing, { force: true });
  }

  /** Versions of a tool whose install (or removal) has not finished: running now, or cut off by a node restart. */
  async unfinishedToolVersions(name: string, platform?: ToolPlatform): Promise<string[]> {
    const entries = await readdir(join(this.toolsPath(platform), check(NAME, name, 'tool name'))).catch(
      () => [] as string[],
    );
    return unfinishedVersions(entries);
  }

  private toolInstallPaths(name: string, version: string, platform?: ToolPlatform) {
    const toolDir = join(this.toolsPath(platform), check(NAME, name, 'tool name'));
    const v = check(VERSION, version, 'tool version');
    return {
      dir: join(toolDir, v),
      installing: join(toolDir, `.${v}${INSTALLING}`),
      installed: join(toolDir, `.${v}.installed`),
    };
  }

  /** Atomically points `tools/<name>/current` at an installed version (running sessions keep their version's files). */
  async activateTool(name: string, version: string, platform?: ToolPlatform): Promise<void> {
    const toolDir = join(this.toolsPath(platform), check(NAME, name, 'tool name'));
    const st = await lstat(join(toolDir, check(VERSION, version, 'tool version'))).catch(() => null);
    if (!st?.isDirectory()) throw new Error(`tool ${name} ${version} is not installed`);
    const tmp = join(toolDir, `.current-${process.pid}-${Date.now()}`);
    await symlink(version, tmp); // relative: valid on the host and at SESSION_PATHS.tools in a session
    await rename(tmp, join(toolDir, 'current'));
  }

  /**
   * `tools/.browsers/<tool@version+…>`: one entry per browser of the given Playwright tool versions, as relative links
   * into their `browsers` dirs (valid on the host and at SESSION_PATHS.tools); the first tool wins a shared entry
   * (ffmpeg). Built once per combination; returns the session path.
   */
  async mergedBrowsers(tools: readonly (readonly [string, string])[], platform?: ToolPlatform): Promise<string> {
    const key = tools.map(([n, v]) => `${check(NAME, n, 'tool name')}@${check(VERSION, v, 'tool version')}`).join('+');
    const root = join(this.toolsPath(platform), '.browsers');
    const dir = join(root, key);
    if (!(await lstat(dir).catch(() => null))?.isDirectory()) {
      const tmp = join(root, `.tmp-${process.pid}-${Date.now()}`);
      await mkdir(tmp, { recursive: true });
      const seen = new Set<string>();
      for (const [name, version] of tools) {
        const entries = await readdir(join(this.toolsPath(platform), name, version, 'browsers')).catch(
          () => [] as string[],
        );
        for (const entry of entries.sort()) {
          if (entry.startsWith('.') || seen.has(entry)) continue;
          seen.add(entry);
          await symlink(`../../${name}/${version}/browsers/${entry}`, join(tmp, entry));
        }
      }
      await rename(tmp, dir).catch(async () => rm(tmp, { recursive: true, force: true })); // a concurrent session won
    }
    return `${SESSION_PATHS.tools}/.browsers/${key}`;
  }

  /** Active version of a tool, or undefined. */
  async currentTool(name: string, platform?: ToolPlatform): Promise<string | undefined> {
    return readlink(join(this.toolsPath(platform), check(NAME, name, 'tool name'), 'current')).catch(() => undefined);
  }

  /**
   * Installed tools with their active version (tools without `current` are skipped). A version whose install has not
   * finished is not listed (task VM-2266).
   */
  async tools(platform?: ToolPlatform): Promise<{ name: string; version: string; versions: string[] }[]> {
    const out: { name: string; version: string; versions: string[] }[] = [];
    const names = await readdir(this.toolsPath(platform)).catch(() => [] as string[]);
    for (const name of names.sort()) {
      if (!NAME.test(name)) continue;
      const version = await this.currentTool(name, platform);
      if (!version) continue;
      const entries = await readdir(join(this.toolsPath(platform), name));
      const unfinished = new Set(unfinishedVersions(entries));
      const versions = entries.filter((v) => v !== 'current' && VERSION.test(v) && !unfinished.has(v));
      out.push({ name, version, versions: versions.sort() });
    }
    return out;
  }

  // ── vibem CLI (task 302) ──────────────────────────────────────────────────────────────────────────────────────

  private cli: string | undefined;

  /**
   * Copies the node's vibem CLI bundle into `cli/<hash>/` (once per bundle) so sessions run the CLI matching this
   * node/master instead of whatever the run image was built with. Keeps the {@link CLI_KEEP} most recently installed
   * bundles. Without a source (or on a broken one) sessions keep the image's `vibem`; returns the hash or undefined.
   */
  async installCli(source: string | undefined): Promise<string | undefined> {
    this.cli = undefined;
    if (!source) return undefined;
    const main = await readFile(join(source, 'main.mjs')).catch(() => null);
    const bin = await readFile(join(source, 'vibem.mjs')).catch(() => null);
    if (!main || !bin) return undefined;
    // The stdio MCP server (task 350): a separate bundle, so sessions run the server matching this master too.
    const mcp = await readFile(join(source, 'vibem-mcp.mjs')).catch(() => null);
    // The lazily loaded chunks of main.mjs (VM-1127; absent in older bundles): part of the identity and copied along.
    const chunkNames = (await readdir(join(source, CLI_CHUNKS)).catch(() => [] as string[]))
      .filter((n) => n.endsWith('.mjs'))
      .sort();
    const hasher = createHash('sha256')
      .update(bin)
      .update(main)
      .update(mcp ?? '');
    for (const n of chunkNames) hasher.update(n).update(await readFile(join(source, CLI_CHUNKS, n)));
    const hash = hasher.digest('hex').slice(0, 16);
    const root = this.path('cli');
    await mkdir(root, { recursive: true });
    const dir = join(root, hash);
    if (!(await lstat(join(dir, 'vibem')).catch(() => null))) {
      const tmp = join(root, `.tmp-${process.pid}-${Date.now()}`);
      await mkdir(tmp, { recursive: true });
      await copyFile(join(source, 'main.mjs'), join(tmp, 'main.mjs'));
      await copyFile(join(source, 'vibem.mjs'), join(tmp, 'vibem.mjs'));
      // Readable by any run uid (the session user is rarely the node user).
      await chmod(join(tmp, 'main.mjs'), 0o644);
      await chmod(join(tmp, 'vibem.mjs'), 0o755);
      if (chunkNames.length > 0) {
        await mkdir(join(tmp, CLI_CHUNKS));
        for (const n of chunkNames) {
          await copyFile(join(source, CLI_CHUNKS, n), join(tmp, CLI_CHUNKS, n));
          await chmod(join(tmp, CLI_CHUNKS, n), 0o644);
        }
        await chmod(join(tmp, CLI_CHUNKS), 0o755);
      }
      await chmod(tmp, 0o755);
      await symlink('vibem.mjs', join(tmp, 'vibem'));
      if (mcp) {
        await writeFile(join(tmp, 'vibem-mcp.mjs'), mcp, { mode: 0o755 });
        await chmod(join(tmp, 'vibem-mcp.mjs'), 0o755);
        await symlink('vibem-mcp.mjs', join(tmp, 'vibem-mcp'));
      }
      await rm(dir, { recursive: true, force: true });
      await rename(tmp, dir);
    }
    const now = new Date();
    await utimes(dir, now, now);
    const entries = await readdir(root);
    const bundles = await Promise.all(
      entries.map(async (name) => ({ name, mtime: (await stat(join(root, name)).catch(() => null))?.mtimeMs ?? 0 })),
    );
    const old = bundles
      .filter((b) => b.name !== hash)
      .sort((a, b) => b.mtime - a.mtime)
      .slice(CLI_KEEP - 1);
    for (const b of old) await rm(join(root, b.name), { recursive: true, force: true });
    this.cli = hash;
    return hash;
  }

  // ── caches ─────────────────────────────────────────────────────────────────────────────────────────────────────

  /** `cache/<project id>/` (created 0700): the project's own package caches (task 237). */
  async projectCacheDir(projectId: string): Promise<string> {
    const id = check(ACCOUNT, projectId, 'project id');
    if (id === SHARED_CACHE) throw new Error(`invalid project id: ${projectId}`);
    const dir = join(this.path('cache'), id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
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
   * Removes every node-local account login (`accounts/<id>/`) whose single-writer lock no session holds (SPEC
   * §17.30.1 "wipe accounts", task 214); held ones are reported as `busy` and kept. Entries that are not account ids
   * are left alone.
   */
  async wipeAccounts(locks: Pick<AccountLocks, 'holder'>): Promise<{ removed: string[]; busy: string[] }> {
    const removed: string[] = [];
    const busy: string[] = [];
    const names = await readdir(join(this.root, 'accounts')).catch(() => [] as string[]);
    for (const id of names.sort()) {
      if (!ACCOUNT.test(id)) continue;
      if (await locks.holder(id)) {
        busy.push(id);
        continue;
      }
      await rm(join(this.root, 'accounts', id), { recursive: true, force: true });
      removed.push(id);
    }
    return { removed, busy };
  }

  /**
   * Copies an existing login once into the account (an account import, task 41 wires the CLI): the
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
   * Mounts and env of a session: tools (read-only, the current version's `bin` of each on PATH first), config/skills/mcp
   * (read-only), cache (read-write) and — with `accountId` — the account directory read-write at
   * `SESSION_PATHS.account` with `CLAUDE_CONFIG_DIR` or `CODEX_HOME` pointing at the provider's part.
   */
  async sessionData(input: SessionDataInput = {}): Promise<SessionData> {
    const platform = input.toolPlatform ?? 'linux';
    const toolsDir = this.toolsPath(platform);
    if (platform !== 'linux') await mkdir(toolsDir, { recursive: true, mode: 0o755 });
    const mounts: RuntimeMount[] = [
      { source: toolsDir, target: SESSION_PATHS.tools, readonly: true },
      { source: this.path('config'), target: SESSION_PATHS.config, readonly: true },
      { source: this.path('skills'), target: SESSION_PATHS.skills, readonly: true },
      { source: this.path('mcp'), target: SESSION_PATHS.mcp, readonly: true },
    ];
    const env: Record<string, string> = {};
    if (input.projectId !== undefined) {
      const cacheDir = await this.projectCacheDir(input.projectId);
      mounts.push({ source: cacheDir, target: SESSION_PATHS.cache, readonly: false });
      // Package managers keep their caches in it (task VM-89): one table, env + a directory per manager.
      const caches = packageCacheEnv(SESSION_PATHS.cache);
      for (const dir of caches.dirs) await mkdir(join(cacheDir, dir), { recursive: true, mode: 0o700 });
      Object.assign(env, caches.env);
    }
    const seed = join(this.path('cache'), SHARED_CACHE);
    if ((await lstat(seed).catch(() => null))?.isDirectory()) {
      mounts.push({ source: seed, target: SESSION_PATHS.cacheSeed, readonly: true });
    }
    // The version `current` names now, not `current` itself: a tool update during the session does not change the
    // binaries it runs (SPEC §17.30, task 211).
    const installed = await this.tools(platform);
    const chosen = new Map(installed.map((t) => [t.name, t.version]));
    for (const [name, version] of Object.entries(input.pins ?? {})) {
      check(NAME, name, 'tool name');
      check(VERSION, version, 'tool version');
      const t = installed.find((x) => x.name === name);
      const present =
        t?.versions.includes(version) ??
        ['installed', 'unknown'].includes(await this.toolInstallState(name, version, platform));
      if (!present) throw new Error(`pinned ${name} ${version} is not installed on this node`);
      chosen.set(name, version);
    }
    const bins = [...chosen].map(([name, version]) => `${SESSION_PATHS.tools}/${name}/${version}/bin`);
    const tools = Object.fromEntries(chosen);
    // Tool env (e.g. Playwright's browsers in its version dir, task 288), then PATH.
    for (const [name, version] of chosen)
      Object.assign(env, toolSessionEnv(name, `${SESSION_PATHS.tools}/${name}/${version}`));
    // Several Playwright tools (Chromium, Firefox, WebKit) each bring their own browsers dir; Playwright reads one
    // PLAYWRIGHT_BROWSERS_PATH, so the session gets a dir linking all of them (task VM-92: WebKit's dir won, and
    // Chromium — browser MCPs, e2e — was missing).
    const withBrowsers = [...chosen].filter(([name]) => 'PLAYWRIGHT_BROWSERS_PATH' in toolSessionEnv(name, ''));
    if (withBrowsers.length > 1) env.PLAYWRIGHT_BROWSERS_PATH = await this.mergedBrowsers(withBrowsers, platform);
    // The node's CLI bundle first: `vibem` matches this node/master, not the run image's build (task 302).
    const cli = this.cli;
    if (cli) {
      mounts.push({ source: join(this.path('cli'), cli), target: SESSION_PATHS.cli, readonly: true });
      env.VIBEM_CLI_BUNDLE = cli;
    }
    // Nix packages (SPEC §17.32, task 297): the store read-only at /nix, the project's then the shared profile on PATH
    // after the data-dir tools. No LD_LIBRARY_PATH: Nix binaries carry their rpath, and Nix's glibc must not leak into
    // the image's own programs.
    // Mounted even before Nix is bootstrapped, so a first install during the session appears in it.
    const nix = await nixSessionPaths(this.path('nix'), input.projectId);
    mounts.push({ source: this.path('nix'), target: NIX_MOUNT, readonly: true });
    env.MANPATH = `${nix.man.join(':')}:`;
    // A macOS host session has no run image: the Mac's own system paths, not the Linux ones (task VM-2169).
    const linuxPath = input.host ? `${DEFAULT_SESSION_PATH}:${dirname(process.execPath)}` : DEFAULT_SESSION_PATH;
    const systemPath = platform === 'linux' ? linuxPath : darwinSessionPath();
    env.PATH = [...(cli ? [SESSION_PATHS.cli] : []), ...bins, ...nix.bins, systemPath].join(':');
    if (input.account) {
      if (!input.provider) throw new Error('provider is required with an account');
      const { accountId } = input.account;
      if (!(await input.account.held())) {
        throw new Error(`account ${accountId} is not locked by this session; acquire it first (SPEC §17.30)`);
      }
      await this.providerDir(accountId, input.provider);
      // Explicitly writable: the runtime mounts read-only unless told otherwise.
      mounts.push({ source: this.accountDir(accountId), target: SESSION_PATHS.account, readonly: false });
      const dir = `${SESSION_PATHS.account}/${input.provider}`;
      if (input.provider === 'claude') env.CLAUDE_CONFIG_DIR = dir;
      else env.CODEX_HOME = dir;
    }
    for (const m of mounts) this.assertNotHostLogin(m.source);
    return { mounts, env, tools, ...(cli ? { cli } : {}) };
  }

  /**
   * Refuses a mount source that is (or contains, or lies inside) a host user's own `~/.claude` / `~/.codex` — any
   * user's home (passwd, root, the node user), with symlinks resolved on both sides (task 243, G11).
   */
  assertNotHostLogin(source: string): void {
    const srcs = [...new Set([resolve(source), real(resolve(source))])];
    for (const home of this.hostHomes) {
      for (const name of ['.claude', '.codex', '.claude.json']) {
        const login = join(home, name);
        const logins = [...new Set([login, real(login)])];
        for (const src of srcs) {
          for (const host of logins) {
            if (src === host || isInside(src, host) || isInside(host, src)) {
              throw new Error(`refusing to mount ${source}: it contains the host's own ${name} (SPEC §17.30)`);
            }
          }
        }
      }
    }
  }
}

/** `realpath` of an existing path (deepest existing ancestor + the rest for a missing one). */
function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    const parent = resolve(p, '..');
    return parent === p ? p : join(real(parent), relative(parent, p));
  }
}

/** Home directories of the accounts in /etc/passwd (system accounts with `/`, `/nonexistent`… are skipped). */
function passwdHomes(file = '/etc/passwd'): string[] {
  try {
    return readFileSync(file, 'utf8')
      .split('\n')
      .map((l) => l.split(':')[5] ?? '')
      .filter((h) => h.startsWith('/') && h !== '/' && !/^\/(?:nonexistent|dev\/null|bin|sbin|usr\/sbin)$/.test(h));
  } catch {
    return [];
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

/** Lock holders are session ids (ULIDs) or `login-<ms>`-style names: safe as file names. */
const LOCK_HOLDER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export interface AccountLockInfo {
  holder: string;
  pid: number;
  at: string;
  /**
   * The writing node process (VM-2034): in a restarted container the agent gets the same pid every time (tini →
   * entrypoint → `exec node`), so a pid alone cannot tell this process from the crashed one before it. Absent in
   * locks of older node versions.
   */
  incarnation?: string;
  /** The boot and the start of the writing process (VM-2383): another process may have its pid now. Linux only. */
  boot_id?: string;
  pid_start?: string;
}

/** This node process's incarnation (VM-2034): its locks carry it; a lock with its pid but another one is stale. */
const PROCESS_INCARNATION = randomUUID();

/**
 * Account locks of a node (SPEC §17.30): an exclusive lock file `locks/<account>.lock` (O_EXCL) names the holding
 * session and the node process (pid and incarnation). A lock of a process that is gone (node restart, crash) is stale
 * and taken over — also one with this process's pid from an earlier process (a restarted container, VM-2034) and one
 * whose pid another process got after a reboot (VM-2383), except a session lease of a run kept for re-adoption (`adoptable`, VM-1661), which the re-adopting process takes over.
 * `acquire` waits (polling, FIFO within this process) until the account is free or the timeout passes.
 * Sessions of one node may **share** a login (task 486, decision 66: the provider CLIs serialise their own token
 * refresh in the account dir, verified with parallel Codex sessions): a `session` lease is a file
 * `locks/<account>.shared/<holder>` and coexists with other session leases, never with an exclusive one (device
 * logins, which rewrite the credentials). With `shareSessions: false` session leases are exclusive (single writer).
 */
export class AccountLocks {
  private readonly waiters = new Map<string, Promise<unknown>>();
  private readonly incarnation: string;

  constructor(
    private readonly dir: string,
    private readonly opts: {
      /** Tests: the process this instance stands for (each instance with one is its own process, VM-2034). */
      pid?: number;
      isAlive?: (pid: number) => boolean;
      /** The writing process's identity (default: this process's; a fresh one with an injected `pid`). */
      incarnation?: string;
      /** Whether a holder is a run kept for re-adoption by this node (its lease outlives the old process). */
      adoptable?: (holder: string) => boolean;
      now?: () => Date;
      pollMs?: number;
      /** Session leases of this node share the account (default true; `VIBEM_ACCOUNT_SHARING=0` turns it off). */
      shareSessions?: boolean;
    } = {},
  ) {
    this.incarnation = opts.incarnation ?? (opts.pid !== undefined ? randomUUID() : PROCESS_INCARNATION);
  }

  private sharedDir(accountId: string): string {
    return join(this.dir, `${check(ACCOUNT, accountId, 'account id')}.shared`);
  }

  private sharedFile(accountId: string, holder: string): string {
    return join(this.sharedDir(accountId), `${check(LOCK_HOLDER, holder, 'lock holder')}.json`);
  }

  /** Live session leases of the account (stale ones of dead processes are removed). */
  private async sharedHolders(accountId: string): Promise<AccountLockInfo[]> {
    const dir = this.sharedDir(accountId);
    const out: AccountLockInfo[] = [];
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const path = join(dir, name);
      try {
        const info = JSON.parse(await readFile(path, 'utf8')) as AccountLockInfo;
        if (typeof info.holder === 'string' && typeof info.pid === 'number' && this.live(info)) {
          out.push(info);
          continue;
        }
      } catch {
        // unreadable: stale
      }
      await rm(path, { force: true });
    }
    return out;
  }

  /** Takes a session lease that other session leases may share; false while an exclusive holder has the account. */
  async tryAcquireShared(accountId: string, holder: string): Promise<boolean> {
    const exclusive = await this.read(accountId);
    if (exclusive && this.live(exclusive)) return false;
    const dir = this.sharedDir(accountId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const info = this.info(holder);
    await writeFile(this.sharedFile(accountId, holder), `${JSON.stringify(info)}\n`, { mode: 0o600 });
    // An exclusive holder that came in meanwhile wins.
    const again = await this.read(accountId);
    if (again && this.live(again)) {
      await rm(this.sharedFile(accountId, holder), { force: true });
      return false;
    }
    return true;
  }

  private get pid(): number {
    return this.opts.pid ?? process.pid;
  }

  private file(accountId: string): string {
    return join(this.dir, `${check(ACCOUNT, accountId, 'account id')}.lock`);
  }

  /** Current holder — the exclusive one, else the first session lease (stale locks are reported as free). */
  async holder(accountId: string): Promise<AccountLockInfo | undefined> {
    const info = await this.read(accountId);
    if (info && this.live(info)) return info;
    return (await this.sharedHolders(accountId))[0];
  }

  /** Takes the lock without waiting; false when another live session holds it. */
  async tryAcquire(accountId: string, holder: string): Promise<boolean> {
    const path = this.file(accountId);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const info = this.info(holder);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fh = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
        try {
          await fh.writeFile(`${JSON.stringify(info)}\n`);
        } finally {
          await fh.close();
        }
        // Session leases sharing the account keep an exclusive holder out (task 486).
        if ((await this.sharedHolders(accountId)).some((h) => !(h.holder === holder && this.mine(h)))) {
          await rm(path, { force: true });
          return false;
        }
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        const cur = await this.read(accountId);
        if (cur && this.live(cur)) return cur.holder === holder && this.mine(cur);
        await rm(path, { force: true }); // stale (or unreadable) → take over
      }
    }
    return false;
  }

  /**
   * Waits until the account is free and takes it; rejects after `timeoutMs` (the caller then picks another account
   * or keeps the run queued). Waiters of this process are served in order.
   */
  async acquire(
    accountId: string,
    holder: string,
    opts: {
      timeoutMs?: number;
      signal?: AbortSignal;
      /** `session`: shared with this node's other sessions when sharing is on (task 486); default exclusive. */
      mode?: 'session' | 'exclusive';
    } = {},
  ): Promise<AccountLease> {
    const deadline = Date.now() + (opts.timeoutMs ?? 0);
    const shared = opts.mode === 'session' && this.opts.shareSessions !== false;
    const take = () => (shared ? this.tryAcquireShared(accountId, holder) : this.tryAcquire(accountId, holder));
    const prev = this.waiters.get(accountId) ?? Promise.resolve();
    const aborted = () => new Error(`waiting for account ${accountId} aborted`);
    // A queued waiter's abort ends its wait at once, even while an earlier waiter still holds the queue.
    const turn = abortable(
      prev.catch(() => undefined),
      opts.signal,
    );
    const mine = turn.then(async () => {
      for (;;) {
        if (opts.signal?.aborted) throw aborted();
        if (await take()) {
          if (!opts.signal?.aborted) return;
          await this.release(accountId, holder); // aborted while taking it: give it back
          throw aborted();
        }
        if (Date.now() >= deadline) {
          const cur = await this.holder(accountId);
          throw new AccountBusyError(accountId, cur?.holder);
        }
        await abortableSleep(this.opts.pollMs ?? 500, opts.signal);
      }
    });
    // The queue moves on only when this waiter's attempt really ends (not on its early abort of the queue wait).
    this.waiters.set(
      accountId,
      prev.catch(() => undefined).then(() => mine.catch(() => undefined)),
    );
    const queued = this.waiters.get(accountId);
    void queued?.then(() => {
      if (this.waiters.get(accountId) === queued) this.waiters.delete(accountId);
    });
    await mine;
    return new AccountLease(accountId, holder, this, LEASE_TOKEN);
  }

  /** Whether `holder` of this process holds the account's lock (exclusive or a session lease) right now. */
  async holds(accountId: string, holder: string): Promise<boolean> {
    const cur = await this.read(accountId);
    if (cur !== undefined && cur.holder === holder && this.mine(cur)) return true;
    if (!LOCK_HOLDER.test(holder)) return false;
    try {
      const info = JSON.parse(await readFile(this.sharedFile(accountId, holder), 'utf8')) as AccountLockInfo;
      return info.holder === holder && this.mine(info);
    } catch {
      return false;
    }
  }

  /** Releases the lock or session lease if `holder` has it. */
  async release(accountId: string, holder: string): Promise<void> {
    const cur = await this.read(accountId);
    if (cur && cur.holder === holder) await rm(this.file(accountId), { force: true });
    if (LOCK_HOLDER.test(holder)) await rm(this.sharedFile(accountId, holder), { force: true });
  }

  private async read(accountId: string): Promise<AccountLockInfo | undefined> {
    try {
      const info = JSON.parse(await readFile(this.file(accountId), 'utf8')) as AccountLockInfo;
      return typeof info.holder === 'string' && typeof info.pid === 'number' ? info : undefined;
    } catch {
      return undefined;
    }
  }

  private info(holder: string): AccountLockInfo {
    const at = (this.opts.now?.() ?? new Date()).toISOString();
    return { holder, pid: this.pid, at, incarnation: this.incarnation, ...processIdentity(this.pid) };
  }

  /** Written by this process (its pid and incarnation). */
  private mine(info: AccountLockInfo): boolean {
    return info.pid === this.pid && info.incarnation === this.incarnation;
  }

  /**
   * Whether a lock's process still holds it (VM-2034): this process's own; another live pid that is still the
   * writer's (VM-2383: ids are given out again after a reboot); a run kept for
   * re-adoption. This pid from another incarnation is a crashed predecessor in a restarted container: stale.
   */
  private live(info: AccountLockInfo): boolean {
    if (this.mine(info)) return true;
    if (info.pid !== this.pid && this.alive(info.pid) && !pidReused(info.pid, info)) return true;
    return this.opts.adoptable?.(info.holder) === true;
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

/** Sleeps `ms`, ending early when `signal` aborts (the caller checks the signal next). */
function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  // An abort that landed before the sleep (e.g. during a slow lock attempt) must not wait the full `ms` (VM-106).
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Settles like `p`, or resolves at once when `signal` aborts (the caller checks the signal next). */
function abortable(p: Promise<unknown>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return p.then(() => undefined);
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const done = () => {
      signal.removeEventListener('abort', done);
      resolve();
    };
    signal.addEventListener('abort', done, { once: true });
    p.then(done, (err: unknown) => {
      signal.removeEventListener('abort', done);
      reject(err instanceof Error ? err : new Error(String(err)));
    });
  });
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
