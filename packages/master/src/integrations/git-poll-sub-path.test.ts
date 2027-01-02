// VM-2461 (found by VM-2222): a Gitea, Forgejo or GitLab served below a path (`https://host/git`, Gitea ROOT_URL, GitLab
// relative_url_root) is never polled: the poller takes the whole path of the clone URL as the repo's name and asks for
// `/git/api/v1/repos/git/acme/app/...`. The 404 ends the pass, so outside pushes and issue changes are missed.
// Expected: SPEC §17.44.3 "Events" (VM-859); the providers themselves keep the path (GiteaProvider: `<url>/api/v1`, repo
// = owner and last segment), so everything else works there.
import { ExtensionRegistry } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { GiteaProvider } from '../git/gitea.js';
import { GitLabProvider } from '../git/gitlab.js';
import { providerRepoName } from '../git/protect.js';
import { IntegrationPoller } from './git-poll.js';
import { IntegrationService } from './service.js';
import { Redactor } from '../redact.js';
import { InlineSecrets, SecretVault } from '../secrets/index.js';
import { memoryDb } from '../../test/db.js';

const sha = (c: string) => c.repeat(40);
let clock: number;
let mdb: MasterDatabase;
let main: string;

beforeEach(() => {
  clock = Date.parse('2026-11-24T12:00:00Z');
  mdb = memoryDb(clock);
  main = sha('a');
});
afterEach(() => mdb.close());

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** One server at `base` with the repo acme/app: what the provider and the poller ask of it. */
const server = (provider: 'gitea' | 'gitlab', base: string) => async (url: string) => {
  const u = new URL(url);
  const root = new URL(base).pathname.replace(/\/$/, '');
  if (!u.pathname.startsWith(`${root}/api/`)) return json({ message: 'not found' }, 404);
  const p = decodeURIComponent(u.pathname.slice(root.length));
  if (provider === 'gitea') {
    if (p === '/api/v1/orgs/acme') return json({ username: 'acme' });
    if (p === '/api/v1/repos/acme/app') {
      const clone_url = `${base}/acme/app.git`;
      return json({ name: 'app', full_name: 'acme/app', owner: { login: 'acme' }, clone_url, default_branch: 'main' });
    }
    if (p === '/api/v1/repos/acme/app/branches') return json([{ name: 'main', commit: { id: main } }]);
    if (/^\/api\/v1\/repos\/acme\/app\/(pulls|issues)$/.test(p)) return json([]);
  } else {
    if (p === '/api/v4/namespaces/acme') return json({ id: 1, kind: 'group', full_path: 'acme', path: 'acme' });
    if (p === '/api/v4/projects/acme/app') {
      const http_url_to_repo = `${base}/acme/app.git`;
      return json({ id: 1, path: 'app', path_with_namespace: 'acme/app', http_url_to_repo, default_branch: 'main' });
    }
    if (p === '/api/v4/projects/acme/app/repository/branches') return json([{ name: 'main', commit: { id: main } }]);
    if (/^\/api\/v4\/projects\/acme\/app\/(merge_requests|issues)$/.test(p)) return json([]);
  }
  return json({ message: 'not found' }, 404);
};

/** `own`: clone URLs are on the integration's address, whatever the server gives (VM-3182). */
async function outsidePush(provider: 'gitea' | 'gitlab', base: string, address = base, own = false) {
  const at = server(provider, base);
  // An internal address without the path reaches the same server.
  const fetch = (url: string) => at(address === base ? url : url.replace(address, base));
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction, now: () => clock });
  const vault = new SecretVault({ repos: mdb.repos, key: Buffer.alloc(32, 7), redactor: new Redactor() });
  const inline = new InlineSecrets(vault, events);
  const integrations = new IntegrationService({
    repos: mdb.repos,
    registry: new ExtensionRegistry(),
    vault,
    inline,
    events,
  });
  const secret = { value: 'fakepolltoken0000000000000000000000000' }; // secret-scan: allow (fake)
  integrations.create(
    {
      name: 'git',
      provider,
      url: address,
      auth: { method: 'token', secret },
      settings: { owner: 'acme', ...(own ? { clone_from_url: true } : {}) },
    },
    'owner',
  );
  const remote = `${own ? address : base}/acme/app.git`;
  // The provider itself knows the repo by this remote: the project may use it.
  const opts = { url: address, owner: 'acme', token: () => 't', fetch, cloneFromUrl: () => own };
  const git = provider === 'gitea' ? new GiteaProvider(opts) : new GitLabProvider(opts);
  expect(await providerRepoName(git, remote)).toBe('app');
  const project_id = mdb.repos.projects.create({ slug: 'p', name: 'P', git_provider: 'git' }).id;
  mdb.repos.repos.create({ provider_access: true, project_id, name: 'app', role: 'code', remote });
  const poller = new IntegrationPoller({ repos: mdb.repos, integrations, events, now: () => clock, fetch });
  await poller.tick();
  main = sha('b');
  clock += 2 * 3600_000;
  await poller.tick();
  return {
    pushed: mdb.repos.events.list({ type: 'repo.pushed' }).map((e) => (e.data as { branch: string }).branch),
    error: poller.view(mdb.repos.integrations.byName('git')!)!.last_error,
  };
}

for (const provider of ['gitea', 'gitlab'] as const) {
  it(`control: ${provider} at the root of its host`, async () => {
    expect(await outsidePush(provider, 'https://git.example.com')).toEqual({ pushed: ['main'], error: null });
  });
  it(`${provider} below a path is polled too`, async () => {
    expect(await outsidePush(provider, 'https://git.example.com/git')).toEqual({ pushed: ['main'], error: null });
  });
}

it('gitlab below a path with an internal address that lacks it: found by its clone URL', async () => {
  const seen = await outsidePush('gitlab', 'https://git.example.com/git', 'http://gitlab.internal:8080');
  expect(seen).toEqual({ pushed: ['main'], error: null });
});

it.each(['gitea', 'gitlab'] as const)('%s with clone URLs on its own address, below another path', async (provider) => {
  const seen = await outsidePush(provider, 'https://git.example.com', 'http://forge.internal:8080/git', true);
  expect(seen).toEqual({ pushed: ['main'], error: null });
});
