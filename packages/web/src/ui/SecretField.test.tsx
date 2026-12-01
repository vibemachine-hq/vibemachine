// SecretField (inline secrets, task VM-66): paste a value (default) or pick an existing secret; an edit form shows
// where the current value is stored and who uses it.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { GitProviderEntry, Secret } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ownedSecret } from '../pages/settings/GitSettings.js';
import { SECRETS_KEY, usedBy } from '../pages/settings/VaultSettings.js';
import { SecretField, usedByText } from './SecretField.js';

const now = new Date().toISOString();
const secrets = [
  {
    name: 'GITEA_TOKEN_GITEA_LAN',
    version: 2,
    project_ids: [],
    environment_ids: [],
    created_for: 'git_provider:gitea-home',
    used_by: [{ kind: 'git_provider', id: 'gitea-home', label: 'git provider gitea-home' }],
    created_at: now,
    updated_at: now,
  },
  {
    name: 'SHARED',
    version: 1,
    project_ids: [],
    environment_ids: [],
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
