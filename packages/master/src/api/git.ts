/**
 * `GET /git/provider` and `POST /git/test` (SPEC §17.33, task 324): what the master's git provider can do, and a
 * connection test for a generic http(s) remote with an optional vault credential (owner only — it reveals whether a
 * secret opens a remote, never the secret).
 */
import {
  filtersOf,
  resolveConfig,
  routes,
  type ConfigOverrides,
  type GitProvider,
  type GitProviderEntry,
} from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { gitLsRemote, type LsRemote } from '../git/poll.js';
import { parseCredential } from '../git/remote-creds.js';
import { isDeployKeySecret } from '../git/ssh.js';
import { pushEvents, type GitProviderService } from '../git/providers.js';
import { actorOf } from './actor.js';
import { ownerOnlyFields, permissionOpens } from './owner-only.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** Branch names a test answer lists. */
const TEST_BRANCHES_MAX = 50;

export interface GitRouteDeps {
  git: GitProvider;
  /** Configured providers (decision 59, task 411); absent = `git` is the only one (tests, embedders). */
  providers?: GitProviderService;
  repos: Pick<Repositories, 'config'>;
  vault?: { get(name: string): unknown; reveal(name: string): string };
  lsRemote?: LsRemote;
}

export function registerGitRoutes(api: FastifyInstance, deps: RegisterDeps, git: GitRouteDeps): void {
  const pollMinutes = () => {
    const global = git.repos.config.get()?.data as ConfigOverrides | undefined;
    try {
      return resolveConfig(global ? { global } : {}).config.git.poll_minutes;
    } catch {
      return 5; // invalid global config: report the default
    }
  };
  const fixed = () => new HttpError(409, 'conflict', 'git providers are fixed by this master (no provider registry)');

  registerRoute(api, routes.listGitProviders, deps, ({ query, principal }) =>
    pageList(git.providers ? git.providers.list() : [fixedEntry(git.git)], query, principal, {
      filters: filtersOf(routes.listGitProviders),
      sort: (p) => [p.created_at, p.name],
    }),
  );
  registerRoute(api, routes.addGitProvider, deps, ({ body, principal }) => {
    if (!git.providers) throw fixed();
    return git.providers.create(body, actorOf(principal));
  });
  registerRoute(api, routes.patchGitProvider, deps, ({ params, body, ifMatch, principal, request }) => {
    if (!git.providers) throw fixed();
    // The global controller renames, re-owns, tests and picks the default (task VM-346); pointing the admin token at
    // another URL or another secret could hand a credential to any host, so that stays the owner's — unless a config
    // layer explicitly allows the role `integrations.edit` (VM-917).
    if (principal?.grant.kind !== 'owner') {
      ownerOnlyFields(body, ['url', 'token_secret'], permissionOpens(request, 'integrations.edit'));
    }
    return git.providers.patch(params.name, body, ifMatch, actorOf(principal));
  });
  registerRoute(api, routes.deleteGitProvider, deps, ({ params, query, principal, request }) => {
    if (!git.providers) throw fixed();
    if (principal?.grant.kind !== 'owner' && query.delete_secret === true) {
      ownerOnlyFields(query, ['delete_secret'], permissionOpens(request, 'secrets.write'));
    }
    return git.providers.delete(params.name, actorOf(principal), { deleteSecret: query.delete_secret === true });
  });
  registerRoute(api, routes.setDefaultGitProvider, deps, ({ params, principal }) => {
    if (!git.providers) throw fixed();
    return git.providers.setDefault(params.name, actorOf(principal));
  });
  registerRoute(api, routes.testGitProvider, deps, async ({ params }) => {
    if (!git.providers) throw fixed();
    return { ...(await git.providers.check(params.name)), poll_minutes: pollMinutes() };
  });

  registerRoute(api, routes.getGitProvider, deps, async () => {
    const provider = git.providers?.default() ?? git.git;
    const status = await provider.check();
    git.providers?.noteCheck(git.providers.defaultName(), status);
    const caps = provider.capabilities;
    const poll = pollMinutes();
    return {
      kind: provider.name,
      ok: status.ok,
      url: status.url ?? null,
      owner: status.owner ?? null,
      version: status.version ?? null,
      error: status.error ?? null,
      capabilities: {
        repos: caps.repos,
        scoped_tokens: caps.scopedTokens,
        pull_requests: caps.pullRequests,
        branch_protection: caps.branchProtection ?? false,
        merge: caps.merge ?? false,
        push_events: pushEvents(provider.name),
      },
      ...(status.mode ? { mode: status.mode } : {}),
      ...(status.mode || status.degraded?.length ? { degraded: status.degraded ?? [] } : {}),
      ...(status.permissions ? { permissions: status.permissions } : {}),
      ...(status.app_events ? { app_events: status.app_events } : {}),
      ...(status.permissions_note ? { permissions_note: status.permissions_note } : {}),
      poll_minutes: poll,
    };
  });

  registerRoute(api, routes.testGitRemote, deps, async ({ body }) => {
    if (!/^https?:\/\//i.test(body.remote)) {
      throw new HttpError(
        400,
        'validation_failed',
        "only http(s) remotes are tested here; ssh remotes are checked on a project's first run with its deploy key",
      );
    }
    let credential = { username: '', password: '' };
    if (body.credential) {
      if (isDeployKeySecret(body.credential)) {
        throw new HttpError(400, 'validation_failed', `${body.credential} is a deploy key, not an http credential`);
      }
      if (!git.vault?.get(body.credential)) throw HttpError.notFound(`secret ${body.credential} not found`);
      credential = parseCredential(git.vault.reveal(body.credential));
    }
    try {
      const heads = await (git.lsRemote ?? gitLsRemote)(body.remote, credential);
      const names = Object.keys(heads).sort();
      return { ok: true, branches: names.slice(0, TEST_BRANCHES_MAX), heads: names.length, error: null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // git's message, without anything that looks like the credential.
      const safe = credential.password ? msg.split(credential.password).join('***') : msg;
      return { ok: false, branches: [], heads: 0, error: safe };
    }
  });
}

/** The one provider of a master without a registry, as a list entry. */
function fixedEntry(git: GitProvider): GitProviderEntry {
  const caps = git.capabilities;
  const kind = (['builtin', 'gitea', 'github', 'gitlab'] as const).find((k) => k === git.name) ?? 'none';
  const at = new Date(0).toISOString();
  return {
    name: git.name,
    version: 1,
    kind,
    url: git.url ?? null,
    owner: null,
    token_secret: null,
    is_default: true,
    env: true,
    projects: 0,
    capabilities: {
      repos: caps.repos,
      scoped_tokens: caps.scopedTokens,
      pull_requests: caps.pullRequests,
      branch_protection: caps.branchProtection ?? false,
      merge: caps.merge ?? false,
      push_events: kind !== 'none',
    },
    error: null,
    last_check: null,
    created_at: at,
    updated_at: at,
  };
}
