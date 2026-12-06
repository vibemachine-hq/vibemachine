// Integration adapter contract (SPEC §17.44.9 item 1, task VM-822): the fake adapter passes the shared suite in the
// normal gate, and the suite's own checks catch a leaking or malformed adapter.
import type { IntegrationAdapter, IntegrationConfig } from '@vibem/shared';
import { FakeIntegrationAdapter } from '@vibem/shared/testing';
import { describe, expect, it } from 'vitest';
import {
  capabilityProblems,
  contractConfig,
  credentialLeaks,
  describeIntegrationAdapterContract,
  errorProblems,
  staticProblems,
} from '../../test/integration-contract.js';

const TOKEN = 'fake-contract-token-0001';

for (const kinds of [['git', 'tracker'], ['registry'], ['notify'], ['mcp']] as const) {
  describeIntegrationAdapterContract(`fake (${kinds.join('+')})`, {
    setup(scenario) {
      const adapter = new FakeIntegrationAdapter('fake', kinds);
      adapter.acceptSecret = TOKEN;
      const config = contractConfig(adapter, TOKEN, { auth: { username: 'contract-user' } });
      switch (scenario) {
        case 'ok':
          return { adapter, config };
        case 'missing_scopes': {
          if (kinds[0] === 'mcp') return null; // no capabilities to miss
          const capability = adapter.kinds.includes('git')
            ? 'pull_requests'
            : adapter.kinds[0] === 'registry'
              ? 'registry.push'
              : 'send';
          adapter.missing = { [capability]: ['write:pulls'] };
          return { adapter, config, missing: { capability, scopes: ['write:pulls'] } };
        }
        case 'unreachable':
          adapter.failWith = 'connection refused';
          return { adapter, config };
        case 'unauthorized':
          return { adapter, config: { ...config, auth: { ...config.auth, secret: 'revoked-token-0002' } } };
      }
    },
  });
}

describe('contract checks catch broken adapters (VM-822)', () => {
  const cfg: IntegrationConfig = contractConfig({ name: 'leaky', kinds: ['git'] }, 's3cret-value', {
    auth: { method: 'basic', username: 'bob', extra: { webhook: 'hook-secret-1' } },
  });

  it('finds a credential in plain, URL-encoded, base64 and Basic forms, masked', () => {
    expect(credentialLeaks('error: token s3cret-value rejected', cfg)).toEqual(['s3… (12 chars)']);
    expect(
      credentialLeaks(`Authorization: Basic ${Buffer.from('bob:s3cret-value').toString('base64')}`, cfg),
    ).toHaveLength(1);
    expect(credentialLeaks('signed with hook-secret-1', cfg)).toHaveLength(1);
    expect(credentialLeaks('all fine', cfg)).toEqual([]);
    expect(credentialLeaks('x', contractConfig({ name: 'x', kinds: ['git'] }, ''))).toEqual([]);
  });

  it('a leaking adapter fails the leak check', async () => {
    const adapter = new FakeIntegrationAdapter('leaky', ['git']);
    adapter.failWith = `401 for https://bob:s3cret-value@git.example.com`; // secret-scan: allow (fake)
    const r = await adapter.test(cfg);
    expect(credentialLeaks(JSON.stringify(r), cfg)).not.toEqual([]);
  });

  it('flags capabilities outside the kinds, duplicates and ok-with-missing-scopes', () => {
    const adapter = new FakeIntegrationAdapter('fake', ['registry']);
    expect(
      capabilityProblems(adapter, [
        { name: 'registry.pull', ok: true, missing_scopes: [], detail: null },
        { name: 'registry.pull', ok: true, missing_scopes: [], detail: null },
        { name: 'pull_requests', ok: true, missing_scopes: [], detail: null },
        { name: 'registry.push', ok: true, missing_scopes: ['write:packages'], detail: null },
      ]),
    ).toEqual([
      'capability registry.pull listed twice',
      'capability pull_requests is not one of its kinds (registry)',
      'capability registry.push is ok but lists missing scopes',
    ]);
  });

  it('flags empty, HTML and stack-trace errors', () => {
    expect(errorProblems('connection refused')).toEqual([]);
    expect(errorProblems('')).toEqual(['no error text']);
    expect(errorProblems(null)).toEqual(['no error text']);
    expect(errorProblems('<!DOCTYPE html><html><body>502</body></html>')).toEqual(['error carries an HTML page']);
    expect(errorProblems('Error: boom\n    at fetch (file.js:1:2)')).toEqual(['error carries a stack trace']);
    expect(errorProblems('x'.repeat(1001))).toEqual(['error is 1001 characters (max 1000)']);
  });

  it('flags a malformed static description', () => {
    const bad = {
      name: 'Bad Name',
      kinds: ['nope'],
      authMethods: [],
      capabilities: {},
      presets: [
        { id: 'a', label: 'A', url: 'ftp://x' },
        { id: 'a', label: 'A2' },
      ],
    } as unknown as IntegrationAdapter;
    expect(staticProblems(bad)).toEqual([
      'name "Bad Name" is not a provider slug',
      'unknown kind nope',
      'no auth methods',
      'capabilities.dryRun is not a boolean',
      'duplicate preset ids',
      'preset a: url is not http(s)',
    ]);
    expect(staticProblems(new FakeIntegrationAdapter())).toEqual([]);
  });
});
