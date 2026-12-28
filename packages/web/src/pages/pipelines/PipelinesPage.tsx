/**
 * Pipelines page (task VM-990, SPEC §17.45.7), per project (`/projects/<slug>/pipelines`) and global (`/pipelines`):
 * the list; a pipeline's editor with Test (the dry-run's plan), Run (variables, a step to start from), Delete and the
 * shared save bar while something is changed (VM-2783); its runs; one run with per-step status and logs, Rerun from here and Cancel (`PipelineRuns.tsx`). The global
 * page lists every pipeline and edits the global ones; a project's open on its project page.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Pipeline, PipelinePlan, PipelineRun, Project } from '@vibem/shared';
import { ArrowLeft, FlaskConical, Play, Plus, Trash2, Workflow } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router';
import { api, conflictVersion, errorMessage, isNotFound } from '../../lib/api.js';
import { useDocumentTitle } from '../../shell/Shell.js';
import { ago } from '../../ui/format.js';
import { SaveBar } from '../../ui/ConfigEditor.js';
import { EmptyState, ErrorLine, LoadError, Note, Pill, QueryRefreshError, QueryLoadError } from '../../ui/kit.js';
import { Skeleton } from '../../ui/Skeleton.js';
import { useAllProjects, useProjects } from '../../ui/projects.js';
import { EntityLink } from '../../ui/EntityLink.js';
import { RowLink } from '../../ui/rowlink.js';
import { AREA, Button, Dialog, Segmented } from '../controls.js';
import { inTrash } from '../ProjectTrash.js';
import { AutomationRow, AutomationRows, AutomationSection, ROW_BUTTON } from '../automations/AutomationRow.js';
import { PipelineEditor } from './PipelineEditor.js';
import { PipelineRunView, PipelineRunsList, RunStatus } from './PipelineRuns.js';
import {
  FIELD_LABELS,
  FIELDS,
  NEW_SEGMENT,
  blankDraft,
  changedCount,
  draftAfterSave,
  draftJson,
  draftOf,
  lineProblems,
  linesProblem,
  mergeNewer,
  openClashes,
  parseDraftJson,
  parseKv,
  PIPELINE_DISABLED,
  pipelinesBase,
  problemList,
  type Problem,
  rebaseDraft,
  sameDraft,
  sameField,
  saveBody,
  storedFields,
  triggerText,
  viewOf,
  type Draft,
  type Newer,
} from './model.js';
import { dropSentTabDraft, readTabJson, useTabDraft, writeTabDraft } from '../../ui/drafts.js';

export const pipelinesKey = (scope: string) => ['pipelines', 'list', scope] as const;
export const pipelineKey = (scope: string, name: string) => ['pipelines', 'one', scope, name] as const;

export function usePipelineList(project: Project | null) {
  return useQuery({
    queryKey: pipelinesKey(project?.id ?? 'all'),
    queryFn: async () =>
      (
        await api.ops.listPipelines({
          query: { limit: 200, ...(project ? { project: project.id } : {}) } as never,
        })
      ).items as Pipeline[],
  });
}

/** The global page's document title (a project's page sets its own). */
export function GlobalPipelinesTitle({ sub }: { sub: string }) {
  const view = viewOf(sub);
  useDocumentTitle(view.kind === 'list' ? 'Pipelines' : `Pipelines · ${'name' in view ? view.name : 'new'}`);
  return null;
}

/** The global Pipelines page (VM-990): every pipeline; the global ones are edited here. */
export function GlobalPipelines() {
  const { '*': sub = '' } = useParams();
  return (
    <div className="mx-auto flex max-w-[1240px] flex-col gap-3">
      <GlobalPipelinesTitle sub={sub} />
      <PipelinesPage project={null} sub={sub} />
    </div>
  );
}

/** `sub` = the path below the pipelines page (`deploy-web/runs/<id>`). */
export function PipelinesPage({ project, sub }: { project: Project | null; sub: string }) {
  const view = viewOf(sub);
  const base = pipelinesBase(project?.slug ?? null);
  if (view.kind === 'list') return <PipelineList project={project} base={base} />;
  if (view.kind === 'new' && project && inTrash(project)) {
    return (
      <EmptyState title="No new pipeline here">
        The project is in the trash: restore it to add one.{' '}
        <Link className="text-blue hover:underline" to={base}>
          All pipelines
        </Link>
      </EmptyState>
    );
  }
  if (view.kind === 'new') return <PipelineDetail project={project} base={base} name={null} tab="editor" />;
  if (view.kind === 'run') {
    return <PipelineRunView project={project} base={base} name={view.name} runId={view.runId} />;
  }
  return <PipelineDetail project={project} base={base} name={view.name} tab={view.tab} />;
}

