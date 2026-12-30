/**
 * `GET /projects/:id/git-links` and `POST /projects/:id/git/sync` (SPEC §17.13, task VM-21): the pull requests
 * VibeMachine opened and the issues it synced, and a sync pass on demand (the timer runs every `git.poll_minutes`).
 */
import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { GitProvider } from '../git/provider.js';
import { remoteName, type ProviderSync } from '../git/provider-sync.js';
import { repoGit, type ProjectGit } from '../git/providers.js';
import { ensureWebhookSecret, webhookKindOf, type WebhookVault } from '../webhooks/git.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

export function registerGitLinkRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  opts: {
    repos: Pick<Repositories, 'projects' | 'gitLinks' | 'repos'>;
    sync?: ProviderSync;
    /** Webhook installation (task VM-14): the vault for the secret, the providers and the default base URL. */
    webhooks?: {
      vault: WebhookVault;
      gitFor: Pick<ProjectGit, 'forProject' | 'forRepo'>;
      baseUrl: string;
      /** Install times and deliveries per project (the integration poller, VM-2195): the ping is waited for there. */
      deliveries?: { noteInstalled(projectId: string): void; lastWebhook(projectId: string): number | undefined };
    };
    /** Clock and sleep of the ping wait (tests). */
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  },
): void {
  const project = (ref: string) => {
    const p = opts.repos.projects.resolve(ref);
    if (!p) throw HttpError.notFound('project not found');
    return p;
  };
  registerRoute(api, routes.listGitLinks, deps, ({ params, query, principal }) =>
    pageList(opts.repos.gitLinks.list({ project_id: project(params.id).id }), query, principal, {
      filters: filtersOf(routes.listGitLinks),
      sort: (l) => [l.created_at, l.id],
      order: 'desc',
    }),
  );
  registerRoute(api, routes.syncGitLinks, deps, async ({ params }) => {
    const p = project(params.id);
    if (!opts.sync) throw new HttpError(409, 'conflict', 'git provider sync is not available on this master');
    return opts.sync.syncProject(p.id);
  });
  registerRoute(api, routes.installGitWebhooks, deps, async ({ params, body }) => {
    const p = project(params.id);
    const hooks = opts.webhooks;
    if (!hooks) throw new HttpError(503, 'unavailable', 'the secrets vault is not available');
    const repos = opts.repos.repos.list(p.id);
    const git = hooks.gitFor.forProject(p.id);
    // Repos on a host of their own (VM-3117) get their hook there.
    if (!git.ensureWebhook && !repos.some((r) => r.host && repoGit(hooks.gitFor, r).ensureWebhook)) {
      throw new HttpError(409, 'conflict', `the git provider ${git.name} cannot install webhooks`);
    }
    const base = (body.base_url ?? hooks.baseUrl).replace(/\/+$/, '');
    const urlFor = (kind: string) => `${base}/api/v1/webhooks/${kind}/${encodeURIComponent(p.slug)}`;
    const url = urlFor(webhookKindOf(git.name).kind);
    const secret = ensureWebhookSecret(hooks.vault, p.id);
    const now = opts.now ?? Date.now;
    const installedAt = now();
    hooks.deliveries?.noteInstalled(p.id);
    const installed: { host: GitProvider; remote: string; url: string }[] = [];
    const out: {
      repo: string;
      status: 'created' | 'updated' | 'failed' | 'skipped';
      events: string[];
      message: string | null;
    }[] = [];
    for (const repo of repos) {
      const remote = repo.provider_access && repo.role !== 'reference' ? remoteName(repo) : null;
      if (!remote) {
        out.push({ repo: repo.name, status: 'skipped', events: [], message: 'not a repo on the git provider' });
        continue;
      }
      try {
        const host = repoGit(hooks.gitFor, repo);
        if (!host.ensureWebhook) throw new Error(`the git provider ${host.name} cannot install webhooks`);
        const { kind, events } = webhookKindOf(host.name);
        const r = await host.ensureWebhook({ repo: remote, url: urlFor(kind), secret, events });
        out.push({ repo: repo.name, status: r.status, events: r.events, message: null });
        installed.push({ host, remote, url: urlFor(kind) });
      } catch (err) {
        out.push({
          repo: repo.name,
          status: 'failed',
          events: [],
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // A harmless test delivery (VM-2195), waited for when asked: proves the git server reaches the master and signs
    // with the master's secret.
    let sent = false;
    for (const h of installed) {
      sent = (await h.host.pingWebhook?.({ repo: h.remote, url: h.url }).catch(() => false)) || sent;
    }
    const wait = (body.wait_s ?? 0) * 1000;
    let ping: 'received' | 'not_received' | 'sent' | 'not_sent' = sent ? 'sent' : 'not_sent';
    const arrived = () => (hooks.deliveries?.lastWebhook(p.id) ?? -1) >= installedAt;
    if (sent && wait > 0 && hooks.deliveries) {
      const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      while (!arrived() && now() - installedAt < wait) await sleep(250);
      ping = arrived() ? 'received' : 'not_received';
    }
    return { url, repos: out, ping };
  });
}
