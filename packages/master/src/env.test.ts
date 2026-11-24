import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EnvError, loadEnv } from './env.js';

describe('loadEnv', () => {
  it('uses defaults', () => {
    expect(loadEnv({})).toEqual({
      role: 'master+node',
      dataDir: resolve('.data'),
      dbPath: join(resolve('.data'), 'vibemachine.db'),
      port: 3100,
      host: '0.0.0.0',
      logLevel: 'info',
      shutdownTimeoutMs: 10_000,
    });
  });

  it('reads VIBEM_* variables', () => {
    const env = loadEnv({
      VIBEM_ROLE: 'master',
      VIBEM_PORT: '3105',
      VIBEM_DATA_DIR: '/data',
      VIBEM_LOG_LEVEL: 'debug',
    });
    expect(env).toMatchObject({
      role: 'master',
      port: 3105,
      dataDir: '/data',
      dbPath: '/data/vibemachine.db',
      logLevel: 'debug',
    });
  });

  it('accepts an explicit database path', () => {
    expect(loadEnv({ VIBEM_DB_PATH: '/var/lib/vibem/main.db' }).dbPath).toBe('/var/lib/vibem/main.db');
    expect(loadEnv({ VIBEM_DB_PATH: ':memory:' }).dbPath).toBe(':memory:');
  });

  it('reports every problem at once', () => {
    try {
      loadEnv({ VIBEM_ROLE: 'boss', VIBEM_PORT: '70000', VIBEM_LOG_LEVEL: 'loud' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(EnvError);
      expect((err as EnvError).problems).toHaveLength(3);
    }
  });
});
