import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { freeTestPort } from '../test/ports.js';
import { loadEnv } from './env.js';
import { installShutdown, startMaster, type RunningMaster } from './server.js';

let master: RunningMaster | undefined;
let dir: string | undefined;
afterEach(async () => {
  await master?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
  master = undefined;
});

describe('startMaster', () => {
  it('creates the data dir, listens and shuts down gracefully', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-master-'));
    const port = await freeTestPort();
    const env = loadEnv({
      VIBEM_PORT: String(port),
      VIBEM_HOST: '127.0.0.1',
      VIBEM_DATA_DIR: join(dir, 'data'),
      VIBEM_LOG_LEVEL: 'silent',
    });
    master = await startMaster(env);
    expect((await stat(join(dir, 'data'))).isDirectory()).toBe(true);
    // The database is created and migrated at startup.
    expect((await stat(join(dir, 'data', 'vibemachine.db'))).isFile()).toBe(true);
    expect(master.db.repos.projects.list()).toEqual([]);

    const res = await fetch(`http://127.0.0.1:${port}/api/v1/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok', role: 'master+node' });

    const exit = vi.fn();
    installShutdown(master, 5_000, exit as unknown as (code: number) => never);
    process.emit('SIGTERM', 'SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    await expect(fetch(`http://127.0.0.1:${port}/api/v1/health`)).rejects.toThrow();
  });
});
