/**
 * Pipeline runs (task VM-990, SPEC §17.45.5): a pipeline's runs, newest first, and one run with its trigger, each
 * step's status, attempts, exit code, duration, outputs and log (redacted by the master), Rerun from here on the
 * steps the master allows it for, Rerun (from the first step that did not succeed) and Cancel. Active runs refresh
 * every 2 s (step progress has no event of its own); pipeline events refresh the rest.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Pipeline, PipelineRun, PipelineRunDetail, PipelineRunStep } from '@vibem/shared';
import { ArrowLeft, ChevronDown, ChevronRight, RotateCcw, Square } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, errorMessage, isNotFound } from '../../lib/api.js';
import { ago, fullTime } from '../../ui/format.js';
import { EmptyState, ErrorLine, Note, Pill } from '../../ui/kit.js';
import { Button, Dialog } from '../controls.js';
import {
  defaultRerunStep,
  durationText,
  isActiveRun,
  pipelineRemoved,
  rerunnableSteps,
  runStatusTone,
  runTriggerText,
  statusLabel,
  stepDuration,
} from './model.js';

export const runsKey = (pipelineId: string) => ['pipelines', 'runs', pipelineId] as const;
export const runKey = (runId: string) => ['pipelines', 'run', runId] as const;

export function RunStatus({ status }: { status: string }) {
  return <Pill tone={runStatusTone(status)}>{statusLabel(status)}</Pill>;
}

export function PipelineRunsList({ pipeline, base }: { pipeline: Pipeline; base: string }) {
  const q = useQuery({
    queryKey: runsKey(pipeline.id),
    queryFn: async () =>
      (await api.ops.listPipelineRuns({ params: { id: pipeline.id }, query: { limit: 50 } as never }))
        .items as PipelineRun[],
    refetchInterval: (query) => ((query.state.data ?? []).some(isActiveRun) ? 3000 : false),
  });
  const runs = q.data ?? [];
  if (q.error) return <Note tone="red">{errorMessage(q.error)}</Note>;
  if (q.isPending) return <Note>Loading…</Note>;
  if (runs.length === 0) {
    return <EmptyState title="No runs yet">Press Run, or wait for a trigger.</EmptyState>;
  }
  return (
    <ul aria-label="Runs" className="flex min-w-0 flex-col divide-y divide-bd rounded-lg border border-bd bg-s1">
      {runs.map((r) => (
        <li key={r.id}>
          <Link
            to={`${base}/${pipeline.name}/runs/${r.id}`}
            className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 hover:bg-s2 max-md:px-3"
          >
            <RunStatus status={r.status} />
            <span className="font-mono text-[12px] text-tx2">{r.id.slice(-8).toLowerCase()}</span>
            <span className="min-w-0 flex-1 truncate text-[12px] text-tx2">
              {runTriggerText(r)}
              {r.rerun_of ? ` · rerun from ${r.from_step ?? 'start'}` : ''}
            </span>
            <StepDots steps={r.steps} />
            <span className="text-[12px] text-tx3" title={fullTime(r.created_at)}>
              {ago(r.created_at)}
            </span>
          </Link>
        </li>
      ))}
    </ul>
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

export function PipelineRunView({ base, name, runId }: { base: string; name: string; runId: string }) {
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
  // Runs outlive their pipeline (VM-2100): a deleted one (or a newer pipeline of the same name) leaves the run as a
  // record, read-only, with the way back to the pipelines list.
  const removed = q.data !== undefined && pipelineRemoved(q.data, pipeline.data, isNotFound(pipeline.error));
  const back = (
    <Link
      to={removed ? base : `${base}/${name}/runs`}
      className="inline-flex items-center gap-1 text-[12px] text-tx3 hover:text-tx"
    >
      <ArrowLeft size={13} aria-hidden="true" /> {removed ? 'Pipelines' : name}
    </Link>
  );
  if (q.error) {
    return (
      <EmptyState title="Run not found">
        {isNotFound(q.error) ? 'This pipeline run does not exist.' : errorMessage(q.error)} {back}
      </EmptyState>
    );
  }
  const run = q.data;
  if (!run) return <Note>Loading…</Note>;
  const active = isActiveRun(run);
  const allowed = removed ? new Set<string>() : rerunnableSteps(run);
  const firstFailed = removed ? null : defaultRerunStep(run);
  const main = run.steps.filter((s) => s.phase === 'main');
  const rollback = run.steps.filter((s) => s.phase === 'rollback');
  const error = cancel.error ?? rerun.error;
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label={`Pipeline run ${run.id}`}>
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
            <Button onClick={() => setRerunFrom(firstFailed)}>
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
              <span className="font-mono">{run.pipeline_name}</span> was deleted — this run stays as a record and cannot
              be rerun
            </dd>
          </>
        ) : null}
        <dt className="text-tx3">Trigger</dt>
        <dd className="min-w-0 break-words text-tx2">{runTriggerText(run)}</dd>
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
        {run.rerun_of ? (
          <>
            <dt className="text-tx3">Rerun of</dt>
            <dd className="text-tx2">
              <Link className="font-mono text-blue hover:underline" to={`${base}/${name}/runs/${run.rerun_of}`}>
                {run.rerun_of.slice(-8).toLowerCase()}
              </Link>
              {run.from_step ? ` from ${run.from_step}` : ''}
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
        onRerun={(s) => setRerunFrom(s)}
      />
      {rollback.length ? (
        <StepList title="Rollback" steps={rollback} logs={run.logs} active={active} rerunnable={new Set()} />
      ) : null}
      {rerunFrom ? (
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
}: {
  title: string;
  steps: PipelineRunStep[];
  logs: Record<string, string>;
  active: boolean;
  rerunnable: Set<string>;
  onRerun?: (step: string) => void;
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
        {steps.map((s, i) => (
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
                {s.attempts > 1 ? <span>{s.attempts} attempts</span> : null}
                <StepCode step={s} />
                <StepTime step={s} />
                {onRerun && rerunnable.has(s.name) ? (
                  <Button onClick={() => onRerun(s.name)} label={`Rerun from ${s.name}`}>
                    <RotateCcw size={12} aria-hidden="true" /> Rerun from here
                  </Button>
                ) : null}
              </span>
            </div>
            {s.error ? <p className="px-3 pb-2 text-[12px] break-words text-tx2">{s.error}</p> : null}
            {shown.has(s.name) ? <StepLog step={s} log={logs[s.name] ?? ''} active={active} /> : null}
          </li>
        ))}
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
