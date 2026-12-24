import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { heldLine, secretNeedsKey } from './ProjectSecretNeeds.js';

describe('heldLine (VM-1518)', () => {
  it('counts missing secrets and git providers', () => {
    const s = (kind: 'secret' | 'git_provider') => ({ name: 'X', kind, where: [] });
    expect(heldLine({ missing: [s('secret')] })).toBe('Runs are held: 1 secret is missing on this master.');
    expect(heldLine({ missing: [s('secret'), s('secret'), s('git_provider')] })).toBe(
      'Runs are held: 2 secrets and the git provider are missing on this master.',
    );
    expect(heldLine({ missing: [s('git_provider')] })).toBe(
      'Runs are held: the git provider is missing on this master.',
    );
  });
});

it('the banner goes stale with the vault: refreshing `secrets` refreshes it, also without live events (VM-2559)', async () => {
  const client = new QueryClient();
  client.setQueryData(secretNeedsKey('p1'), { missing: [], hold: null });
  await client.invalidateQueries({ queryKey: ['secrets'] });
  expect(client.getQueryState(secretNeedsKey('p1'))?.isInvalidated).toBe(true);
});
