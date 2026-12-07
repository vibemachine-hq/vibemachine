/**
 * Project · Milestones (task 64, DESIGN §5 `Milestones`): legend + "+ Milestone", one `MilestoneCard` per milestone
 * in order (the current one — first not done — with an orange border): key, title, status, done/total, a segmented
 * progress bar by task status, acceptance, the last acceptance check, "Tasks →" to the Board filtered by the
 * milestone, move up / down. `?m=M1` opens the milestone drawer: progress, acceptance, check (passed / failed),
 * its tasks (each opens the Board's task drawer, `?task=KEY`), edit and delete. Every write carries If-Match.
 * VM-1016: open milestones sort by share of done tasks (highest first; `?sort=order` = plan order, where the move
 * arrows are), finished ones always last and hidden by a "Hide finished" switch remembered in this browser.
 * VM-1023: each open card shows its pace, tasks left and expected finish range (`forecast.ts`); `?view=graph` swaps
 * the cards for the dependency graph (`MilestoneGraph`).
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { MilestoneView, Project, Task } from '@vibem/shared';
import { ArrowDown, ArrowUp, Check, ChevronRight, Pencil, Plus, Trash2, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { ApiError, errorMessage } from '../../lib/api.js';
import { actorLabel, ago } from '../../ui/format.js';
import { EmptyState, Note, Pill, StatusPill, toneVar } from '../../ui/kit.js';
import { ROW, RowButton, rowProps } from '../../ui/rowlink.js';
import { Button, Dialog, Segmented, Toggle } from '../controls.js';
import { PauseAfter } from '../pause-points/PausePoints.js';
import { milestonesKey } from '../ProjectsPage.js';
import { useBoardTasks, useMilestones } from '../board/BoardPage.js';
import { forecastMilestone, forecastText } from './forecast.js';
import { MilestoneGraph } from './MilestoneGraph.js';
import { priorityTone } from '../board/model.js';
import {
  breakdownByMilestone,
  checkMilestone,
  createMilestone,
  currentOf,
  deleteMilestone,
  editMilestone,
  emptyBreakdown,
  EMPTY_MILESTONE_FORM,
  findMilestone,
  isFinished,
  listMilestones,
  milestoneFormOf,
  moveMilestone,
  progressOf,
  SEGMENTS,
  segmentsFor,
  sortMilestones,
  tasksOf,
  upsertMilestones,
  validateMilestoneForm,
  type Breakdown,
  type MilestoneForm,
  type MilestoneListSort,
} from './model.js';

/** "Hide finished" on the Milestones page (VM-1016), remembered per browser like the Board's view settings. */
export const HIDE_FINISHED_KEY = 'vm-milestones-hide-finished';

function useHideFinished(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(() => {
    try {
      return globalThis.localStorage?.getItem(HIDE_FINISHED_KEY) === '1';
    } catch {
      return false;
    }
  });
  const set = (next: boolean) => {
    setOn(next);
    try {
      globalThis.localStorage?.setItem(HIDE_FINISHED_KEY, next ? '1' : '0');
    } catch {
      // Private mode / storage full: the switch still works for this page.
    }
  };
  return [on, set];
}

const boardHref = (project: Project, query: string) => `/projects/${encodeURIComponent(project.slug)}/board?${query}`;

