import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { freeTestPort, listenOnTestPort } from '../test/ports.js';
import { loadEnv } from './env.js';
import {
  accountLoginCheckOn,
  serviceCheckOn,
  installRejectionLog,
  installShutdown,
  modelListCheckOn,
  startMaster,
  type RunningMaster,
} from './server.js';

let master: RunningMaster | undefined;
let dir: string | undefined;
afterEach(async () => {
  await master?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
  master = undefined;
});

/**
 * A master that must start, on a free test port: another vitest worker may take a probed port before the bind
 * (EADDRINUSE under the full suite, task VM-725), so the start is retried on the next free one (a failed start
 * releases its locks and database). Masters that are refused by a lock fail before they bind: any port does.
 */
async function startOnTestPort(
  vars: Record<string, string>,
  processEnv?: Record<string, string>,
): Promise<{ master: RunningMaster; port: number }> {
  let started: RunningMaster | undefined;
  const port = await listenOnTestPort(async (p) => {
    started = await startMaster(loadEnv({ ...vars, VIBEM_PORT: String(p) }), undefined, processEnv);
  });
  return { master: started!, port };
}

describe('startMaster', () => {
  it('creates the data dir, listens and shuts down gracefully', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-master-'));
    const data = join(dir, 'data');
    // Another worker may take the port between the check and the bind: retry on EADDRINUSE.
    const port = await listenOnTestPort(async (p) => {
      const env = loadEnv({
        VIBEM_PORT: String(p),
        VIBEM_HOST: '127.0.0.1',
        VIBEM_DATA_DIR: data,
        VIBEM_LOG_LEVEL: 'silent',
      });
      master = await startMaster(env);
    });
    if (!master) throw new Error('master did not start');
    expect((await stat(join(dir, 'data'))).isDirectory()).toBe(true);
    // The database is created and migrated at startup.
    expect((await stat(join(dir, 'data', 'vibemachine.db'))).isFile()).toBe(true);
    expect(master.db.repos.projects.list()).toEqual([]);

    const res = await fetch(`http://127.0.0.1:${port}/api/v1/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok', role: 'master+node' });

    const exit = vi.fn();
    const budgetMs = 5_000;
    installShutdown(master, budgetMs, exit as unknown as typeof process.exit);
    process.emit('SIGTERM', 'SIGTERM');
    // Wait as long as the shutdown budget (plus slack), not vi.waitFor's default 1 s: under the full suite's load
    // the graceful close takes longer (VM-1376). Wait for any exit, then check it was the graceful one.
    await vi.waitFor(() => expect(exit).toHaveBeenCalled(), { timeout: budgetMs + 1_000, interval: 50 });
    expect(exit).toHaveBeenCalledWith(0);
    // Its server is closed. (Not "the port refuses": another vitest worker may bind the freed port at once, VM-725.)
    expect(master.app.server.listening).toBe(false);
  });
});

describe('installShutdown (VM-2415)', () => {
  it('cuts off a request that never ends before the limit, so the close still ends in order', async () => {
    let arrived = () => {};
    const inFlight = new Promise<void>((r) => (arrived = r));
    const server = createServer(() => arrived()); // never answers
    const port = await listenOnTestPort(
      (p) =>
        new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(p, '127.0.0.1', () => (server.off('error', reject), resolve()));
        }),
    );
    const request = fetch(`http://127.0.0.1:${port}/`).then(
      () => 'answered',
      () => 'cut off',
    );
    await inFlight;
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const close = () => new Promise<void>((r) => server.close(() => r()));
    const exit = vi.fn();
    const before = { term: process.listeners('SIGTERM'), int: process.listeners('SIGINT') };
    installShutdown(
      { app: { log, server }, close } as unknown as RunningMaster,
      3000,
      exit as unknown as typeof process.exit,
    );
    const added = process.listeners('SIGTERM').find((l) => !before.term.includes(l))!;
    try {
      added('SIGTERM');
      expect(await request).toBe('cut off');
      await vi.waitFor(() => expect(exit).toHaveBeenCalled(), { timeout: 4000 });
      expect(exit.mock.calls[0]).toEqual([0]);
    } finally {
      process.off('SIGTERM', added);
      for (const l of process.listeners('SIGINT')) if (!before.int.includes(l)) process.off('SIGINT', l);
      server.closeAllConnections();
    }
  });
});

describe('installRejectionLog (VM-2338)', () => {
  it('logs a rejection nobody handled; removing it restores the default', async () => {
    const others = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    const error = vi.fn();
    const remove = installRejectionLog({ error });
    try {
      void Promise.reject(new Error('lost'));
      await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
      expect(error).toHaveBeenCalledWith({ err: expect.objectContaining({ message: 'lost' }) }, expect.any(String));
    } finally {
      remove();
      expect(process.listeners('unhandledRejection')).toEqual([]);
      for (const l of others) process.on('unhandledRejection', l);
    }
  });
});

