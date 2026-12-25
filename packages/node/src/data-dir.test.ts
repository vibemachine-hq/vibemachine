import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { lstat, mkdtemp, mkdir, readdir, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AccountBusyError,
  AccountLocks,
  cliBundleSource,
  DEFAULT_SESSION_PATH,
  NODE_DATA_SUBDIRS,
  NodeDataDir,
  nodeDataDirPath,
  SESSION_PATHS,
} from './data-dir.js';

/** The shared Nix profile every session has on PATH (task 297). */
const NIX_SHARED = '/nix/var/vibem/profiles/shared/bin';
let tmp: string;
let data: NodeDataDir;
let hostHome: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-data-'));
  hostHome = join(tmp, 'home');
  await mkdir(join(hostHome, '.claude'), { recursive: true });
  data = new NodeDataDir(join(tmp, 'data'), { homes: [hostHome] });
  await data.init();
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const mode = async (p: string) => (await stat(p)).mode & 0o777;
/** A lease of the account for `holder` (task 243: sessions mount accounts only with one). */
const lease = (accountId: string, holder = `run-${accountId}`) =>
  new AccountLocks(data.path('locks')).acquire(accountId, holder);

describe('NodeDataDir layout (task 210)', () => {
  it('creates every part; accounts and locks are private', async () => {
    for (const d of NODE_DATA_SUBDIRS) expect((await stat(data.path(d))).isDirectory(), d).toBe(true);
    expect(await mode(data.path('accounts'))).toBe(0o700);
    expect(await mode(data.path('locks'))).toBe(0o700);
    await data.init(); // idempotent
  });

  it('resolves the default location from env and uid', () => {
    expect(nodeDataDirPath({ VIBEM_NODE_DATA: '/srv/x' }, 1000)).toBe('/srv/x');
    expect(nodeDataDirPath({}, 0)).toBe('/var/lib/vibemachine/node');
    expect(nodeDataDirPath({ HOME: '/home/a' }, 1000)).toBe('/home/a/.local/share/vibemachine/node');
  });
});

describe('versioned tools', () => {
  it('installs versions side by side and switches `current` atomically with a relative link', async () => {
    for (const v of ['2.1.0', '2.1.1']) {
      const dir = await data.toolVersionDir('claude', v);
      await mkdir(join(dir, 'bin'), { recursive: true });
      await writeFile(join(dir, 'bin', 'claude'), `#!/bin/sh\necho ${v}\n`, { mode: 0o755 });
    }
    expect(await data.currentTool('claude')).toBeUndefined();
    await data.activateTool('claude', '2.1.0');
    await data.activateTool('claude', '2.1.1');
    expect(await readlink(join(data.path('tools'), 'claude', 'current'))).toBe('2.1.1');
    expect(await data.tools()).toEqual([{ name: 'claude', version: '2.1.1', versions: ['2.1.0', '2.1.1'] }]);
    await expect(data.activateTool('claude', '9.9.9')).rejects.toThrow(/not installed/);
    await expect(data.toolVersionDir('../x', '1')).rejects.toThrow(/invalid tool name/);
    await expect(data.toolVersionDir('claude', 'current')).rejects.toThrow(/invalid tool version/);
  });
});

describe('session tool pins (task 280)', () => {
  it('puts a pinned version on PATH instead of current; a missing pin is an error', async () => {
    for (const v of ['0.50.0', '0.60.0'])
      await mkdir(join(await data.toolVersionDir('codex', v), 'bin'), { recursive: true });
    await data.activateTool('codex', '0.60.0');
    const pinned = await data.sessionData({ pins: { codex: '0.50.0' } });
    expect(pinned.env.PATH).toBe(`${SESSION_PATHS.tools}/codex/0.50.0/bin:${NIX_SHARED}:${DEFAULT_SESSION_PATH}`);
    expect(pinned.tools).toEqual({ codex: '0.50.0' });
    await expect(data.sessionData({ pins: { codex: '0.70.0' } })).rejects.toThrow(
      /pinned codex 0.70.0 is not installed/,
    );
    await expect(data.sessionData({ pins: { codex: '../x' } })).rejects.toThrow(/invalid tool version/);
  });
});