export function MilestonesPage({ project }: { project: Project }) {
  const [params, setParams] = useSearchParams();
  const openRef = params.get('m');
  const milestones = useMilestones(project.id);
  const tasks = useBoardTasks(project.id);
  const [form, setForm] = useState<{ milestone: MilestoneView | null } | null>(null);
  const client = useQueryClient();

  const ms = sortMilestones(milestones.data ?? []);
  const empty = Boolean(milestones.data) && ms.length === 0;
  const sort: MilestoneListSort = params.get('sort') === 'order' ? 'order' : 'progress';
  const setSort = (v: MilestoneListSort) => {
    const next = new URLSearchParams(params);
    if (v === 'order') next.set('sort', 'order');
    else next.delete('sort');
    setParams(next, { replace: true });
  };
  const view: 'cards' | 'graph' = params.get('view') === 'graph' ? 'graph' : 'cards';
  const setView = (v: 'cards' | 'graph') => {
    const next = new URLSearchParams(params);
    if (v === 'graph') next.set('view', 'graph');
    else next.delete('view');
    setParams(next, { replace: true });
  };
  const [now] = useState(() => Date.now());
  const [hideFinished, setHideFinished] = useHideFinished();
  const finished = ms.filter(isFinished).length;
  const listed = listMilestones(ms, sort).filter((m) => !hideFinished || !isFinished(m));
  const breakdown = tasks.data ? breakdownByMilestone(tasks.data) : undefined;
  const current = currentOf(ms);
  const open = findMilestone(ms, openRef);
  const none = breakdown?.get('none');
  const unassigned = none ? Object.values(none).reduce((s, n) => s + n, 0) : 0;
  const setOpen = (ref: string | null) => {
    const next = new URLSearchParams(params);
    if (ref) next.set('m', ref);
    else next.delete('m');
    setParams(next);
  };

  const reorder = useMutation({
    mutationFn: ({ id, dir }: { id: string; dir: -1 | 1 }) => moveMilestone(ms, id, dir),
    onSuccess: (updated) =>
      client.setQueryData<MilestoneView[]>(milestonesKey(project.id), (l) => upsertMilestones(l, updated)),
    onSettled: () => void client.invalidateQueries({ queryKey: ['milestones'] }),
  });

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {ms.length ? (
          <>
            <Legend />
            <span className="text-[12px] text-tx3">{`${ms.length} milestone${ms.length === 1 ? '' : 's'}`}</span>
          </>
        ) : null}
        {/* Empty: the button sits in the empty state instead (VM-424, DESIGN §6 "offer the one next action"). */}
        {empty ? null : (
          <button
            type="button"
            onClick={() => setForm({ milestone: null })}
            className="ml-auto inline-flex h-9 items-center gap-1.5 rounded-md border border-bd bg-s2 px-3 text-[13px] font-semibold text-tx hover:bg-s3"
          >
            <Plus size={14} aria-hidden="true" /> Milestone
          </button>
        )}
      </div>
      {ms.length ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <Segmented<'cards' | 'graph'>
            label="Milestones view"
            value={view}
            options={['cards', 'graph']}
            labels={{ cards: 'Milestones', graph: 'Dependency graph' }}
            onChange={setView}
          />
          {view === 'cards' ? (
            <>
              <Segmented<MilestoneListSort>
                label="Sort milestones"
                value={sort}
                options={['progress', 'order']}
                labels={{ progress: 'By progress', order: 'Plan order' }}
                onChange={setSort}
              />
              <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] text-tx2">
                <Toggle on={hideFinished} label="Hide finished milestones" onChange={setHideFinished} />
                {`Hide finished${finished ? ` (${finished})` : ''}`}
              </label>
            </>
          ) : null}
        </div>
      ) : null}
      {reorder.error ? (
        <p role="alert" className="text-[13px] text-red">
          {errorMessage(reorder.error)}
        </p>
      ) : null}
      {milestones.error ? (
        <Note tone="red">{errorMessage(milestones.error)}</Note>
      ) : milestones.isPending ? (
        <Note>Loading milestones…</Note>
      ) : ms.length === 0 ? (
        <EmptyState title="No milestones yet">
          Milestones group tasks into steps with acceptance criteria a test run checks. Add one with{' '}
          <span className="font-semibold">+ Milestone</span>, or ask the project controller to plan them.
          <div className="mt-4 flex justify-center">
            <Button kind="primary" onClick={() => setForm({ milestone: null })}>
              <Plus size={14} aria-hidden="true" /> Milestone
            </Button>
          </div>
        </EmptyState>
      ) : view === 'graph' ? (
        <MilestoneGraph project={project} tasks={tasks.data} milestones={ms} />
      ) : (
        <>
          {listed.length ? (
            <ol className="flex flex-col gap-3" aria-label="Milestones">
              {listed.map((m, i) => {
                // The arrows move within plan order and never across the open / finished boundary.
                const prev = listed[i - 1];
                const next = listed[i + 1];
                return (
                  <li key={m.id}>
                    <MilestoneCard
                      project={project}
                      m={m}
                      breakdown={breakdown ? (breakdown.get(m.id) ?? emptyBreakdown()) : undefined}
                      forecast={
                        tasks.data && !isFinished(m) ? forecastText(forecastMilestone(m, tasks.data, now)) : undefined
                      }
                      current={m.id === current?.id}
                      first={!prev || isFinished(prev) !== isFinished(m)}
                      last={!next || isFinished(next) !== isFinished(m)}
                      movable={sort === 'order'}
                      busy={reorder.isPending}
                      onOpen={() => setOpen(m.key)}
                      onMove={(dir) => reorder.mutate({ id: m.id, dir })}
                    />
                  </li>
                );
              })}
            </ol>
          ) : null}
          {hideFinished && finished ? (
            <p className="text-[12px] text-tx3" data-testid="milestones-hidden">
              {`${finished} finished milestone${finished === 1 ? '' : 's'} hidden · `}
              <button type="button" className="text-blue hover:underline" onClick={() => setHideFinished(false)}>
                Show
              </button>
            </p>
          ) : null}
        </>
      )}
      {unassigned ? (
        <p className={`mt-2 text-[12px] text-tx3 ${ms.length === 0 ? 'text-center' : ''}`}>
          {`${unassigned} task${unassigned === 1 ? ' has' : 's have'} no milestone · `}
          <Link className="text-blue hover:underline" to={boardHref(project, 'milestone=none')}>
            show on the board
          </Link>
        </p>
      ) : null}
      {openRef ? (
        <MilestoneDrawer
          project={project}
          refKey={openRef}
          m={open}
          loading={milestones.isPending}
          tasks={tasks.data}
          breakdown={open && breakdown ? (breakdown.get(open.id) ?? emptyBreakdown()) : undefined}
          onClose={() => setOpen(null)}
          onEdit={(m) => setForm({ milestone: m })}
        />
      ) : null}
      {form ? (
        <MilestoneFormDialog
          project={project}
          milestone={form.milestone}
          all={ms}
          onClose={() => setForm(null)}
          onSaved={(m) => {
            setForm(null);
            setOpen(m.key);
          }}
        />
      ) : null}
    </div>
  );
}

