/**
 * Settings › Tools › Projects (VM-875, design VM-877 artboard 07): every project's own tool list on one screen (its
 * entries as chips, open agent requests, Edit → the project's Tools page) and the global default of `tools.project`.
 */
import { useQueries, useQuery } from '@tanstack/react-query';
import type { InboxItem, Project, ToolList } from '@vibem/shared';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import type { ConfigRow } from '../../ui/config.js';
import { Card, CardHeader, Note, Pill, QueryLoadError } from '../../ui/kit.js';
import { useProjects } from '../../ui/projects.js';
import { Tag } from '../controls.js';
import { configValue } from '../settings/GeneralSettings.js';
import { useCatalogText } from '../../ui/simple.js';
import { toolListKey } from './model.js';
import { packageApprovals } from './packages-model.js';

/** Projects with a tool list of their own worth showing: not internal, not archived or deleted. */
export const liveProjects = (ps: readonly Project[] | undefined) =>
  (ps ?? []).filter((p) => !p.internal && p.status !== 'archived' && p.status !== 'deleted');

/** The live projects (not internal, not archived) with their tool lists; `loaded` = the list was read. */
export function useProjectLists(): {
  project: Project;
  entries: ToolList['entries'];
  loaded: boolean;
  error?: unknown;
}[] {
  const projects = useProjects();
  const live = liveProjects(projects.data);
  const lists = useQueries({
    queries: live.map((p) => ({
      queryKey: toolListKey(p.id),
      queryFn: () => api.ops.getToolList({ query: { project: p.id } as never }) as Promise<ToolList>,
      retry: false,
    })),
  });
  return live.map((p, i) => ({
    project: p,
    entries: lists[i]?.data?.entries ?? [],
    loaded: !!lists[i]?.data,
    error: lists[i]?.error,
  }));
}

export function ProjectsOverview({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  const words = useCatalogText();
  const projects = useProjects();
  const lists = useProjectLists();
  const inbox = useQuery({
    queryKey: ['inbox', 'packages', 'open'],
    queryFn: async () => (await api.ops.listInbox({ query: { status: 'open', limit: 200 } })).items as InboxItem[],
  });
  const defaults = (configValue(rows, editing, 'tools.project') as string[] | undefined) ?? [];
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <Card>
        <CardHeader title="Project lists" right={<span>{`${lists.length} projects`}</span>} />
        <p className="border-b border-bd px-4 py-2.5 text-[12px] text-tx2">
          {words(
            "What each project adds on top of the every-node list. Nix packages go into the project's profile on every node; tools and MCP servers install on a node before a run of the project starts there.",
          )}
        </p>
        {projects.error ? (
          <QueryLoadError what="the projects" q={projects} />
        ) : !projects.data ? (
          <Note>Loading…</Note>
        ) : lists.length === 0 ? (
          <Note>No project yet.</Note>
        ) : (
          <ul className="divide-y divide-bd" aria-label="Project tool lists">
            {lists.map(({ project: p, entries, error }) => {
              const requests = packageApprovals(inbox.data ?? [], p.id).length;
              return (
                <li key={p.id} className="flex min-w-0 items-start gap-3 px-4 py-2.5 max-md:flex-col max-md:gap-1.5">
                  <span className="flex w-[220px] min-w-0 shrink-0 items-center gap-2 max-md:w-full">
                    <span className="truncate text-[13px] font-semibold" title={p.name}>
                      {p.name}
                    </span>
                    {requests ? <Pill tone="ac">{`${requests} request${requests === 1 ? '' : 's'}`}</Pill> : null}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-wrap gap-1">
                    {error ? (
                      <span role="alert" className="text-[12px] text-red">
                        {errorMessage(error)}
                      </span>
                    ) : entries.length ? (
                      entries.map((e) => <Tag key={e.entry}>{e.entry}</Tag>)
                    ) : (
                      <span className="text-[12px] text-tx3">{words('nothing added — the every-node list only')}</span>
                    )}
                  </span>
                  <Link
                    className="shrink-0 text-[12px] text-blue hover:underline"
                    to={`/projects/${encodeURIComponent(p.slug)}/settings?section=tools`}
                    aria-label={`Edit ${p.name}'s tools`}
                  >
                    Edit →
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
      <Card>
        <CardHeader title="Default for every project" right={<span className="font-mono">tools.project</span>} />
        <div className="flex flex-wrap items-center gap-1.5 px-4 py-3 text-[12px]">
          {defaults.length ? (
            defaults.map((e) => <Tag key={e}>{e}</Tag>)
          ) : (
            <span className="text-tx3">Empty: projects start with nothing of their own.</span>
          )}
          <Link className="ml-auto text-blue hover:underline" to="/settings?setting=tools.project">
            Change in General › Advanced
          </Link>
        </div>
      </Card>
    </div>
  );
}
