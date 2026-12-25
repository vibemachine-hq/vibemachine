/** Project lookup for screens that show project names next to ids (inbox, activity, runs). */
import { useQuery } from '@tanstack/react-query';
import type { Project, Run } from '@vibem/shared';
import { PROJECT_STATUSES } from '@vibem/shared';
import { api } from '../lib/api.js';

export const PROJECTS_KEY = ['projects', 'all'] as const;
/** Each project's latest run (the Projects page's Last run column and the sidebar's All projects, VM-2155). */
export const LATEST_RUNS_KEY = ['runs', 'projects-page'] as const;

/** `GET /runs` as the Last run column calls it (injected in tests). */
export type ListRunItems = (query: Record<string, string | number>) => Promise<Run[]>;

/**
 * Each project's own latest run (VM-696): the newest 200 runs of all projects in one request, then one `limit=1`
 * query per project missing from that page — a busy project filling the page no longer leaves the others at "no runs
 * yet". Newest first, at most one run per project.
 */
export async function latestRunPerProject(projectIds: readonly string[], list: ListRunItems): Promise<Run[]> {
  const latest = new Map<string, Run>();
  for (const r of await list({ limit: 200 })) if (!latest.has(r.project_id)) latest.set(r.project_id, r);
  const missing = projectIds.filter((id) => !latest.has(id));
  const own = await Promise.all(missing.map((id) => list({ project: id, limit: 1 })));
  for (const [r] of own) if (r && !latest.has(r.project_id)) latest.set(r.project_id, r);
  return [...latest.values()];
}

/**
 * The action that turns a project active again (`POST /projects/:id/resume` accepts paused, archived and done,
 * VM-2099): Resume a paused one, Unarchive an archived one, Reopen a done one; null for the rest.
 */
export function reactivateLabel(status: Project['status']): 'Resume' | 'Unarchive' | 'Reopen' | null {
  return status === 'paused' ? 'Resume' : status === 'archived' ? 'Unarchive' : status === 'done' ? 'Reopen' : null;
}

/**
 * A project put away: it starts nothing — no run, schedule, rule, pipeline or chat — until it is active again (SPEC §4.1;
 * VM-2716). The trash is another matter (`inTrash`): there nothing can be changed at all.
 */
export const isPutAway = (project: Pick<Project, 'status'>): boolean =>
  project.status === 'archived' || project.status === 'done';

/** What the action of `reactivateLabel` is called in a sentence: "until you unarchive it". */
export const reactivateVerb = (project: Pick<Project, 'status'>): string =>
  (reactivateLabel(project.status) ?? 'Resume').toLowerCase();

/** Query key of the project behind a route's `:slug` (shared by the project page and the shell, VM-707). */
export const projectKey = (slug: string) => ['projects', 'one', slug] as const;

const ULID_REF = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/**
 * `GET /projects` query of the project behind a route's `:slug` (VM-616): by slug, or by id for a ULID; the internal
 * project and every status (a trashed project shows its page too), at most one item.
 */
export const projectRefQuery = (ref: string) =>
  ({
    internal: 'true',
    limit: 1,
    filter: { ...(ULID_REF.test(ref) ? { id: ref } : { slug: ref }), status: PROJECT_STATUSES.join(',') },
  }) as const;

/**
 * The project behind a route's `:slug`; null = no such project (VM-616: an empty page, not a 404). Until its own request
 * answers it is the project of the list, when the sidebar or a page has loaded that (VM-2815).
 */
export function useProjectByRef(slug: string, enabled = true) {
  // Only listens to the list: a phone page has no sidebar and does not load it for this.
  const listed = useProjects(false).data?.find((p) => p.slug === slug || p.id === slug);
  return useQuery({
    placeholderData: listed,
    queryKey: projectKey(slug),
    queryFn: async () =>
      ((await api.ops.listProjects({ query: projectRefQuery(slug) })).items[0] ?? null) as Project | null,
    enabled: enabled && slug !== '',
  });
}

export function useProjects(enabled = true) {
  return useQuery({
    enabled,
    queryKey: PROJECTS_KEY,
    queryFn: async () => (await api.ops.listProjects({ query: { limit: 200 } })).items as Project[],
    staleTime: 60_000,
  });
}

/** Every project including the master's internal one (the Controller's), for id → name lookups (task 419). */
export function useAllProjects() {
  return useQuery({
    queryKey: [...PROJECTS_KEY, 'with-internal'],
    queryFn: async () => (await api.ops.listProjects({ query: { limit: 200, internal: 'true' } })).items as Project[],
    staleTime: 60_000,
  });
}

/** id → project (slug, name, internal); empty while loading. Knows the internal "Controller" project too. */
export function useProjectMap(): Map<string, Pick<Project, 'id' | 'slug' | 'name' | 'internal'>> {
  // The plain list (shared with the sidebar and pickers) answers at once; the full one adds the internal project.
  const plain = useProjects();
  const all = useAllProjects();
  return new Map([...(plain.data ?? []), ...(all.data ?? [])].map((p) => [p.id, p]));
}

/** Query key of the projects in the trash. */
export const trashKey = ['projects', 'trash'] as const;

/** The projects in the trash. */
export function useTrash(enabled = true) {
  return useQuery({
    queryKey: trashKey,
    enabled,
    queryFn: async () =>
      (await api.ops.listProjects({ query: { filter: { status: 'deleted' }, limit: 500 } as never }))
        .items as Project[],
  });
}

/**
 * Names projects the lists leave out (VM-2546): one in the trash by its name, any other as "deleted project"; undefined
 * while unknown. The trash is read only when one of `ids` is not among `known`.
 */
export function useGoneProjectName(
  known: ReadonlyMap<string, unknown>,
  ids: readonly (string | null)[] | undefined,
): (id: string) => string | undefined {
  // Until the lists answered every id looks unknown.
  const settled = useAllProjects().isSuccess;
  const trash = useTrash(settled && !!ids?.some((id) => id && !known.has(id)));
  return (id) => trash.data && (trash.data.find((p) => p.id === id)?.name ?? 'deleted project');
}

/** Where a run of a project opens: the Controller's runs on its page, others under their project. */
export function runHref(project: { slug: string; internal?: boolean } | undefined, runId: string): string | null {
  if (!project) return null;
  return project.internal ? '/controller' : `/projects/${encodeURIComponent(project.slug)}/runs/${runId}`;
}
