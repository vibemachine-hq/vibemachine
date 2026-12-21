// SSH key field and access results (VM-2176): what an ssh remote shows before and after a key is chosen.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { RepoAccessResult } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AccessResult } from '../pages/repos/RepoAccess.js';
import { SshKeyField, SshPublicKey } from './SshKeyField.js';

const html = (node: ReactNode) =>
  renderToString(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>)
    .replace(/<!-- -->/g, '')
    .replace(/&#x27;/g, "'");

describe('SshKeyField (VM-2176)', () => {
  it('a new ssh repo opens on "Generate key pair" with the suggested vault name and warns without a key', () => {
    const out = html(
      <SshKeyField
        remote="git@github.com:acme/app.git"
        keyName="SHOP_APP_SSH"
        value={null}
        onChange={() => undefined}
        withoutKey="runs use the project deploy key."
      />,
    );
    expect(out).toContain('Generate key pair');
    expect(out).toContain('Use existing secret');
    expect(out).toContain('Paste or upload');
    expect(out).toContain('SHOP_APP_SSH');
    expect(out).toContain('data-testid="ssh-key-missing"');
    expect(out).toContain('No SSH key: runs use the project deploy key.');
  });

  it('a repo with a key shows where it is stored and no warning', () => {
    const out = html(
      <SshKeyField
        remote="git@github.com:acme/app.git"
        keyName="SHOP_APP_SSH"
        current="SHOP_APP_SSH"
        value={null}
        onChange={() => undefined}
        withoutKey="x"
      />,
    );
    expect(out).toContain('Stored in vault as');
    expect(out).not.toContain('ssh-key-missing');
  });

  it('the public key comes with Copy and the provider deploy-key page', () => {
    const gh = html(<SshPublicKey value="ssh-ed25519 AAAA k" remote="git@github.com:acme/app.git" />);
    expect(gh).toContain('Copy public key');
    expect(gh).toContain('href="https://github.com/acme/app/settings/keys"');
    expect(gh).toContain('GitHub deploy keys');
    expect(gh).toContain('write access');
    const other = html(<SshPublicKey value="ssh-ed25519 AAAA k" remote="git@git.example.com:acme/app.git" />);
    expect(other).not.toContain('href=');
  });
});

describe('AccessResult (VM-2176)', () => {
  const base: RepoAccessResult = {
    ok: true,
    remote: 'git@github.com:acme/app.git',
    transport: 'ssh',
    key: { secret: 'SHOP_APP_SSH', public_key: 'ssh-ed25519 AAAAkey', fingerprint: 'SHA256:abc' },
    heads: 3,
    error: null,
    host_key: null,
  };
  it('ok names the branches and the key', () => {
    const out = html(<AccessResult r={base} pending={false} onTrust={() => undefined} />);
    expect(out).toContain('Access ok: the remote lists 3 branches.');
    expect(out).toContain('SHOP_APP_SSH');
  });
  it('an unknown host offers its fingerprints to trust; a refused key shows its public key', () => {
    const host = html(
      <AccessResult
        r={{
          ...base,
          ok: false,
          heads: 0,
          error: { code: 'host_key_unknown', message: 'the SSH host is not trusted yet' },
          host_key: { host: 'github.com', state: 'unknown', fingerprints: ['SHA256:one', 'SHA256:two'] },
        }}
        pending={false}
        onTrust={() => undefined}
      />,
    );
    expect(host).toContain('github.com is not trusted yet');
    expect(host).toContain('aria-label="Trust SHA256:one"');
    expect(host).toContain('aria-label="Trust SHA256:two"');
    const auth = html(
      <AccessResult
        r={{ ...base, ok: false, heads: 0, error: { code: 'auth_failed', message: 'the remote refused the key' } }}
        pending={false}
        onTrust={() => undefined}
      />,
    );
    expect(auth).toContain('The remote refused the key.');
    expect(auth).toContain('ssh-ed25519 AAAAkey');
    expect(auth).toContain('https://github.com/acme/app/settings/keys');
  });
});
