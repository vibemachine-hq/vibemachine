// Delete unused secrets (VM-2836): nothing to delete, the list by name, no right, errors.
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../../auth/AuthGate.js';
import { renderBothModes, renderInMode } from '../../ui/renderModes.js';
import { DeleteUnusedDialog, deletedText, UNUSED_SECRETS_KEY, UnusedSecretsButton } from './UnusedSecrets.js';
import { Secrets } from './VaultSettings.js';
import { SECRETS_KEY } from './queryKeys.js';

const show = (names: string[], scope = 'owner') =>
  renderInMode(<UnusedSecretsButton />, 'expert', {
    seed: (c) => {
      c.setQueryData(ME_KEY, { scope });
      c.setQueryData(UNUSED_SECRETS_KEY, names);
    },
  });
const ask = (names: string[], error: unknown = null) =>
  renderInMode(
    <DeleteUnusedDialog
      names={names}
      pending={false}
      error={error}
      onConfirm={() => undefined}
      onClose={() => undefined}
    />,
    'expert',
  );

describe('Delete unused secrets…', () => {
  it('offered with the count only when there are some, to the owner', () => {
    expect(show([])).toBe('');
    expect(show(['A_1'])).toContain('Delete 1 unused secret…');
    expect(show(['A_1', 'B_2'])).toContain('Delete 2 unused secrets…');
    expect(show(['A_1'], 'controller:shop')).toBe('');
  });

  it('on the global Secrets page in expert mode, not on a project page', () => {
    const seed = {
      seed: (c: { setQueryData: (k: readonly unknown[], v: unknown) => void }) => {
        c.setQueryData(ME_KEY, { scope: 'owner' });
        c.setQueryData(SECRETS_KEY, []);
        c.setQueryData(UNUSED_SECRETS_KEY, ['A_1']);
      },
    };
    const page = renderBothModes(<Secrets />, seed);
    expect(page.expert).toContain('Delete 1 unused secret…');
    expect(page.simple).not.toContain('unused secret…');
    expect(renderInMode(<Secrets project={{ id: 'P1', slug: 'shop' }} />, 'expert', seed)).not.toContain(
      'unused secret…',
    );
  });

  it('an unreadable list says so', () => {
    const html = renderInMode(<UnusedSecretsButton />, 'expert', {
      seed: (c) => {
        c.setDefaultOptions({ queries: { retryOnMount: false } });
        c.setQueryData(ME_KEY, { scope: 'owner' });
        c.getQueryCache()
          .build(c, { queryKey: UNUSED_SECRETS_KEY })
          .setState({ status: 'error', error: new Error('no connection'), fetchStatus: 'idle' });
      },
    });
    expect(html).toContain('Unused secrets are not known');
  });

  it('the question names every secret; a refusal stays in it', () => {
    const html = ask(['GITEA_TOKEN_OLD', 'MCP_X_KEY'], new Error('the master said no'));
    for (const s of ['Delete 2 unused secrets?', 'GITEA_TOKEN_OLD', 'MCP_X_KEY']) expect(html).toContain(s);
    expect(html).toMatch(/the master said no/i);
  });

  it('says which listed one stayed', () => {
    expect(deletedText(['A'], ['A'])).toBe('Deleted 1 secret.');
    expect(deletedText(['A', 'B'], ['A'])).toBe(
      'Deleted 1 secret. Not deleted, because in use again or already gone: B.',
    );
  });
});
