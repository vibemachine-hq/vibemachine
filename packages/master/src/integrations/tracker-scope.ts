/**
 * Which project of an issue tracker holds a repo's issues (SPEC §17.13 "Trackers", task VM-2272): the integration's
 * `projects` setting, else its `project`. One integration may serve several projects, so an entry must belong to the
 * repo asking for it: `<project slug>/<repo name>` names it exactly, a bare repo name counts only for a repo the owner
 * named (`name_trusted`).
 */
import type { Project, Repo, TrackerRepo, TrackerScope } from '@vibem/shared';

/** Longest key of a tracker's `projects` setting: `<project slug>/<repo name>`. */
export const TRACKER_KEY_MAX = 200;

export interface TrackerProjects {
  project?: string | undefined;
  projects?: Readonly<Record<string, string>> | undefined;
}

export function trackerRepo(project: Pick<Project, 'slug'> | undefined, repo: Repo): TrackerRepo {
  return {
    name: repo.name,
    remote: repo.remote,
    project: project?.slug ?? '',
    name_trusted: repo.name_trusted === true,
  };
}

export function trackerScope(settings: TrackerProjects, repo: TrackerRepo): TrackerScope {
  const entry = (key: string) =>
    settings.projects && Object.hasOwn(settings.projects, key) ? settings.projects[key]! : undefined;
  const own = repo.project ? entry(`${repo.project}/${repo.name}`) : undefined;
  if (own) return { scope: own, mapped: true, unconfirmed: false };
  const bare = entry(repo.name);
  // Not the default project either: its issues with the same numbers are other issues.
  if (bare && !repo.name_trusted) return { scope: null, mapped: true, unconfirmed: true };
  if (bare) return { scope: bare, mapped: true, unconfirmed: false };
  return { scope: settings.project ?? null, mapped: false, unconfirmed: false };
}

/** Why a repo's entry does not count, and what the owner does about it. */
export function unconfirmedName(repo: TrackerRepo, integration: string): { message: string; hint: string } {
  return {
    message: `the name of repo ${repo.name} was not set by the owner: its entry in the projects setting of integration ${integration} does not count`,
    hint: `the owner confirms it with vibem repo set ${repo.name} --name ${repo.name} --project ${repo.project}, or names the entry ${repo.project}/${repo.name}`,
  };
}
