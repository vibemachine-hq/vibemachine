/**
 * Project · Settings (task 70, DESIGN §5; task 550): `SettingsSubNav` (General, MCP, Skills, Prompts, Tools (VM-875; `?section=packages` redirects there),
 * Registry (task VM-206), Secrets, Permissions (VM-901), Danger zone) beside the section. General shows the project facts and
 * the form for description, priority and definition of done (VM-2819), then the project's effective config
 * (`GET /projects/:id/config?effective=1&explain=1`) in the platform's intent groups with Basic/Advanced
 * (`SettingsGroups`): each key has a "this project" badge (Reset) or a "platform" one (with a link to the
 * platform value); changes are pending edits sent by the sticky Save as one merge patch with If-Match. The former
 * config sections (`?section=models|limits|placement|gates|other`) open General with Advanced on; General ends with
 * Save as template (VM-776) and Export (VM-2778). The Danger zone
 * turns the project's danger switches on (owner password, auto-revert) / off, marks the project done, archives and deletes it.
 */
import { OnDemand, useKitMode } from '../../ui/simple.js';
import { ReposPage, reposKey } from '../repos/ReposPage.js';
import { DanglingProvider } from '../../ui/dangling.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConfigDocument, Project, Repo } from '@vibem/shared';
import { useEffect, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { openClean } from '../../lib/openClean.js';
import { displayValue, PROJECT_CONFIG_SECTIONS, rowsOf, showValue } from '../../ui/config.js';
import {
  ConfigSaveBar,
  overrideBadge,
  SettingsSubNav,
  useConfigEditing,
  type ConfigEditing,
} from '../../ui/ConfigEditor.js';
import { GATE_HOOKS_KEY } from './gateHooksModel.js';
import { SettingsGroups } from './SettingsGroups.js';
import { configValue } from './GeneralSettings.js';
import { CycleLiveLine, ParallelismNote } from './WorkCycle.js';
import type { ConfigRow } from '../../ui/config.js';
import { SettingsSearch } from '../../ui/SettingsSearch.js';
import { DangerSwitches } from '../../ui/DangerSwitches.js';
import { inTrash } from '../ProjectTrash.js';
import { DeleteProjectCard } from './DeleteProject.js';
import { FinishProjectCard } from './FinishProject.js';
import { ProjectDetailsForm } from './ProjectDetails.js';
import { FullAccessCard } from './FullAccessCard.js';
import { TestMachinesCard } from './TestMachinesCard.js';
import { MemoryStats } from './MemoryStatsCard.js';
import { ConfigSyncFact, ConfigSyncPanel, useConfigSync } from './ConfigSyncPanel.js';
import { SaveAsTemplateRow } from '../templates/Templates.js';
import { ExportProjectRow } from '../projects/ProjectArchive.js';
import { ago } from '../../ui/format.js';
import { Card, CardHeader, ErrorLine, StatusPill, QueryLoadError } from '../../ui/kit.js';
import { Skeleton } from '../../ui/Skeleton.js';
import { Button, Dialog } from '../controls.js';
import { ProjectMcp } from '../mcp/ProjectMcp.js';
import { PromptBuilder } from '../prompts/PromptBuilder.js';
import { PromptOverrides } from '../prompts/PromptOverrides.js';
import { RulesPanel } from '../prompts/RulesPanel.js';
import { Secrets } from './GlobalSettings.js';
import { SettingsHeader } from './VaultSettings.js';
import { SkillsPanel } from '../skills/SkillsPanel.js';
import { ProjectTools } from '../tools/ProjectTools.js';
import { RegistrySettings } from './RegistrySettings.js';
import { COMMIT_IDENTITY_KEYS, CommitIdentityCard } from './CommitIdentityCard.js';
import { IssueIntakeCard } from '../integrations/IssueIntake.js';
import { ProjectIntegrationRoles } from '../integrations/ProjectRoles.js';
import { PermissionsSettings } from './PermissionsSettings.js';
import { UnknownSectionNote, useFixUnknownSection } from './UnknownSection.js';
import { DormantPill } from '../workshop/WorkshopSummary.js';
import { MODEL_TABLE_KEYS, ModelTable } from './ModelTable.js';
import { ConfigChangesProvider, RecentChangesPanel, useConfigChanges } from '../../ui/ConfigChanges.js';

/** `mcp.<mode>` lists (MCP matrix, task 138) and `prompt_builder` (Prompts, task 143) have their own editors. */
const MATRIX_PREFIXES = ['mcp', 'prompt_builder', 'skills'];

export const projectConfigKey = (projectId: string) => ['config', 'project', projectId] as const;

type SectionKey =
  | 'general'
  | 'integrations'
  | 'mcp'
  | 'skills'
  | 'prompts'
  | 'rules'
  | 'tools'
  | 'registry'
  | 'repos'
  | 'secrets'
  | 'permissions'
  | 'danger';

/** Where each key's project value comes from (VM-1020: its badge in the search). */
export function sourcesOf(rows: readonly ConfigRow[]): (path: string) => ConfigRow['source'] | undefined {
  const by = new Map(rows.map((r) => [r.path, r.source]));
  // With entries the gate webhooks have a row per field and none of their own (VM-2824).
  const hooks = rows.filter((r) => r.path.startsWith(`${GATE_HOOKS_KEY}.`));
  if (hooks.length) by.set(GATE_HOOKS_KEY, (hooks.find((r) => r.source === 'project') ?? hooks[0]!).source);
  return (path) => by.get(path);
}

/** Sections made of the project config alone: a failed read replaces them with the error (VM-2088). */
const CONFIG_SECTIONS: readonly SectionKey[] = ['mcp', 'skills', 'permissions'];

export const NAV: { key: SectionKey; label: string }[] = [
  { key: 'general', label: 'General' },
  { key: 'integrations', label: 'Integrations' },
  { key: 'mcp', label: 'MCP' },
  { key: 'skills', label: 'Skills' },
  { key: 'prompts', label: 'Prompts' },
  { key: 'rules', label: 'Rules' },
  { key: 'tools', label: 'Tools' },
  { key: 'registry', label: 'Registry' },
  { key: 'repos', label: 'Repos & Git' },
  { key: 'secrets', label: 'Secrets' },
  { key: 'permissions', label: 'Permissions' },
  { key: 'danger', label: 'Danger zone' },
];

/** The project sections simple mode lists (VM-1779); the others still open by link and in expert mode. */
const SIMPLE_SECTIONS: readonly SectionKey[] = ['general', 'repos', 'secrets', 'danger'];

export function useProjectConfig(projectId: string) {
  return useQuery({
    queryKey: projectConfigKey(projectId),
    queryFn: () =>
      api.ops.getProjectConfig({
        params: { id: projectId },
        query: { effective: true, explain: true } as never,
      }) as Promise<ConfigDocument>,
  });
}

export function ProjectSettings({ project }: { project: Project }) {
  const [params, setParams] = useSearchParams();
  // The former Packages section is Tools now (VM-875); Git joined Repos as Repos & Git (VM-1446).
  const asked = params.get('section');
  const alias = asked === 'packages' ? 'tools' : asked === 'git' ? 'repos' : null;
  const raw = alias ?? asked;
  const section: SectionKey = NAV.some((n) => n.key === raw) ? (raw as SectionKey) : 'general';
  // The former config sections (Modes & models, Limits & budget, …) are General › Advanced now (task 550).
  const legacy = !!raw && PROJECT_CONFIG_SECTIONS.some((s) => s.key === raw);
  // An unknown section (a stale link) drops `?section=` with a note, so the URL shows what is rendered (VM-413).
  const location = useLocation();
  const fixed = new URLSearchParams(params);
  fixed.delete('section');
  useFixUnknownSection(raw && !legacy && !NAV.some((n) => n.key === raw) ? raw : null, {
    pathname: location.pathname,
    search: fixed.size ? `?${fixed.toString()}` : '',
  });
  useEffect(() => {
    if (!alias) return;
    const next = new URLSearchParams(params);
    next.set('section', alias);
    setParams(next, { replace: true });
  }, [alias, params, setParams]);
  const doc = useProjectConfig(project.id);
  const editing = useConfigEditing(
    doc.data,
    (body, version, force) =>
      api.ops.patchProjectConfig(
        { params: { id: project.id }, body: body as never, ...(force ? { query: { force: true } as never } : {}) },
        { ifVersion: version },
      ),
    `project:${project.id}`,
  );
  const historyHref = `/activity/history?entity=project&project=${encodeURIComponent(project.slug)}`;
  // Recent changes with who/when and Revert per key (VM-1751): the panel under General, a line under each field.
  const changes = useConfigChanges(
    { kind: 'project', id: project.id },
    doc.data,
    (body, version) =>
      api.ops.patchProjectConfig({ params: { id: project.id }, body: body as never }, { ifVersion: version }),
    historyHref,
  );
  const go = (k: SectionKey) => {
    const next = new URLSearchParams(params);
    next.delete('setting');
    next.delete('advanced');
    next.delete('role');
    if (k === 'general') next.delete('section');
    else next.set('section', k);
    setParams(next); // pushed, so Back returns to the previous section (task 430)
  };
  const rows = rowsOf(doc.data);
  // A failed read of the project config (VM-2088): the sections that describe or edit it say so with Retry instead of
  // showing the platform defaults as this project's values.
  const loadError = doc.error && !doc.data ? <QueryLoadError what="the project's settings" q={doc} /> : null;
  const plainNav = useKitMode() === 'simple';
  // Phones fold the search into an icon beside the section picker, as on the platform page (VM-2795).
  const [searching, setSearching] = useState(false);
  const counts = new Map<string, number>();
  counts.set(
    'general',
    rows.filter((r) => r.source === 'project' && !MATRIX_PREFIXES.some((p) => r.path.startsWith(`${p}.`))).length,
  );
  counts.set('mcp', rows.filter((r) => r.path.startsWith('mcp.') && r.source === 'project').length);
  counts.set(
    'permissions',
    rows.filter((r) => r.source === 'project' && (r.path === 'permissions' || r.path.startsWith('permissions.')))
      .length,
  );
  counts.set(
    'tools',
    rows.filter((r) => r.source === 'project' && (r.path === 'tools.project' || r.path === 'tools.agent_policy'))
      .length,
  );
  counts.set(
    'repos',
    rows.filter((r) => r.source === 'project' && (COMMIT_IDENTITY_KEYS as readonly string[]).includes(r.path)).length,
  );
  counts.set('prompts', rows.filter((r) => r.path.startsWith('prompt_builder.') && r.source === 'project').length);

  return (
    <DanglingProvider projectId={project.id}>
      <ConfigChangesProvider value={changes}>
        <div className="flex min-w-0 gap-5 max-md:flex-col max-md:gap-3">
          <SettingsSubNav<SectionKey>
            value={section}
            onChange={go}
            history={historyHref}
            phoneSelect
            phoneSearch={{ open: searching, onToggle: () => setSearching((o) => !o) }}
            simpleKeys={SIMPLE_SECTIONS}
            items={NAV.map((n) => ({
              ...n,
              // The override count is a layering concept: expert only (VM-2206).
              ...(plainNav ? {} : overrideBadge(counts.get(n.key) ?? 0, 'Project overrides')),
            }))}
          />
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            <SettingsSearch
              project={project}
              valueOf={(p) => configValue(rows, editing, p)}
              sourceOf={rows.length ? sourcesOf(rows) : undefined}
              phone={{ open: searching, onClose: () => setSearching(false) }}
            />
            <SettingsHeader section={NAV.find((n) => n.key === section)!.label} />
            <UnknownSectionNote shown={NAV.find((n) => n.key === section)!.label} />
            {section === 'general' ? (
              <>
                <General
                  project={project}
                  doc={doc.data}
                  editing={editing}
                  advancedByDefault={legacy}
                  failed={!!loadError}
                />
                {loadError ? <Card>{loadError}</Card> : !doc.data ? <Skeleton title control /> : null}
                <RecentChangesPanel />
              </>
            ) : section === 'integrations' ? (
              loadError ? (
                <Card>{loadError}</Card>
              ) : (
                <>
                  <ProjectIntegrationRoles project={project} doc={doc.data} rows={rows} editing={editing} />
                  <IssueIntakeCard rows={rows} editing={editing} layer="project" />
                </>
              )
            ) : loadError && CONFIG_SECTIONS.includes(section) ? (
              <Card>{loadError}</Card>
            ) : section === 'mcp' ? (
              <ProjectMcp project={project} doc={doc.data} />
            ) : section === 'skills' ? (
              <SkillsPanel project={project} doc={doc.data} configKey={projectConfigKey(project.id)} />
            ) : section === 'tools' ? (
              loadError ? (
                <Card>{loadError}</Card>
              ) : !doc.data ? (
                <Skeleton title control />
              ) : (
                <ProjectTools project={project} rows={rows} editing={editing} />
              )
            ) : section === 'prompts' ? (
              <>
                {loadError ? <Card>{loadError}</Card> : <PromptBuilder project={project} doc={doc.data} />}
                <PromptOverrides project={project} />
              </>
            ) : section === 'rules' ? (
              <RulesPanel project={project} />
            ) : section === 'registry' ? (
              loadError ? (
                <Card>{loadError}</Card>
              ) : !doc.data ? (
                <Skeleton title control />
              ) : (
                <RegistrySettings rows={rows} editing={editing} layer="project" project={project.id} />
              )
            ) : section === 'repos' ? (
              // Repos & Git (VM-1446, design VM-1426 artboard 08): the former Repos tab as rows, then the commit identity.
              <>
                <ReposPage project={project} />
                {loadError ? (
                  <Card>{loadError}</Card>
                ) : !doc.data ? (
                  <Skeleton cards={[2]} title control />
                ) : (
                  <CommitIdentityCard
                    rows={rows}
                    editing={editing}
                    inheritHref={(path) => `/integrations/git?setting=${encodeURIComponent(path)}`}
                  />
                )}
              </>
            ) : section === 'secrets' ? (
              <Secrets project={project} />
            ) : section === 'permissions' ? (
              <PermissionsSettings project={project} doc={doc.data} configKey={projectConfigKey(project.id)} />
            ) : section === 'danger' ? (
              <DangerZone project={project} doc={doc.data} loadError={loadError} />
            ) : null}
            <ConfigSaveBar editing={editing} />
          </div>
        </div>
      </ConfigChangesProvider>
    </DanglingProvider>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[150px_minmax(0,1fr)] gap-2 px-4 py-1.5 text-[13px] max-md:grid-cols-[110px_minmax(0,1fr)]">
      <dt className="text-tx3">{label}</dt>
      <dd className="min-w-0 break-words text-tx2">{children}</dd>
    </div>
  );
}

function General({
  project,
  doc,
  editing,
  advancedByDefault,
  failed,
}: {
  project: Project;
  doc: ConfigDocument | undefined;
  editing: ConfigEditing;
  advancedByDefault: boolean;
  /** The config read failed (VM-2088): the overrides and memory are unknown, not "nothing". */
  failed: boolean;
}) {
  const rows = rowsOf(doc);
  // The MCP matrix, skills and prompt options count in their own sections.
  const overrides = rows.filter(
    (r) => r.source === 'project' && !MATRIX_PREFIXES.some((p) => r.path === p || r.path.startsWith(`${p}.`)),
  );
  const base = `/projects/${encodeURIComponent(project.slug)}/settings`;
  const sync = useConfigSync(project.id, doc?.version).data;
  const pendingSync = editing.pending.get('config_sync.enabled');
  const plain = useKitMode() === 'simple';
  const repos = useQuery({
    queryKey: reposKey(project.id),
    queryFn: async () =>
      (await api.ops.listRepos({ params: { id: project.id }, query: { limit: 100 } as never })).items as Repo[],
    enabled: !plain,
  });
  const modelTable = (embedded: boolean) => (
    <ModelTable
      rows={rows}
      editing={editing}
      layer="project"
      rulesHref={`${base}?setting=model_policy.rules`}
      embedded={embedded}
    />
  );
  return (
    <div className="flex flex-col gap-3">
      <Card>
        <CardHeader title="Project" />
        <dl className="py-2">
          <Fact label="Name">{project.name}</Fact>
          {plain ? null : (
            <Fact label="Slug · key prefix">
              <span className="font-mono text-[12px]">{`${project.slug} · ${project.key_prefix}`}</span>
            </Fact>
          )}
          {/* The project header no longer lists them (VM-2756). */}
          {plain ? null : (
            <Fact label="Repos">
              <Link to={`${base}?section=repos`} className="text-blue hover:underline">
                {repos.data ? `${repos.data.length} repo${repos.data.length === 1 ? '' : 's'}` : 'Repos & Git'}
              </Link>
            </Fact>
          )}
          <Fact label="Status">
            {/* One state per project (VM-423, VM-1260): a dormant workshop is "dormant" here too, as in the header. */}
            {project.dormant_since && project.status === 'active' ? (
              <DormantPill project={project} />
            ) : (
              <StatusPill status={project.status} />
            )}
          </Fact>
          <Fact label="Created">{ago(project.created_at)}</Fact>
          {doc?.updated_at ? <Fact label="Config changed">{ago(doc.updated_at)}</Fact> : null}
          {sync?.enabled ? (
            <Fact label="Config as code">
              <ConfigSyncFact status={sync} href={`${base}?setting=config_sync.enabled`} />
            </Fact>
          ) : null}
          <Fact label={plain ? 'Set for this project' : 'Set in this project'}>
            {failed ? (
              <span className="text-red">unknown — the project&rsquo;s settings could not be loaded</span>
            ) : !doc ? (
              <span className="text-tx3">Loading…</span>
            ) : overrides.length === 0 ? (
              <span className="text-tx3">nothing — this project uses the platform settings</span>
            ) : plain ? (
              // Simple mode (VM-2206): a count that jumps to the first one, not raw keys and values.
              <Link
                to={`${base}?setting=${encodeURIComponent(overrides[0]!.path)}`}
                className="text-blue hover:underline"
                data-testid="project-overrides-count"
              >
                {`${overrides.length} setting${overrides.length === 1 ? '' : 's'} set for this project`}
              </Link>
            ) : (
              <span className="flex flex-wrap gap-x-3 gap-y-0.5">
                {overrides.map((r) => (
                  <Link
                    key={r.path}
                    to={`${base}?setting=${encodeURIComponent(r.path)}`}
                    className="font-mono text-[12px] text-blue hover:underline"
                    title={showValue(r.value)}
                  >
                    {`${r.path} = ${displayValue(r.path, r.value)}`}
                  </Link>
                ))}
              </span>
            )}
          </Fact>
        </dl>
        <ProjectDetailsForm key={project.id} project={project} />
      </Card>
      {doc ? (
        <SettingsGroups
          rows={rows}
          editing={editing}
          layer="project"
          // The internal project is the Controller's own: its layer may hold the Controller's keys (VM-2840).
          wholeMaster={project.internal === true}
          advancedByDefault={advancedByDefault}
          sectionHref={(s) => `${base}?section=${s}`}
          dangerHref={`${base}?section=danger`}
          inheritHref={(path) => `/settings?setting=${encodeURIComponent(path)}`}
          subgroupNotes={{
            // The work cycle's switch and numbers lead the Cycle subgroup (VM-1724): lanes and the cluster cap with them.
            cycle: (
              <>
                <CycleLiveLine projectId={project.id} />
                <span className="mt-0.5 block">
                  <ParallelismNote
                    lanesHref={`/projects/${encodeURIComponent(project.slug)}/board?view=lanes`}
                    clusterCap={configValue(rows, editing, 'cluster.max_parallel_runs')}
                  />
                </span>
              </>
            ),
          }}
          hints={{
            'resources.requests.memory_mb': <MemoryStats project={project} doc={doc} />,
            'config_sync.enabled': (
              <ConfigSyncPanel
                project={project}
                version={doc.version}
                configKey={projectConfigKey(project.id)}
                pendingEnabled={pendingSync ? configValue(rows, editing, 'config_sync.enabled') === true : undefined}
              />
            ),
          }}
          // The model table (VM-1676): cells this project sets are marked, with Reset.
          subgroupLeads={{ models: modelTable(true) }}
          extras={{
            agents: (advanced) => (advanced ? null : modelTable(false)),
          }}
          replaced={[...MODEL_TABLE_KEYS]}
        />
      ) : null}
      {/* Used once or never: after the settings (VM-2778); simple mode folds them into one line (VM-2206). */}
      <OnDemand label="More: save as template, export">
        <Card className="divide-y divide-bd">
          <SaveAsTemplateRow project={project} />
          <ExportProjectRow project={project} />
        </Card>
      </OnDemand>
    </div>
  );
}

function DangerZone({
  project,
  doc,
  loadError,
}: {
  project: Project;
  doc: ConfigDocument | undefined;
  /** The project config could not be read: its switches are not shown, archive and delete still are (VM-2088). */
  loadError: ReactNode;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [archiving, setArchiving] = useState(false);
  const unarchive = useMutation({
    mutationFn: () => api.ops.resumeProject({ params: { id: project.id } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['projects'] }),
  });
  const archive = useMutation({
    mutationFn: () => api.ops.archiveProject({ params: { id: project.id } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['projects'] });
      setArchiving(false);
      void navigate('/projects');
    },
  });
  return (
    <div className="flex flex-col gap-3">
      {loadError ? (
        <Card>{loadError}</Card>
      ) : (
        <>
          <DangerSwitches doc={doc} projectId={project.id} />
          <FullAccessCard project={project} doc={doc} />
          <TestMachinesCard project={project} doc={doc} />
        </>
      )}
      <FinishProjectCard project={project} />
      {inTrash(project) ? (
        <Card>
          <CardHeader title="Delete now" />
          <p className="px-4 py-3 text-[13px] text-tx2">
            The project is already in the trash. Delete it before its time runs out in{' '}
            <Link to="/projects?status=trash" className="text-blue hover:underline">
              Projects › Trash
            </Link>
            .
          </p>
        </Card>
      ) : (
        <>
          <Card>
            <CardHeader title="Archive project" />
            <div className="flex flex-wrap items-center gap-3 px-4 py-3">
              <p className="min-w-0 flex-1 text-[13px] text-tx2">
                {project.status === 'archived'
                  ? 'Archived: the scheduler starts no runs; tasks, memory and history stay readable. Unarchive makes it active again.'
                  : 'The scheduler stops starting runs; tasks, memory and history stay readable.'}
              </p>
              {project.status === 'archived' ? (
                // Archive is the undoable choice (VM-2099): undo it where it was done.
                <Button onClick={() => unarchive.mutate()} disabled={unarchive.isPending}>
                  {unarchive.isPending ? 'Unarchiving…' : 'Unarchive'}
                </Button>
              ) : (
                <Button
                  kind="danger"
                  onClick={() => {
                    openClean(archive);
                    setArchiving(true);
                  }}
                >
                  Archive…
                </Button>
              )}
            </div>
            {unarchive.isError ? (
              <p role="alert" className="px-4 pb-3 text-[13px] text-red">
                {errorMessage(unarchive.error)}
              </p>
            ) : null}
          </Card>
          <DeleteProjectCard project={project} />
        </>
      )}
      {archiving ? (
        <Dialog
          title={`Archive ${project.name}?`}
          onClose={() => setArchiving(false)}
          actions={
            <>
              <Button onClick={() => setArchiving(false)}>Cancel</Button>
              <Button kind="danger" disabled={archive.isPending} onClick={() => archive.mutate()}>
                Archive
              </Button>
            </>
          }
        >
          <p>No new runs start in an archived project. Running runs finish.</p>
          {archive.error ? <ErrorLine className="mt-2">{errorMessage(archive.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </div>
  );
}
