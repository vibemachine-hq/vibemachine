/**
 * Repair of `provider_access` (task VM-1369). Before VM-1364 an owner-set remote got the project's provider access
 * whatever its host, so the provider's credential went to that host (read proxy, merge scan, run tokens). Once per
 * master start, every repo that still has it is checked with the rule new remotes follow ({@link providerHosts}): the
 * flag is cleared where the provider answers that it does not host the remote — never on a provider error — and the
 * owner gets one notice per project naming the repos and how to restore their access.
 */
import { NOTICE_TTL_DAYS, type JsonObject, type Project, type Repo } from '@vibem/shared';
import type { MasterDatabase, Repositories } from '../db/index.js';
import type { EventBus } from '../events/bus.js';
import type { GitProvider } from '../git/index.js';
import { NOTICE_OK } from '../inbox/notice.js';
import { providerHosts } from './service.js';

export interface ProviderAccessRepairOptions {
  db: Pick<MasterDatabase, 'transaction'> & { repos: Pick<Repositories, 'projects' | 'repos' | 'inbox'> };
  gitFor: (projectId: string) => Pick<GitProvider, 'capabilities' | 'getRepo'>;
  events?: EventBus;
  log?: (msg: string) => void;
  now?: () => number;
}

export interface ProviderAccessRepair {
  /** Repos whose access was cleared, as `<project slug>/<repo name>`. */
  cleared: string[];
  /** Repos the provider could not be asked about (kept). */
  unknown: string[];
}

/** The notice's dedup key: one per project. */
export const providerAccessNoticeKey = (projectId: string) => `provider-access:${projectId}`;

export async function repairProviderAccess(opts: ProviderAccessRepairOptions): Promise<ProviderAccessRepair> {
  const { repos: r } = opts.db;
  const out: ProviderAccessRepair = { cleared: [], unknown: [] };
  for (const project of r.projects.list().filter((p) => p.status !== 'archived')) {
    const git = opts.gitFor(project.id);
    // A provider without repos cannot say what it hosts (and hands out nothing).
    if (!git.capabilities.repos) continue;
    const cleared: Repo[] = [];
    for (const repo of r.repos.list(project.id).filter((x) => x.provider_access && x.remote)) {
      let hosted: boolean;
      try {
        hosted = await providerHosts(git, repo.remote);
      } catch (err) {
        out.unknown.push(`${project.slug}/${repo.name}`);
        opts.log?.(`provider access of ${project.slug}/${repo.name} not checked: ${(err as Error).message}`);
        continue;
      }
      if (hosted) continue;
      const done = clear(opts, project, repo.id, repo.remote);
      if (done) {
        cleared.push(done);
        out.cleared.push(`${project.slug}/${repo.name}`);
      }
    }
    if (cleared.length) notice(opts, project, cleared);
  }
  return out;
}

/** Clears the flag unless the row changed while the provider was asked; null when nothing was cleared. */
function clear(opts: ProviderAccessRepairOptions, project: Project, id: string, remote: string): Repo | null {
  const { repos } = opts.db.repos;
  const work = () => {
    const now = repos.get(id);
    if (!now?.provider_access || now.remote !== remote) return null;
    const updated = repos.update(id, { provider_access: false }) ?? now;
    opts.events?.publish({
      type: 'repo.updated',
      project_id: project.id,
      actor: 'system',
      summary: `repo ${updated.name} of ${project.name}: provider access removed (the git provider does not host ${remote})`,
      data: { repo: updated, fields: ['provider_access'] } as unknown as JsonObject,
    });
    return updated;
  };
  const tx = () => opts.db.transaction(work);
  return opts.events ? opts.events.atomic(tx) : tx();
}

function notice(opts: ProviderAccessRepairOptions, project: Project, cleared: Repo[]): void {
  const { inbox } = opts.db.repos;
  const now = opts.now?.() ?? Date.now();
  const names = cleared.map((x) => x.name);
  const title =
    `${project.name}: provider access removed from ${names.length === 1 ? `repo ${names[0]}` : `${names.length} repos`}`.slice(
      0,
      200,
    );
  const context = [
    `The git provider of ${project.name} does not host these remotes, so its credential is no longer sent to them (VM-1364):`,
    ...cleared.map((x) => `- ${x.name}: ${x.remote}`),
    '',
    "Runs get no provider token for them now and merges into them go through the node. If a remote is the provider's " +
      "repo under another spelling of its host, set it to the provider's clone URL (or a provider ref like " +
      `\`<provider>:owner/repo\`): \`vibem repo set <repo> --project ${project.slug} --remote <url>\` gives the access back.`,
  ].join('\n');
  const key = providerAccessNoticeKey(project.id);
  const work = () => {
    const open = inbox
      .list({ project_id: project.id, type: 'notice' })
      .find((i) => i.dedup_key === key && i.status === 'open');
    const item = open
      ? (inbox.update(open.id, { title, context }) ?? open)
      : inbox.create({
          project_id: project.id,
          type: 'notice',
          urgency: 'low',
          blocking: false,
          title,
          context,
          options: [{ key: NOTICE_OK, label: 'OK' }],
          default_option: NOTICE_OK,
          dedup_key: key,
          auto_resolve_at: new Date(now + NOTICE_TTL_DAYS * 86_400_000).toISOString(),
          created_by: 'system',
        });
    opts.events?.publish({
      type: open ? 'inbox.updated' : 'inbox.created',
      project_id: project.id,
      actor: 'system',
      summary: item.title,
      data: item as unknown as JsonObject,
    });
  };
  const tx = () => opts.db.transaction(work);
  if (opts.events) opts.events.atomic(tx);
  else tx();
}
