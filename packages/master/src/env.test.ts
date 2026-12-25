import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EnvError, loadEnv } from './env.js';

describe('loadEnv', () => {
  it('defaults to built-in git hosting with a data dir, gitea with its URL (task 322)', () => {
    expect(loadEnv({ VIBEM_DATA_DIR: '/data' }).gitProvider).toBe('builtin');
    expect(loadEnv({ VIBEM_DATA_DIR: '/data', VIBEM_GITEA_URL: 'http://g:3000' }).gitProvider).toBe('gitea');
    expect(loadEnv({ VIBEM_DATA_DIR: '/data', VIBEM_RUN_MASTER_URL: 'http://10.0.0.5:3100/' }).gitBaseUrl).toBe(
      'http://10.0.0.5:3100',
    );
    expect(loadEnv({ VIBEM_GIT_BASE_URL: 'https://vm.lan', VIBEM_RUN_MASTER_URL: 'http://x' }).gitBaseUrl).toBe(
      'https://vm.lan',
    );
    // a concrete bind address is the fallback base, loopback only for wildcard binds (task 348)
    expect(loadEnv({ VIBEM_HOST: '172.17.0.1', VIBEM_PORT: '3113' }).gitBaseUrl).toBe('http://172.17.0.1:3113');
    expect(loadEnv({ VIBEM_HOST: '0.0.0.0', VIBEM_PORT: '3113' }).gitBaseUrl).toBe('http://127.0.0.1:3113');
    expect(loadEnv({ VIBEM_HOST: '::', VIBEM_PORT: '3113' }).gitBaseUrl).toBe('http://127.0.0.1:3113');
    expect(loadEnv({ VIBEM_HOST: 'fd00::5', VIBEM_PORT: '3113' }).gitBaseUrl).toBe('http://[fd00::5]:3113');
  });

  it('VIBEM_RUN_IMAGE is the master run image sent to nodes (task VM-298); unset = none', () => {
    expect(loadEnv({ VIBEM_RUN_IMAGE: ' vibemachine-run:prod-abc ' }).runImage).toBe('vibemachine-run:prod-abc');
    expect(loadEnv({}).runImage).toBeUndefined();
  });

  it('VIBEM_NODE_TLS=0 turns the internal node TLS off (task 260)', () => {
    expect(loadEnv({ VIBEM_NODE_TLS: '0' }).nodeTls).toBe(false);
    expect(loadEnv({ VIBEM_NODE_TLS: 'off' }).nodeTls).toBe(false);
    expect(loadEnv({ VIBEM_NODE_TLS: '1' }).nodeTls).toBe(true);
  });

  it('VIBEM_SCHEDULER only seeds the switch; VIBEM_SCHEDULER_LOCK=off locks it (task 530)', () => {
    expect(loadEnv({ VIBEM_SCHEDULER: '0' })).toMatchObject({ schedulerSeed: 'off', schedulerLocked: false });
    expect(loadEnv({ VIBEM_SCHEDULER: 'on' })).toMatchObject({ schedulerSeed: 'on' });
    expect(loadEnv({ VIBEM_SCHEDULER: 'maybe' })).toMatchObject({ schedulerSeed: null });
    expect(loadEnv({ VIBEM_SCHEDULER_LOCK: 'off' })).toMatchObject({ schedulerLocked: true });
    expect(loadEnv({ VIBEM_SCHEDULER_LOCK: '1' })).toMatchObject({ schedulerLocked: false });
  });

  it('VIBEM_NODE_LOST_AFTER_S shortens the lost grace, at least 30 s (task VM-267)', () => {
    expect(loadEnv({}).nodeLostAfterMs).toBeUndefined();
    expect(loadEnv({ VIBEM_NODE_LOST_AFTER_S: '45' }).nodeLostAfterMs).toBe(45_000);
    expect(loadEnv({ VIBEM_NODE_LOST_AFTER_S: '5' }).nodeLostAfterMs).toBe(30_000);
    expect(loadEnv({ VIBEM_NODE_LOST_AFTER_S: 'x' }).nodeLostAfterMs).toBeUndefined();
  });

  it('uses defaults', () => {
    expect(loadEnv({})).toEqual({
      role: 'master+node',
      serverEnvironment: expect.objectContaining({ install: 'sources' }),
      dataDir: resolve('.data'),
      dbPath: join(resolve('.data'), 'vibemachine.db'),
      port: 3100,
      host: '0.0.0.0',
      logLevel: 'info',
      shutdownTimeoutMs: 30_000,
      schedulerSeed: null,
      schedulerLocked: false,
      trustedCidrs: [],
      trustedProxies: [],
      publicHosts: [],
      allowedOrigins: [],
      masterKey: undefined,
      masterKeyFile: undefined,
      nodeTls: true,
      gitProvider: 'none',
      gitBaseUrl: 'http://127.0.0.1:3100',
      giteaUrl: undefined,
      giteaOwner: undefined,
      giteaTokenSecret: 'GITEA_ADMIN_TOKEN',
      nativeBundleDir: join(resolve('.data'), 'bundles'),
      installKind: 'compose',
      setupCode: undefined,
    });
  });

  it('reads the git provider settings (task 14)', () => {
    expect(loadEnv({ VIBEM_GITEA_URL: 'http://gitea:3000', VIBEM_GITEA_OWNER: 'vibem' })).toMatchObject({
      gitProvider: 'gitea',
      giteaUrl: 'http://gitea:3000',
      giteaOwner: 'vibem',
    });
    expect(loadEnv({ VIBEM_GITEA_URL: 'http://gitea:3000', VIBEM_GIT_PROVIDER: 'none' }).gitProvider).toBe('none');
    expect(loadEnv({ VIBEM_GITEA_TOKEN_SECRET: 'MY_GITEA' }).giteaTokenSecret).toBe('MY_GITEA');
    expect(() => loadEnv({ VIBEM_GIT_PROVIDER: 'gitea' })).toThrow(/needs VIBEM_GITEA_URL/);
    // Any registered name is valid (SPEC §17.4); unknown names fail when the app selects the provider.
    expect(loadEnv({ VIBEM_GIT_PROVIDER: 'github' }).gitProvider).toBe('github');
    expect(() => loadEnv({ VIBEM_GIT_PROVIDER: 'Git Hub!' })).toThrow(/provider name/);
    expect(() => loadEnv({ VIBEM_GITEA_URL: 'gitea:3000' })).toThrow(/http\(s\) URL/);
  });

  it('reads the install kind for first-run instructions', () => {
    expect(loadEnv({ VIBEM_INSTALL_KIND: 'native' }).installKind).toBe('native');
    expect(loadEnv({ VIBEM_INSTALL_KIND: 'compose' }).installKind).toBe('compose');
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

  it('reads the preview origin suffix (task 253)', () => {
    expect(loadEnv({}).previewHost).toBeUndefined();
    expect(loadEnv({ VIBEM_PREVIEW_HOST: 'Preview.Vibem.LAN.' }).previewHost).toBe('preview.vibem.lan');
    for (const bad of ['localhost', 'http://preview.lan', '*.preview.lan', 'a..b']) {
      expect(() => loadEnv({ VIBEM_PREVIEW_HOST: bad }), bad).toThrow(EnvError);
    }
  });

  it('accepts an explicit database path', () => {
    expect(loadEnv({ VIBEM_DB_PATH: '/var/lib/vibem/main.db' }).dbPath).toBe('/var/lib/vibem/main.db');
    expect(loadEnv({ VIBEM_DB_PATH: ':memory:' }).dbPath).toBe(':memory:');
  });

  it('reads trusted addresses and proxies', () => {
    const env = loadEnv({
      VIBEM_TRUSTED_CIDRS: '10.0.1.5, 10.8.0.2/32 fd00::5/128',
      VIBEM_TRUSTED_PROXIES: '172.17.0.0/16',
    });
    expect(env.trustedCidrs).toEqual(['10.0.1.5', '10.8.0.2/32', 'fd00::5/128']);
    expect(env.trustedProxies).toEqual(['172.17.0.0/16']);
  });

  it('reads VIBEM_SETUP_CODE and refuses short codes (task 239)', () => {
    expect(loadEnv({}).setupCode).toBeUndefined();
    expect(loadEnv({ VIBEM_SETUP_CODE: ' abcd-efgh-jkmn ' }).setupCode).toBe('abcd-efgh-jkmn');
    expect(() => loadEnv({ VIBEM_SETUP_CODE: 'short-code' })).toThrow(/VIBEM_SETUP_CODE/);
  });

  it('refuses subnets in VIBEM_TRUSTED_CIDRS at startup (decision 40, task 225)', () => {
    try {
      loadEnv({ VIBEM_TRUSTED_CIDRS: '10.0.1.0/24,fd00::/8,10.0.0.1' });
      expect.unreachable();
    } catch (err) {
      expect((err as EnvError).problems).toEqual([
        'VIBEM_TRUSTED_CIDRS: "10.0.1.0/24" is a subnet; only single addresses are allowed (/32 or /128) — see SPEC §12',
        'VIBEM_TRUSTED_CIDRS: "fd00::/8" is a subnet; only single addresses are allowed (/32 or /128) — see SPEC §12',
      ]);
    }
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
