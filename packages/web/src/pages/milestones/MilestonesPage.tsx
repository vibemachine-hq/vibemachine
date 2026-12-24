/**
 * Board › Milestones (task 64; VM-1443, design VM-1426 artboard 05): the view switch, a search and "+ Milestone" in one
 * row; Sort (plan order — the default —, progress, done by; `?msort=`) and the **Dependency graph** button (`?graph=1`,
 * `MilestoneGraph`, VM-1023) below; then the grouped `MilestoneTable` (Current → Open, work left → Nothing left, check
 * acceptance → Done). Each row expands in place; **Details** opens the milestone drawer (`?m=M1`): progress, acceptance
 * and its check, its tasks (each opens the Board's task drawer, `?task=KEY`), pause after it, edit and delete. Every
 * write carries If-Match. The "done by" cell and the pace come from `forecast.ts` (VM-1023).
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { MilestoneView, Project, Task } from '@vibem/shared';
import { Check, EllipsisVertical, GitFork, Pencil, Plus, Search, Trash2, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ApiError, errorMessage } from '../../lib/api.js';
import { EmptyState, ErrorLine, faultProps, Note, Pill, StatusPill, toneVar } from '../../ui/kit.js';
import { Button, Dialog, Segmented } from '../controls.js';
import { isPending, PauseAfter, usePausePoints } from '../pause-points/PausePoints.js';
import { milestonesKey } from '../ProjectsPage.js';
import { useBoardTasks, useMilestones } from '../board/BoardPage.js';
import { etaText, forecastMilestone, paceText, type MilestoneForecast } from './forecast.js';
import { MilestoneGraph } from './MilestoneGraph.js';
import { CheckDialog, CheckedMeta, MilestoneTable, type RowInfo } from './MilestoneTable.js';
import { priorityTone } from '../board/model.js';
import {
  breakdownByMilestone,
  createMilestone,
  deleteMilestone,
  editMilestone,
  emptyBreakdown,
  EMPTY_MILESTONE_FORM,
  findMilestone,
  groupMilestones,
  milestoneFormOf,
  progressOf,
  SEGMENTS,
  segmentsFor,
  sortMilestones,
  tableSortOf,
  tasksOf,
  upsertMilestones,
  validateMilestoneForm,
  type Breakdown,
  type MilestoneForm,
  type MilestoneTableSort,
} from './model.js';
import { useLiveSearchParams } from '../../ui/searchParams.js';
import { PHONE_QUERY, useMediaQuery } from '../../ui/media.js';
import { Sheet, SHEET_LABEL, SHEET_ROW, SHEET_ROW_ON } from '../../ui/Sheet.js';
import { rovingTabIndex } from '../../ui/ariaKeys.js';
import { CRITERIA_HINT } from '../../ui/criteria.js';

const boardHref = (project: Project, query: string) => `/projects/${encodeURIComponent(project.slug)}/board?${query}`;

const SORT_LABELS: Record<MilestoneTableSort, string> = { order: 'Plan order', progress: 'Progress', due: 'Done by' };

export function MilestonesPage({ project, viewSwitch }: { project: Project; viewSwitch?: ReactNode }) {
  const [params, setParams] = useLiveSearchParams();
  const openRef = params.get('m');
  const milestones = useMilestones(project.id);
  const tasks = useBoardTasks(project.id);
  const [form, setForm] = useState<{ milestone: MilestoneView | null } | null>(null);
  const [query, setQuery] = useState('');
  const phone = useMediaQuery(PHONE_QUERY);
  const [more, setMore] = useState(false);

  const ms = sortMilestones(milestones.data ?? []);
  const empty = Boolean(milestones.data) && ms.length === 0;
  const sort = tableSortOf(params.get('msort'));
  const graph = params.get('graph') === '1';
  const setParam = (key: string, value: string | null) => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value === null) next.delete(key);
        else next.set(key, value);
        return next;
      },
      { replace: true },
    );
  };
  const [now] = useState(() => Date.now());
  const breakdown = useMemo(() => (tasks.data ? breakdownByMilestone(tasks.data) : undefined), [tasks.data]);
  const forecasts = useMemo(() => {
    const out = new Map<string, MilestoneForecast>();
    if (tasks.data) for (const m of ms) if (m.status !== 'done') out.set(m.id, forecastMilestone(m, tasks.data, now));
    return out;
  }, [ms, tasks.data, now]);
  const q = query.trim().toLowerCase();
  const shown = q ? ms.filter((m) => m.key.toLowerCase().includes(q) || m.title.toLowerCase().includes(q)) : ms;
  const groups = groupMilestones(shown, sort, (m) => {
    const f = forecasts.get(m.id)?.finish;
    return f ? Date.parse(f.likely) : undefined;
  });
  const info = (m: MilestoneView): RowInfo => {
    const f = forecasts.get(m.id);
    return {
      breakdown: breakdown ? (breakdown.get(m.id) ?? emptyBreakdown()) : undefined,
      eta: m.status === 'done' ? '—' : f ? etaText(f, now) : undefined,
      pace: f && f.source === 'milestone' && f.pace.done > 0 && f.remaining > 0 ? paceText(f.pace) : undefined,
    };
  };
  const open = findMilestone(ms, openRef);
  const none = breakdown?.get('none');
  const unassigned = none ? Object.values(none).reduce((s, n) => s + n, 0) : 0;
  const setOpen = (ref: string | null) => {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (ref) next.set('m', ref);
      else next.delete('m');
      return next;
    });
  };

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {/* Phones (VM-1633): View ▾ · search · ⋮ (sort, graph) · + in one row. */}
      <div className="flex min-w-0 flex-wrap items-center gap-2 max-md:flex-nowrap">
        {viewSwitch ? <div className="min-w-0 max-md:w-auto max-md:shrink-0">{viewSwitch}</div> : null}
        {ms.length && !graph ? (
          <label className="relative flex h-9 min-w-0 flex-1 items-center max-md:h-11 md:max-w-[320px]">
            <Search size={14} className="pointer-events-none absolute left-2.5 text-tx3" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={phone ? 'Search' : 'Search milestones'}
              aria-label="Search milestones"
              className="h-full w-full min-w-0 rounded-md border border-bd bg-s1 pr-2 pl-8 text-[13px] text-tx placeholder:text-tx3 hover:border-tx3"
            />
          </label>
        ) : null}
        {phone && ms.length ? (
          <button
            type="button"
            aria-label="Sort and graph"
            aria-haspopup="dialog"
            onClick={() => setMore(true)}
            className={`inline-flex size-11 shrink-0 items-center justify-center rounded-md border bg-s1 text-tx2 ${
              sort !== 'order' || graph ? 'border-ac' : 'border-bd'
            }`}
          >
            <EllipsisVertical size={18} aria-hidden="true" />
          </button>
        ) : null}
        {/* Empty: the button sits in the empty state instead (VM-424, DESIGN §6 "offer the one next action"). */}
        {empty ? null : (
          <span className="ml-auto max-md:ml-0">
            <Button
              kind="primary"
              onClick={() => setForm({ milestone: null })}
              title="New milestone"
              label="New milestone"
            >
              <Plus size={14} aria-hidden="true" />
              <span className="max-md:hidden">Milestone</span>
            </Button>
          </span>
        )}
      </div>
      {phone && more ? (
        <Sheet title="Milestones" label="Sort and graph" onClose={() => setMore(false)}>
          <p className={SHEET_LABEL}>Sort</p>
          <div role="radiogroup" aria-label="Sort milestones" data-arrows="focus">
            {(['order', 'progress', 'due'] as const).map((v, i, all) => (
              <button
                key={v}
                type="button"
                role="radio"
                aria-checked={sort === v && !graph}
                tabIndex={rovingTabIndex(all, i, (x) => sort === x && !graph)}
                onClick={() => {
                  setMore(false);
                  setParams(
                    (prev) => {
                      const next = new URLSearchParams(prev);
                      if (v === 'order') next.delete('msort');
                      else next.set('msort', v);
                      next.delete('graph');
                      return next;
                    },
                    { replace: true },
                  );
                }}
                className={`${SHEET_ROW} ${sort === v && !graph ? SHEET_ROW_ON : ''}`}
              >
                {SORT_LABELS[v]}
              </button>
            ))}
          </div>
          <button
            type="button"
            className={`${SHEET_ROW} ${graph ? SHEET_ROW_ON : ''}`}
            aria-pressed={graph}
            onClick={() => {
              setMore(false);
              setParam('graph', graph ? null : '1');
            }}
          >
            <GitFork size={18} aria-hidden="true" className="shrink-0 text-tx2" />
            Dependency graph
          </button>
        </Sheet>
      ) : null}
      {ms.length && !phone ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 text-[12px] text-tx2">
          {graph ? null : (
            <>
              <span className="max-md:hidden">Sort</span>
              <Segmented<MilestoneTableSort>
                label="Sort milestones"
                value={sort}
                options={['order', 'progress', 'due']}
                labels={SORT_LABELS}
                onChange={(v) => setParam('msort', v === 'order' ? null : v)}
              />
            </>
          )}
          <span className="ml-auto">
            <Button onClick={() => setParam('graph', graph ? null : '1')} title="Tasks and their dependencies">
              <GitFork size={14} aria-hidden="true" /> {graph ? 'Back to the table' : 'Dependency graph'}
            </Button>
          </span>
        </div>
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
      ) : graph ? (
        <MilestoneGraph project={project} tasks={tasks.data} milestones={ms} />
      ) : shown.length === 0 ? (
        <Note>{`No milestone matches “${query.trim()}”.`}</Note>
      ) : (
        <MilestoneTable
          // A new search or sort starts from the current milestone expanded again.
          key={`${q}|${sort}`}
          project={project}
          all={ms}
          groups={groups}
          info={info}
          draggable={sort === 'order' && !q}
          onDetails={(m) => setOpen(m.key)}
        />
      )}
      {unassigned ? (
        <p className={`text-[12px] text-tx3 ${ms.length === 0 ? 'text-center' : ''}`}>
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

/** DESIGN `SegmentedProgress`: 10 px bar split by status colours; "to do" is the empty track (the drawer). */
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
    // Escape closes the dialog or menu on top first, not the drawer under it as well (VM-2535). In the capture phase:
    // the dialog's own listener may run first in the bubble phase and have it gone from the page already.
    const onKey = (e: KeyboardEvent) =>
      e.key === 'Escape' && !document.querySelector('[role="dialog"], [role="menu"]') && onClose();
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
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
  const [check, setCheck] = useState(false);
  const b = breakdown;
  const note = (m.checked ?? m.failed_check)?.note;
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
                <span className="min-w-0 whitespace-pre-wrap">{a}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[13px] text-tx3">No acceptance criteria. Edit the milestone to add them.</p>
        )}
        <div className="mt-2 text-[12px]">
          <CheckedMeta project={project} m={m} />
          {note ? <p className="mt-1 text-[12px] break-words whitespace-pre-line text-tx2">{note}</p> : null}
        </div>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button onClick={() => setCheck(true)}>
            <Check size={13} aria-hidden="true" /> Check acceptance…
          </Button>
        </div>
        {check ? <CheckDialog m={m} onClose={() => setCheck(false)} /> : null}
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