function Legend() {
  return (
    <ul className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-tx2" aria-label="Legend">
      {SEGMENTS.map((s) => (
        <li key={s.key} className="inline-flex items-center gap-1.5">
          <span
            className={`size-2 rounded-full ${s.key === 'todo' ? 'border border-tx3' : ''}`}
            style={{ background: s.key === 'todo' ? 'var(--s3)' : toneVar(s.tone) }}
            aria-hidden="true"
          />
          {s.label}
        </li>
      ))}
    </ul>
  );
}

/** DESIGN `SegmentedProgress`: 10 px bar split by status colours; "to do" is the empty track. */
export function SegmentedProgress({
  m,
  breakdown,
}: {
  m: Pick<MilestoneView, 'progress' | 'key'>;
  breakdown: Breakdown | undefined;
}) {
  const segs = segmentsFor(m, breakdown);
  const { done, total, pct } = progressOf(m);
  return (
    <div
      className="flex h-2.5 overflow-hidden rounded-full bg-s3"
      role="meter"
      aria-label={`${m.key} progress`}
      aria-valuenow={pct}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuetext={`${done} of ${total} done`}
    >
      {segs
        .filter((s) => s.key !== 'todo' && s.pct > 0)
        .map((s) => (
          <span
            key={s.key}
            data-segment={s.key}
            className="block h-full"
            style={{ width: `${s.pct}%`, background: toneVar(SEGMENTS.find((x) => x.key === s.key)!.tone) }}
            title={`${SEGMENTS.find((x) => x.key === s.key)!.label}: ${s.count}`}
          />
        ))}
    </div>
  );
}