function PipelineList({ project, base }: { project: Project | null; base: string }) {
  const list = usePipelineList(project);
  const projects = useProjects();
  const navigate = useNavigate();
  const items = list.data ?? [];
  // On a project's page its pipelines are its own: no lookup in the project list needed.
  const projectOf = (id: string | null) =>
    id ? (project?.id === id ? project : projects.data?.find((p) => p.id === id)) : undefined;
  // One primary per view: the global page's; on the Automation tab every add button is secondary (VM-1445).
  // The trash is read-only (VM-3034): its pipelines can be looked at, not run or changed.
  const trashed = project !== null && inTrash(project);
  const add = trashed ? null : (
    <Button
      kind={project ? 'secondary' : 'primary'}
      onClick={() => navigate(`${base}/${NEW_SEGMENT}`)}
      label="New pipeline"
    >
      <Plus size={14} aria-hidden="true" />
      <span>Pipeline</span>
    </Button>
  );
  const none = list.data?.length === 0;
  const about =
    'A pipeline runs commands on a node, a server or an integration when something happens — a merge, a finished task, a closed milestone, a tag, a schedule — or when you press Run.';
  return (
    <AutomationSection
      id="Pipelines"
      title="Pipelines"
      count={items.length || undefined}
      empty={
        none && project ? (
          <>
            <span>{`No pipelines yet. ${about}${trashed ? '' : ' Ask the controller to plan one with you, or add one here.'}`}</span>
            {add}
          </>
        ) : undefined
      }
      page={
        none && !project ? (
          <EmptyState title="No pipelines yet" action={add}>
            {`${about} Global pipelines have no repos; project pipelines live on their project’s page.`}
          </EmptyState>
        ) : undefined
      }
      actions={none ? undefined : add}
    >
      <QueryRefreshError what="the pipelines" q={list} />
      {list.error && !list.data ? (
        <LoadError
          what="the pipelines"
          error={list.error}
          retrying={list.isFetching}
          onRetry={() => void list.refetch()}
        />
      ) : list.isPending ? (
        <Skeleton cards={[4]} />
      ) : items.length === 0 ? null : (
        <AutomationRows label="Pipeline list">
          {items.map((p) => {
            const owner = projectOf(p.project_id);
            const href = p.project_id
              ? owner
                ? `${pipelinesBase(owner.slug)}/${p.name}`
                : null
              : `${pipelinesBase(null)}/${p.name}`;
            return (
              <PipelineRow
                key={p.id}
                pipeline={p}
                href={href}
                trashed={trashed}
                owner={project ? undefined : (owner ?? null)}
              />
            );
          })}
        </AutomationRows>
      )}
    </AutomationSection>
  );
}

/** One pipeline as an Automation row (VM-1445): name (opens it), triggers, last run, Run…, ⋮ Edit / Test / Runs / Delete. */
function PipelineRow({
  pipeline: p,
  href,
  owner,
  trashed,
}: {
  pipeline: Pipeline;
  /** Its page; null when its project is not listed. */
  href: string | null;
  /** The global list: its project (null = a project not listed); undefined on a project's page. */
  owner?: Pick<Project, 'slug' | 'name'> | null | undefined;
  /** Its project is in the trash: only its definition and runs open. */
  trashed: boolean;
}) {
  const navigate = useNavigate();
  const [dialog, setDialog] = useState<'test' | 'run' | 'delete' | null>(null);
  const base = href ? href.slice(0, href.lastIndexOf('/')) : '';
  const trigger = `${p.triggers.length ? p.triggers.map(triggerText).join(' · ') : 'no trigger'} · ${p.steps.length} step${
    p.steps.length === 1 ? '' : 's'
  }${p.approval ? ' · approval' : ''}`;
  return (
    <AutomationRow
      label={`Pipeline ${p.name}`}
      opens={href !== null}
      off={!p.enabled}
      icon={<Workflow size={14} aria-hidden="true" />}
      name={
        // One line from 768 px: the name is cut with dots, the pills keep their width (VM-2761). A phone wraps it all;
        // there the link's 44 px reach into the space around it instead of making the row taller.
        <span className="flex min-w-0 items-center gap-2 max-md:flex-wrap">
          {href ? (
            <RowLink
              to={href}
              title={p.name}
              className="min-w-0 hover:underline max-md:-my-2 max-md:inline-flex max-md:py-2 max-md:min-h-11 max-md:items-center max-md:[overflow-wrap:anywhere] md:truncate"
            >
              {p.name}
            </RowLink>
          ) : (
            <span className="min-w-0 max-md:[overflow-wrap:anywhere] md:truncate" title={p.name}>
              {p.name}
            </span>
          )}
          {owner === undefined ? null : p.project_id ? (
            // Its project's page (VM-2162); 44 px tall on a phone like the row's other links (VM-1253).
            <EntityLink
              quiet
              to={owner ? { kind: 'project', slug: owner.slug } : null}
              className="inline-flex max-w-full items-center max-md:-my-2 max-md:min-h-11 md:max-w-[45%] md:shrink-0"
            >
              <Pill tone="tx2" wrap title={owner?.name}>
                <span className="truncate">{owner?.name ?? 'project'}</span>
              </Pill>
            </EntityLink>
          ) : (
            <Pill tone="ac">global</Pill>
          )}
          {p.enabled ? null : <Pill tone="gray">disabled</Pill>}
        </span>
      }
      summary={p.description ? <span title={p.description}>{p.description}</span> : undefined}
      trigger={
        <span title={p.triggers.flatMap((t) => (t.type === 'schedule' ? [t.cron] : [])).join(' · ') || undefined}>
          {trigger}
        </span>
      }
      last={<LastRun pipeline={p} href={href} />}
      actions={
        href && !trashed ? (
          <button
            type="button"
            className={ROW_BUTTON}
            onClick={() => setDialog('run')}
            disabled={!p.enabled}
            title={p.enabled ? undefined : PIPELINE_DISABLED}
            aria-label={`Run ${p.name}…`}
          >
            <Play size={12} aria-hidden="true" />
            <span className="max-md:sr-only">Run…</span>
          </button>
        ) : null
      }
      // Below the row: beside the name it would leave no room for it.
      extra={p.missing_secrets?.length ? <NeedsSecrets names={p.missing_secrets} /> : null}
      menuLabel={trashed ? `${p.name}: runs` : `${p.name}: edit, test, runs, delete`}
      menu={
        href && trashed
          ? [{ label: 'Runs', aria: `Runs of ${p.name}`, onSelect: () => navigate(`${href}/runs`) }]
          : href
            ? [
                { label: 'Edit', aria: `Edit ${p.name}`, onSelect: () => navigate(href) },
                { label: 'Test…', aria: `Test ${p.name}`, onSelect: () => setDialog('test') },
                { label: 'Runs', aria: `Runs of ${p.name}`, onSelect: () => navigate(`${href}/runs`) },
                { label: 'Delete…', aria: `Delete ${p.name}`, danger: true, onSelect: () => setDialog('delete') },
              ]
            : []
      }
    >
      {dialog === 'test' ? <TestDialog pipeline={p} onClose={() => setDialog(null)} /> : null}
      {dialog === 'run' ? <RunDialog pipeline={p} base={base} onClose={() => setDialog(null)} /> : null}
      {dialog === 'delete' ? <DeleteDialog pipeline={p} base="" onClose={() => setDialog(null)} /> : null}
    </AutomationRow>
  );
}

