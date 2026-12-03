/**
 * The danger session's workspace (task VM-548, SPEC §17 "Danger mode"): while danger mode is on, the global
 * controller's host session gets, besides the internal project's own repos, read-write checkouts of the repos of the
 * projects in `controllers.danger_repos` and the private companion repo (`controllers.danger_companion_remote`).
 *
 * Layout inside the session workspace (the node clones every repo of the run spec):
 *   danger/<slug>/              the project's workspace repo   (repo name `<slug>.<name>`)
 *   danger/<slug>/<repo path>   its other repos                (repo name `<slug>.<name>`)
 *   danger/companion/           the companion repo             (repo name `companion`)
 *
 * The repos follow the normal run rules: the node pushes the session branch of a repo with commits (where the repo
 * allows pushing), nothing is merged by itself — the merge service only merges the internal project's own repos.
 * Credentials are node-only (`VIBEM_GIT_REMOTE_CREDS`): scoped tokens of each project's own machine account, a repo's
 * own vault credential, the companion's vault secret. The checkouts exist only in danger sessions; the session ends
 * when the mode ends (VM-473), and the next one has none.
 */
import type { Config, Project, Repo, RunStartRepo } from '@vibem/shared';
import { isSshRemote } from '../git/protect.js';

export const DANGER_DIR = 'danger';
export const COMPANION_REPO = 'companion';

/** One extra repo of a project, as its own repo and as the run spec the node clones. */
export interface DangerProjectRepo {
  repo: Repo;
  spec: RunStartRepo;
}

export interface DangerRepoPlan {
  /** Run spec entries to append to the session's repos, in clone order (a workspace before the repos inside it). */
  specs: RunStartRepo[];
  projects: { project: Project; repos: DangerProjectRepo[] }[];
  companion: { spec: RunStartRepo; credential: string | null } | null;
  /** What was left out and why (run log). */
  notes: string[];
}

export interface DangerRepoLookup {
  project(slug: string): Project | undefined;
  repos(projectId: string): readonly Repo[];
}

const specOf = (r: Repo, name: string, path: string): RunStartRepo => ({
  name,
  // The node needs exactly one workspace repo: the internal project's. Another project's workspace is a code repo here.
  role: r.role === 'workspace' ? 'code' : r.role,
  remote: r.remote,
  path,
  default_branch: r.default_branch,
  merge_to: r.merge_to,
  readonly: r.readonly,
  push_allow: [...r.push_allow],
  push_deny: [...r.push_deny],
});

/** What the danger session gets besides the internal project's repos (`ownRepos`). */
export function dangerRepoPlan(
  config: Pick<Config, 'controllers'>,
  ownRepos: readonly Repo[],
  lookup: DangerRepoLookup,
): DangerRepoPlan {
  const c = config.controllers;
  const plan: DangerRepoPlan = { specs: [], projects: [], companion: null, notes: [] };
  const wanted = c.danger_repos.length > 0 || c.danger_companion_remote !== null;
  if (!wanted) return plan;
  if (!ownRepos.some((r) => r.role === 'workspace')) {
    plan.notes.push(
      'danger repos left out: the internal project has no workspace repo, and the scratch workspace of such a ' +
        'session holds no other repos',
    );
    return plan;
  }
  const taken = new Set(ownRepos.map((r) => r.name));
  for (const slug of [...new Set(c.danger_repos)]) {
    const project = lookup.project(slug);
    if (!project || project.internal) {
      plan.notes.push(`danger repos: no project ${slug}`);
      continue;
    }
    const repos = [...lookup.repos(project.id)].sort(
      (a, b) => Number(b.role === 'workspace') - Number(a.role === 'workspace'),
    );
    const entries: DangerProjectRepo[] = [];
    for (const r of repos) {
      const name = `${slug}.${r.name}`;
      if (isSshRemote(r.remote)) {
        // Deploy keys are per project (task 323); the internal session has none for another project.
        plan.notes.push(`danger repos: ${name} left out (SSH remote)`);
        continue;
      }
      if (taken.has(name)) {
        plan.notes.push(`danger repos: ${name} left out (the name is taken)`);
        continue;
      }
      taken.add(name);
      const sub = r.role === 'workspace' ? '' : `/${r.path.replace(/^\.?\/+/, '')}`;
      entries.push({ repo: r, spec: specOf(r, name, `${DANGER_DIR}/${slug}${sub}`) });
    }
    if (entries.length === 0) continue;
    if (!entries.some((e) => e.repo.role === 'workspace')) {
      // The other repos live inside the workspace's directory: without it they would have no parent checkout.
      plan.notes.push(`danger repos: ${slug} left out (no usable workspace repo)`);
      continue;
    }
    plan.projects.push({ project, repos: entries });
    plan.specs.push(...entries.map((e) => e.spec));
  }
  if (c.danger_companion_remote) {
    if (taken.has(COMPANION_REPO)) {
      plan.notes.push(`danger repos: the companion repo is left out (the name ${COMPANION_REPO} is taken)`);
    } else {
      const spec: RunStartRepo = {
        name: COMPANION_REPO,
        role: 'code',
        remote: c.danger_companion_remote,
        path: `${DANGER_DIR}/${COMPANION_REPO}`,
        default_branch: c.danger_companion_branch,
        merge_to: c.danger_companion_branch,
        readonly: false,
        push_allow: ['origin'],
        push_deny: [],
      };
      plan.companion = { spec, credential: c.danger_companion_credential };
      plan.specs.push(spec);
    }
  }
  return plan;
}
