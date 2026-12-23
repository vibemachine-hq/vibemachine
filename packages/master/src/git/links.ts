/**
 * Pull request and issue links of a repo pointed at another repository (VM-2312). A link names its object by number, and
 * every repository counts from 1: on another repository the same number is somebody else's pull request or issue. The
 * links go with the repository they belong to; a renamed one (the provider leads its old name to the new one) keeps them.
 */
import type { GitLink, InboxItem, JsonObject, Repo, Task } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/bus.js';
import type { TaskActor, TaskService } from '../tasks/service.js';
import { normalizeRemote, normalizeSshRemote } from './protect.js';
import { GitProviderError, type GitProvider } from './provider.js';

/** Dedup key prefix of an issue's confirm card: `issue-intake:<git link id>`. */
export const ISSUE_INTAKE_KEY = 'issue-intake:';
/** Actor of the confirm cards. */
export const INTAKE_ACTOR = 'issue-intake';

const SYSTEM: TaskActor = { kind: 'controller', actor: 'system' };

type RepoLookup = Pick<GitProvider, 'getRepo'> & Partial<Pick<GitProvider, 'resolveRepo'>>;

/** The repository a name leads to now (renames followed where the provider can say it). */
const lookup = (git: RepoLookup, name: string) => (git.resolveRepo ? git.resolveRepo(name) : git.getRepo(name));

const normalize = (remote: string) => normalizeRemote(remote) ?? normalizeSshRemote(remote);

/**
 * Do two remotes name one repository of the provider? True for other spellings (http(s) and ssh, `.git`) and for a
 * repo renamed there. A provider that is unavailable throws; any other refusal counts as "it does not say so".
 */
export async function sameRepository(git: RepoLookup, from: string, to: string): Promise<boolean> {
  if (from === to) return true;
  const a = normalize(from);
  const b = normalize(to);
  if (!a || !b) return false;
  if (a.host === b.host && a.port === b.port && a.path === b.path) return true;
  const segments = a.path.split('/');
  const name = segments.pop() ?? '';
  if (!name) return false;
  let found;
  try {
    found = await lookup(git, name);
  } catch (err) {
    if (err instanceof GitProviderError && err.code !== 'unavailable') return false;
    throw err;
  }
  if (!found) return false;
  const known = [normalizeRemote(found.cloneUrl), found.sshUrl ? normalizeSshRemote(found.sshUrl) : null].filter(
    (x) => x !== null,
  );
  // The old remote was on this provider, below the same owner: another server's repo of that name is another one.
  const owned = known.some((k) => k.path.split('/').slice(0, -1).join('/') === segments.join('/'));
  return owned && known.some((k) => k.host === a.host) && known.some((k) => k.host === b.host && k.path === b.path);
}

/** The repository name in the web URL of a pull request or issue; null when the URL is no such page (a tracker's). */
export function linkRepoName(url: string): string | null {
  try {
    const path = new URL(url).pathname;
    const m = /\/([^/]+)\/(?:-\/)?(?:issues|work_items|pulls?|pull-requests|merge_requests)\/\d+\/?$/.exec(path);
    return m ? decodeURIComponent(m[1]!).toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * The links that belong to another repository than `remote` (the repo's name on the provider): their URL names another
 * one, and the provider does not lead that name to `remote`. Asks the provider only about names that differ.
 */
export async function foreignLinks(git: RepoLookup, remote: string, links: readonly GitLink[]): Promise<GitLink[]> {
  const foreign = new Map<string, boolean>([[remote.toLowerCase(), false]]);
  const out: GitLink[] = [];
  for (const link of links) {
    const name = linkRepoName(link.url);
    if (!name) continue;
    let is = foreign.get(name);
    if (is === undefined) {
      is = (await lookup(git, name))?.name.toLowerCase() !== remote.toLowerCase();
      foreign.set(name, is);
    }
    if (is) out.push(link);
  }
  return out;
}

export interface DropLinksDeps {
  repos: Partial<Pick<Repositories, 'gitLinks' | 'tasks' | 'inbox'>>;
  tasks?: Partial<Pick<TaskService, 'act'>>;
  events?: EventBus;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

/**
 * Deletes links of a repo that is another repository now. A task that waited for one of their open pull requests goes
 * back to `ready` with a note (also when it waits for the pull request of another repo by now: that one's merge would
 * finish it without its work here); the open confirm cards of their issues are resolved. Call it in a transaction.
 */
export function dropLinks(
  deps: DropLinksDeps,
  repo: Pick<Repo, 'name'>,
  links: readonly GitLink[],
): { removed: number; reopened: Task[] } {
  const { gitLinks, tasks } = deps.repos;
  const reopened: Task[] = [];
  if (!gitLinks || !links.length) return { removed: 0, reopened };
  const waits = (task: Task) =>
    task.status === 'waiting' &&
    gitLinks.forTask(task.project_id, task.id).some((l) => l.kind === 'pull_request' && l.url === task.waiting_on);
  for (const link of links) {
    if (link.kind !== 'pull_request' || link.state !== 'open') continue;
    for (const id of link.task_ids) {
      const task = tasks?.get(id);
      if (!task || !waits(task) || !deps.tasks?.act) continue;
      try {
        const note =
          `${repo.name} points at another repository now: pull request #${link.number} (${link.url}) is no longer ` +
          'followed and its work is not in the new repository unless it was moved there.';
        reopened.push(deps.tasks.act(task, 'reopen', SYSTEM, note));
      } catch (err) {
        deps.log?.('a task waiting for a dropped pull request could not be reopened', {
          task: task.key,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  for (const link of links) {
    if (link.intake === 'pending') closeIntakeCards(deps, link, `${repo.name} points at another repository now`);
  }
  return { removed: gitLinks.remove(links.map((l) => l.id)), reopened };
}

/** The confirm cards of an issue link. */
export function intakeCards(inbox: Pick<Repositories['inbox'], 'list'>, link: GitLink): InboxItem[] {
  return inbox
    .list({ project_id: link.project_id, type: 'approval', created_by: INTAKE_ACTOR })
    .filter((i) => i.dedup_key === `${ISSUE_INTAKE_KEY}${link.id}`);
}

/** Resolves a link's open cards: the issue no longer needs an answer. */
export function closeIntakeCards(deps: Pick<DropLinksDeps, 'repos' | 'events'>, link: GitLink, why: string): void {
  const { inbox } = deps.repos;
  if (!inbox) return;
  for (const card of intakeCards(inbox, link).filter((c) => c.status === 'open')) {
    const closed = inbox.update(card.id, {
      status: 'resolved',
      context: `${card.context}\n\nNo longer needed: ${why}.`.slice(0, 65_536),
    });
    deps.events?.publish({
      type: 'inbox.resolved',
      actor: INTAKE_ACTOR,
      project_id: link.project_id,
      summary: `${card.title} (no longer needed)`,
      data: (closed ?? card) as unknown as JsonObject,
    });
  }
}
