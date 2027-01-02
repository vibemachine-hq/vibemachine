// "Move to another provider…" (VM-2832): no provider to move to, the check per repo, what blocks, refused and failed.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { GitProviderEntry, Project, ProjectGitProviderMoveResult } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../../auth/AuthGate.js';
import {
  connectRepo,
  MoveProvider,
  MoveProviderView,
  movesSomething,
  moveTargets,
  providerLabel,
} from './MoveProvider.js';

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
        connecting={null}
        onConnect={() => undefined}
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

  it("leaves out a host that is off, except the project's own (VM-3178)", () => {
    const off = { ...provider('codeberg', 'forgejo'), error: 'the integration is disabled' } as GitProviderEntry;
    expect(moveTargets([...PROVIDERS, off], 'builtin').map((g) => g.name)).toEqual(['work', 'builtin']);
    expect(moveTargets([...PROVIDERS, off], 'codeberg').map((g) => g.name)).toEqual(['builtin', 'work', 'codeberg']);
  });

  it("says that a repo's own credential is taken off (VM-3178)", () => {
    const html = view({
      result: result({
        repos: [
          {
            ...repo,
            name: 'app',
            hosted: true,
            provider_access: true,
            provider_access_before: false,
            credential_removed: 'FORGEJO_TOKEN',
          },
        ],
      }),
    });
    expect(html).toContain('own credential FORGEJO_TOKEN, which stays in the vault');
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
    expect(html).toMatch(/role="alert"[^>]*>infra is not on work \(GitHub\): nothing can be moved yet\./);
    expect(html).toContain('is not on work (GitHub): blocks the move');
    expect(html).toContain('is on work (GitHub)');
    expect(html).toContain('loses the provider&#x27;s access');
    expect(html).toContain('keeps its own address and credential');
    expect(html).toContain('drops 2 pull request and issue links');
    expect(html).not.toContain('Every repo is ready.');
    expect(view({ result: result({}) })).toContain('Every repo is ready.');
  });

  it('says which repo stays without access and offers to connect it (VM-2856, VM-2962, VM-3021)', () => {
    const lib = { ...repo, name: 'lib', hosted: true, provider_access_before: false, remote_trusted: false };
    const app = { ...repo, name: 'app', hosted: true, provider_access_before: true, provider_access: true };
    const html = view({ result: result({ repos: [app, lib], project: { slug: 'shop' } as unknown as Project }) });
    expect(html).toMatch(/role="status"[^>]*>The project can move, but lib stays without access to work \(GitHub\)\./);
    expect(html).not.toContain('Every repo is ready.');
    expect(html).toContain('is on work (GitHub), but gets no access: you did not set its remote.');
    // The address is in sight beside the button; the command is an expert hint with a Copy button.
    expect(html).toMatch(/<button[^>]*aria-label="Connect lib"/);
    expect(html).not.toContain('Connect app');
    const command = `vibem repo set lib --project shop --remote ${repo.remote}`;
    expect(html).toMatch(new RegExp(`<code[^>]*>${command}</code>`));
    expect(html).toContain(`aria-label="Copy ${command}"`);
    expect(html.match(new RegExp(`>${repo.remote}<`, 'g'))).toHaveLength(2);
    // A blocked move says so first.
    const infra = { ...repo, name: 'infra', hosted: false, provider_access_before: true };
    const blocked = view({ result: result({ repos: [lib, infra], blocking: ['infra'] }) });
    expect(blocked).toContain('nothing can be moved yet.');
    expect(blocked).not.toContain('The project can move');
  });

  it('on its own provider: nothing to move, but a repo without access can still be connected (VM-3021)', () => {
    const lib = { ...repo, name: 'lib', hosted: true, provider_access_before: false, remote_trusted: false };
    const own = (r: typeof lib | (typeof lib & { provider_access: true })) => result({ from: 'work', repos: [r] });
    expect(movesSomething(own(lib))).toBe(false);
    const html = view({ result: own(lib) });
    expect(html).toContain('lib has no access to work (GitHub).');
    expect(html).toContain('aria-label="Connect lib"');
    // Connected: it had its access before this check.
    const done = own({ ...lib, provider_access: true, provider_access_before: true, remote_trusted: true });
    expect(view({ result: done })).toContain('there is nothing to move or connect.');
    // A repo that would get its access by the move.
    expect(movesSomething(own({ ...lib, provider_access: true, remote_trusted: true }))).toBe(true);
  });

  it('on its own provider: no steps to do by hand, it says what Check and Connect do (VM-3044)', () => {
    const html = view({ to: 'builtin' });
    expect(html).toContain('The project is on Built-in already, so nothing is moved.');
    expect(html).not.toMatch(/by hand first|git clone --mirror|New provider|missing on the new provider/);
    expect(view()).toMatch(/New provider[^]*by hand first/);
    const lib = { ...repo, name: 'lib', hosted: true, provider_access_before: false, provider_access: true };
    const gains = view({ to: 'builtin', result: result({ to: 'builtin', repos: [lib] }) });
    expect(gains).toContain('Connect repos gives access to those without it.');
  });

  it('the check names the provider like the select does, not by its key (VM-3052)', () => {
    const own = (over: object) => {
      const app = { ...repo, name: 'app', hosted: true, provider_access_before: false, remote_trusted: true, ...over };
      return view({ to: 'builtin', result: result({ to: 'builtin', repos: [app] }) });
    };
    const done = own({});
    expect(done).toContain('The project is on Built-in already: there is nothing to move or connect.');
    expect(done).toContain('<span>is on Built-in</span>');
    const untrusted = own({ remote_trusted: false });
    expect(untrusted).toContain('app has no access to Built-in.');
    expect(untrusted).toContain('is on Built-in, but gets no access');
    for (const html of [done, untrusted]) expect(html).not.toMatch(/(on|to) builtin/);
  });

  it('Connect sends the address the check showed, and refuses another one (VM-3021)', async () => {
    const row = { id: 'r1', name: 'lib', remote: repo.remote, version: 4 };
    const sent: unknown[][] = [];
    const ops = (now: object, fail?: Error) =>
      ({
        getRepo: () => Promise.resolve(now),
        updateRepo: (...args: unknown[]) => {
          sent.push(args);
          return fail ? Promise.reject(fail) : Promise.resolve(now);
        },
      }) as unknown as Parameters<typeof connectRepo>[2];
    await connectRepo('p', row, ops(row));
    expect(sent).toEqual([[{ params: { id: 'p', repo: 'r1' }, body: { remote: repo.remote } }, { ifVersion: 4 }]]);
    const moved = { ...row, remote: 'https://git.example.com/other/app.git' };
    await expect(connectRepo('p', row, ops(moved))).rejects.toThrow('changed since the check');
    expect(sent).toHaveLength(1);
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