describe('session tool env (task 288)', () => {
  it("points PLAYWRIGHT_BROWSERS_PATH at the session's playwright version; none without playwright", async () => {
    expect((await data.sessionData()).env.PLAYWRIGHT_BROWSERS_PATH).toBeUndefined();
    await mkdir(join(await data.toolVersionDir('playwright', '1.65.1'), 'bin'), { recursive: true });
    await data.activateTool('playwright', '1.65.1');
    const s = await data.sessionData();
    expect(s.env.PLAYWRIGHT_BROWSERS_PATH).toBe(`${SESSION_PATHS.tools}/playwright/1.65.1/browsers`);
    expect(s.env.PATH).toBe(`${SESSION_PATHS.tools}/playwright/1.65.1/bin:${NIX_SHARED}:${DEFAULT_SESSION_PATH}`);
  });

  it('links the browsers of several Playwright tools into one PLAYWRIGHT_BROWSERS_PATH (VM-92)', async () => {
    const browsers = {
      playwright: ['chromium-1255', 'chromium_headless_shell-1255', 'ffmpeg-1013', '.links'],
      'playwright-webkit': ['webkit-2388', 'ffmpeg-1013', '.links'],
    };
    for (const [tool, entries] of Object.entries(browsers)) {
      const dir = await data.toolVersionDir(tool, '1.65.1');
      await mkdir(join(dir, 'bin'), { recursive: true });
      for (const e of entries) await mkdir(join(dir, 'browsers', e), { recursive: true });
      await data.activateTool(tool, '1.65.1');
    }
    const key = 'playwright@1.65.1+playwright-webkit@1.65.1';
    const s = await data.sessionData();
    expect(s.env.PLAYWRIGHT_BROWSERS_PATH).toBe(`${SESSION_PATHS.tools}/.browsers/${key}`);
    const merged = join(data.path('tools'), '.browsers', key);
    expect((await readdir(merged)).sort()).toEqual([
      'chromium-1255',
      'chromium_headless_shell-1255',
      'ffmpeg-1013',
      'webkit-2388',
    ]);
    // Relative links: they resolve on the host as under SESSION_PATHS.tools; the first tool wins a shared entry.
    expect(await readlink(join(merged, 'ffmpeg-1013'))).toBe('../../playwright/1.65.1/browsers/ffmpeg-1013');
    expect((await stat(join(merged, 'webkit-2388'))).isDirectory()).toBe(true);
    // Built once; the `.browsers` dir is not a tool.
    expect((await data.sessionData()).env.PLAYWRIGHT_BROWSERS_PATH).toBe(s.env.PLAYWRIGHT_BROWSERS_PATH);
    expect((await data.tools()).map((t) => t.name)).toEqual(['playwright', 'playwright-webkit']);
  });
});

