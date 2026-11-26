/**
 * `GET /git/provider` and `POST /git/test` (SPEC §17.33, task 324): what the master's git provider can do, and a
 * connection test for a generic http(s) remote with an optional vault credential (owner only — it reveals whether a
 * secret opens a remote, never the secret).
 */
import { resolveConfig, routes, type ConfigOverrides, type GitProvider } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { gitLsRemote, type LsRemote } from '../git/poll.js';
import { parseCredential } from '../git/remote-creds.js';
import { DEPLOY_KEY_SECRET_PREFIX } from '../git/ssh.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** Branch names a test answer lists. */
const TEST_BRANCHES_MAX = 50;

export interface GitRouteDeps {
  git: GitProvider;
  repos: Pick<Repositories, 'config'>;
  vault?: { get(name: string): unknown; reveal(name: string): string };
  lsRemote?: LsRemote;
}

export function registerGitRoutes(api: FastifyInstance, deps: RegisterDeps, git: GitRouteDeps): void {
  registerRoute(api, routes.getGitProvider, deps, async () => {
    const status = await git.git.check();
    const caps = git.git.capabilities;
    const global = git.repos.config.get()?.data as ConfigOverrides | undefined;
    let poll = 5;
    try {
      poll = resolveConfig(global ? { global } : {}).config.git.poll_minutes;
    } catch {
      // invalid global config: report the default
    }
    return {
      kind: git.git.name,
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
        // The built-in provider sees pushes in its own hooks, Gitea sends webhooks; generic remotes are polled.
        push_events: git.git.name === 'builtin' || git.git.name === 'gitea',
      },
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
      if (body.credential.startsWith(DEPLOY_KEY_SECRET_PREFIX)) {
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
