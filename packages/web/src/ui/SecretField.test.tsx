// SecretField (inline secrets, task VM-66): paste a value (default) or pick an existing secret; an edit form shows
// where the current value is stored and who uses it.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { GitProviderEntry, Secret } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ownedSecret } from '../pages/settings/GitSettings.js';
import { usedBy } from '../pages/settings/VaultSettings.js';
import { externalRefOf, SecretField, usedByText } from './SecretField.js';
import { SECRETS_KEY } from '../pages/settings/queryKeys.js';

const now = new Date().toISOString();
const secrets = [
  {
    name: 'GITEA_TOKEN_GITEA_LAN',
    version: 2,
    project_ids: [],
    created_for: 'git_provider:gitea-home',
    used_by: [{ kind: 'git_provider', id: 'gitea-home', label: 'git provider gitea-home' }],
    created_at: now,
    updated_at: now,
  },
  {
    name: 'SHARED',
    version: 1,
    project_ids: [],
    created_for: null,
    used_by: [],
    created_at: now,
    updated_at: now,
  },
] as Secret[];

function render(el: React.ReactElement) {
  const qc = new QueryClient();
  qc.setQueryData(SECRETS_KEY, secrets);
  return renderToString(<QueryClientProvider client={qc}>{el}</QueryClientProvider>);
}

describe('SecretField (task VM-66)', () => {
  it('a new field defaults to a password-style "Paste value" input', () => {
    const html = render(<SecretField label="Admin token" value={null} onChange={() => {}} placeholder="Paste it" />);
    expect(html).toContain('Paste value');
    expect(html).toContain('Use existing secret');
    expect(html).toContain('type="password"');
    expect(html).toContain('placeholder="Paste it"');
    expect(html).toContain('Stored encrypted in the vault for you');
    expect(html).not.toContain('Stored in vault as');
  });

  it('an edit form shows "Stored in vault as X · used by Y" and offers replacing the value', () => {
    const html = render(
      <SecretField label="Admin token" current="GITEA_TOKEN_GITEA_LAN" value={null} onChange={() => {}} />,
    );
    expect(html).toContain('Stored in vault as <span class="font-mono text-tx">GITEA_TOKEN_GITEA_LAN</span>');
    expect(html).toContain(' · used by git provider gitea-home');
    expect(html).toContain('Paste a new value to replace it');
    expect(html).toContain('Leave empty to keep the stored value.');
    // A pasted value is never rendered back into the page as text other than the input's own value.
    const typed = render(
      <SecretField label="Admin token" current="SHARED" value={{ value: 'tok-123' }} onChange={() => {}} />,
    );
    expect(typed).toContain('SHARED was created by hand: the new value is stored as a new vault secret.');
    const rotate = render(
      <SecretField label="Admin token" current="GITEA_TOKEN_GITEA_LAN" value={{ value: 'x' }} onChange={() => {}} />,
    );
    expect(rotate).toContain('Saving replaces the value of GITEA_TOKEN_GITEA_LAN (rotation).');
  });

  it('usedByText / usedBy prefer the master list; ownedSecret only for an auto-created, otherwise unused secret', () => {
    expect(usedByText(secrets[0])).toBe('git provider gitea-home');
    expect(usedBy(secrets[0]!, [{ name: 'acc', secret: 'GITEA_TOKEN_GITEA_LAN' }])).toEqual([
      'git provider gitea-home',
    ]);
    expect(usedBy({ name: 'OLD' }, [{ name: 'acc', secret: 'OLD' }])).toEqual(['account acc']);
    const entry = { name: 'gitea-home', token_secret: 'GITEA_TOKEN_GITEA_LAN' } as GitProviderEntry;
    expect(ownedSecret(entry, secrets)).toBe('GITEA_TOKEN_GITEA_LAN');
    expect(ownedSecret({ ...entry, token_secret: 'SHARED' }, secrets)).toBeNull();
    expect(ownedSecret({ ...entry, name: 'other' }, secrets)).toBeNull();
    const shared = secrets.map((s) =>
      s.name === 'GITEA_TOKEN_GITEA_LAN'
        ? { ...s, used_by: [...s.used_by!, { kind: 'account', id: 'a', label: 'account a' }] }
        : s,
    );
    expect(ownedSecret(entry, shared)).toBeNull();
  });
});