describe('session mounts', () => {
  it('puts data-dir tools first on PATH and mounts the account read-write with the provider variable', async () => {
    await mkdir(join(await data.toolVersionDir('codex', '0.50.0'), 'bin'), { recursive: true });
    await data.activateTool('codex', '0.50.0');
    const s = await data.sessionData({ account: await lease('ACC1'), provider: 'codex' });
    expect(s.env).toEqual({
      PATH: `${SESSION_PATHS.tools}/codex/0.50.0/bin:${NIX_SHARED}:${DEFAULT_SESSION_PATH}`,
      CODEX_HOME: '/vibem/account/codex',
      MANPATH: '/nix/var/vibem/profiles/shared/share/man:',
    });
    // The version, not `current`: a tool update during the session leaves its binaries alone (task 211).
    expect(s.tools).toEqual({ codex: '0.50.0' });
    expect(s.mounts).toContainEqual({ source: data.accountDir('ACC1'), target: '/vibem/account', readonly: false });
    expect(s.mounts).toContainEqual({ source: data.path('tools'), target: '/vibem/tools', readonly: true });
    // No project → no cache at all (task 237).
    expect(s.mounts.some((m) => m.target === '/vibem/cache')).toBe(false);
    expect(await mode(join(data.accountDir('ACC1'), 'codex'))).toBe(0o700);
    const claude = await data.sessionData({ account: await lease('ACC2'), provider: 'claude' });
    expect(claude.env.CLAUDE_CONFIG_DIR).toBe('/vibem/account/claude');
    expect((await data.sessionData()).mounts.some((m) => m.target === SESSION_PATHS.account)).toBe(false);
  });

  it('mounts a per-project cache read-write and the shared seed read-only, never one cache for all (task 237)', async () => {
    const a = await data.sessionData({ projectId: '01PROJA' });
    const b = await data.sessionData({ projectId: '01PROJB' });
    const cache = (s: typeof a) => s.mounts.filter((m) => m.target === SESSION_PATHS.cache);
    expect(cache(a)).toEqual([
      { source: join(data.path('cache'), '01PROJA'), target: '/vibem/cache', readonly: false },
    ]);
    expect(cache(b)).toEqual([
      { source: join(data.path('cache'), '01PROJB'), target: '/vibem/cache', readonly: false },
    ]);
    expect(await mode(join(data.path('cache'), '01PROJA'))).toBe(0o700);
    // Package managers point into it, their directories exist (task VM-89); a session without a project gets none.
    expect(a.env).toMatchObject({
      npm_config_cache: '/vibem/cache/npm',
      npm_config_store_dir: '/vibem/cache/pnpm-store',
      COREPACK_HOME: '/vibem/cache/corepack',
      UV_CACHE_DIR: '/vibem/cache/uv',
      CARGO_HOME: '/vibem/cache/cargo',
      GOMODCACHE: '/vibem/cache/go/mod',
      XDG_CACHE_HOME: '/vibem/cache/xdg',
    });
    for (const dir of ['npm', 'pnpm-store', 'go/mod', 'maven', 'xdg']) {
      expect((await stat(join(data.path('cache'), '01PROJA', dir))).isDirectory()).toBe(true);
    }
    expect((await data.sessionData()).env.npm_config_cache).toBeUndefined();
    expect(a.mounts.some((m) => m.source === data.path('cache'))).toBe(false);
    expect(a.mounts.some((m) => m.target === SESSION_PATHS.cacheSeed)).toBe(false);
    await mkdir(join(data.path('cache'), 'shared'));
    expect((await data.sessionData({ projectId: '01PROJA' })).mounts).toContainEqual({
      source: join(data.path('cache'), 'shared'),
      target: '/vibem/cache-seed',
      readonly: true,
    });
    await expect(data.sessionData({ projectId: 'shared' })).rejects.toThrow(/invalid project id/);
    await expect(data.sessionData({ projectId: '../x' })).rejects.toThrow(/invalid project id/);
  });

  it("never mounts the host user's own ~/.claude or ~/.codex", async () => {
    expect(() => data.assertNotHostLogin(join(hostHome, '.claude'))).toThrow(/host's own .claude/);
    expect(() => data.assertNotHostLogin(join(hostHome, '.codex', 'auth.json'))).toThrow(/\.codex/);
    expect(() => data.assertNotHostLogin(hostHome)).toThrow(/host's own/);
    expect(() => data.assertNotHostLogin(join(hostHome, 'projects'))).not.toThrow();
    // A data dir inside the host home is fine as long as it is not a login dir.
    const inHome = new NodeDataDir(join(hostHome, '.local', 'share', 'vibemachine', 'node'), { homes: [hostHome] });
    await inHome.init();
    const a = await new AccountLocks(inHome.path('locks')).acquire('A', 'run-a');
    await expect(inHome.sessionData({ account: a, provider: 'claude' })).resolves.toBeDefined();
    // A data dir that *is* the host's login dir is refused.
    const bad = new NodeDataDir(join(hostHome, '.claude', 'vibem'), { homes: [hostHome] });
    await bad.init();
    await expect(bad.sessionData()).rejects.toThrow(/refusing to mount/);
  });
});

describe('host login protection (task 243)', () => {
  it('resolves symlinks: a data dir that links into a login dir is refused', async () => {
    await mkdir(join(hostHome, '.codex'), { recursive: true });
    await symlink(join(hostHome, '.codex'), join(tmp, 'innocent'));
    expect(() => data.assertNotHostLogin(join(tmp, 'innocent'))).toThrow(/\.codex/);
    expect(() => data.assertNotHostLogin(join(tmp, 'innocent', 'auth.json'))).toThrow(/\.codex/);
    // A symlinked home is resolved too.
    await symlink(hostHome, join(tmp, 'home-link'));
    const viaLink = new NodeDataDir(join(tmp, 'd2'), { homes: [join(tmp, 'home-link')] });
    expect(() => viaLink.assertNotHostLogin(join(hostHome, '.claude'))).toThrow(/\.claude/);
  });

  it("checks every home it knows, not only the node user's (root, passwd)", async () => {
    const other = join(tmp, 'other-user');
    const d = new NodeDataDir(join(tmp, 'd3'), { homes: [hostHome, other] });
    expect(() => d.assertNotHostLogin(join(other, '.claude'))).toThrow(/\.claude/);
    // The default list includes /root and the passwd homes.
    const dflt = new NodeDataDir(join(tmp, 'd4'), { hostHome });
    expect(() => dflt.assertNotHostLogin('/root/.codex')).toThrow(/\.codex/);
  });

  it('mounts an account only with a live lease of this process', async () => {
    const locks = new AccountLocks(data.path('locks'));
    const l = await locks.acquire('ACC9', 'run-9');
    await expect(data.sessionData({ account: l, provider: 'codex' })).resolves.toBeDefined();
    await l.release();
    await expect(data.sessionData({ account: l, provider: 'codex' })).rejects.toThrow(/not locked by this session/);
    // Taken over by another holder: the old lease is dead.
    const l2 = await locks.acquire('ACC9', 'run-10');
    await expect(data.sessionData({ account: l, provider: 'codex' })).rejects.toThrow(/not locked/);
    await expect(data.sessionData({ account: l2, provider: 'codex' })).resolves.toBeDefined();
  });
});

describe('account import', () => {
  it('copies a login once with private permissions and skips symlinks', async () => {
    const src = join(tmp, 'login');
    await mkdir(join(src, 'sub'), { recursive: true });
    await writeFile(join(src, 'auth.json'), '{"tokens":"x"}', { mode: 0o644 });
    await writeFile(join(src, 'sub', 'x'), 'y');
    await symlink('/etc/passwd', join(src, 'leak'));
    await data.importAccount('ACC1', 'codex', src);
    const dest = join(data.accountDir('ACC1'), 'codex');
    expect(await readFile(join(dest, 'auth.json'), 'utf8')).toBe('{"tokens":"x"}');
    expect(await mode(join(dest, 'auth.json'))).toBe(0o600);
    expect(await mode(join(dest, 'sub'))).toBe(0o700);
    await expect(stat(join(dest, 'leak'))).rejects.toThrow();
    await expect(data.importAccount('ACC1', 'codex', join(tmp, 'nope'))).rejects.toThrow(/not a directory/);
    expect(() => data.accountDir('../x')).toThrow(/invalid account id/);
  });
});

describe('AccountLocks: one session per account', () => {
  it('a second session waits until the first releases, or times out', async () => {
    const locks = new AccountLocks(data.path('locks'), { pollMs: 10 });
    await locks.acquire('ACC1', 'run-A');
    expect(await locks.holder('ACC1')).toMatchObject({ holder: 'run-A', pid: process.pid });
    expect(await mode(join(data.path('locks'), 'ACC1.lock'))).toBe(0o600);
    await expect(locks.acquire('ACC1', 'run-B', { timeoutMs: 50 })).rejects.toBeInstanceOf(AccountBusyError);
    const waiting = locks.acquire('ACC1', 'run-B', { timeoutMs: 5_000 });
    let got = false;
    void waiting.then(() => (got = true));
    await new Promise((r) => setTimeout(r, 40));
    expect(got).toBe(false);
    await locks.release('ACC1', 'run-X'); // not the holder: no effect
    expect((await locks.holder('ACC1'))?.holder).toBe('run-A');
    await locks.release('ACC1', 'run-A');
    await waiting;
    expect((await locks.holder('ACC1'))?.holder).toBe('run-B');
    // Other accounts are independent.
    expect(await locks.tryAcquire('ACC2', 'run-C')).toBe(true);
  });

  it('an abort ends the wait at once and never leaves the lock taken (task 471)', async () => {
    const locks = new AccountLocks(data.path('locks'), { pollMs: 10_000 });
    const a = await locks.acquire('ACC1', 'run-A');
    const ctl = new AbortController();
    const waiting = locks.acquire('ACC1', 'run-B', { timeoutMs: 60_000, signal: ctl.signal });
    await new Promise((r) => setTimeout(r, 20));
    const t0 = Date.now();
    ctl.abort();
    await expect(waiting).rejects.toThrow(/aborted/);
    expect(Date.now() - t0).toBeLessThan(1_000);
    await a.release();
    expect(await locks.holder('ACC1')).toBeUndefined();
  });

  it('an abort that lands during a slow lock attempt still ends the wait at once (VM-106)', async () => {
    const locks = new AccountLocks(data.path('locks'), { pollMs: 10_000 });
    const a = await locks.acquire('ACC1', 'run-A');
    const ctl = new AbortController();
    // Under load the first attempt's fs work is slow: the abort fires while it is still running.
    const real = locks.tryAcquire.bind(locks);
    locks.tryAcquire = async (id, holder) => {
      const got = await real(id, holder);
      ctl.abort();
      return got;
    };
    const t0 = Date.now();
    await expect(locks.acquire('ACC1', 'run-B', { timeoutMs: 60_000, signal: ctl.signal })).rejects.toThrow(/aborted/);
    expect(Date.now() - t0).toBeLessThan(1_000);
    locks.tryAcquire = real;
    await a.release();
    expect(await locks.holder('ACC1')).toBeUndefined();
  });

  it('a waiter queued behind another waiter ends at once on abort; the queue keeps its order', async () => {
    const locks = new AccountLocks(data.path('locks'), { pollMs: 10 });
    const a = await locks.acquire('ACC1', 'run-A');
    const first = locks.acquire('ACC1', 'run-B', { timeoutMs: 5_000 });
    const ctl = new AbortController();
    const second = locks.acquire('ACC1', 'run-C', { timeoutMs: 60_000, signal: ctl.signal });
    const third = locks.acquire('ACC1', 'run-D', { timeoutMs: 5_000 });
    await new Promise((r) => setTimeout(r, 30));
    const t0 = Date.now();
    ctl.abort();
    await expect(second).rejects.toThrow(/aborted/);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect((await locks.holder('ACC1'))?.holder).toBe('run-A');
    await a.release();
    const b = await first;
    expect((await locks.holder('ACC1'))?.holder).toBe('run-B');
    await b.release();
    const d = await third;
    expect((await locks.holder('ACC1'))?.holder).toBe('run-D');
    await d.release();
  });

  it('takes over a lock whose node process is gone (node restart)', async () => {
    const dead = new AccountLocks(data.path('locks'), { pid: 999_999, isAlive: () => true });
    expect(await dead.tryAcquire('ACC1', 'run-old')).toBe(true);
    const locks = new AccountLocks(data.path('locks'), { isAlive: (pid) => pid === process.pid });
    expect(await locks.holder('ACC1')).toBeUndefined();
    expect(await locks.tryAcquire('ACC1', 'run-new')).toBe(true);
    expect((await locks.holder('ACC1'))?.holder).toBe('run-new');
  });
});

describe('AccountLocks: sessions of one node share a login (task 486)', () => {
  it('session leases coexist; an exclusive login waits for all of them and keeps new sessions out', async () => {
    const locks = new AccountLocks(data.path('locks'), { pollMs: 10 });
    const a = await locks.acquire('ACC1', 'run-A', { mode: 'session' });
    const b = await locks.acquire('ACC1', 'run-B', { mode: 'session', timeoutMs: 50 });
    expect(await a.held()).toBe(true);
    expect(await b.held()).toBe(true);
    expect((await locks.holder('ACC1'))?.holder).toMatch(/^run-[AB]$/);
    expect(await mode(join(data.path('locks'), 'ACC1.shared', 'run-A.json'))).toBe(0o600);
    // A device login rewrites the credentials: it needs the account to itself.
    await expect(locks.acquire('ACC1', 'login-1', { timeoutMs: 50 })).rejects.toBeInstanceOf(AccountBusyError);
    await a.release();
    expect(await a.held()).toBe(false);
    await expect(locks.acquire('ACC1', 'login-1', { timeoutMs: 50 })).rejects.toBeInstanceOf(AccountBusyError);
    await b.release();
    const login = await locks.acquire('ACC1', 'login-1', { timeoutMs: 50 });
    await expect(locks.acquire('ACC1', 'run-C', { mode: 'session', timeoutMs: 50 })).rejects.toBeInstanceOf(
      AccountBusyError,
    );
    await login.release();
    expect(await (await locks.acquire('ACC1', 'run-C', { mode: 'session' })).held()).toBe(true);
  });

  it('sharing off (VIBEM_ACCOUNT_SHARING=0) keeps one session per account; stale session leases are dropped', async () => {
    const single = new AccountLocks(data.path('locks'), { pollMs: 10, shareSessions: false });
    await single.acquire('ACC2', 'run-A', { mode: 'session' });
    await expect(single.acquire('ACC2', 'run-B', { mode: 'session', timeoutMs: 50 })).rejects.toBeInstanceOf(
      AccountBusyError,
    );
    const dead = new AccountLocks(data.path('locks'), { pid: 999_999, isAlive: () => true });
    expect(await dead.tryAcquireShared('ACC3', 'run-old')).toBe(true);
    const locks = new AccountLocks(data.path('locks'), { isAlive: (pid) => pid === process.pid });
    expect(await locks.holder('ACC3')).toBeUndefined();
    expect(await locks.tryAcquire('ACC3', 'login-2')).toBe(true);
  });
});

// VM-2034 (bug hunt 2026-12-15, finding L6): a lock was judged live by its pid alone. In a node container the agent
// gets the same pid after every restart (tini → entrypoint → `exec node`), so a crashed predecessor's lock looked like
// this process's own live one: a leaked device-login lock refused every session of the account, leaked session leases
// refused every device login, until someone deleted the files. Each instance with an injected pid is its own process.
describe('AccountLocks: a restarted node process with the same pid (VM-2034)', () => {
  const PID = 7;
  const alive = (pid: number) => pid === PID;
  const ACC = '01ACCOUNT0000000000000000';
  const RUN = '01RUN000000000000000000000';

  it('a device-login lock left by a crashed agent does not block sessions after a restart', async () => {
    const before = new AccountLocks(data.path('locks'), { pid: PID, isAlive: alive, pollMs: 5 });
    await before.acquire(ACC, 'login-01DEVICE', { mode: 'exclusive' });
    const after = new AccountLocks(data.path('locks'), { pid: PID, isAlive: alive, pollMs: 5 });
    const lease = await after.acquire(ACC, RUN, { mode: 'session', timeoutMs: 50 });
    expect(await lease.held()).toBe(true);
    expect((await after.holder(ACC))?.holder).toBe(RUN);
  });

  it('session leases left by a crashed agent do not block a device login after a restart', async () => {
    const before = new AccountLocks(data.path('locks'), { pid: PID, isAlive: alive, pollMs: 5 });
    await before.acquire(ACC, '01RUNA00000000000000000000', { mode: 'session' });
    const after = new AccountLocks(data.path('locks'), { pid: PID, isAlive: alive, pollMs: 5 });
    const login = await after.acquire(ACC, 'login-01DEVICE', { mode: 'exclusive', timeoutMs: 50 });
    expect(await login.held()).toBe(true);
  });

  it("a run kept for re-adoption keeps its lease until the new process takes it; the same process's locks stay live", async () => {
    const before = new AccountLocks(data.path('locks'), { pid: PID, isAlive: alive, pollMs: 5 });
    await before.acquire(ACC, RUN, { mode: 'session' });
    const after = new AccountLocks(data.path('locks'), {
      pid: PID,
      isAlive: alive,
      pollMs: 5,
      incarnation: 'next',
      adoptable: (holder) => holder === RUN,
    });
    await expect(after.acquire(ACC, 'login-01DEVICE', { timeoutMs: 30 })).rejects.toBeInstanceOf(AccountBusyError);
    // Re-adoption takes the lease again as this process's own.
    const readopted = await after.acquire(ACC, RUN, { mode: 'session', timeoutMs: 30 });
    expect(await after.holds(ACC, RUN)).toBe(true);
    // Another instance of the same process (same pid and incarnation) sees it as live.
    const sibling = new AccountLocks(data.path('locks'), { pid: PID, isAlive: alive, incarnation: 'next' });
    expect((await sibling.holder(ACC))?.holder).toBe(RUN);
    await readopted.release();
    expect(await sibling.holder(ACC)).toBeUndefined();
  });

  it('two default instances of one process share their locks (no injected pid)', async () => {
    const a = new AccountLocks(data.path('locks'));
    const b = new AccountLocks(data.path('locks'));
    expect(await a.tryAcquire('ACC9', 'login-x')).toBe(true);
    expect(await b.tryAcquire('ACC9', 'login-y')).toBe(false);
    expect(await b.holds('ACC9', 'login-x')).toBe(true);
  });
});

// VM-2383 (found by VM-2222): after a reboot another process may have the pid of the old node process.
describe('AccountLocks: another process has the pid of the old node process (VM-2383)', () => {
  let other: ChildProcess;
  beforeEach(() => {
    other = spawn('sleep', ['60'], { stdio: 'ignore' });
  });
  afterEach(() => {
    other.kill('SIGKILL');
  });
  /** The session lease an old node process wrote. */
  async function lease(pid: number, ageMs: number, more: object = {}) {
    const dir = join(data.path('locks'), 'acc1.shared');
    await mkdir(dir, { recursive: true });
    const at = new Date(Date.now() - ageMs).toISOString();
    await writeFile(join(dir, 'run1.json'), JSON.stringify({ holder: 'run1', pid, at, incarnation: 'old', ...more }));
    return new AccountLocks(data.path('locks'));
  }

  it('a device login gets the account from a lease older than the process', async () => {
    expect(await (await lease(other.pid!, 2 * 3_600_000)).tryAcquire('acc1', 'login-1')).toBe(true);
  });

  it('a lease from another boot is stale at any time', async () => {
    const locks = await lease(other.pid!, 0, { boot_id: 'before-the-power-cut' });
    // Only where the system has a boot id (Linux).
    expect(await locks.tryAcquire('acc1', 'login-1')).toBe(process.platform === 'linux');
  });

  it("another live node process keeps its locks; they carry the process's identity", async () => {
    const theirs = new AccountLocks(data.path('locks'), { pid: other.pid! });
    expect(await theirs.tryAcquireShared('acc1', 'run1')).toBe(true);
    expect(await new AccountLocks(data.path('locks')).tryAcquire('acc1', 'login-1')).toBe(false);
  });
});

describe('vibem CLI bundle for sessions (task 302)', () => {
  /** A minimal bundle like packages/cli/build.mjs writes: a bin importing ./main.mjs. */
  const bundle = async (dir: string, out: string) => {
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'vibem.mjs'),
      "#!/usr/bin/env node\nconst { main } = await import('./main.mjs');\nprocess.exitCode = main(process.argv.slice(2));\n",
    );
    await writeFile(
      join(dir, 'main.mjs'),
      `export const main = (a) => { console.log(${JSON.stringify(out)}, ...a); return 0; };\n`,
    );
    return dir;
  };

  it('installs the bundle once, mounts it read-only first on PATH and runs through the vibem link', async () => {
    const src = await bundle(join(tmp, 'b1'), 'cli v1');
    expect((await data.sessionData()).cli).toBeUndefined();
    const hash = await data.installCli(src);
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(await data.installCli(src)).toBe(hash); // idempotent
    const s = await data.sessionData();
    expect(s.cli).toBe(hash);
    expect(s.mounts).toContainEqual({
      source: join(data.path('cli'), hash!),
      target: SESSION_PATHS.cli,
      readonly: true,
    });
    expect(s.env.PATH!.split(':')[0]).toBe(SESSION_PATHS.cli);
    expect(s.env.PATH!.endsWith(DEFAULT_SESSION_PATH)).toBe(true);
    expect(s.env.VIBEM_CLI_BUNDLE).toBe(hash);
    const out = execFileSync(join(data.path('cli'), hash!, 'vibem'), ['summary', 'x']).toString();
    expect(out.trim()).toBe('cli v1 summary x');
    // A bundle without vibem-mcp (older builds) has no server link: sessions keep the image's.
    expect(await lstat(join(data.path('cli'), hash!, 'vibem-mcp')).catch(() => null)).toBeNull();
  });

  it('ships vibem-mcp with the bundle so runs get the server of this master (task 350)', async () => {
    const src = await bundle(join(tmp, 'm1'), 'cli v1');
    await writeFile(join(src, 'vibem-mcp.mjs'), "#!/usr/bin/env node\nconsole.log('mcp v1');\n");
    const plain = await data.installCli(await bundle(join(tmp, 'm0'), 'cli v1'));
    const hash = await data.installCli(src);
    expect(hash).not.toBe(plain); // the server is part of the bundle's identity
    const out = execFileSync(join(data.path('cli'), hash!, 'vibem-mcp')).toString();
    expect(out.trim()).toBe('mcp v1');
    expect((await stat(join(data.path('cli'), hash!, 'vibem-mcp.mjs'))).mode & 0o777).toBe(0o755);
  });

  it('copies the lazily loaded chunks of main.mjs; a changed chunk is a new bundle (VM-1127)', async () => {
    const chunked = async (dir: string, text: string) => {
      const src = await bundle(dir, 'unused');
      await writeFile(
        join(src, 'vibem.mjs'),
        "#!/usr/bin/env node\nconst { main } = await import('./main.mjs');\nprocess.exitCode = await main(process.argv.slice(2));\n",
      );
      await mkdir(join(src, 'chunks'));
      await writeFile(join(src, 'chunks', 'cmd-ABC.mjs'), `export const text = ${JSON.stringify(text)};\n`);
      await writeFile(
        join(src, 'main.mjs'),
        "export const main = async (a) => { const { text } = await import('./chunks/cmd-ABC.mjs'); console.log(text, ...a); return 0; };\n",
      );
      return src;
    };
    const first = await data.installCli(await chunked(join(tmp, 'c1'), 'chunk v1'));
    const out = execFileSync(join(data.path('cli'), first!, 'vibem'), ['next']).toString();
    expect(out.trim()).toBe('chunk v1 next');
    expect((await stat(join(data.path('cli'), first!, 'chunks', 'cmd-ABC.mjs'))).mode & 0o777).toBe(0o644);
    const second = await data.installCli(await chunked(join(tmp, 'c2'), 'chunk v2'));
    expect(second).not.toBe(first);
    expect(
      execFileSync(join(data.path('cli'), second!, 'vibem'), ['next'])
        .toString()
        .trim(),
    ).toBe('chunk v2 next');
  });

  it('a new bundle replaces the session CLI; only the newest 3 are kept; a missing source keeps the image CLI', async () => {
    const hashes: string[] = [];
    for (let i = 1; i <= 4; i++) {
      hashes.push((await data.installCli(await bundle(join(tmp, `b${i}`), `cli v${i}`)))!);
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(new Set(hashes).size).toBe(4);
    expect((await data.sessionData()).cli).toBe(hashes[3]);
    expect((await readdir(data.path('cli'))).sort()).toEqual(hashes.slice(1).sort());
    expect(await data.installCli(join(tmp, 'nothing'))).toBeUndefined();
    expect(await data.installCli(undefined)).toBeUndefined();
    const s = await data.sessionData();
    expect(s.cli).toBeUndefined();
    expect(s.env.PATH).toBe(`${NIX_SHARED}:${DEFAULT_SESSION_PATH}`);
  });

  it('cliBundleSource: $VIBEM_CLI_BUNDLE wins', () => {
    expect(cliBundleSource({ VIBEM_CLI_BUNDLE: '/app/cli/dist/bundle' })).toBe('/app/cli/dist/bundle');
  });
});
