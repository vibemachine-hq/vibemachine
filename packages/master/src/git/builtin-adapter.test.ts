// The built-in git server on the integration core (task VM-828): the `vibemachine` adapter passes the adapter contract
// over a real BuiltinGitProvider in a temp dir, and the master registers both git adapters, building the env Gitea and
// added ones through the `gitea` adapter's git facet (token read from the vault on every call, as before).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExtensionRegistry, type GitProvider } from '@vibem/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { contractConfig, describeIntegrationAdapterContract } from '../../test/integration-contract.js';
import { giteaFactory, registerMasterBuiltins, vaultBackedConfig } from '../extensions.js';
import { IntegrationService } from '../integrations/service.js';
import { BuiltinGitProvider } from './builtin.js';
import { BuiltinGitIntegrationAdapter } from './builtin-adapter.js';
import { GiteaIntegrationAdapter } from './gitea-adapter.js';
import { GitHubIntegrationAdapter } from './github-adapter.js';

const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'vibem-builtin-adapter-'));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const builtin = (root: string) => new BuiltinGitProvider({ root, baseUrl: 'http://127.0.0.1:3100' });

describeIntegrationAdapterContract('vibemachine (built-in git server)', {
  setup(scenario) {
    if (scenario === 'missing_scopes' || scenario === 'unauthorized') return null; // no credential, no scopes
    let git: GitProvider;
    if (scenario === 'ok') {
      git = builtin(join(tempDir(), 'git'));
    } else {
      // The data dir is unusable (a file where the repos directory belongs): the server is down.
      const file = join(tempDir(), 'not-a-dir');
      writeFileSync(file, '');
      git = builtin(join(file, 'git'));
    }
    const adapter = new BuiltinGitIntegrationAdapter(() => git);
    return {
      adapter,
      config: contractConfig(adapter, '', { url: null, auth: { method: 'none' } }),
    };
  },
});