describe('SecretField: the vault list of "Use existing secret" (VM-2554)', () => {
  const picker = async (list: Secret[] | Error | undefined) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
    if (list instanceof Error)
      await qc.prefetchQuery({ queryKey: SECRETS_KEY, queryFn: () => Promise.reject(list), retry: false });
    else if (list) qc.setQueryData(SECRETS_KEY, list);
    return renderToString(
      <QueryClientProvider client={qc}>
        <SecretField label="Credential" value={null} onChange={() => {}} initialMode="existing" />
      </QueryClientProvider>,
    );
  };

  it('a list that could not be read shows the error with Retry, not an empty vault', async () => {
    const html = await picker(new Error('boom'));
    expect(html).toContain('Could not load the vault secrets: Boom.');
    expect(html).toContain('Retry');
    expect(html).not.toContain('The vault is empty');
  });

  it('says loading, empty or lists the secrets otherwise', async () => {
    expect(await picker(undefined)).toContain('Loading…');
    expect(await picker([])).toContain('The vault is empty');
    const html = await picker(secrets);
    expect(html).toContain('SHARED');
    expect(html).not.toContain('load-error');
  });
});

describe('SecretField: a ref into a secrets integration (VM-1194)', () => {
  it('offers "Secrets integration" only with sources', () => {
    const plain = render(<SecretField label="Token" value={null} onChange={() => {}} />);
    expect(plain).not.toContain('Secrets integration');
    const none = render(<SecretField label="Token" value={null} onChange={() => {}} external={[]} />);
    expect(none).not.toContain('Secrets integration');
    const offered = render(<SecretField label="Token" value={null} onChange={() => {}} external={['vault-main']} />);
    expect(offered).toContain('Secrets integration');
    // A new field still starts with "Paste value".
    expect(offered).toContain('type="password"');
    expect(offered).not.toContain('data-testid="secret-external"');
  });

  it('an edit of a stored ref opens on it: where it is read, the integration and mount/path#key prefilled', () => {
    const html = render(
      <SecretField
        label="Token"
        current="vault-main:kv/vibem/github#token"
        value={null}
        onChange={() => {}}
        external={['vault-dev']}
      />,
    );
    expect(html).toContain('Read from <span class="font-mono text-tx">vault-main</span>');
    expect(html).not.toContain('Stored in vault as');
    expect(html).not.toContain('missing from the vault');
    expect(html).toContain('data-testid="secret-external"');
    // The stored ref's integration is listed even when it is no longer a source (disabled since).
    expect(html).toMatch(/<option value="vault-main" selected="">vault-main<\/option>/);
    expect(html).toContain('<option value="vault-dev">vault-dev</option>');
    expect(html).toContain('value="kv/vibem/github#token"');
    expect(html).toContain('only the reference is kept here');
  });

  it('a stored ref without the option (a field that does not take refs) shows where it is read, in paste mode', () => {
    const html = render(
      <SecretField label="Token" current="vault-main:kv/a#b" value={{ value: 'x' }} onChange={() => {}} />,
    );
    expect(html).toContain('Read from');
    expect(html).toContain('The new value is stored in the vault instead of reading it from vault-main.');
  });

  it('externalRefOf builds the ref and says what is wrong', () => {
    expect(externalRefOf('vault-main', ' kv/vibem/github#token ')).toEqual({
      ref: 'vault-main:kv/vibem/github#token',
      problem: null,
    });
    expect(externalRefOf('vault-main', '')).toEqual({ ref: null, problem: null });
    expect(externalRefOf('', 'kv/a#b').problem).toBe('Pick a secrets integration.');
    for (const bad of ['kv/a', 'kv#key', 'kv/../x#k', 'kv/a b#k']) {
      expect(externalRefOf('vault-main', bad)).toEqual({
        ref: null,
        problem: 'Expected mount/path#key, e.g. kv/vibem/github#token.',
      });
    }
  });
});