function LastRun({ pipeline, href }: { pipeline: Pipeline; href: string | null }) {
  const q = useQuery({
    queryKey: ['pipelines', 'runs', pipeline.id, 'last'],
    queryFn: async () =>
      (await api.ops.listPipelineRuns({ params: { id: pipeline.id }, query: { limit: 1 } as never })).items[0] as
        PipelineRun | undefined,
  });
  const run = q.data;
  if (!run) return <span className="text-[12px] text-tx3">{q.isPending ? '' : 'never run'}</span>;
  const body = (
    <span className="flex items-center gap-2 text-[12px] whitespace-nowrap text-tx3">
      <RunStatus status={run.status} />
      {ago(run.created_at)}
    </span>
  );
  return href ? (
    <Link
      to={`${href}/runs/${run.id}`}
      aria-label={`Last run of ${pipeline.name}: ${run.status}`}
      className="inline-flex items-center max-md:-my-2 max-md:min-h-11"
    >
      {body}
    </Link>
  ) : (
    body
  );
}

/** One pipeline (or a new one): header with actions, then the editor or its runs. */
function PipelineDetail({
  project,
  base,
  name,
  tab,
}: {
  project: Project | null;
  base: string;
  name: string | null;
  tab: 'editor' | 'runs';
}) {
  const q = useQuery({
    queryKey: pipelineKey(project?.id ?? 'global', name ?? NEW_SEGMENT),
    queryFn: async () =>
      (await api.ops.getPipeline({
        params: { id: name! },
        query: project ? { project: project.id } : {},
      })) as Pipeline,
    enabled: name !== null,
  });
  // A failed refresh keeps the editor and its unsaved edits (VM-2575); only a pipeline that is gone closes it.
  if (name !== null && q.error && (!q.data || isNotFound(q.error))) {
    return (
      <EmptyState title={isNotFound(q.error) ? 'Pipeline not found' : 'Pipeline not loaded'}>
        {isNotFound(q.error) ? `There is no pipeline “${name}” here.` : <QueryLoadError what="the pipeline" q={q} />}{' '}
        <Link className="text-blue hover:underline" to={base}>
          All pipelines
        </Link>
      </EmptyState>
    );
  }
  if (name !== null && !q.data) return <Note>Loading…</Note>;
  // The global route takes any pipeline id: a project's pipeline opens on its project's page, where the editor offers
  // its project-only targets (git, node) — here its git step read 'SSH host' and a save could rewrite it (VM-1370).
  if (!project && q.data?.project_id) return <ProjectPipelineRedirect pipeline={q.data} tab={tab} />;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <QueryRefreshError what="this pipeline" q={q} />
      <PipelineScreen
        key={`${project?.id ?? 'global'}:${q.data?.id ?? 'new'}`}
        project={project}
        base={base}
        pipeline={q.data ?? null}
        tab={tab}
      />
    </div>
  );
}

