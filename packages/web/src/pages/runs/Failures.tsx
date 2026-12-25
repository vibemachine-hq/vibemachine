/**
 * The Failures card (VM-2828) on the project Runs tab, beside the flaky tests, in expert mode: the project's failure
 * diagnoses (`GET /projects/:id/diagnoses`, SPEC §6.4 "Failure diagnosis"), one row per cause — how often and when it
 * was seen, its runs and tasks as links, who has it, what came out. Open ones (held, sent) first; done ones behind the
 * filter. The owner sends a held one to its controller (`POST /diagnoses/:id/send`) or records an outcome with a note
 * (`POST /diagnoses/:id/outcome`), which closes its Inbox notice.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { DIAGNOSIS_OUTCOMES, type Diagnosis, type DiagnosisOutcome, type Project } from '@vibem/shared';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useId, useState } from 'react';
import { useMe } from '../../auth/AuthGate.js';
import { api, errorMessage } from '../../lib/api.js';
import { EntityLink, type EntityRef } from '../../ui/EntityLink.js';
import { ago, fullTime, shortId } from '../../ui/format.js';
import { Card, ErrorLine, LoadError, Pill, QueryRefreshError, type Tone } from '../../ui/kit.js';
import { AREA, Button, Dialog, INPUT, Segmented } from '../controls.js';

export type FailureView = 'open' | 'done';
export const failuresKey = (projectId: string, view: FailureView) => ['diagnoses', projectId, view] as const;

/** Rows shown before "Show more", and runs of a row before "+N". */
const ROWS = 20;
const RUNS = 5;
const NOT_OWNER = 'Only the owner can send a failure to the controller or record its outcome.';

export const KIND_WORDS: Record<Diagnosis['kind'], string> = {
  run_failed: 'run failed',
  merge_conflict: 'merge conflict',
  merge_failed: 'merge failed',
  job_failed: 'job failed',
};

export const OUTCOME_WORDS: Record<DiagnosisOutcome, string> = {
  retry: 'Retried',
  reopen: 'Task reopened',
  fix: 'Fix proposed',
  report: 'Reported to the owner',
  none: 'Nothing to do',
  bug: 'Bug filed',
};

const STATUS: Record<Diagnosis['status'], { tone: Tone; title: string }> = {
  held: { tone: 'yellow', title: 'Not sent to a controller: it waits for you' },
  sent: { tone: 'blue', title: 'With the controller, no outcome yet' },
  done: { tone: 'green', title: 'An outcome is recorded' },
};

/** Last seen first. */
export function bySeen(items: readonly Diagnosis[]): Diagnosis[] {
  return [...items].sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at));
}

/** "3 open · 1 held", or that none is open. */
export function failuresSummary(open: readonly Diagnosis[]): string {
  if (!open.length) return 'no open failures';
  const held = open.filter((d) => d.status === 'held').length;
  return `${open.length} open${held ? ` · ${held} held` : ''}`;
}

/** The tasks of a diagnosis: those of the failed run, the merge task and the one its outcome names. */
export function failureTasks(d: Pick<Diagnosis, 'facts' | 'ref'>): string[] {
  const keys = [...d.facts.task_keys, d.facts.merge?.task, d.ref];
  return [...new Set(keys.filter((k): k is string => Boolean(k)))];
}

/** Why a held failure cannot go to its controller; null when it can. */
function sendRefused(d: Diagnosis, project: Pick<Project, 'internal'>): string | null {
  return d.target === 'global' && project.internal && d.facts.mode === 'controller'
    ? 'The Controller itself failed: it cannot diagnose its own failure.'
    : null;
}

// A row of links on phones: each 44 × 44 px itself, so neighbours never share a hit area.
const LINK = 'max-md:inline-flex max-md:min-h-11 max-md:min-w-11 max-md:items-center';

function useRefreshFailures() {
  const qc = useQueryClient();
  return () => {
    for (const root of ['diagnoses', 'inbox', 'needs-me']) void qc.invalidateQueries({ queryKey: [root] });
  };
}

