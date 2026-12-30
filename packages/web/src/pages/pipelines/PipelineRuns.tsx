/**
 * Pipeline runs (task VM-990, SPEC §17.45.5): a pipeline's runs, newest first, and one run with its trigger, each
 * step's status, attempts, exit code, duration, outputs and log (redacted by the master), Rerun from here on the
 * steps the master allows it for, Rerun (from the first step that did not succeed) and Cancel. Active runs refresh
 * every 2 s (step progress has no event of its own); pipeline events refresh the rest.
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Pipeline, PipelineRun, PipelineRunDetail, PipelineRunStep, Project } from '@vibem/shared';
import { ArrowLeft, ChevronDown, ChevronRight, RotateCcw, Square } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, errorMessage, isNotFound } from '../../lib/api.js';
import { ago, fullTime } from '../../ui/format.js';
import { ENTITY_HIT, EntityLink, type EntityRef } from '../../ui/EntityLink.js';
import { Pill, EmptyState, ErrorLine, Note, QueryRefreshError, QueryLoadError } from '../../ui/kit.js';
import { LoadOlder, nextCursor, pageItems, refreshOf, type ListPage } from '../../ui/LoadOlder.js';
import { useProjectMap, useTrash } from '../../ui/projects.js';
import { ROW, RowLink, rowProps } from '../../ui/rowlink.js';
import { Button, Dialog } from '../controls.js';
import { buildName } from '../builds/buildModel.js';
import { inTrash } from '../ProjectTrash.js';
import { usePickers } from './PipelineEditor.js';
import {
  defaultRerunStep,
  durationText,
  isActiveRun,
  PIPELINE_DISABLED,
  pipelineRemoved,
  rerunnableSteps,
  runStatusTone,
  runTriggerTask,
  runTriggerText,
  statusLabel,
  stepDuration,
  targetEntity,
  type TargetEntity,
} from './model.js';
import { latestError } from '../../lib/latestError.js';
import { openClean } from '../../lib/openClean.js';

export const runsKey = (pipelineId: string) => ['pipelines', 'runs', pipelineId] as const;
export const runKey = (runId: string) => ['pipelines', 'run', runId] as const;

export function RunStatus({ status }: { status: string }) {
  return <Pill tone={runStatusTone(status)}>{statusLabel(status)}</Pill>;
}

export function PipelineRunsList({
  pipeline,
  base,
  trashed = false,
}: {
  pipeline: Pipeline;
  base: string;
  /** Its project is in the trash: nothing starts it. */
  trashed?: boolean;
}) {
  const q = useInfiniteQuery({
    queryKey: runsKey(pipeline.id),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      (await api.ops.listPipelineRuns({
        params: { id: pipeline.id },
        query: { limit: 50, ...(pageParam ? { cursor: pageParam } : {}) } as never,
      })) as ListPage<PipelineRun>,
    getNextPageParam: nextCursor,
    // A refresh reads every loaded page again: the more pages, the slower.
    refetchInterval: (query) =>
      pageItems(query.state.data).some(isActiveRun) ? 3000 * query.state.data!.pages.length : false,
  });
  const runs = pageItems(q.data);
  const projects = useProjectMap();
  const slug = pipeline.project_id ? projects.get(pipeline.project_id)?.slug : undefined;
  if (q.error && !q.data) return <QueryLoadError what="the runs" q={q} />;
  if (q.isPending) return <Note>Loading…</Note>;
  const failed = <QueryRefreshError what="the runs" q={refreshOf(q)} />;
  if (runs.length === 0) {
    return (
      <>
        {failed}
        <EmptyState title="No runs yet">
          {trashed ? 'Nothing starts it while the project is in the trash.' : 'Press Run, or wait for a trigger.'}
        </EmptyState>
      </>
    );
  }
  return (
    <>
      {failed}
      <ul aria-label="Runs" className="flex min-w-0 flex-col divide-y divide-bd rounded-lg border border-bd bg-s1">
        {runs.map((r) => {
          const task = runTriggerTask(r);
          // The row pattern (task 534): the run id opens the run, a click on empty space follows it, and the trigger's
          // task keeps its own link (VM-2162).
          return (
            <li
              key={r.id}
              {...rowProps()}
              className={`${ROW} flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 max-md:px-3`}
            >
              <RunStatus status={r.status} />
              <RowLink
                to={`${base}/${pipeline.name}/runs/${r.id}`}
                aria-label={`Run ${r.id.slice(-8).toLowerCase()}: ${statusLabel(r.status)}`}
                className="inline-flex items-center font-mono text-[12px] text-blue hover:underline max-md:min-h-11"
              >
                {r.id.slice(-8).toLowerCase()}
              </RowLink>
              <span className="min-w-0 flex-1 truncate text-[12px] text-tx2">
                {runTriggerText(r)}
                {task ? (
                  <>
                    {' · '}
                    <EntityLink to={slug ? { kind: 'task', project: slug, key: task } : null} className="font-mono">
                      {task}
                    </EntityLink>
                  </>
                ) : null}
                {r.rerun_of ? ` · rerun from ${r.from_step ?? 'start'}` : ''}
              </span>
              <StepDots steps={r.steps} />
              <span className="text-[12px] text-tx3" title={fullTime(r.created_at)}>
                {ago(r.created_at)}
              </span>
            </li>
          );
        })}
      </ul>
      <LoadOlder q={q} shown={runs.length} what="runs" className="mt-3" />
    </>
  );
}