function ProjectPipelineRedirect({ pipeline, tab }: { pipeline: Pipeline; tab: 'editor' | 'runs' }) {
  const all = useAllProjects();
  const owner = all.data?.find((p) => p.id === pipeline.project_id);
  if (owner) {
    const to = `${pipelinesBase(owner.slug)}/${encodeURIComponent(pipeline.name)}${tab === 'runs' ? '/runs' : ''}`;
    return <Navigate replace to={to} />;
  }
  if (all.error) return <QueryLoadError what="the projects" q={all} />;
  if (!all.data) return <Note>Loading…</Note>;
  return (
    <EmptyState title="Project pipeline">
      {`${pipeline.name} belongs to a project that is not listed; open it from its project's Pipelines tab.`}{' '}
      <Link className="text-blue hover:underline" to="/pipelines">
        All pipelines
      </Link>
    </EmptyState>
  );
}

/** Unsaved edits of a pipeline as the tab keeps them (VM-2685). */
interface KeptPipeline {
  draft: Draft;
  /** The version they were edited on, and its definition (VM-2596). */
  version?: number;
  base?: Draft;
  /** What changed elsewhere meanwhile, while the notice about it is shown. */
  newer?: Newer | null;
  /** Text of the YAML view that does not parse. */
  yaml: string | null;
}

const pipelineDraftScope = (project: Project | null, id: string) => `pipeline:${project?.id ?? 'global'}:${id}`;