function DeleteMilestone({ m, onDeleted }: { m: MilestoneView; onDeleted: () => void }) {
  const client = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const points = (usePausePoints(m.project_id).data ?? []).filter(
    (p) => p.trigger.kind === 'milestone' && p.trigger.milestone_id === m.id && isPending(p),
  ).length;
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
          {points === 0
            ? null
            : points === 1
              ? ' The pause point that waits for it is removed.'
              : ` The ${points} pause points that wait for it are removed.`}
          {del.error ? <ErrorLine className="mt-2">{errorMessage(del.error)}</ErrorLine> : null}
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
    // Enter in a field submits too: not again while a save is on its way (VM-2725).
    if (save.isPending) return;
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
              {...faultProps(save.error, 'key', f('err'))}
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
            {...faultProps(save.error, 'title', f('err'))}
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
            {...faultProps(save.error, 'acceptance', f('err'))}
            value={form.acceptance}
            rows={4}
            onChange={(e) => setForm((x) => ({ ...x, acceptance: e.target.value }))}
            className="min-h-24 w-full min-w-0 rounded-md border border-bd bg-bg px-2.5 py-2 text-[13px] text-tx placeholder:text-tx3"
          />
          <p className="text-[11px] text-tx3">
            {base.m?.checked || base.m?.failed_check
              ? `${CRITERIA_HINT} Changing them clears the last check.`
              : `${CRITERIA_HINT} A test run checks them.`}
          </p>
        </div>
        {!base.m && all.length ? (
          <p className="text-[11px] text-tx3">
            New milestones go after the last one; drag them in the table to reorder.
          </p>
        ) : null}
        {/* Enter in a field submits. */}
        <button type="submit" className="hidden" aria-hidden="true" tabIndex={-1} />
        {invalid ? <ErrorLine className="text-[13px]">{invalid}</ErrorLine> : null}
        {save.error ? (
          <ErrorLine id={f('err')} className="text-[13px]">
            {conflict ? 'The milestone changed while you were editing. ' : errorMessage(save.error)}
            {conflict ? (
              <button type="button" onClick={reload} className="text-blue hover:underline">
                Reload it (your changes are dropped)
              </button>
            ) : null}
          </ErrorLine>
        ) : null}
      </form>
    </Dialog>
  );
}
