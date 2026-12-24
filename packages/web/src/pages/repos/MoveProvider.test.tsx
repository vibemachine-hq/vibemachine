// "Move to another provider…" (VM-2832): no provider to move to, the check per repo, what blocks, refused and failed.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { GitProviderEntry, Project, ProjectGitProviderMoveResult } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../../auth/AuthGate.js';
import { MoveProvider, MoveProviderView, moveTargets, providerLabel } from './MoveProvider.js';

const provider = (name: string, kind = name) => ({ name, kind }) as unknown as GitProviderEntry;
const PROVIDERS = [provider('builtin'), provider('none'), provider('work', 'github')];
const repo = { remote: 'https://git.example.com/shop/app.git', provider_access: false };
const result = (over: Partial<ProjectGitProviderMoveResult>) =>
  ({
    dry_run: true,
    from: 'builtin',
    to: 'work',
    repos: [],
    blocking: [],
    links_removed: 0,
    ...over,
  }) as ProjectGitProviderMoveResult;

const view = (over: Partial<Parameters<typeof MoveProviderView>[0]> = {}) =>
  renderToString(
    <MemoryRouter>
      <MoveProviderView
        targets={moveTargets(PROVIDERS, 'builtin')}
        current="builtin"
        to="work"
        busy={false}
        result={null}
        error={null}
        onPick={() => undefined}
        {...over}
      />
    </MemoryRouter>,
  );

describe('Move to another provider (VM-2832)', () => {
  it('offers the other providers first, then its own to connect repos; never "none"', () => {
    expect(moveTargets(PROVIDERS, 'builtin').map((g) => g.name)).toEqual(['work', 'builtin']);
    expect(providerLabel(provider('work', 'github'))).toBe('work (GitHub)');
    expect(providerLabel(provider('github'))).toBe('GitHub');
    const html = view();
    expect(html).toContain('Built-in: the current one, connect its repos');
    expect(html).toContain('git clone --mirror');
  });

  it('says where to add a provider when there is no other one', () => {
    const html = view({ targets: moveTargets([provider('builtin')], 'builtin') });
    expect(html).toContain('There is no other git provider yet.');
    expect(html).toContain('href="/integrations/git"');
  });

  it('names each repo that is not there as blocking, and what becomes of the others', () => {
    const html = view({
      result: result({
        repos: [
          { ...repo, name: 'app', hosted: true, provider_access_before: true },
          { ...repo, name: 'infra', hosted: false, provider_access_before: true },
          { ...repo, name: 'docs', hosted: false, provider_access_before: true },
          { ...repo, name: 'lib', hosted: false, provider_access_before: false },
        ],
        blocking: ['infra'],
        links_removed: 2,
      }),
    });
    expect(html).toMatch(/role="alert"[^>]*>infra is not on work: nothing can be moved yet\./);
    expect(html).toContain('is not on work: blocks the move');
    expect(html).toContain('is on work');
    expect(html).toContain('loses the provider&#x27;s access');
    expect(html).toContain('keeps its own address and credential');
    expect(html).toContain('drops 2 pull request and issue links');
    expect(html).not.toContain('Every repo is ready.');
    expect(view({ result: result({}) })).toContain('Every repo is ready.');
  });

  it('says which repo stays without access and what connects it (VM-2856)', () => {
    const html = view({
      result: result({
        repos: [{ ...repo, name: 'lib', hosted: true, provider_access_before: false, remote_trusted: false }],
      }),
    });
    expect(html).toContain('is on work, but gets no access: you did not set its remote.');
    expect(html).toContain(`vibem repo set lib --remote ${repo.remote}`);
  });

  it('shows a failed check, and why someone else than the owner may not move it', () => {
    expect(view({ error: 'work could not be asked about app' })).toMatch(/role="alert"[^>]*>work could not be asked/);
    const button = (scope: string) => {
      const qc = new QueryClient();
      qc.setQueryData(ME_KEY, { scope });
      return renderToString(
        <QueryClientProvider client={qc}>
          <MoveProvider project={{ id: 'p', name: 'Shop' } as unknown as Project} />
        </QueryClientProvider>,
      );
    };
    expect(button('controller:shop')).toContain('Only the owner can do this.');
    expect(button('controller:shop')).toContain('disabled=""');
    expect(button('owner')).not.toContain('disabled=""');
  });
});
