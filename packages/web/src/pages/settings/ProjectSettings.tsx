/**
 * Project · Settings (task 70, DESIGN §5): `SettingsSubNav` (General, Modes & models, Limits & budget, Placement,
 * Gates, Other, MCP, Skills, Prompts, Secrets, Danger zone) beside the section. Config sections show the project's effective
 * config with provenance (`GET /projects/:id/config?effective=1&explain=1`), Override/Reset per key as pending edits,
 * the explain panel of the selected key, and a sticky Save that sends one merge patch with If-Match. The Danger zone
 * turns the project's danger switches on (owner password, auto-revert) / off, archives and deletes the project.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConfigDocument, Project } from '@vibem/shared';
import { useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { displayValue, PROJECT_CONFIG_SECTIONS, rowsOf, sectionRows, showValue } from '../../ui/config.js';
import { ConfigSaveBar, ConfigSectionPanel, SettingsSubNav, useConfigEditing } from '../../ui/ConfigEditor.js';
import { DangerSwitches } from '../../ui/DangerSwitches.js';
import { DeleteProjectCard } from './DeleteProject.js';
import { ago } from '../../ui/format.js';
import { Card, CardHeader, EmptyState, Note, StatusPill } from '../../ui/kit.js';
import { Button, Dialog } from '../controls.js';
import { ProjectMcp } from '../mcp/ProjectMcp.js';
import { PromptBuilder } from '../prompts/PromptBuilder.js';
import { Secrets } from './GlobalSettings.js';
import { SkillsPanel } from '../skills/SkillsPanel.js';
import { PackagesPanel } from '../packages/PackagesPanel.js';

/** `mcp.<mode>` lists (MCP matrix, task 138) and `prompt_builder` (Prompts, task 143) have their own editors. */
const MATRIX_PREFIXES = ['mcp', 'prompt_builder', 'skills'];

export const projectConfigKey = (projectId: string) => ['config', 'project', projectId] as const;

/** Sections still to be built (none right now; Secrets came with task 373). */
const PLACEHOLDERS: readonly { key: string; label: string; task: number; ms: string; what: string }[] = [];

type SectionKey = 'general' | (typeof PROJECT_CONFIG_SECTIONS)[number]['key'] | 'mcp' | 'skills' | 'secrets' | 'danger';

