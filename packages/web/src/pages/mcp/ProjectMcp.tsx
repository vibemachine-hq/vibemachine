/**
 * Project › Settings › MCP (task 138, DESIGN "MCP × mode switch matrix"): one row per server the project may use,
 * one switch per session mode (work modes, controller, chat; task 350) writing the project's `mcp.<mode>` list (If-Match on the project config), the context cost
 * per mode from `GET /projects/:id/mcp?mode=` (tool schemas per session, unchecked/failing servers), and Reset to global.
 */
import { useMutation, useQueries, useQueryClient } from '@tanstack/react-query';
import type { ConfigLayer, ConfigDocument, Project, ProjectMcp as ProjectMcpView } from '@vibem/shared';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { rowsOf } from '../../ui/config.js';
import { Card, CardHeader, Note, Pill, toneVar, QueryLoadError } from '../../ui/kit.js';
import { ChangedBadge, sourceTitle } from '../../ui/Provenance.js';
import { Button, Toggle } from '../controls.js';
import { projectConfigKey } from '../settings/ProjectSettings.js';
import { useMcpCatalog } from './McpSettings.js';
import { ScrollX } from '../../ui/ScrollX.js';
import { mcpKind, projectMcpKey, projectServers, toggled, tokensShort, tokenTone, MCP_MODES } from './model.js';