/** "2 in progress · 1 review · 3 to do" (non-zero, non-done segments). */
function breakdownText(m: MilestoneView, b: Breakdown | undefined): string {
  return segmentsFor(m, b)
    .filter((s) => s.key !== 'done' && s.count > 0)
    .map((s) => `${s.count} ${SEGMENTS.find((x) => x.key === s.key)!.label.toLowerCase()}`)
    .join(' · ');
}

function CheckedMeta({ project, m }: { project: Project; m: MilestoneView }) {
  if (!m.checked) return <span className="text-tx3">Acceptance not checked yet</span>;
  const by = m.checked.by;
  const who = by.startsWith('run:') ? (
    <Link
      className="font-mono text-blue hover:underline"
      to={`/projects/${encodeURIComponent(project.slug)}/runs/${by.slice(4)}`}
    >
      {actorLabel(by)}
    </Link>
  ) : (
    <span>{actorLabel(by)}</span>
  );
  return (
    <span className="text-tx2">
      <Check size={12} className="mr-1 inline text-green" aria-hidden="true" />
      Checked by {who} · {ago(m.checked.at)}
    </span>
  );
}

function MilestoneCard({
  project,
  m,
  breakdown,
  forecast,
  current,
  first,
  last,
  movable,
  busy,
  onOpen,
  onMove,
}: {
  project: Project;
  m: MilestoneView;
  /** Undefined while the tasks load (the bar then shows the master's done / to-do counts). */
  breakdown: Breakdown | undefined;
  /** VM-1023: pace · left · expected finish; open milestones once the tasks loaded. */
  forecast?: string | undefined;
  current: boolean;
  first: boolean;
  last: boolean;
  /** Plan order (VM-1016): the move arrows show only there. */
  movable: boolean;
  busy: boolean;
  onOpen: () => void;
  onMove: (dir: -1 | 1) => void;
}) {
  const { done, total, pct } = progressOf(m);
  const b = breakdown;
  const rest = breakdownText(m, b);
  const iconBtn =
    'flex size-8 shrink-0 items-center justify-center rounded-md text-tx2 hover:bg-s2 hover:text-tx disabled:opacity-30 disabled:hover:bg-transparent max-md:size-10';
  return (
    <section
      {...rowProps()}
      className={`${ROW} min-w-0 rounded-lg border bg-s1 px-4 py-3 ${current ? 'border-ac' : 'border-bd'}`}
    >
      <article aria-label={`${m.key} ${m.title}`} data-current={current || undefined}>
        <div className="flex min-w-0 items-start gap-2">
          <span className="mt-0.5 font-mono text-[12px] text-tx3">{m.key}</span>
          <RowButton
            onClick={onOpen}
            className="min-w-0 flex-1 text-left text-[14px] leading-5 font-[650] break-words hover:underline"
          >
            {m.title}
          </RowButton>
          <div className="flex shrink-0 items-center gap-1.5">
            {current ? <Pill tone="blue">current</Pill> : null}
            <StatusPill status={m.status} />
          </div>
        </div>
        <div className="mt-2 flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <SegmentedProgress m={m} breakdown={b} />
          </div>
          {/* Fixed width, right-aligned, tabular (VM-424): every card's bar ends at the same x. */}
          <span
            data-testid="milestone-progress-label"
            className="w-[12ch] shrink-0 text-right font-mono text-[12px] whitespace-nowrap text-tx2 tabular-nums"
          >
            {`${done}/${total}`}
            <span className="ml-1.5 inline-block w-[4ch] text-tx3">{`${pct}%`}</span>
          </span>
        </div>
        {rest ? <p className="mt-1 text-[12px] text-tx3">{rest}</p> : null}
        {forecast ? (
          <p className="mt-1 text-[12px] text-tx2" data-testid="milestone-forecast">
            {forecast}
          </p>
        ) : null}
        {m.acceptance.length ? (
          <p className="mt-2 line-clamp-2 text-[13px] break-words text-tx2">
            <span className="text-tx3">Acceptance: </span>
            {m.acceptance.join(' · ')}
          </p>
        ) : (
          <p className="mt-2 text-[13px] text-tx3">No acceptance criteria.</p>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]">
          <CheckedMeta project={project} m={m} />
          <div className="ml-auto flex items-center gap-1 max-md:ml-0 max-md:w-full">
            <Link
              to={boardHref(project, `milestone=${encodeURIComponent(m.id)}`)}
              className="inline-flex h-8 items-center gap-0.5 rounded-md px-2 text-blue hover:bg-s2 max-md:h-10"
            >
              Tasks <ChevronRight size={13} aria-hidden="true" />
            </Link>
            <button
              type="button"
              onClick={onOpen}
              className="inline-flex h-8 items-center rounded-md px-2 text-tx2 hover:bg-s2 hover:text-tx max-md:h-10"
            >
              Details
            </button>
            <span className="max-md:ml-auto" />
            {movable ? (
              <>
                <button
                  type="button"
                  aria-label={`Move ${m.key} up`}
                  title="Move up"
                  disabled={first || busy}
                  onClick={() => onMove(-1)}
                  className={iconBtn}
                >
                  <ArrowUp size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label={`Move ${m.key} down`}
                  title="Move down"
                  disabled={last || busy}
                  onClick={() => onMove(1)}
                  className={iconBtn}
                >
                  <ArrowDown size={14} aria-hidden="true" />
                </button>
              </>
            ) : null}
          </div>
        </div>
      </article>
    </section>
  );
}

function Section({ title, children, right }: { title: string; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="border-t border-bd px-4 py-3">
      <h3 className="mb-1.5 flex items-center gap-2 text-[11px] font-semibold tracking-wide text-tx3 uppercase">
        {title}
        {right}
      </h3>
      {children}
    </section>
  );
}

function MilestoneDrawer({
  project,
  refKey,
  m,
  loading,
  tasks,
  breakdown,
  onClose,
  onEdit,
}: {
  project: Project;
  refKey: string;
  m: MilestoneView | undefined;
  loading: boolean;
  tasks: Task[] | undefined;
  breakdown: Breakdown | undefined;
  onClose: () => void;
  onEdit: (m: MilestoneView) => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <aside
      aria-label="Milestone details"
      className="fixed inset-y-0 right-0 z-40 flex w-[380px] flex-col border-l border-bd bg-s1 shadow-xl max-md:inset-0 max-md:w-full max-md:border-l-0"
    >
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-bd px-4">
        <span className="font-mono text-[12px] text-tx2">{m?.key ?? refKey}</span>
        {m ? <StatusPill status={m.status} /> : null}
        <div className="ml-auto flex items-center gap-1">
          {m ? (
            <button
              type="button"
              aria-label="Edit milestone"
              onClick={() => onEdit(m)}
              className="flex size-8 items-center justify-center rounded-md text-tx2 hover:bg-s2 hover:text-tx max-md:size-11"
            >
              <Pencil size={14} aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            aria-label="Close milestone"
            onClick={onClose}
            className="flex size-8 items-center justify-center rounded-md text-tx2 hover:bg-s2 hover:text-tx max-md:size-11"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {m ? (
          <DrawerBody project={project} m={m} tasks={tasks} breakdown={breakdown} onClose={onClose} />
        ) : loading ? (
          <Note>Loading…</Note>
        ) : (
          <Note tone="red">{`Milestone ${refKey} not found.`}</Note>
        )}
      </div>
    </aside>
  );
}

function DrawerBody({
  project,
  m,
  tasks,
  breakdown,
  onClose,
}: {
  project: Project;
  m: MilestoneView;
  tasks: Task[] | undefined;
  breakdown: Breakdown | undefined;
  onClose: () => void;
}) {
  const { done, total, pct } = progressOf(m);
  const list = tasks ? tasksOf(tasks, m.id) : [];
  const [check, setCheck] = useState<boolean | null>(null);
  const b = breakdown;
  return (
    <>
      <div className="px-4 py-3">
        <h2 className="text-[16px] leading-6 font-[650] break-words">{m.title}</h2>
        <div className="mt-3 flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <SegmentedProgress m={m} breakdown={b} />
          </div>
          <span className="shrink-0 font-mono text-[12px] text-tx2">{`${done}/${total} · ${pct}%`}</span>
        </div>
        <ul className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[12px] text-tx2">
          {segmentsFor(m, b)
            .filter((s) => s.count > 0)
            .map((s) => (
              <li key={s.key} className="inline-flex items-center gap-1">
                <span
                  className={`size-2 rounded-full ${s.key === 'todo' ? 'border border-tx3' : ''}`}
                  style={{
                    background: s.key === 'todo' ? 'var(--s3)' : toneVar(SEGMENTS.find((x) => x.key === s.key)!.tone),
                  }}
                  aria-hidden="true"
                />
                {`${SEGMENTS.find((x) => x.key === s.key)!.label} ${s.count}`}
              </li>
            ))}
        </ul>
        {m.status === 'open' ? (
          <p className="mt-2 text-[12px] text-tx3">
            Done when every task (cancelled ones aside) is done and the acceptance is checked.
          </p>
        ) : null}
        <div className="mt-3 empty:hidden">
          <PauseAfter
            projectId={project.id}
            target={{ kind: 'milestone', id: m.id, key: m.key, done: m.status !== 'open' }}
          />
        </div>
      </div>
      <Section title="Acceptance">
        {m.acceptance.length ? (
          <ul className="flex flex-col gap-1 text-[13px]">
            {m.acceptance.map((a, i) => (
              <li key={i} className="flex gap-2 break-words">
                <span
                  className={`mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded border ${
                    m.checked ? 'border-green text-green' : 'border-bd'
                  }`}
                  aria-hidden="true"
                >
                  {m.checked ? <Check size={11} /> : null}
                </span>
                <span className="min-w-0">{a}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[13px] text-tx3">No acceptance criteria. Edit the milestone to add them.</p>
        )}
        <div className="mt-2 text-[12px]">
          <CheckedMeta project={project} m={m} />
          {m.checked?.note ? <p className="mt-1 text-[12px] break-words text-tx2">{m.checked.note}</p> : null}
        </div>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button onClick={() => setCheck(true)}>
            <Check size={13} aria-hidden="true" /> Check passed
          </Button>
          <Button onClick={() => setCheck(false)}>
            <X size={13} aria-hidden="true" /> Check failed
          </Button>
        </div>
        {check !== null ? <CheckDialog m={m} passed={check} onClose={() => setCheck(null)} /> : null}
      </Section>
      <Section
        title={`Tasks${tasks ? ` (${list.length})` : ''}`}
        right={
          <Link
            to={boardHref(project, `milestone=${encodeURIComponent(m.id)}`)}
            className="ml-auto text-[12px] font-normal tracking-normal text-blue normal-case hover:underline"
          >
            Open on the board
          </Link>
        }
      >
        {!tasks ? (
          <p className="text-[13px] text-tx3">Loading tasks…</p>
        ) : list.length === 0 ? (
          <p className="text-[13px] text-tx3">No tasks in this milestone yet. Pick it in a task&apos;s form.</p>
        ) : (
          <ul className="-mx-2 flex flex-col">
            {list.map((t) => (
              <li key={t.id}>
                <Link
                  to={boardHref(project, `task=${encodeURIComponent(t.key)}`)}
                  className={`flex min-h-9 items-center gap-2 rounded-md px-2 py-1.5 text-[13px] hover:bg-s2 max-md:min-h-11 ${
                    t.status === 'cancelled' ? 'opacity-60' : ''
                  }`}
                >
                  <span className="w-14 shrink-0 font-mono text-[11px] text-tx3">{t.key}</span>
                  <span className="min-w-0 flex-1 truncate" title={t.title}>
                    {t.title}
                  </span>
                  <Pill tone={priorityTone(t.priority)} mono>
                    {`P${t.priority}`}
                  </Pill>
                  <StatusPill status={t.status} />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Section>
      <DeleteMilestone m={m} onDeleted={onClose} />
    </>
  );
}

function CheckDialog({ m, passed, onClose }: { m: MilestoneView; passed: boolean; onClose: () => void }) {
  const client = useQueryClient();
  const [note, setNote] = useState('');
  const id = useId();
  const save = useMutation({
    mutationFn: () => checkMilestone(m, passed, note),
    onSuccess: (v) => {
      client.setQueryData<MilestoneView[]>(milestonesKey(m.project_id), (l) => upsertMilestones(l, [v]));
      void client.invalidateQueries({ queryKey: ['milestones'] });
      onClose();
    },
  });
  return (
    <Dialog
      title={passed ? `${m.key}: acceptance passed` : `${m.key}: acceptance failed`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind={passed ? 'primary' : 'danger'} disabled={save.isPending} onClick={() => save.mutate()}>
            {passed ? 'Record pass' : 'Record failure'}
          </Button>
        </>
      }
    >
      <p className="mb-2">
        {passed
          ? 'Marks the acceptance as checked. The milestone is done once all its tasks are done too.'
          : 'Clears the last check, so the milestone stays (or goes back to) open.'}
      </p>
      <label htmlFor={id} className="mb-1 block text-[12px] text-tx2">
        Note (optional)
      </label>
      <textarea
        id={id}
        value={note}
        rows={3}
        onChange={(e) => setNote(e.target.value)}
        className="w-full rounded-md border border-bd bg-bg px-2 py-1.5 text-[13px] text-tx"
      />
      {save.error ? <p className="mt-2 text-red">{errorMessage(save.error)}</p> : null}
    </Dialog>
  );
}

function DeleteMilestone({ m, onDeleted }: { m: MilestoneView; onDeleted: () => void }) {
  const client = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const del = useMutation({
    mutationFn: () => deleteMilestone(m),
    onSuccess: () => {
      client.setQueryData<MilestoneView[]>(milestonesKey(m.project_id), (l) => (l ?? []).filter((x) => x.id !== m.id));
      void client.invalidateQueries({ queryKey: ['milestones'] });
      // Its tasks lose the milestone.
      void client.invalidateQueries({ queryKey: ['tasks'] });
      setConfirm(false);
      onDeleted();
    },
  });
  return (
    <div className="border-t border-bd px-4 py-3">
      <Button kind="danger" onClick={() => setConfirm(true)}>
        <Trash2 size={13} aria-hidden="true" /> Delete milestone
      </Button>
      {confirm ? (
        <Dialog
          title={`Delete ${m.key}?`}
          onClose={() => setConfirm(false)}
          actions={
            <>
              <Button onClick={() => setConfirm(false)}>Keep</Button>
              <Button kind="danger" disabled={del.isPending} onClick={() => del.mutate()}>
                Delete
              </Button>
            </>
          }
        >
          {`Its ${m.progress.total} task${m.progress.total === 1 ? '' : 's'} keep existing without a milestone.`}
          {del.error ? <p className="mt-2 text-red">{errorMessage(del.error)}</p> : null}
        </Dialog>
      ) : null}
    </div>
  );
}

/** The key the master gives a milestone created without one (next `M<n>`). */
function nextKey(all: readonly MilestoneView[]): string {
  const nums = all.map((m) => Number(m.key.slice(1))).filter(Number.isFinite);
  return `M${nums.length ? Math.max(...nums) + 1 : 0}`;
}

const input =
  'h-9 w-full min-w-0 rounded-md border border-bd bg-bg px-2.5 text-[13px] text-tx placeholder:text-tx3 max-md:h-11';

export function MilestoneFormDialog({
  project,
  milestone,
  all,
  onClose,
  onSaved,
}: {
  project: Project;
  /** null = new milestone. */
  milestone: MilestoneView | null;
  all: MilestoneView[];
  onClose: () => void;
  onSaved: (m: MilestoneView) => void;
}) {
  const client = useQueryClient();
  const id = useId();
  const [base, setBase] = useState<{ m: MilestoneView | null; form: MilestoneForm }>(() => ({
    m: milestone,
    form: milestone ? milestoneFormOf(milestone) : EMPTY_MILESTONE_FORM,
  }));
  const [form, setForm] = useState<MilestoneForm>(base.form);
  const [invalid, setInvalid] = useState<string | null>(null);
  const title = useRef<HTMLInputElement>(null);
  useEffect(() => title.current?.focus(), []);

  const save = useMutation({
    mutationFn: (f: MilestoneForm) =>
      base.m ? editMilestone(base.m, base.form, f) : createMilestone(project.id, f, all),
    onSuccess: (m) => {
      client.setQueryData<MilestoneView[]>(milestonesKey(project.id), (l) => upsertMilestones(l, [m]));
      void client.invalidateQueries({ queryKey: ['milestones'] });
      onSaved(m);
    },
  });
  const conflict = save.error instanceof ApiError && save.error.code === 'version_conflict';
  const reload = () => {
    const details = (save.error as ApiError).details as { current?: MilestoneView } | undefined;
    const current = details?.current ?? all.find((m) => m.id === base.m?.id) ?? base.m;
    if (!current) return;
    // The conflict answer carries the stored milestone without progress; keep the listed counts.
    const merged = { ...base.m, ...current } as MilestoneView;
    const fresh = milestoneFormOf(merged);
    setBase({ m: merged, form: fresh });
    setForm(fresh);
    save.reset();
  };
  const submit = () => {
    const err = validateMilestoneForm(form, base.m ? [] : all.map((m) => m.key));
    setInvalid(err);
    if (!err) save.mutate(form);
  };
  const f = (name: string) => `${id}-${name}`;
  return (
    <Dialog
      title={base.m ? `Edit ${base.m.key}` : 'New milestone'}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={save.isPending} onClick={submit}>
            {save.isPending ? 'Saving…' : base.m ? 'Save' : 'Create milestone'}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-3 text-tx"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {!base.m ? (
          <div className="flex flex-col gap-1">
            <label htmlFor={f('key')} className="text-[12px] text-tx2">
              Key
            </label>
            <input
              id={f('key')}
              value={form.key}
              onChange={(e) => setForm((x) => ({ ...x, key: e.target.value }))}
              placeholder={`empty = ${nextKey(all)}`}
              className={`${input} font-mono`}
            />
          </div>
        ) : null}
        <div className="flex flex-col gap-1">
          <label htmlFor={f('title')} className="text-[12px] text-tx2">
            Title
          </label>
          <input
            id={f('title')}
            ref={title}
            value={form.title}
            maxLength={200}
            onChange={(e) => setForm((x) => ({ ...x, title: e.target.value }))}
            placeholder="What this step delivers"
            className={input}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={f('acc')} className="text-[12px] text-tx2">
            Acceptance
          </label>
          <textarea
            id={f('acc')}
            value={form.acceptance}
            rows={4}
            onChange={(e) => setForm((x) => ({ ...x, acceptance: e.target.value }))}
            className="min-h-24 w-full min-w-0 rounded-md border border-bd bg-bg px-2.5 py-2 text-[13px] text-tx placeholder:text-tx3"
          />
          <p className="text-[11px] text-tx3">
            {base.m?.checked
              ? 'One criterion per line. Changing them clears the last check.'
              : 'One criterion per line; a test run checks them.'}
          </p>
        </div>
        {!base.m && all.length ? (
          <p className="text-[11px] text-tx3">New milestones go after the last one; move them with the arrows.</p>
        ) : null}
        {/* Enter in a field submits. */}
        <button type="submit" className="hidden" aria-hidden="true" tabIndex={-1} />
        {invalid ? <p className="text-[13px] text-red">{invalid}</p> : null}
        {save.error ? (
          <p role="alert" className="text-[13px] text-red">
            {conflict ? 'The milestone changed while you were editing. ' : errorMessage(save.error)}
            {conflict ? (
              <button type="button" onClick={reload} className="text-blue hover:underline">
                Reload it (your changes are dropped)
              </button>
            ) : null}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