const DOT: Record<string, string> = {
  succeeded: 'var(--green)',
  failed: 'var(--red)',
  running: 'var(--blue)',
  cancelled: 'var(--gray)',
  skipped: 'var(--s3)',
  pending: 'var(--s3)',
};

/** One dot per main step, coloured by status. */
function StepDots({ steps }: { steps: PipelineRunStep[] }) {
  const main = steps.filter((s) => s.phase === 'main');
  return (
    <span className="flex items-center gap-1" aria-label={main.map((s) => `${s.name} ${s.status}`).join(', ')}>
      {main.map((s) => (
        <span
          key={s.name}
          className="size-2 rounded-full ring-1 ring-bd"
          style={{ background: DOT[s.status] ?? 'var(--s3)' }}
        />
      ))}
    </span>
  );
}

export function PipelineRunView({
  project = null,
  base,
  name,
  runId,
}: {
  /** The project whose page this is; null on the global one. */
  project?: Project | null;
  base: string;
  name: string;
  runId: string;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const q = useQuery({
    queryKey: runKey(runId),
    queryFn: async () => (await api.ops.getPipelineRun({ params: { id: runId } })) as PipelineRunDetail,
    refetchInterval: (query) => (query.state.data && !isActiveRun(query.state.data) ? false : 2000),
  });
  // The definition, for its approval rule (VM-1252); the same cache entry as the pipeline page (`pipelineKey`).
  const scope = q.data?.project_id ?? null;
  const pipeline = useQuery({
    queryKey: ['pipelines', 'one', scope ?? 'global', name] as const,
    queryFn: async () =>
      (await api.ops.getPipeline({ params: { id: name }, query: scope ? { project: scope } : {} })) as Pipeline,
    enabled: q.data !== undefined,
  });
  // The trash is read-only (VM-3048): a run there is a record, but one that still runs can be cancelled
  // (VM-3053). The global page has only the project's id.
  const trash = useTrash(project === null && scope !== null);
  const trashed = project ? inTrash(project) : (trash.data ?? []).some((p) => p.id === scope);
  const [rerunFrom, setRerunFrom] = useState<string | null>(null);
  const done = (r?: PipelineRun) => {
    void qc.invalidateQueries({ queryKey: ['pipelines', 'runs'] });
    void qc.invalidateQueries({ queryKey: runKey(runId) });
    if (r && r.id !== runId) navigate(`${base}/${name}/runs/${r.id}`);
  };
  const cancel = useMutation({
    mutationFn: async () => (await api.ops.cancelPipelineRun({ params: { id: runId } })) as PipelineRun,
    onSuccess: () => done(),
  });
  const rerun = useMutation({
    mutationFn: async (from: string | null) =>
      (await api.ops.rerunPipelineRun({
        params: { id: runId },
        body: from ? { from_step: from } : {},
      })) as PipelineRun,
    onSuccess: (r) => {
      setRerunFrom(null);
      done(r);
    },
  });
  const askRerun = (step: string | null) => {
    openClean(rerun);
    setRerunFrom(step);
  };
  // Runs outlive their pipeline (VM-2100): a deleted one (or a newer pipeline of the same name) leaves the run as a
  // record, read-only, with the way back to the pipelines list.
  const removed = q.data !== undefined && pipelineRemoved(q.data, pipeline.data, isNotFound(pipeline.error));
  const projects = useProjectMap();
  const pickers = usePickers();
  const back = (
    <Link
      to={removed ? base : `${base}/${name}/runs`}
      className="inline-flex items-center gap-1 text-[12px] text-tx3 hover:text-tx"
    >
      <ArrowLeft size={13} aria-hidden="true" /> {removed ? 'Pipelines' : name}
    </Link>
  );
  if (q.error && (!q.data || isNotFound(q.error))) {
    return (
      <EmptyState title={isNotFound(q.error) ? 'Run not found' : 'Run not loaded'}>
        {isNotFound(q.error) ? 'This pipeline run does not exist.' : <QueryLoadError what="the run" q={q} />} {back}
      </EmptyState>
    );
  }
  const run = q.data;
  if (!run) return <Note>Loading…</Note>;
  const active = isActiveRun(run);
  const allowed = removed || trashed ? new Set<string>() : rerunnableSteps(run);
  const firstFailed = removed || trashed ? null : defaultRerunStep(run);
  const rerunWhy = pipeline.data?.enabled === false ? PIPELINE_DISABLED : undefined;
  const main = run.steps.filter((s) => s.phase === 'main');
  const rollback = run.steps.filter((s) => s.phase === 'rollback');
  const error = latestError(cancel, rerun);
  const owner = run.project_id ? projects.get(run.project_id) : undefined;
  const task = runTriggerTask(run);
  // The nodes and integrations its steps use (VM-2162): from the definition, while it is the version this run used.
  const def = !removed && pipeline.data?.version === run.pipeline_version ? pipeline.data : undefined;
  const entities = new Map<string, TargetEntity>();
  for (const s of [
    ...(def?.steps ?? []).map((x) => ['main', x] as const),
    ...(def?.rollback_steps ?? []).map((x) => ['rollback', x] as const),
  ]) {
    const e = targetEntity(s[1].target, pickers.nodes, pickers.integrations);
    if (e) entities.set(`${s[0]}-${s[1].name}`, e);
  }
  const runRef = (id: string): EntityRef => ({ kind: 'pipeline', project: owner?.slug, name, run: id });
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label={`Pipeline run ${run.id}`}>
      <QueryRefreshError what="this run" q={q} />
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {back}
        <h2 className="font-mono text-[15px] font-semibold">run {run.id.slice(-8).toLowerCase()}</h2>
        <RunStatus status={run.status} />
        <span className="ml-auto flex flex-wrap gap-2 max-md:ml-0">
          {active ? (
            <Button kind="danger" disabled={cancel.isPending} onClick={() => cancel.mutate()}>
              <Square size={12} aria-hidden="true" /> Cancel
            </Button>
          ) : firstFailed ? (
            <Button disabled={!!rerunWhy} title={rerunWhy} onClick={() => askRerun(firstFailed)}>
              <RotateCcw size={13} aria-hidden="true" /> Rerun from {firstFailed}
            </Button>
          ) : null}
        </span>
      </div>
      <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-0.5 rounded-lg border border-bd bg-s1 px-4 py-3 text-[12px] max-md:px-3">
        {removed ? (
          <>
            <dt className="text-tx3">Pipeline</dt>
            <dd className="min-w-0 break-words text-tx2">
              <EntityLink
                to={{ kind: 'pipeline', project: owner?.slug, name: run.pipeline_name }}
                exists={false}
                className="font-mono"
              >
                {run.pipeline_name}
              </EntityLink>{' '}
              was deleted — this run stays as a record and cannot be rerun
            </dd>
          </>
        ) : null}
        {/* In words too: a phone shows no tooltip on the greyed-out Rerun. */}
        {!removed && !trashed && !active && rerunWhy ? (
          <>
            <dt className="text-tx3">Pipeline</dt>
            <dd className="min-w-0 break-words text-tx2">disabled: enable it to rerun</dd>
          </>
        ) : null}
        {run.project_id && !base.startsWith('/projects/') ? (
          <>
            <dt className="text-tx3">Project</dt>
            <dd className="min-w-0 break-words text-tx2">
              <EntityLink to={owner ? { kind: 'project', slug: owner.slug, internal: owner.internal } : null}>
                {owner?.name ?? 'a project not listed'}
              </EntityLink>
            </dd>
          </>
        ) : null}
        <dt className="text-tx3">Trigger</dt>
        <dd className="min-w-0 break-words text-tx2">
          {runTriggerText(run)}
          {task ? (
            <>
              {' · '}
              <EntityLink to={owner ? { kind: 'task', project: owner.slug, key: task } : null} className="font-mono">
                {task}
              </EntityLink>
            </>
          ) : null}
        </dd>
        {run.status === 'waiting_approval' ? (
          <>
            <dt className="text-tx3">Approval</dt>
            <dd className="min-w-0 break-words text-yellow" data-testid="waiting-approval">
              waits for your approval:{' '}
              {run.approval_item_id ? (
                <EntityLink to={{ kind: 'inbox', id: run.approval_item_id }} className={ENTITY_HIT}>
                  open the approval card
                </EntityLink>
              ) : (
                'see the inbox'
              )}
            </dd>
          </>
        ) : null}
        {ownStartApproved(run, pipeline.data) ? (
          <>
            <dt className="text-tx3">Approval</dt>
            <dd className="text-tx2">started by the owner — counts as approval (no inbox card)</dd>
          </>
        ) : null}
        <dt className="text-tx3">Version</dt>
        <dd className="text-tx2">v{run.pipeline_version}</dd>
        <dt className="text-tx3">Started</dt>
        <dd className="text-tx2" title={fullTime(run.started_at ?? run.created_at)}>
          {run.started_at ? ago(run.started_at) : `not yet (created ${ago(run.created_at)})`}
          {run.ended_at && run.started_at
            ? ` · took ${durationText(Date.parse(run.ended_at) - Date.parse(run.started_at))}`
            : ''}
        </dd>
        {Object.keys(run.vars).length ? (
          <>
            <dt className="text-tx3">Variables</dt>
            <dd className="min-w-0 font-mono break-all text-tx2">
              {Object.entries(run.vars)
                .map(([k, v]) => `${k}=${v}`)
                .join(' ')}
            </dd>
          </>
        ) : null}
        {run.builds?.length ? (
          <>
            <dt className="text-tx3">Input builds</dt>
            <dd className="flex min-w-0 flex-col gap-1 [overflow-wrap:anywhere] text-tx2">
              {run.builds.map((b) => (
                <span key={b.name}>
                  <span className="font-mono">{b.name}</span>
                  {': '}
                  {b.build ? (
                    <EntityLink
                      to={owner ? { kind: 'build', project: owner.slug, id: b.build.id } : null}
                      className={ENTITY_HIT}
                    >
                      {buildName(b.build)}
                    </EntityLink>
                  ) : (
                    <span className="text-red">no recommended build</span>
                  )}
                  {` of ${b.package} (${b.channel})`}
                </span>
              ))}
            </dd>
          </>
        ) : null}
        {run.rerun_of ? (
          <>
            <dt className="text-tx3">Rerun of</dt>
            <dd className="text-tx2">
              <EntityLink to={runRef(run.rerun_of)} className="font-mono">
                {run.rerun_of.slice(-8).toLowerCase()}
              </EntityLink>
              {run.from_step ? ` from ${run.from_step}` : ''}
            </dd>
          </>
        ) : null}
        {run.job_id ? (
          <>
            <dt className="text-tx3">Job</dt>
            <dd className="text-tx2">
              <EntityLink to={{ kind: 'job', id: run.job_id }} className="font-mono">
                {run.job_id.slice(-8).toLowerCase()}
              </EntityLink>
            </dd>
          </>
        ) : null}
        {run.error ? (
          <>
            <dt className="text-tx3">Error</dt>
            <dd className="min-w-0 break-words text-red">{run.error}</dd>
          </>
        ) : null}
      </dl>
      {error ? (
        <p role="alert" className="text-[12px] break-words text-red">
          {errorMessage(error)}
        </p>
      ) : null}
      <StepList
        title="Steps"
        steps={main}
        logs={run.logs}
        active={active}
        rerunnable={allowed}
        onRerun={askRerun}
        rerunWhy={rerunWhy}
        entities={entities}
      />
      {rollback.length ? (
        <StepList
          title="Rollback"
          steps={rollback}
          logs={run.logs}
          active={active}
          rerunnable={new Set()}
          entities={entities}
        />
      ) : null}
      {rerunFrom && !trashed ? (
        <Dialog
          title={`Rerun from ${rerunFrom}?`}
          onClose={() => setRerunFrom(null)}
          actions={
            <>
              <Button onClick={() => setRerunFrom(null)}>Cancel</Button>
              <Button kind="primary" disabled={rerun.isPending} onClick={() => rerun.mutate(rerunFrom)}>
                <RotateCcw size={13} aria-hidden="true" /> Rerun
              </Button>
            </>
          }
        >
          A new run of version {run.pipeline_version} with the same trigger, commits and variables. The steps before{' '}
          <span className="font-mono">{rerunFrom}</span> are skipped and their outputs copied.
          {rerun.error ? <ErrorLine className="mt-2 break-words">{errorMessage(rerun.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </section>
  );
}

function StepList({
  title,
  steps,
  logs,
  active,
  rerunnable,
  onRerun,
  rerunWhy,
  entities,
}: {
  title: string;
  steps: PipelineRunStep[];
  logs: Record<string, string>;
  active: boolean;
  rerunnable: Set<string>;
  onRerun?: (step: string) => void;
  /** Why Rerun is greyed out; absent = it works. */
  rerunWhy?: string | undefined;
  /** `<phase>-<step>` → the node or integration its target names (VM-2162). */
  entities: ReadonlyMap<string, TargetEntity>;
}) {
  // Open by default: the running step, else the failed ones.
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [touched, setTouched] = useState(false);
  const auto = steps.filter((s) => s.status === 'running' || s.status === 'failed').map((s) => s.name);
  const shown = touched ? open : new Set(auto);
  const toggle = (name: string) => {
    const next = new Set(shown);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setOpen(next);
    setTouched(true);
  };
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-2">
      <h3 className="text-[13px] font-semibold text-tx2">{title}</h3>
      <ol className="flex min-w-0 flex-col gap-2">
        {steps.map((s, i) => {
          const on = entities.get(`${s.phase}-${s.name}`);
          return (
            <li
              key={`${s.phase}-${s.name}`}
              aria-label={`Step ${s.name}: ${statusLabel(s.status)}`}
              className="min-w-0 rounded-lg border border-bd bg-s1"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2">
                <button
                  type="button"
                  aria-expanded={shown.has(s.name)}
                  aria-label={`${shown.has(s.name) ? 'Hide' : 'Show'} log of ${s.name}`}
                  onClick={() => toggle(s.name)}
                  className="flex min-h-8 min-w-0 flex-1 items-center gap-2 text-start max-md:min-h-11 max-md:basis-full"
                >
                  {shown.has(s.name) ? (
                    <ChevronDown size={14} className="shrink-0 text-tx3" aria-hidden="true" />
                  ) : (
                    <ChevronRight size={14} className="shrink-0 text-tx3" aria-hidden="true" />
                  )}
                  <span className="w-5 shrink-0 text-right font-mono text-[11px] text-tx3">{i + 1}.</span>
                  <span className="min-w-0 truncate font-mono text-[13px] font-semibold">{s.name}</span>
                  <Pill mono tone="tx2">
                    {s.target}
                  </Pill>
                  <RunStatus status={s.status} />
                </button>
                <span className="ml-auto flex flex-wrap items-center gap-2 text-[12px] text-tx3">
                  {on ? (
                    <span className="min-w-0 break-all">
                      on{' '}
                      <EntityLink to={on.ref} exists={on.exists} className="font-mono text-tx2">
                        {on.label}
                      </EntityLink>
                    </span>
                  ) : null}
                  {s.attempts > 1 ? <span>{s.attempts} attempts</span> : null}
                  <StepCode step={s} />
                  <StepTime step={s} />
                  {onRerun && rerunnable.has(s.name) ? (
                    <Button
                      disabled={!!rerunWhy}
                      title={rerunWhy}
                      onClick={() => onRerun(s.name)}
                      label={`Rerun from ${s.name}`}
                    >
                      <RotateCcw size={12} aria-hidden="true" /> Rerun from here
                    </Button>
                  ) : null}
                </span>
              </div>
              {s.error ? <p className="px-3 pb-2 text-[12px] break-words text-tx2">{s.error}</p> : null}
              {shown.has(s.name) ? <StepLog step={s} log={logs[s.name] ?? ''} active={active} /> : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** A running step's time ticks every second. */
/**
 * The step's result code: `exit N` of a command, the status of an http step (VM-1252: it has no process exit code; a
 * failed one names the status in its error).
 */
export function StepCode({ step }: { step: Pick<PipelineRunStep, 'target' | 'exit_code' | 'outputs'> }) {
  if (step.target === 'http') {
    return step.outputs.status ? <span className="font-mono">HTTP {step.outputs.status}</span> : null;
  }
  return step.exit_code !== null ? <span className="font-mono">exit {step.exit_code}</span> : null;
}

function StepTime({ step }: { step: PipelineRunStep }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (step.status !== 'running') return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [step.status]);
  const d = stepDuration(step, now);
  return d ? <span>{d}</span> : null;
}

function StepLog({ step, log, active }: { step: PipelineRunStep; log: string; active: boolean }) {
  const outputs = Object.entries(step.outputs);
  return (
    <div className="flex min-w-0 flex-col gap-2 border-t border-bd px-3 py-2">
      {outputs.length ? (
        <dl
          className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 text-[12px]"
          aria-label={`Outputs of ${step.name}`}
        >
          {outputs.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="font-mono text-tx3">{k}</dt>
              <dd className="min-w-0 font-mono break-all text-tx2">{v}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <pre
        aria-label={`Log of ${step.name}`}
        className="max-h-[420px] min-w-0 overflow-auto rounded-md bg-bg px-3 py-2 font-mono text-[12px] leading-[18px] whitespace-pre-wrap text-tx2 [overflow-wrap:anywhere]"
      >
        {log ||
          (step.status === 'pending'
            ? 'Not started yet.'
            : active && step.status === 'running'
              ? 'Waiting for output…'
              : 'No output.')}
      </pre>
    </div>
  );
}

/**
 * The owner's own manual start of a pipeline with approval on is its approval (SPEC §17.45, VM-989): the run page says
 * so, or an approval pipeline's run that went straight to running looks like it skipped approval (VM-1252).
 */
export function ownStartApproved(
  run: Pick<PipelineRun, 'trigger' | 'created_by'>,
  pipeline: Pick<Pipeline, 'approval'> | undefined,
): boolean {
  return !!pipeline?.approval && run.trigger.type === 'manual' && run.created_by === 'owner';
}