function PipelineScreen({
  project,
  base,
  pipeline,
  tab,
}: {
  project: Project | null;
  base: string;
  pipeline: Pipeline | null;
  tab: 'editor' | 'runs';
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const global = project === null;
  // The trash is read-only (VM-3048): the stored definition and the runs. Unsaved edits wait in the tab for a restore.
  const trashed = project !== null && inTrash(project);
  const stored = useMemo(() => (trashed && pipeline ? draftOf(pipeline) : null), [trashed, pipeline]);
  // Unsaved edits outlive the page (VM-2685): coming back shows them again.
  const draftScope = pipelineDraftScope(project, pipeline?.id ?? 'new');
  const [kept] = useState(() => readTabJson<KeptPipeline>(draftScope, parseDraftJson));
  const [draft, setDraft] = useState<Draft>(kept?.draft ?? (pipeline ? draftOf(pipeline) : blankDraft(global)));
  const [badYaml, setBadYaml] = useState<string | null>(kept?.yaml ?? null);
  const yamlInvalid = badYaml !== null;
  const [created, setCreated] = useState(false);
  const [dialog, setDialog] = useState<'test' | 'run' | 'delete' | null>(null);
  // What the edits are based on: the stored definition as this page last took it over, and its version.
  const [based, setBased] = useState<{ draft: Draft; version: number | undefined }>(() => ({
    draft: kept?.base ?? (pipeline ? draftOf(pipeline) : blankDraft(global)),
    version: kept?.version ?? pipeline?.version,
  }));
  // Edits kept without their base (by an older build) on another version: every field that differs may be a change there.
  const [newer, setNewer] = useState<Newer | null>(
    kept?.newer ?? (kept && !kept.base && kept.version !== pipeline?.version ? { taken: [], clash: FIELDS } : null),
  );
  const saved = based.draft;
  // YAML that does not parse is an edit too: the draft does not have it, Discard drops it (VM-2581).
  const dirty = yamlInvalid || !sameDraft(draft, saved);
  const keptText =
    dirty && !created
      ? draftJson({ draft, version: based.version, base: based.draft, newer, yaml: badYaml } satisfies KeptPipeline)
      : null;
  useTabDraft(draftScope, keptText);
  // Lines the form cannot read (VM-2580): Save would drop them, so it waits; a closed step hides its own message.
  const unread = lineProblems(draft);
  // The last failed save's problems in words, the step names as they were then (VM-1820).
  const [problems, setProblems] = useState<Problem[] | null>(null);
  const reload = () => qc.invalidateQueries({ queryKey: ['pipelines', 'one'] });
  const save = useMutation({
    onMutate: () => {
      setProblems(null);
      return keptText;
    },
    onError: (err) => {
      setProblems(problemList(err, draft));
      // Changed elsewhere and not loaded here yet: load it, so the page shows what changed and Save works again.
      if (conflictVersion(err) !== null) return reload();
    },
    mutationFn: async (sentDraft: Draft) => {
      const body = saveBody(sentDraft);
      if (!pipeline) {
        return (await api.ops.createPipeline({
          body: { ...body, ...(project ? { project: project.id } : {}) } as never,
        })) as Pipeline;
      }
      return (await api.ops.patchPipeline(
        { params: { id: pipeline.id }, body: body as never },
        { ifVersion: based.version ?? pipeline.version },
      )) as Pipeline;
    },
    onSuccess: (p, sentDraft, sent) => {
      dropSentTabDraft(draftScope, sent);
      const stored = draftOf(p);
      // What was typed while it saved stays an unsaved change (VM-2597); YAML that does not parse keeps its text.
      const left = yamlInvalid ? draft : draftAfterSave(draft, sentDraft, stored);
      if (!pipeline) {
        setCreated(true);
        // The new pipeline opens on a page of its own, which reads them from its draft.
        if (yamlInvalid || !sameDraft(left, stored)) {
          const rest = { draft: left, version: p.version, base: stored, yaml: badYaml } satisfies KeptPipeline;
          writeTabDraft(pipelineDraftScope(project, p.id), draftJson(rest));
        }
      }
      setDraft(left);
      setBased({ draft: stored, version: p.version });
      setNewer(null);
      qc.setQueryData(pipelineKey(project?.id ?? 'global', p.name), p);
      void qc.invalidateQueries({ queryKey: ['pipelines', 'list'] });
      if (!pipeline || p.name !== pipeline.name) navigate(`${base}/${p.name}`, { replace: true });
    },
  });
  // A newer version from elsewhere (an ssh host key pinned by a dry-run, the CLI, another tab): fields without an edit
  // take it, edited ones stay and the page says so (VM-2596). YAML that does not parse waits: its edits are not known.
  // Never back to an older one: after a save the loaded pipeline can still be the one before it. Not while a save runs:
  // the newer version may be its own (VM-2597).
  const behind = pipeline !== null && pipeline.version > (based.version ?? 0);
  if (behind && !yamlInvalid && !save.isPending) {
    const stored = draftOf(pipeline);
    const next = rebaseDraft(draft, based.draft, stored);
    const edited = !sameDraft(next.draft, stored);
    setBased({ draft: stored, version: pipeline.version });
    setDraft(edited ? next.draft : stored);
    setNewer(edited ? mergeNewer(newer, next.newer) : null);
  }
  const title = pipeline ? pipeline.name : 'New pipeline';
  // The problems in words, and the fields they name marked in the form (VM-1820).
  const invalid = useMemo(() => new Set((problems ?? []).flatMap((p) => (p.path ? [p.path] : []))), [problems]);
  // The first marked field comes into view (it may be far below the fold, in a step the error opened).
  useEffect(() => {
    if (!invalid.size) return;
    const id = requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>('[data-pipeline-editor] [aria-invalid="true"]');
      el?.scrollIntoView({ block: 'center' });
      el?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(id);
  }, [invalid]);
  const onRuns = tab === 'runs' && pipeline !== null;
  // The Form | YAML switch of the editor stands at the end of the row of views (VM-2783).
  const [switchSlot, setSwitchSlot] = useState<HTMLElement | null>(null);
  // A save refused because of a newer version: the notice says what changed once that version is loaded.
  const conflict = conflictVersion(save.error);
  const saveFailed = !save.error
    ? null
    : conflict === null
      ? errorMessage(save.error)
      : `the pipeline was changed elsewhere (now v${conflict}). ` +
        ((based.version ?? 0) >= conflict
          ? 'See above what changed, then save again.'
          : 'Your edits are kept; that version is not loaded yet.');
  const waiting = behind && yamlInvalid && !save.isPending;
  const notice = useRef<HTMLDivElement>(null);
  // Refused by Save at the bottom: the notice at the top comes into view.
  useEffect(() => {
    if (conflict !== null && newer) notice.current?.scrollIntoView({ block: 'center' });
  }, [conflict, newer]);
  // In the bar, on screen wherever the form is scrolled to; the lists at the top have every problem.
  const barError = yamlInvalid
    ? 'The YAML does not parse'
    : unread.length
      ? `Fix first: ${unread[0]}`
      : save.error
        ? `Not saved: ${problems?.length ? problems[0]!.text : saveFailed}`
        : null;
  const disabledWhy = !pipeline ? 'Save it first' : dirty ? 'Save the changes first' : undefined;
  // A disabled pipeline starts no run; one being switched on needs the save first.
  const runWhy = pipeline && !pipeline.enabled && !draft.enabled ? PIPELINE_DISABLED : disabledWhy;
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label={`Pipeline ${title}`}>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Link to={base} className="inline-flex items-center gap-1 text-[12px] text-tx3 hover:text-tx">
          <ArrowLeft size={13} aria-hidden="true" /> Pipelines
        </Link>
        <h2 className="min-w-0 font-mono text-[15px] font-semibold break-all">{title}</h2>
        {pipeline ? <span className="text-[12px] text-tx3">v{pipeline.version}</span> : null}
        {pipeline && !pipeline.enabled ? <Pill tone="gray">disabled</Pill> : null}
        <NeedsSecrets names={pipeline?.missing_secrets} />
        {trashed ? null : (
          <span className="ml-auto flex flex-wrap gap-2">
            {onRuns ? null : (
              <Button disabled={!!disabledWhy} title={disabledWhy} onClick={() => setDialog('test')}>
                <FlaskConical size={13} aria-hidden="true" /> Test
              </Button>
            )}
            <Button disabled={!!runWhy} title={runWhy} onClick={() => setDialog('run')}>
              <Play size={13} aria-hidden="true" /> Run
            </Button>
            {pipeline && !onRuns ? (
              <Button square label={`Delete ${pipeline.name}`} onClick={() => setDialog('delete')}>
                <Trash2 size={13} aria-hidden="true" />
              </Button>
            ) : null}
          </span>
        )}
      </div>
      {pipeline?.missing_secrets?.length ? (
        <p role="alert" className="rounded-md border border-red/50 px-3 py-2 text-[12px] break-words text-red">
          {`N${needsText(pipeline.missing_secrets).slice(1)}: ${pipeline.missing_secrets.length === 1 ? 'it is' : 'they are'} not in the vault, so its runs fail. Set ${pipeline.missing_secrets.length === 1 ? 'it' : 'them'} again under `}
          <Link to="/settings/secrets" className="text-blue hover:underline">
            Settings › Secrets
          </Link>
          {trashed ? '.' : ', or pick other secrets below.'}
        </p>
      ) : null}
      {unread.length && !trashed ? (
        <div role="alert" className="rounded-md border border-red/50 px-3 py-2 text-[12px] text-red">
          <p className="font-semibold">Fix these lines before you save or switch to YAML:</p>
          <ul className="mt-1 list-disc pl-5">
            {unread.map((t) => (
              <li key={t} className="break-words">
                {t}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {pipeline && dirty && !trashed && (newer || waiting) ? (
        <div ref={notice}>
          <NewerNotice
            version={pipeline.version}
            newer={newer}
            waiting={waiting}
            draft={draft}
            saved={saved}
            onTake={(k) => setDraft({ ...draft, [k]: saved[k] })}
          />
        </div>
      ) : null}
      {save.error && conflict === null && !trashed ? (
        <div role="alert" className="rounded-md border border-red/50 px-3 py-2 text-[12px] text-red">
          {problems && problems.length > 0 ? (
            <>
              <p className="font-semibold">The pipeline was not saved:</p>
              <ul className="mt-1 list-disc pl-5">
                {problems.map((p) => (
                  <li key={`${p.path ?? ''}:${p.text}`} className="break-words">
                    {p.text}
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p className="break-words">{saveFailed}</p>
          )}
        </div>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {pipeline ? (
          <Segmented
            label="Pipeline view"
            value={tab}
            options={['editor', 'runs'] as const}
            labels={{ editor: 'Definition', runs: 'Runs' }}
            onChange={(v) => navigate(`${base}/${pipeline.name}${v === 'runs' ? '/runs' : ''}`)}
          />
        ) : null}
        <div ref={setSwitchSlot} className={onRuns ? 'hidden' : 'ml-auto'} />
      </div>
      {onRuns ? <PipelineRunsList pipeline={pipeline} base={base} trashed={trashed} /> : null}
      {/* Behind the Runs tab the editor stays only for YAML that does not parse: the draft does not have its text. */}
      {onRuns && (trashed || !yamlInvalid) ? null : stored ? (
        <PipelineEditor
          key="read"
          draft={stored}
          onChange={() => undefined}
          projectId={project?.id ?? null}
          pipelineId={pipeline?.id ?? null}
          switchSlot={switchSlot}
          readOnly
        />
      ) : (
        <div data-pipeline-editor data-edit-tracked className={onRuns ? 'hidden' : 'contents'}>
          <PipelineEditor
            draft={draft}
            onChange={setDraft}
            projectId={project?.id ?? null}
            pipelineId={pipeline?.id ?? null}
            onInvalid={setBadYaml}
            initialYaml={badYaml}
            invalid={invalid}
            switchSlot={switchSlot}
          />
        </div>
      )}
      <SaveBar
        count={dirty && !trashed ? Math.max(1, changedCount(draft, saved)) : 0}
        saving={save.isPending}
        error={dirty ? barError : null}
        blocked={yamlInvalid || unread.length > 0}
        saveLabel={pipeline ? 'Save' : 'Create'}
        onSave={() => save.mutate(draft)}
        onDiscard={() => {
          // A copy: the YAML view writes its text again for a draft it did not make, also when only its text differs.
          const stored = behind ? draftOf(pipeline) : saved;
          setDraft({ ...stored });
          setBased({ draft: stored, version: behind ? pipeline.version : based.version });
          setNewer(null);
          setProblems(null);
          save.reset();
          // What is stored now, also when no live event told this page of a change (VM-2596).
          if (pipeline) void reload();
        }}
      />
      {dialog === 'test' && pipeline && !trashed ? (
        <TestDialog pipeline={pipeline} onClose={() => setDialog(null)} />
      ) : null}
      {dialog === 'run' && pipeline && !trashed ? (
        <RunDialog pipeline={pipeline} base={base} onClose={() => setDialog(null)} />
      ) : null}
      {dialog === 'delete' && pipeline && !trashed ? (
        <DeleteDialog pipeline={pipeline} base={base} onClose={() => setDialog(null)} />
      ) : null}
    </section>
  );
}

/** The pipeline was changed elsewhere while it is edited here (VM-2596): what the page took over, and what Save replaces. */
function NewerNotice({
  version,
  newer,
  waiting,
  draft,
  saved,
  onTake,
}: {
  version: number;
  newer: Newer | null;
  /** The newer version is not merged yet: the YAML does not parse. */
  waiting: boolean;
  draft: Draft;
  saved: Draft;
  onTake: (field: keyof Draft) => void;
}) {
  const clash = newer && !waiting ? openClashes(newer, draft, saved) : [];
  // One edited since is the owner's again.
  const taken = newer && !waiting ? newer.taken.filter((k) => sameField(k, draft, saved)) : [];
  const names = (fields: readonly (keyof Draft)[]) => fields.map((k) => FIELD_LABELS[k]).join(', ');
  return (
    <div
      role="status"
      aria-label="Changed elsewhere"
      className="flex min-w-0 flex-col gap-2 rounded-md border border-yellow/50 px-3 py-2 text-[12px] text-tx2"
    >
      <p className="font-semibold text-yellow">
        {`This pipeline was changed elsewhere while you edited it (now v${version}). Your edits are kept.`}
      </p>
      {waiting ? <p>Once the YAML parses, the newer version is added to it. Discard shows the newer version.</p> : null}
      {taken.length ? <p>{`Now as stored in v${version}: ${names(taken)}.`}</p> : null}
      {clash.length ? (
        <>
          <p>{`Changed there and by you: ${names(clash)}. Save replaces the stored value with yours.`}</p>
          <ul className="flex min-w-0 flex-col gap-2">
            {clash.map((k) => (
              <li key={k} className="flex min-w-0 flex-col items-start gap-1">
                <span>{`${FIELD_LABELS[k]} in v${version}:`}</span>
                <StoredValue saved={saved} field={k} />
                <Button label={`Use the stored value: ${FIELD_LABELS[k]}`} onClick={() => onTake(k)}>
                  Use the stored value
                </Button>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}

/** A stored field to read: text as it is, anything else as YAML like the editor's YAML view. */
function StoredValue({ saved, field }: { saved: Draft; field: keyof Draft }) {
  const value = storedFields(saved, [field])[field];
  const plain =
    typeof value === 'string' ? value || '(empty)' : typeof value === 'boolean' ? (value ? 'on' : 'off') : null;
  const [yaml, setYaml] = useState('');
  const json = JSON.stringify(value);
  useEffect(() => {
    if (plain !== null) return;
    let live = true;
    void import('yaml').then(({ stringify }) => {
      if (live) setYaml(stringify(JSON.parse(json), { lineWidth: 0 }));
    });
    return () => {
      live = false;
    };
  }, [json, plain]);
  return (
    <pre
      tabIndex={0}
      aria-label={`Stored: ${FIELD_LABELS[field]}`}
      className="max-h-60 w-full overflow-auto rounded-md bg-s2 px-2 py-1 font-mono text-[12px] break-words whitespace-pre-wrap text-tx"
    >
      {plain ?? yaml}
    </pre>
  );
}

/** "needs secret X" / "needs secrets X, Y" (VM-2190). */
export function needsText(names: readonly string[]): string {
  return `needs secret${names.length === 1 ? '' : 's'} ${names.join(', ')}`;
}

/** A pipeline whose secrets are gone from the vault (VM-2190): its runs fail until they are set. */
function NeedsSecrets({ names }: { names: readonly string[] | undefined }) {
  if (!names?.length) return null;
  return (
    <span className="min-w-0 break-all" title="Not in the vault: its runs fail until they are set">
      <Pill tone="red" wrap>
        {needsText(names)}
      </Pill>
    </span>
  );
}

const CHECK_TONE = { ok: 'green', warn: 'yellow', error: 'red' } as const;

/** The dry-run: the plan of the saved version; nothing runs, nothing is sent. */
function TestDialog({ pipeline, onClose }: { pipeline: Pipeline; onClose: () => void }) {
  const qc = useQueryClient();
  const [vars, setVars] = useState('');
  const problem = linesProblem(parseKv(vars));
  const test = useMutation({
    mutationFn: async () =>
      (await api.ops.testPipeline({
        params: { id: pipeline.id },
        body: Object.keys(parseKv(vars)).length ? { vars: parseKv(vars) } : {},
      })) as PipelinePlan,
    // A dry-run may pin an SSH host key (a new version).
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['pipelines', 'one'] }),
  });
  const plan = test.data;
  return (
    <Dialog
      title={`Test ${pipeline.name}`}
      onClose={onClose}
      size="wide"
      anchor="top"
      actions={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button kind="primary" disabled={test.isPending || problem !== null} onClick={() => test.mutate()}>
            <FlaskConical size={13} aria-hidden="true" /> {plan ? 'Test again' : 'Test'}
          </Button>
        </>
      }
    >
      <div className="flex min-w-0 flex-col gap-3">
        <p>
          A dry-run of version {pipeline.version}: triggers, conditions, windows, targets, secrets (by name) and
          placeholders are checked and the plan is shown. Nothing runs and nothing is sent.
        </p>
        <label className="flex flex-col gap-1">
          <span className="text-tx2">Variables for this test (KEY=value per line, optional)</span>
          <textarea
            aria-label="Test variables"
            aria-invalid={problem ? true : undefined}
            value={vars}
            onChange={(e) => setVars(e.target.value)}
            rows={2}
            className={`${AREA} font-mono text-[12px] aria-[invalid=true]:border-red`}
          />
          {problem ? (
            <span role="alert" className="text-[12px] break-words text-red">
              {problem}
            </span>
          ) : null}
        </label>
        {test.error ? (
          <p role="alert" className="break-words text-red">
            {errorMessage(test.error)}
          </p>
        ) : null}
        {plan ? (
          <section aria-label="Plan" className="flex min-w-0 flex-col gap-2">
            <p className="flex flex-wrap items-center gap-2">
              <Pill tone={plan.ok ? 'green' : 'red'}>{plan.ok ? 'ready to run' : 'would fail'}</Pill>
              {plan.approval ? <Pill tone="yellow">needs approval</Pill> : null}
              <span className="text-[12px] text-tx3 break-words">{plan.trigger.detail}</span>
            </p>
            {plan.checks.length ? <Checks checks={plan.checks} /> : null}
            <ol className="flex min-w-0 flex-col gap-2" aria-label="Planned steps">
              {plan.steps.map((s, i) => (
                <li key={s.name} className="min-w-0 rounded-md border border-bd bg-s2 px-3 py-2">
                  <p className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-mono text-[11px] text-tx3">{i + 1}.</span>
                    <span className="font-mono font-semibold text-tx">{s.name}</span>
                    <Pill mono tone="tx2">
                      {s.target}
                    </Pill>
                  </p>
                  <p className="font-mono text-[12px] break-all text-tx2">{s.summary}</p>
                  {s.env.length ? <p className="text-[12px] break-words text-tx3">env: {s.env.join(', ')}</p> : null}
                  {s.checks.length ? <Checks checks={s.checks} /> : null}
                </li>
              ))}
            </ol>
            {plan.rollback_steps.length ? (
              <p className="text-[12px] break-words text-tx3">
                Rollback: {plan.rollback_steps.map((s) => `${s.name} (${s.summary})`).join(' · ')}
              </p>
            ) : null}
          </section>
        ) : null}
      </div>
    </Dialog>
  );
}

function Checks({ checks }: { checks: PipelinePlan['checks'] }) {
  return (
    <ul className="flex min-w-0 flex-col gap-0.5" aria-label="Checks">
      {checks.map((c, i) => (
        <li key={i} className="flex min-w-0 items-start gap-2 text-[12px]">
          <Pill tone={CHECK_TONE[c.status]}>{c.status}</Pill>
          <span className="min-w-0 break-words text-tx2">
            <span className="text-tx3">{c.check}: </span>
            {c.detail}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Run now: optional variables for this run and the step to start from. */
function RunDialog({ pipeline, base, onClose }: { pipeline: Pipeline; base: string; onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [vars, setVars] = useState('');
  const [from, setFrom] = useState('');
  const problem = linesProblem(parseKv(vars));
  const run = useMutation({
    mutationFn: async () =>
      (await api.ops.runPipeline({
        params: { id: pipeline.id },
        body: {
          ...(Object.keys(parseKv(vars)).length ? { vars: parseKv(vars) } : {}),
          ...(from ? { from_step: from } : {}),
        },
      })) as PipelineRun,
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ['pipelines', 'runs', pipeline.id] });
      navigate(`${base}/${pipeline.name}/runs/${r.id}`);
    },
  });
  return (
    <Dialog
      title={`Run ${pipeline.name}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={run.isPending || problem !== null} onClick={() => run.mutate()}>
            <Play size={13} aria-hidden="true" /> Run
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p>
          Starts version {pipeline.version} now
          {pipeline.rules.concurrency === 'skip'
            ? ' (skipped if a run is active)'
            : pipeline.rules.concurrency === 'replace'
              ? ' (an active run is cancelled)'
              : ' (after an active run ends)'}
          .{pipeline.approval ? ' Your own start counts as the approval.' : ''}
        </p>
        <label className="flex flex-col gap-1">
          <span className="text-tx2">Variables for this run (KEY=value per line, optional)</span>
          <textarea
            aria-label="Run variables"
            aria-invalid={problem ? true : undefined}
            value={vars}
            onChange={(e) => setVars(e.target.value)}
            rows={2}
            className={`${AREA} font-mono text-[12px] aria-[invalid=true]:border-red`}
          />
          {problem ? (
            <span role="alert" className="text-[12px] break-words text-red">
              {problem}
            </span>
          ) : null}
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-tx2">Start at</span>
          <select
            aria-label="Start at step"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
            className="h-9 rounded-md border border-bd bg-s1 px-2.5 text-[13px] max-md:h-11"
          >
            <option value="">the first step</option>
            {pipeline.steps.slice(1).map((s) => (
              <option key={s.name} value={s.name}>
                {s.name} (earlier steps skipped)
              </option>
            ))}
          </select>
        </label>
        {run.error ? (
          <p role="alert" className="break-words text-red">
            {errorMessage(run.error)}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

function DeleteDialog({ pipeline, base, onClose }: { pipeline: Pipeline; base: string; onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const remove = useMutation({
    mutationFn: () => api.ops.deletePipeline({ params: { id: pipeline.id } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['pipelines', 'list'] });
      // From its page: back to the list; from a list row (no base): the row goes away.
      if (base) navigate(base, { replace: true });
      else onClose();
    },
  });
  return (
    <Dialog
      title={`Delete “${pipeline.name}”?`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Keep</Button>
          <Button kind="danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
            Delete
          </Button>
        </>
      }
    >
      Its triggers stop at once and runs still waiting or running are cancelled. Its past runs and their step logs stay
      readable.
      {remove.error ? <ErrorLine className="mt-2 break-words">{errorMessage(remove.error)}</ErrorLine> : null}
    </Dialog>
  );
}