/** Records what came of a failure, with a note. */
export function OutcomeDialog({ diagnosis: d, onClose }: { diagnosis: Diagnosis; onClose: () => void }) {
  const refresh = useRefreshFailures();
  const ids = useId();
  const [outcome, setOutcome] = useState<DiagnosisOutcome | null>(null);
  const [note, setNote] = useState('');
  const [ref, setRef] = useState('');
  const save = useMutation({
    mutationFn: (to: DiagnosisOutcome) =>
      api.ops.reportDiagnosis({
        params: { id: d.id },
        body: { outcome: to, note: note.trim(), ...(ref.trim() ? { ref: ref.trim() } : {}) },
      }),
    onSuccess: () => {
      refresh();
      onClose();
    },
  });
  const missing = !outcome ? 'Choose an outcome' : note.trim().length < 3 ? 'Write a note' : undefined;
  return (
    <Dialog
      size="form"
      title="Record the outcome"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind="primary"
            disabled={missing !== undefined || save.isPending}
            {...(missing ? { title: missing } : {})}
            onClick={() => outcome && save.mutate(outcome)}
          >
            {save.isPending ? 'Saving…' : 'Record outcome'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="[overflow-wrap:anywhere] text-tx">{d.title}</p>
        <fieldset className="flex flex-col">
          <legend className="mb-1 text-[12px] text-tx3">Outcome</legend>
          {DIAGNOSIS_OUTCOMES.map((o) => (
            <label key={o} className="flex min-h-8 items-center gap-2 text-tx max-md:min-h-11">
              <input type="radio" name={`${ids}-outcome`} checked={outcome === o} onChange={() => setOutcome(o)} />
              {OUTCOME_WORDS[o]}
            </label>
          ))}
        </fieldset>
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Note: the cause and what was done</span>
          <textarea className={AREA} rows={3} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Task (optional)</span>
          <input
            className={INPUT}
            maxLength={64}
            placeholder="e.g. VM-123"
            value={ref}
            onChange={(e) => setRef(e.target.value)}
          />
        </label>
        {d.notice_id ? <p className="text-[12px] text-tx3">Its notice in the Inbox closes.</p> : null}
        {save.error ? <ErrorLine>{errorMessage(save.error)}</ErrorLine> : null}
      </div>
    </Dialog>
  );
}

function FailureActions({ d, project, owner }: { d: Diagnosis; project: Project; owner: boolean }) {
  const refresh = useRefreshFailures();
  const [asking, setAsking] = useState(false);
  const send = useMutation({
    mutationFn: () => api.ops.sendDiagnosis({ params: { id: d.id } }),
    onSettled: refresh,
  });
  const refused = owner ? sendRefused(d, project) : NOT_OWNER;
  return (
    <div className="flex min-w-0 flex-col gap-1 md:items-end">
      <div className="flex flex-wrap gap-2 max-md:flex-col">
        {d.status === 'held' ? (
          <Button
            disabled={refused !== null || send.isPending}
            {...(refused ? { title: refused } : {})}
            onClick={() => send.mutate()}
          >
            {send.isPending ? 'Sending…' : 'Send to the controller'}
          </Button>
        ) : null}
        <Button disabled={!owner} {...(owner ? {} : { title: NOT_OWNER })} onClick={() => setAsking(true)}>
          Record outcome…
        </Button>
      </div>
      {send.error ? <ErrorLine className="text-[12px]">{errorMessage(send.error)}</ErrorLine> : null}
      {asking ? <OutcomeDialog diagnosis={d} onClose={() => setAsking(false)} /> : null}
    </div>
  );
}

function FailureRow({ d, project, owner }: { d: Diagnosis; project: Project; owner: boolean }) {
  const [allRuns, setAllRuns] = useState(false);
  const newest = [...d.run_ids].reverse();
  const runs = allRuns ? newest : newest.slice(0, RUNS);
  const tasks = failureTasks(d);
  // A ref may name something else than a task of this project: then it is text.
  const taskLink = (key: string): EntityRef | null =>
    key.startsWith(`${project.key_prefix}-`) ? { kind: 'task', project: project.slug, key } : null;
  const job = d.facts.job;
  return (
    <li className="flex min-w-0 gap-3 py-3 max-md:flex-col" data-testid="failure" data-status={d.status}>
      <div className="flex min-w-0 flex-1 flex-col gap-1 text-[12px] text-tx2">
        <p className="text-[13px] font-medium [overflow-wrap:anywhere] text-tx">{d.title}</p>
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Pill tone={STATUS[d.status].tone} title={STATUS[d.status].title}>
            {d.status}
          </Pill>
          <span>{KIND_WORDS[d.kind]}</span>
          <span>{d.count === 1 ? 'seen once' : `seen ${d.count} times`}</span>
          <span title={fullTime(d.last_seen_at)}>{`last ${ago(d.last_seen_at)}`}</span>
        </p>
        {runs.length || tasks.length || job ? (
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {runs.length ? <span className="text-tx3">{d.run_ids.length === 1 ? 'Run' : 'Runs'}</span> : null}
            {runs.map((id) => (
              <EntityLink
                key={id}
                to={{ kind: 'run', project: project.slug, id, mode: d.facts.mode ?? undefined }}
                className={`font-mono ${LINK}`}
              >
                {shortId(id)}
              </EntityLink>
            ))}
            {newest.length > runs.length ? (
              <button
                type="button"
                className={`text-blue hover:underline ${LINK}`}
                onClick={() => setAllRuns(true)}
                aria-label={`Show ${newest.length - runs.length} more runs`}
              >
                {`+${newest.length - runs.length}`}
              </button>
            ) : null}
            {job ? (
              <>
                <span className="text-tx3">Job</span>
                <EntityLink to={{ kind: 'job', id: job.id }} className={LINK}>
                  {job.kind}
                </EntityLink>
              </>
            ) : null}
            {tasks.length ? <span className="text-tx3">{tasks.length === 1 ? 'Task' : 'Tasks'}</span> : null}
            {tasks.map((key) => (
              <EntityLink key={key} to={taskLink(key)} className={`font-mono [overflow-wrap:anywhere] ${LINK}`}>
                {key}
              </EntityLink>
            ))}
          </p>
        ) : null}
        {d.outcome ? (
          <p className="[overflow-wrap:anywhere]">
            <span className="font-semibold text-tx">{OUTCOME_WORDS[d.outcome]}</span>
            {d.note ? `: ${d.note}` : ''}
          </p>
        ) : null}
      </div>
      {d.status === 'done' ? null : <FailureActions d={d} project={project} owner={owner} />}
    </li>
  );
}

/** What a view of the list shows: its rows, that there are none, loading, or why it could not be read. */
export function FailureList({
  project,
  view,
  owner,
  q,
}: {
  project: Project;
  view: FailureView;
  owner: boolean;
  q: { data: readonly Diagnosis[] | undefined; error: unknown; isFetching: boolean; refetch: () => unknown };
}) {
  const [shown, setShown] = useState(ROWS);
  if (!q.data) {
    if (!q.error) return <p className="text-[12px] text-tx3">Loading…</p>;
    return (
      <div className="-mx-4">
        <LoadError what="the failures" error={q.error} retrying={q.isFetching} onRetry={() => void q.refetch()} />
      </div>
    );
  }
  const items = bySeen(q.data);
  return (
    <>
      <QueryRefreshError what="the failures" q={q} />
      {items.length === 0 ? (
        <p className="text-[12px] text-tx3">
          {view === 'open' ? 'No failure waits for an outcome.' : 'No failure has an outcome yet.'}
        </p>
      ) : (
        <>
          {view === 'open' && !owner ? <p className="text-[12px] text-tx3">{NOT_OWNER}</p> : null}
          <ul className="flex min-w-0 flex-col divide-y divide-bd" aria-label={`Failures: ${view}`}>
            {items.slice(0, shown).map((d) => (
              <FailureRow key={d.id} d={d} project={project} owner={owner} />
            ))}
          </ul>
          {items.length > shown ? (
            <div className="flex justify-center">
              <Button onClick={() => setShown(shown + ROWS)}>{`Show more (${items.length - shown})`}</Button>
            </div>
          ) : null}
        </>
      )}
    </>
  );
}

function useFailures(projectId: string, view: FailureView, enabled = true) {
  return useQuery({
    queryKey: failuresKey(projectId, view),
    queryFn: async () =>
      (
        await api.ops.listDiagnoses({
          params: { id: projectId },
          query: { 'filter[status]': view === 'open' ? 'held,sent' : 'done', limit: 500 } as never,
        })
      ).items as Diagnosis[],
    enabled,
  });
}

export function FailuresCard({ project }: { project: Project }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<FailureView>('open');
  const me = useMe().data;
  const waiting = useFailures(project.id, 'open');
  const done = useFailures(project.id, 'done', open && view === 'done');
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <Card>
      <div data-testid="failures-card">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-h-11 w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 px-4 py-2 text-start hover:bg-s2"
          data-testid="failures"
        >
          <span className="flex shrink-0 items-center gap-1.5 text-[13px] font-[650]">
            <Chevron size={14} aria-hidden="true" className="text-tx3" />
            Failures
          </span>
          <span className="min-w-0 text-[12px] text-tx2">
            {waiting.data ? failuresSummary(waiting.data) : waiting.error ? errorMessage(waiting.error) : '…'}
          </span>
        </button>
        {open ? (
          <div className="flex min-w-0 flex-col gap-2 border-t border-bd px-4 py-3">
            <Segmented<FailureView>
              label="Failures"
              value={view}
              options={['open', 'done']}
              labels={{ open: 'Open', done: 'Done' }}
              onChange={setView}
              fill
            />
            <FailureList
              key={view}
              project={project}
              view={view}
              owner={me?.scope === 'owner'}
              q={view === 'open' ? waiting : done}
            />
          </div>
        ) : null}
      </div>
    </Card>
  );
}
