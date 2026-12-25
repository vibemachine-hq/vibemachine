/**
 * Project settings › Integrations (task VM-1039, SPEC §17.44.5/§17.44.7): one row per project role (repo host,
 * registry, issue sources, notify, deploy; the AI role is gone, VM-1757) with the integrations it resolves to now, where the value comes from
 * (this project, the global default, or the platform default), warnings for names that stopped qualifying, and a
 * picker that stages the project override (`integrations.roles.<role>`) into the page's Save bar; "Use the default"
 * drops the override.
 */
import { useQuery } from '@tanstack/react-query';
import type { ConfigDocument, Integration, Project, ProjectIntegrationRole, ProjectIntegrations } from '@vibem/shared';
import { Link } from 'react-router';
import { api } from '../../lib/api.js';
import type { ConfigRow } from '../../ui/config.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { Card, CardHeader, LoadError, Note, Pill, QueryLoadError } from '../../ui/kit.js';
import { configValue } from '../settings/GeneralSettings.js';
import { useIntegrations } from './IntegrationsPage.js';
import { INTEGRATION_TABS, projectRolesKey, providerLabel, roleLabel } from './model.js';

/** Where the effective value comes from, in words. */
export const SOURCE_LABEL: Record<ProjectIntegrationRole['source'], string> = {
  project: 'this project',
  global: 'global default',
  default: 'platform default',
};

/** The tab an integration of this role's kind is listed on. */
export function tabPathOf(kind: string): string {
  return INTEGRATION_TABS.find((t) => t.kind === kind)?.path ?? 'git';
}

/** Integrations a project may pick for a role: its kind, enabled, allowed for the project; sorted by name. */
export function candidates(
  role: Pick<ProjectIntegrationRole, 'kind'>,
  all: readonly Pick<Integration, 'name' | 'kinds' | 'enabled' | 'allowed_projects'>[],
  projectId: string,
) {
  return all
    .filter(
      (i) =>
        i.kinds.includes(role.kind) &&
        i.enabled &&
        (i.allowed_projects.length === 0 || i.allowed_projects.includes(projectId)),
    )
    .map((i) => i.name)
    .sort((a, b) => a.localeCompare(b));
}

/** The names a staged/stored value holds (single roles: one name or none). */
export function namesOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  return typeof value === 'string' && value ? [value] : [];
}

/**
 * Whether picking `value` stages a project override. Only a value the project already stores makes the edit a no-op:
 * picking what the global default resolves to still pins it for this project (the generic `stageValue` compares with
 * the effective value and dropped that edit, so the box did not check).
 */
export function stagesOverride(row: Pick<ConfigRow, 'source' | 'value'> | undefined, value: unknown): boolean {
  return !(row?.source === 'project' && JSON.stringify(row.value) === JSON.stringify(value));
}

export function ProjectIntegrationRoles({
  project,
  doc,
  rows,
  editing,
}: {
  project: Project;
  doc: ConfigDocument | undefined;
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
}) {
  // Re-read after every save of the project config (its version changes).
  const roles = useQuery({
    queryKey: [...projectRolesKey(project.id), doc?.version ?? 0],
    queryFn: () => api.ops.getProjectIntegrations({ params: { id: project.id } }) as Promise<ProjectIntegrations>,
  });
  const integrations = useIntegrations();
  if (roles.error) return <QueryLoadError what="the project's integrations" q={roles} />;
  if (!roles.data || !doc) return <Note>Loading…</Note>;
  const all = integrations.data ?? [];
  return (
    <Card>
      <CardHeader
        title="Integrations"
        right={
          <Link to="/integrations" className="text-blue hover:underline">
            All integrations
          </Link>
        }
      />
      <p className="border-b border-bd px-4 py-2.5 text-[12px] text-tx2">
        Which integration this project uses for each role. Without a project choice the global default applies.
      </p>
      {integrations.error && !integrations.data ? (
        <LoadError
          what="the integrations to choose from"
          error={integrations.error}
          retrying={integrations.isFetching}
          onRetry={() => void integrations.refetch()}
        />
      ) : null}
      <ul className="divide-y divide-bd" aria-label="Integration roles">
        {roles.data.roles.map((r) => (
          <RoleRow
            key={r.role}
            role={r}
            options={candidates(r, all, project.id)}
            known={integrations.data !== undefined}
            rows={rows}
            editing={editing}
          />
        ))}
      </ul>
    </Card>
  );
}