const NAV: { key: SectionKey; label: string }[] = [
  { key: 'general', label: 'General' },
  ...PROJECT_CONFIG_SECTIONS.map((s) => ({ key: s.key, label: s.label })),
  { key: 'mcp', label: 'MCP' },
  { key: 'skills', label: 'Skills' },
  { key: 'prompts', label: 'Prompts' },
  { key: 'packages', label: 'Packages' },
  { key: 'secrets', label: 'Secrets' },
  ...PLACEHOLDERS.map((p) => ({ key: p.key, label: p.label })),
  { key: 'danger', label: 'Danger zone' },
];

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
  const raw = params.get('section');
  const section: SectionKey = NAV.some((n) => n.key === raw) ? (raw as SectionKey) : 'general';
  const doc = useProjectConfig(project.id);
  const editing = useConfigEditing(doc.data, (body, version) =>
    api.ops.patchProjectConfig({ params: { id: project.id }, body: body as never }, { ifVersion: version }),
  );
  const go = (k: SectionKey) => {
    const next = new URLSearchParams(params);
    if (k === 'general') next.delete('section');
    else next.set('section', k);
    setParams(next, { replace: true });
  };
  const rows = rowsOf(doc.data);
  const counts = new Map<string, number>();
  for (const s of PROJECT_CONFIG_SECTIONS) {
    counts.set(
      s.key,
      sectionRows(rows, s, PROJECT_CONFIG_SECTIONS, MATRIX_PREFIXES).filter((r) => r.source === 'project').length,
    );
  }
  counts.set('mcp', rows.filter((r) => r.path.startsWith('mcp.') && r.source === 'project').length);
  counts.set('prompts', rows.filter((r) => r.path.startsWith('prompt_builder.') && r.source === 'project').length);
  const cfgSection = PROJECT_CONFIG_SECTIONS.find((s) => s.key === section);
  const placeholder = PLACEHOLDERS.find((p) => p.key === section);

  return (
    <div className="flex min-w-0 gap-5 max-md:flex-col max-md:gap-3">
      <SettingsSubNav<SectionKey>
        value={section}
        onChange={go}
        history={`/history?entity=project&project=${encodeURIComponent(project.slug)}`}
        items={NAV.map((n) => ({
          ...n,
          badge: counts.get(n.key) ? (
            <span className="font-mono text-[11px] text-blue" title="Project overrides">
              {counts.get(n.key)}
            </span>
          ) : undefined,
        }))}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        {cfgSection ? (
          doc.error ? (
            <Note tone="red">{errorMessage(doc.error)}</Note>
          ) : !doc.data ? (
            <Note>Loading…</Note>
          ) : (
            <ConfigSectionPanel
              title={cfgSection.label}
              hint="Project overrides win over global"
              rows={sectionRows(rows, cfgSection, PROJECT_CONFIG_SECTIONS, MATRIX_PREFIXES)}
              allRows={rows}
              layer="project"
              editing={editing}
            />
          )
        ) : section === 'mcp' ? (
          <ProjectMcp project={project} doc={doc.data} />
        ) : section === 'skills' ? (
          <SkillsPanel project={project} doc={doc.data} configKey={projectConfigKey(project.id)} />
        ) : section === 'packages' ? (
          <PackagesPanel project={project} />
        ) : section === 'prompts' ? (
          <PromptBuilder project={project} doc={doc.data} configKey={projectConfigKey(project.id)} />
        ) : section === 'secrets' ? (
          <Secrets project={project} />
        ) : placeholder ? (
          <EmptyState title={placeholder.label}>
            {placeholder.what}{' '}
            <span className="text-tx3">{`(coming in ${placeholder.ms}, task ${placeholder.task})`}</span>
          </EmptyState>
        ) : section === 'danger' ? (
          <DangerZone project={project} doc={doc.data} />
        ) : (
          <General project={project} doc={doc.data} />
        )}
        <ConfigSaveBar editing={editing} />
      </div>
    </div>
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

function General({ project, doc }: { project: Project; doc: ConfigDocument | undefined }) {
  const overrides = rowsOf(doc).filter((r) => r.source === 'project');
  return (
    <div className="flex flex-col gap-3">
      <Card>
        <CardHeader title="Project" />
        <dl className="py-2">
          <Fact label="Name">{project.name}</Fact>
          <Fact label="Slug · key prefix">
            <span className="font-mono text-[12px]">{`${project.slug} · ${project.key_prefix}`}</span>
          </Fact>
          <Fact label="Status">
            <StatusPill status={project.status} />
          </Fact>
          <Fact label="Created">{ago(project.created_at)}</Fact>
          {project.description ? <Fact label="Description">{project.description}</Fact> : null}
          {doc?.updated_at ? <Fact label="Config changed">{ago(doc.updated_at)}</Fact> : null}
        </dl>
      </Card>
      <Card>
        <CardHeader title="Project overrides" right={<span className="font-mono">{overrides.length}</span>} />
        {overrides.length === 0 ? (
          <p className="px-4 py-3 text-[13px] text-tx3">
            None — this project uses the global config. Override keys in the other sections.
          </p>
        ) : (
          <ul className="flex flex-col gap-1 px-4 py-3">
            {overrides.map((r) => (
              <li key={r.path} className="flex min-w-0 gap-2 font-mono text-[12px]">
                <span className="shrink-0 text-tx2">{r.path}</span>
                <span className="min-w-0 truncate text-tx" title={showValue(r.value)}>
                  {displayValue(r.path, r.value)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

function DangerZone({ project, doc }: { project: Project; doc: ConfigDocument | undefined }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [archiving, setArchiving] = useState(false);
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
      <DangerSwitches doc={doc} projectId={project.id} />
      <Card>
        <CardHeader title="Archive project" />
        <div className="flex flex-wrap items-center gap-3 px-4 py-3">
          <p className="min-w-0 flex-1 text-[13px] text-tx2">
            The scheduler stops starting runs; tasks, memory and history stay readable.
          </p>
          <Button kind="danger" disabled={project.status === 'archived'} onClick={() => setArchiving(true)}>
            {project.status === 'archived' ? 'Archived' : 'Archive…'}
          </Button>
        </div>
      </Card>
      <DeleteProjectCard project={project} />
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
          {archive.error ? <p className="mt-2 text-red">{errorMessage(archive.error)}</p> : null}
        </Dialog>
      ) : null}
    </div>
  );
}