describe('git adapters in the master registry (VM-828)', () => {
  const env = {
    gitProvider: 'builtin',
    giteaUrl: 'http://gitea.invalid:3000',
    giteaOwner: 'vibem',
    giteaTokenSecret: 'GITEA_TOKEN',
  };

  it('registers gitea, forgejo, github, gitlab and bitbucket, oci (VM-834) and harbor (VM-835), ghcr and dockerhub (VM-836), ntfy, telegram and webpush (VM-838), discord (VM-839), slack and matrix (VM-840), smtp and webhook (VM-841), vault (VM-852), jira (VM-846), plane (VM-847), docker, kubernetes and portainer (VM-2703) always and vibemachine with the built-in server, whose facet is the registered provider', () => {
    const none = registerMasterBuiltins({ env: { ...env, giteaUrl: undefined }, vault: undefined, processEnv: {} });
    expect(none.names('adapter').sort()).toEqual([
      'bitbucket',
      'discord',
      'docker',
      'dockerhub',
      'forgejo',
      'ghcr',
      'gitea',
      'github',
      'gitlab',
      'harbor',
      'jira',
      'kubernetes',
      'matrix',
      'ntfy',
      'oci',
      'plane',
      'portainer',
      'slack',
      'smtp',
      'telegram',
      'vault',
      'webhook',
      'webpush',
    ]);
    const reg = registerMasterBuiltins({
      env: { ...env, dataDir: tempDir(), gitBaseUrl: 'http://127.0.0.1:3100' },
      vault: undefined,
      processEnv: {},
    });
    expect(reg.names('adapter').sort()).toEqual([
      'bitbucket',
      'discord',
      'docker',
      'dockerhub',
      'forgejo',
      'ghcr',
      'gitea',
      'github',
      'gitlab',
      'harbor',
      'jira',
      'kubernetes',
      'matrix',
      'ntfy',
      'oci',
      'plane',
      'portainer',
      'slack',
      'smtp',
      'telegram',
      'vault',
      'vibemachine',
      'webhook',
      'webpush',
    ]);
    const facet = reg.require('adapter', 'vibemachine').facets?.git;
    expect(facet?.(vaultBackedConfig({ ...cfgBase, vault: undefined }))).toBe(reg.require('git', 'builtin'));
    // A provider registered in place of the built-in one later is what the adapter uses.
    const replacement = builtin(join(tempDir(), 'git'));
    reg.register('git', Object.assign(replacement, { name: 'builtin' }), { replace: true });
    expect(facet?.(vaultBackedConfig({ ...cfgBase, vault: undefined }))).toBe(replacement);
  });

  it('builds added GitHub hosts through the github adapter facet, the token read on every call (VM-830)', async () => {
    let token = 'gh-first-token';
    const auth: string[] = [];
    const fetchFn = (url: string, init: RequestInit) => {
      auth.push(String((init.headers as Record<string, string>).authorization ?? ''));
      const body = url.endsWith('/user') ? { login: 'octo' } : {};
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    };
    const reg = new ExtensionRegistry().register('adapter', new GitHubIntegrationAdapter({ fetch: fetchFn }));
    registerMasterBuiltins({ env, vault: undefined, registry: reg, processEnv: {} });
    const db = memoryDb();
    const service = new IntegrationService({
      repos: db.repos,
      registry: reg,
      vault: { get: () => undefined, reveal: () => token } as never,
    });
    service.create(
      { name: 'gh', provider: 'github', url: 'https://github.com', auth: { method: 'token', secret: 'GH' } },
      'owner',
    );
    const gh = service.integrationGit('gh')!;
    expect((await gh.check()).ok).toBe(true);
    token = 'gh-rotated-token';
    await gh.check();
    expect(new Set(auth)).toEqual(new Set(['Bearer gh-first-token', 'Bearer gh-rotated-token']));
    db.close();
  });

  it('builds Gitea through the adapter facet, reading the token from the vault on every call', async () => {
    let token = 'first-token-value';
    const auth: string[] = [];
    const urls: string[] = [];
    const fetchFn = (url: string, init: RequestInit) => {
      urls.push(url);
      auth.push(String((init.headers as Record<string, string>).authorization ?? ''));
      const body = url.endsWith('/version') ? { version: '1.22.6' } : { login: 'vibem-admin', is_admin: true };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    };
    // A pre-filled registry wins over the built-in adapter: this one answers from the fetch above.
    const reg = new ExtensionRegistry().register('adapter', new GiteaIntegrationAdapter({ fetch: fetchFn }));
    registerMasterBuiltins({ env, vault: { reveal: () => token }, registry: reg, processEnv: {} });
    // The env Gitea is the facet's provider.
    const envGit = reg.require('git', 'gitea');
    expect((await envGit.check()).ok).toBe(true);
    expect(urls[0]).toBe('http://gitea.invalid:3000/api/v1/version');
    token = 'rotated-token-value';
    await envGit.check();
    expect(new Set(auth)).toEqual(new Set(['token first-token-value', 'token rotated-token-value']));
    // An added instance (decision 59) goes the same way.
    auth.length = 0;
    const added = giteaFactory(
      { reveal: () => 'added-token' },
      reg,
    )({ url: 'http://g2.invalid', owner: null, tokenSecret: 'X' });
    await added.check();
    expect(new Set(auth)).toEqual(new Set(['token added-token']));
    // Secrets of a vault-backed config are read on access and never throw.
    const cfg = vaultBackedConfig({ ...cfgBase, secretName: 'T', vault: { reveal: () => token } });
    expect(cfg.auth.secret).toBe('rotated-token-value');
    token = 'third';
    expect(cfg.auth.secret).toBe('third');
    expect(vaultBackedConfig({ ...cfgBase, secretName: 'T', vault: undefined }).auth.secret).toBeNull();
    const throwing = {
      reveal: (): string => {
        throw new Error('vault secret T not found');
      },
    };
    expect(vaultBackedConfig({ ...cfgBase, secretName: 'T', vault: throwing }).auth.secret).toBeNull();
  });
});

const cfgBase = {
  name: 'builtin',
  provider: 'vibemachine',
  kinds: ['git'] as const,
  url: null,
  settings: {},
  secretName: null,
};
