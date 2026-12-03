// Bundled Gitea (task VM-10): the master uses it only when its provisioning wrote the token, and imports the token once.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { loadEnv } from '../env.js';
import { Redactor } from '../redact.js';
import { SecretVault } from '../secrets/index.js';
import { importGiteaToken } from './bundled-gitea.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-bundled-gitea-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const bundled = (extra: Record<string, string> = {}) => ({
  VIBEM_DATA_DIR: '/data',
  VIBEM_GITEA_BUNDLED_URL: 'http://gitea:3000',
  VIBEM_GITEA_TOKEN_FILE: join(dir, 'admin-token'),
  ...extra,
});

describe('bundled Gitea (task VM-10)', () => {
  it('is used only when its token file exists and no external Gitea is configured', () => {
    // Profile off: the volume is empty, the master keeps built-in hosting.
    expect(loadEnv(bundled())).toMatchObject({ gitProvider: 'builtin', giteaUrl: undefined });
    expect(loadEnv(bundled()).giteaBundled).toBeUndefined();
    writeFileSync(join(dir, 'admin-token'), 'tok\n');
    expect(loadEnv(bundled())).toMatchObject({
      gitProvider: 'gitea',
      giteaUrl: 'http://gitea:3000',
      giteaBundled: true,
      giteaTokenFile: join(dir, 'admin-token'),
    });
    // An external Gitea wins.
    const external = loadEnv(bundled({ VIBEM_GITEA_URL: 'https://gitea.example.com' }));
    expect(external).toMatchObject({ gitProvider: 'gitea', giteaUrl: 'https://gitea.example.com' });
    expect(external.giteaBundled).toBeUndefined();
    // An explicit provider choice stays.
    expect(loadEnv(bundled({ VIBEM_GIT_PROVIDER: 'builtin' })).gitProvider).toBe('builtin');
    expect(() => loadEnv(bundled({ VIBEM_GITEA_BUNDLED_URL: 'gitea:3000' }))).toThrow(/VIBEM_GITEA_BUNDLED_URL/);
  });

  it('imports the provisioned token into the vault once and never replaces an existing secret', () => {
    const db = memoryDb();
    const vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 7), redactor: new Redactor() });
    const env = { giteaTokenFile: join(dir, 'admin-token'), giteaTokenSecret: 'GITEA_ADMIN_TOKEN' };
    expect(importGiteaToken({ giteaTokenSecret: 'GITEA_ADMIN_TOKEN' }, vault)).toBe('no_file');
    expect(importGiteaToken(env, vault)).toBe('no_file');
    writeFileSync(env.giteaTokenFile, '  \n');
    expect(importGiteaToken(env, vault)).toBe('empty');
    writeFileSync(env.giteaTokenFile, 'first-token\n');
    expect(importGiteaToken(env, vault)).toBe('imported');
    expect(vault.reveal('GITEA_ADMIN_TOKEN')).toBe('first-token');
    writeFileSync(env.giteaTokenFile, 'second-token\n');
    expect(importGiteaToken(env, vault)).toBe('present');
    expect(vault.reveal('GITEA_ADMIN_TOKEN')).toBe('first-token');
  });
});
