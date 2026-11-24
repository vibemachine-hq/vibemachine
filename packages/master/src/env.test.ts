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
      trustedCidrs: [],
      trustedProxies: [],
      publicHosts: [],
      allowedOrigins: [],
      masterKey: undefined,
      masterKeyFile: undefined,
    });
  });

  it('reads public hosts and allowed origins, rejecting malformed entries', () => {
    const env = loadEnv({
      VIBEM_PUBLIC_HOSTS: 'myagent.local, vibe.example.com',
      VIBEM_ALLOWED_ORIGINS: 'http://localhost:5173',
    });
    expect(env.publicHosts).toEqual(['myagent.local', 'vibe.example.com']);
    expect(env.allowedOrigins).toEqual(['http://localhost:5173']);
    try {
      loadEnv({ VIBEM_PUBLIC_HOSTS: 'https://x.example', VIBEM_ALLOWED_ORIGINS: 'x.example,http://a.example/path' });
      expect.unreachable();
    } catch (err) {
      expect((err as EnvError).problems).toEqual([
        'VIBEM_PUBLIC_HOSTS: "https://x.example" is not a host name (no scheme, port or path)',
        'VIBEM_ALLOWED_ORIGINS: "x.example" is not an origin like https://host[:port]',
        'VIBEM_ALLOWED_ORIGINS: "http://a.example/path" is not an origin like https://host[:port]',
      ]);
    }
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

  it('reads trusted networks and proxies', () => {
    const env = loadEnv({
      VIBEM_TRUSTED_CIDRS: '10.0.1.0/24, 10.8.0.0/16 fd00::/8',
      VIBEM_TRUSTED_PROXIES: '172.17.0.1',
    });
    expect(env.trustedCidrs).toEqual(['10.0.1.0/24', '10.8.0.0/16', 'fd00::/8']);
    expect(env.trustedProxies).toEqual(['172.17.0.1']);
  });

  it('rejects invalid trusted networks', () => {
    try {
      loadEnv({ VIBEM_TRUSTED_CIDRS: '10.0.1.0/33,lan', VIBEM_TRUSTED_PROXIES: '10.0.0.1/x' });
      expect.unreachable();
    } catch (err) {
      expect((err as EnvError).problems).toEqual([
        'VIBEM_TRUSTED_CIDRS: "10.0.1.0/33" has an invalid prefix length (0..32)',
        'VIBEM_TRUSTED_CIDRS: "lan" is not an IP address or CIDR',
        'VIBEM_TRUSTED_PROXIES: "10.0.0.1/x" has an invalid prefix length (0..32)',
      ]);
    }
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