export function ProjectMcp({ project, doc }: { project: Project; doc: ConfigDocument | undefined }) {
  const qc = useQueryClient();
  const catalog = useMcpCatalog();
  const views = useQueries({
    queries: MCP_MODES.map((mode) => ({
      queryKey: projectMcpKey(project.id, mode),
      queryFn: () =>
        api.ops.getProjectMcp({ params: { id: project.id }, query: { mode } as never }) as Promise<ProjectMcpView>,
    })),
  });
  const rows = rowsOf(doc);
  const lists = Object.fromEntries(
    MCP_MODES.map((m) => {
      const row = rows.find((r) => r.path === `mcp.${m}`);
      return [
        m,
        {
          names: Array.isArray(row?.value) ? (row.value as string[]) : [],
          own: row?.source === 'project',
          source: row?.source ?? 'default',
        },
      ];
    }),
  ) as Record<(typeof MCP_MODES)[number], { names: string[]; own: boolean; source: ConfigLayer }>;
  const save = useMutation({
    mutationFn: (v: { mode: string; names: string[] | null }) =>
      api.ops.patchProjectConfig(
        { params: { id: project.id }, body: { mcp: { [v.mode]: v.names } } as never },
        { ifVersion: doc!.version },
      ),
    // Awaited: the control stays locked until the new version is loaded, else the next click sends the old one (VM-2599).
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['mcp', 'project', project.id] });
      return qc.invalidateQueries({ queryKey: projectConfigKey(project.id) });
    },
  });
  const servers = projectServers(catalog.data ?? [], project.id);
  const known = new Set(servers.map((s) => s.name));
  // Nothing is missing from a catalog that is not read yet (VM-2628).
  const missing = catalog.data
    ? [...new Set(MCP_MODES.flatMap((m) => lists[m].names))].filter((n) => !known.has(n))
    : [];
  return (
    <Card>
      <CardHeader
        title="MCP servers per mode"
        right={
          <Link to="/integrations/mcp" className="text-blue hover:underline">
            Catalog
          </Link>
        }
      />
      {catalog.error ? (
        <QueryLoadError what="the MCP servers" q={catalog} />
      ) : !doc ? (
        <Note>Loading…</Note>
      ) : (
        // Phones cannot fit every mode column: the matrix scrolls sideways with a cue (VM-404).
        <ScrollX hint="Swipe the table for more modes">
          <table className="w-full text-[13px]" aria-label="MCP servers per mode">
            <thead>
              <tr className="border-b border-bd text-[12px] text-tx3">
                <th className="sticky left-0 z-[1] bg-s1 px-4 py-2 font-normal">Server</th>
                {MCP_MODES.map((m) => (
                  <th
                    key={m}
                    title={sourceTitle(lists[m].source)}
                    className="w-20 px-1 py-2 text-center font-normal max-md:w-14 max-md:px-0"
                  >
                    <span className="flex flex-col items-center gap-0.5">
                      <span className="font-semibold text-tx">
                        {m === 'controller' ? (
                          <>
                            <span className="max-md:hidden">controller</span>
                            <abbr title="controller" className="no-underline md:hidden">
                              ctrl
                            </abbr>
                          </>
                        ) : (
                          m
                        )}
                      </span>
                      <ChangedBadge source={lists[m].source} />
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-bd">
              {servers.map((s) => {
                const kind = mcpKind(s);
                return (
                  <tr key={s.name} className={s.enabled ? '' : 'text-tx3'}>
                    <td className="sticky left-0 z-[1] bg-s1 px-4 py-1.5 max-md:pr-1">
                      <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                        {/* One line (VM-731: 'chrome-devtools' wrapped at 1280). */}
                        <span className="font-mono whitespace-nowrap">{s.name}</span>
                        <Pill tone={kind.tone}>{kind.label}</Pill>
                        {s.enabled ? null : <Pill tone="tx3">disabled</Pill>}
                      </span>
                    </td>
                    {MCP_MODES.map((m) => {
                      const on = lists[m].names.includes(s.name);
                      return (
                        <td key={m} className="px-2 py-1 text-center">
                          <span className="inline-flex">
                            <Toggle
                              on={on}
                              label={`${s.name} in ${m}`}
                              disabled={save.isPending}
                              onChange={(v) => save.mutate({ mode: m, names: toggled(lists[m].names, s.name, v) })}
                            />
                          </span>
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr className="border-t border-bd text-[12px]">
                <td className="sticky left-0 z-[1] bg-s1 px-4 py-2 text-tx3">Context per session</td>
                {MCP_MODES.map((m, i) => {
                  const v = views[i]?.data;
                  return (
                    <td key={m} className="px-2 py-2 text-center align-top">
                      {v ? (
                        <span className="flex flex-col items-center gap-0.5">
                          {/* Every server on unchecked: the total is unknown, not a green ~0 (VM-731). */}
                          {v.servers.length > 0 && v.unchecked.length >= v.servers.length ? (
                            <span className="font-mono text-tx3" title="No server of this mode has been checked yet">
                              ?
                            </span>
                          ) : (
                            <span className="font-mono" style={{ color: toneVar(tokenTone(v.schema_tokens)) }}>
                              {`~${tokensShort(v.schema_tokens)}`}
                            </span>
                          )}
                          {v.unchecked.length ? (
                            <span
                              className="text-tx3"
                              title={v.unchecked.join(', ')}
                            >{`${v.unchecked.length} unchecked`}</span>
                          ) : null}
                          {v.failing.length ? (
                            <span
                              className="text-red"
                              title={v.failing.join(', ')}
                            >{`${v.failing.length} failing`}</span>
                          ) : null}
                        </span>
                      ) : (
                        <span className="text-tx3">…</span>
                      )}
                      {lists[m].own ? (
                        <button
                          type="button"
                          disabled={save.isPending}
                          onClick={() => save.mutate({ mode: m, names: null })}
                          className="mt-1 text-[11px] text-blue hover:underline disabled:opacity-50"
                        >
                          Reset
                        </button>
                      ) : null}
                    </td>
                  );
                })}
              </tr>
            </tfoot>
          </table>
        </ScrollX>
      )}
      {MCP_MODES.map((m, i) => {
        const note = views[i]?.data?.repo_host;
        return note ? <Note key={m} tone="tx3">{`${m}: ${note}`}</Note> : null;
      })}
      {missing.length ? <Note tone="red">{`Enabled but not in the catalog: ${missing.join(', ')}`}</Note> : null}
      {save.error ? <Note tone="red">{errorMessage(save.error)}</Note> : null}
      <div className="flex justify-end px-4 pb-3">
        <Button onClick={() => void qc.invalidateQueries({ queryKey: ['mcp'] })}>Refresh costs</Button>
      </div>
    </Card>
  );
}