/**
 * One role. Its picker is disabled while the page saves (VM-1089): a click then undid the edit being sent while the row
 * still showed the old layer, so nothing was staged and the box flipped back once the saved document arrived.
 */
export function RoleRow({
  role: r,
  options,
  known = true,
  rows,
  editing,
}: {
  role: ProjectIntegrationRole;
  options: string[];
  /** The integrations are read: else an empty list does not say there is none (VM-2628). */
  known?: boolean;
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
}) {
  const path = `integrations.roles.${r.role}`;
  const pending = editing.pending.get(path);
  const row = rows.find((x) => x.path === path);
  const projectSet = pending ? pending.kind === 'set' : row?.source === 'project';
  const current = projectSet ? namesOf(configValue(rows, editing, path)) : [];
  // A name the project holds that is no longer offered (disabled, removed) stays visible so it can be cleared.
  const shown = [...new Set([...options, ...current])];
  const backToDefault = () => {
    if (pending) editing.undo(path);
    if (row?.source === 'project') editing.edit(path, { kind: 'reset' });
  };
  const set = (names: string[]) => {
    if (names.length === 0 && r.multiple) return backToDefault();
    const value = r.multiple ? names : (names[0] ?? null);
    if (stagesOverride(row, value)) editing.edit(path, { kind: 'set', value });
    else editing.undo(path);
  };
  const busy = editing.saving;
  const tab = tabPathOf(r.kind);
  const label = roleLabel(r.role);
  return (
    <li className="flex min-w-0 flex-col gap-2 px-4 py-3 md:flex-row md:items-start md:gap-4">
      <div className="min-w-0 md:w-64 md:shrink-0">
        <div className="text-[13px] font-[650]">{label}</div>
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[12px] text-tx2">
          {r.effective.length ? (
            r.effective.map((e) => (
              <Link
                key={e.id}
                to={`/integrations/${tab}`}
                className="min-w-0 truncate font-mono text-blue hover:underline"
                title={providerLabel(e.provider)}
              >
                {e.name}
              </Link>
            ))
          ) : (
            <span className="text-tx3">none</span>
          )}
          <Pill tone={r.source === 'project' ? 'ac' : 'tx3'}>{SOURCE_LABEL[r.source]}</Pill>
          {pending ? <Pill tone="yellow">unsaved</Pill> : null}
        </div>
        {r.warnings.map((w) => (
          <p key={w} className="mt-1 text-[12px] [overflow-wrap:anywhere] text-yellow">
            {w}
          </p>
        ))}
      </div>
      <div className="min-w-0 flex-1">
        {r.multiple ? (
          <fieldset className="flex min-w-0 flex-col gap-1">
            <legend className="sr-only">{`${label} for this project`}</legend>
            <label className="flex items-center gap-2 text-[13px] max-md:min-h-11">
              <input type="checkbox" checked={!projectSet} disabled={busy} onChange={backToDefault} />
              Use the default
            </label>
            {shown.map((n) => (
              <label key={n} className="flex min-w-0 items-center gap-2 text-[13px] max-md:min-h-11">
                <input
                  type="checkbox"
                  checked={current.includes(n)}
                  disabled={busy}
                  onChange={(e) => set(e.target.checked ? [...current, n] : current.filter((x) => x !== n))}
                />
                <span className="min-w-0 truncate font-mono">{n}</span>
              </label>
            ))}
            {shown.length === 0 && known ? (
              <p className="text-[12px] text-tx3">{`No ${r.kind} integration is available to this project.`}</p>
            ) : null}
          </fieldset>
        ) : (
          <select
            aria-label={`${label} for this project`}
            className="h-9 w-full max-w-sm min-w-0 rounded-md border border-bd bg-s1 px-2.5 text-[13px] text-tx max-md:h-11"
            value={projectSet ? (current[0] ?? '') : ''}
            disabled={busy}
            onChange={(e) => (e.target.value ? set([e.target.value]) : backToDefault())}
          >
            <option value="">Use the default</option>
            {shown.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        )}
      </div>
    </li>
  );
}