describe('single-master lock (task 179)', () => {
  it('a second master on the same data dir refuses to start; the lock goes with the first one', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-master-lock-'));
    const vars = {
      VIBEM_ROLE: 'master',
      VIBEM_HOST: '127.0.0.1',
      VIBEM_DATA_DIR: join(dir, 'data'),
      VIBEM_LOG_LEVEL: 'silent',
    };
    master = (await startOnTestPort(vars)).master;
    expect((await stat(join(dir, 'data', 'master.lock'))).isFile()).toBe(true);
    const second = startMaster(loadEnv({ ...vars, VIBEM_PORT: String(await freeTestPort()) }), undefined, {
      VIBEM_MASTER_LOCK_WAIT_MS: '100',
    });
    await expect(second).rejects.toThrow(/another master is using this data/);
    await master.close();
    master = undefined;
    await expect(stat(join(dir, 'data', 'master.lock'))).rejects.toThrow();
    master = (await startOnTestPort(vars)).master;
  });

  it('locks a database outside the data dir too', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-master-lock-'));
    const vars = {
      VIBEM_ROLE: 'master',
      VIBEM_HOST: '127.0.0.1',
      VIBEM_LOG_LEVEL: 'silent',
      VIBEM_DB_PATH: join(dir, 'db', 'vm.db'),
    };
    master = (await startOnTestPort({ ...vars, VIBEM_DATA_DIR: join(dir, 'a') })).master;
    expect((await stat(join(dir, 'db', 'vm.db.lock'))).isFile()).toBe(true);
    const other = startMaster(
      loadEnv({ ...vars, VIBEM_DATA_DIR: join(dir, 'b'), VIBEM_PORT: String(await freeTestPort()) }),
      undefined,
      { VIBEM_MASTER_LOCK_WAIT_MS: '100' },
    );
    await expect(other).rejects.toThrow(/vm\.db\.lock/);
    // The refused master released the data-dir lock it had already taken.
    await expect(stat(join(dir, 'b', 'master.lock'))).rejects.toThrow();
  });
});

describe('single-master lock on a shared database (task 249)', () => {
  it("a master with another data dir but VIBEM_DB_PATH inside A's data dir refuses; A's DB is locked", async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-master-lock-'));
    const base = { VIBEM_ROLE: 'master', VIBEM_HOST: '127.0.0.1', VIBEM_LOG_LEVEL: 'silent' };
    master = (await startOnTestPort({ ...base, VIBEM_DATA_DIR: join(dir, 'data') })).master;
    expect((await stat(join(dir, 'data', 'vibemachine.db.lock'))).isFile()).toBe(true);
    // Another spelling of the same directory (symlink) shares the lock.
    await symlink(join(dir, 'data'), join(dir, 'alias'));
    for (const dbDir of ['data', 'alias']) {
      const other = startMaster(
        loadEnv({
          ...base,
          VIBEM_DATA_DIR: join(dir, 'd2'),
          VIBEM_DB_PATH: join(dir, dbDir, 'vibemachine.db'),
          VIBEM_PORT: String(await freeTestPort()),
        }),
        undefined,
        { VIBEM_MASTER_LOCK_WAIT_MS: '100' },
      );
      await expect(other).rejects.toThrow(/another master is using this data .*vibemachine\.db\.lock/);
      await expect(stat(join(dir, 'd2', 'master.lock'))).rejects.toThrow();
    }
    await master.close();
    master = undefined;
    await expect(stat(join(dir, 'data', 'vibemachine.db.lock'))).rejects.toThrow();
  });
});

describe('data dir permissions (task 231)', () => {
  const mode = async (p: string): Promise<string> => ((await stat(p)).mode & 0o777).toString(8);

  it('creates the data dir 0700 and the database files 0600 under umask 022', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-master-'));
    const old = process.umask(0o022);
    try {
      master = (
        await startOnTestPort({ VIBEM_HOST: '127.0.0.1', VIBEM_DATA_DIR: join(dir, 'data'), VIBEM_LOG_LEVEL: 'silent' })
      ).master;
      // Write something so the WAL exists.
      master.db.repos.projects.list();
      expect(await mode(join(dir, 'data'))).toBe('700');
      expect(await mode(join(dir, 'data', 'vibemachine.db'))).toBe('600');
      for (const ext of ['-wal', '-shm']) {
        const st = await stat(join(dir, 'data', `vibemachine.db${ext}`)).catch(() => undefined);
        if (st) expect((st.mode & 0o777).toString(8)).toBe('600');
      }
      expect(await mode(join(dir, 'data', 'transcripts'))).toBe('700');
      expect(await mode(join(dir, 'data', 'master.key'))).toBe('600');
    } finally {
      process.umask(old);
    }
  });

  it('tightens an existing 0755 data dir and 0644 database', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-master-'));
    const data = join(dir, 'data');
    await mkdir(data, { mode: 0o755 });
    await chmod(data, 0o755);
    await appendFile(join(data, 'vibemachine.db'), '', { mode: 0o644 });
    await chmod(join(data, 'vibemachine.db'), 0o644);
    master = (await startOnTestPort({ VIBEM_HOST: '127.0.0.1', VIBEM_DATA_DIR: data, VIBEM_LOG_LEVEL: 'silent' }))
      .master;
    expect(await mode(data)).toBe('700');
    expect(await mode(join(data, 'vibemachine.db'))).toBe('600');
  });
});

describe('master+node (task 32)', () => {
  const start = async (role: string) =>
    (
      await startOnTestPort(
        { VIBEM_ROLE: role, VIBEM_HOST: '127.0.0.1', VIBEM_DATA_DIR: join(dir!, 'data'), VIBEM_LOG_LEVEL: 'silent' },
        { VIBEM_NODE_NAME: 'pi-master', VIBEM_NODE_REAP_ORPHANS: '0' },
      )
    ).master;

  it('the master shows itself as a connected node with heartbeats; a restart re-registers the same node', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-master-'));
    master = await start('master+node');
    const m = master;
    await vi.waitFor(() => expect(m.localNode?.agent.state).toBe('connected'), { timeout: 5_000 });
    const [node] = m.db.repos.nodes.list();
    expect(node).toMatchObject({ name: 'pi-master', status: 'ready' });
    await vi.waitFor(() => expect(m.db.repos.nodes.get(node!.id)?.last_heartbeat?.ram).toBeDefined(), {
      timeout: 5_000,
    });
    expect(m.app.nodes?.connected(node!.id)).toBe(true);
    // For the native uninstall, which stops the containers labelled with it (VM-2937).
    expect(await readFile(join(dir, 'data/node/node-id'), 'utf8')).toBe(`${node!.id}\n`);
    // Its node token works only for the node channel and is replaced on the next start.
    const tokens = () => m.db.repos.apiTokens.list({ scope: `node:${node!.id}` });
    expect(tokens()).toHaveLength(1);
    const first = tokens()[0]!.id;
    await m.close();

    // The restart may come back on another port: the local node follows its master.
    master = await start('master+node');
    const again = master;
    await vi.waitFor(() => expect(again.localNode?.agent.state).toBe('connected'), { timeout: 5_000 });
    expect(again.db.repos.nodes.list().map((n) => n.id)).toEqual([node!.id]);
    const after = again.db.repos.apiTokens.list({ scope: `node:${node!.id}` });
    expect(after.map((t) => t.id)).not.toContain(first);
    expect(after).toHaveLength(1);
    await again.close();
    expect(again.localNode?.agent.state).toBe('stopped');
    master = undefined;
  });

  it('role master runs no node', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-master-'));
    master = await start('master');
    expect(master.localNode).toBeUndefined();
    expect(master.db.repos.nodes.list()).toEqual([]);
  });
});

describe('account login check switch (VM-2208)', () => {
  it('on by default, off on test masters unless asked for, off with VIBEM_ACCOUNT_LOGIN_CHECK=0', () => {
    expect(accountLoginCheckOn({})).toBe(true);
    expect(accountLoginCheckOn({ VIBEM_TESTING: '1' })).toBe(false);
    expect(accountLoginCheckOn({ VIBEM_TESTING: '1', VIBEM_ACCOUNT_LOGIN_CHECK: '1' })).toBe(true);
    expect(accountLoginCheckOn({ VIBEM_ACCOUNT_LOGIN_CHECK: 'off' })).toBe(false);
    expect(serviceCheckOn({})).toBe(true);
    expect(serviceCheckOn({ VIBEM_TESTING: '1' })).toBe(false);
    expect(serviceCheckOn({ VIBEM_SERVICE_CHECK: '0' })).toBe(false);
    expect(modelListCheckOn({})).toBe(true);
    expect(modelListCheckOn({ VIBEM_TESTING: '1' })).toBe(false);
    expect(modelListCheckOn({ VIBEM_TESTING: '1', VIBEM_MODEL_LIST_CHECK: '1' })).toBe(true);
    expect(modelListCheckOn({ VIBEM_MODEL_LIST_CHECK: '0' })).toBe(false);
  });
});
