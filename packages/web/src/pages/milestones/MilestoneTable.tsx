/**
 * Board › Milestones table (VM-1443, design VM-1426 artboard 05): `MilestoneTable` groups the milestones Current →
 * Open, work left (plan order: drag or Alt+↑/↓ to reorder) → Nothing left, check acceptance (a **Check…** button per
 * row, the first three shown) → Done (collapsed). A `MilestoneRow` is one 44 px line — key, name with one status line,
 * a stacked progress bar with done/total, the expected finish ("done by") and the status — and expands in place to its
 * acceptance with Tasks / Details / Check acceptance…. The current milestone starts expanded.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { MilestoneView, Project } from '@vibem/shared';
import { Check, ChevronDown, ChevronRight, GripVertical, X } from 'lucide-react';
import { useId, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { errorMessage } from '../../lib/api.js';
import { usePointerDrag, type PointerDrag } from '../../ui/dnd.js';
import { PHONE_QUERY, useMediaQuery } from '../../ui/media.js';
import { actorLabel, ago } from '../../ui/format.js';
import { ErrorLine, Pill, StatusPill, toneVar } from '../../ui/kit.js';
import { Button, Dialog } from '../controls.js';
import {
  checkMilestone,
  dropMilestone,
  isFinished,
  nothingLeft,
  progressOf,
  SEGMENTS,
  segmentsFor,
  upsertMilestones,
  type Breakdown,
  type MilestoneGroups,
} from './model.js';
import { AREA } from '../../ui/fields.js';
import { milestonesKey } from './milestonesQuery.js';

const boardHref = (project: Project, query: string) => `/projects/${encodeURIComponent(project.slug)}/board?${query}`;

/**
 * Grid of the header and the rows: phone = key · name · chevron (progress on a second line); below 900 px (VM-2749) no
 * Done by and Status columns, so the name has room. The two ranges must not overlap: Tailwind may put `md:` (rem) after
 * `min-[900px]:` (px).
 */
const GRID =
  'grid grid-cols-[40px_minmax(0,1fr)_32px] gap-x-3 gap-y-1.5 md:max-[900px]:grid-cols-[44px_minmax(0,1fr)_200px_32px] min-[900px]:grid-cols-[44px_minmax(0,1fr)_200px_148px_92px_32px]';

/** A draggable row (the open group in plan order). */
interface RowDrag {
  bind: ReturnType<PointerDrag<MilestoneView>['bind']>;
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
  busy: boolean;
}

/** What a row shows besides the milestone itself. */
export interface RowInfo {
  breakdown: Breakdown | undefined;
  /** "Done by" cell: "≈ 10 Dec", "—". Undefined while the tasks load. */
  eta: string | undefined;
  /** Own pace, "21/day", when the milestone finished tasks lately. */
  pace: string | undefined;
}

/** "2 review · 1 in progress · 10 to do" (non-zero, non-done segments). */
export function breakdownText(m: MilestoneView, b: Breakdown | undefined): string {
  return segmentsFor(m, b)
    .filter((s) => s.key !== 'done' && s.count > 0)
    .map((s) => `${s.count} ${SEGMENTS.find((x) => x.key === s.key)!.label.toLowerCase()}`)
    .join(' · ');
}

/** The row's status line under the name. */
export function statusLine(m: MilestoneView, info: Pick<RowInfo, 'breakdown' | 'pace'>): string {
  if (isFinished(m)) return m.checked ? `done · checked ${ago(m.checked.at)}` : 'done';
  const failed = m.failed_check ? 'last check failed' : '';
  if (progressOf(m).total === 0) return [failed, 'no tasks yet'].filter(Boolean).join(' · ');
  if (nothingLeft(m)) return `nothing left · ${failed || 'acceptance not checked'}`;
  const rest = breakdownText(m, info.breakdown);
  return [failed, rest, info.pace ? `pace ${info.pace}` : ''].filter(Boolean).join(' · ');
}

/** The stacked progress bar (6 px): done green, then review, in progress… ("to do" is the empty track). */
export function StackedProgress({
  m,
  breakdown,
}: {
  m: Pick<MilestoneView, 'progress' | 'key'>;
  breakdown: Breakdown | undefined;
}) {
  const { done, total, pct } = progressOf(m);
  return (
    <span
      className="flex h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-s3"
      role="meter"
      aria-label={`${m.key} progress`}
      aria-valuenow={pct}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuetext={`${done} of ${total} done`}
    >
      {segmentsFor(m, breakdown)
        .filter((s) => s.key !== 'todo' && s.pct > 0)
        .map((s) => {
          const seg = SEGMENTS.find((x) => x.key === s.key)!;
          return (
            <i
              key={s.key}
              data-segment={s.key}
              className="block h-full"
              style={{ width: `${s.pct}%`, background: toneVar(seg.tone) }}
              title={`${seg.label}: ${s.count}`}
            />
          );
        })}
    </span>
  );
}

export function MilestoneTable({
  project,
  all,
  groups,
  info,
  draggable,
  onDetails,
}: {
  project: Project;
  /** Every milestone (for reorder plans). */
  all: readonly MilestoneView[];
  groups: MilestoneGroups;
  info: (m: MilestoneView) => RowInfo;
  /** Plan order without a search: the open group can be reordered. */
  draggable: boolean;
  onDetails: (m: MilestoneView) => void;
}) {
  const client = useQueryClient();
  // Phones (VM-1633) start with every row folded: one 64 px line each, the acceptance opens in place.
  const phone = useMediaQuery(PHONE_QUERY);
  const [expanded, setExpanded] = useState<string | null>(() => (phone ? null : (groups.current?.id ?? null)));
  const [showDone, setShowDone] = useState(false);
  const [moreCheck, setMoreCheck] = useState(false);
  const [checking, setChecking] = useState<MilestoneView | null>(null);
  const groupIds = groups.open.map((m) => m.id);
  const reorder = useMutation({
    mutationFn: ({ id, index }: { id: string; index: number }) => dropMilestone(all, groupIds, id, index),
    onSuccess: (updated) =>
      client.setQueryData<MilestoneView[]>(milestonesKey(project.id), (l) => upsertMilestones(l, updated)),
    onSettled: () => void client.invalidateQueries({ queryKey: ['milestones'] }),
  });
  const dnd = usePointerDrag<MilestoneView>((m, hit) => {
    if (hit.zone === 'milestones-open') reorder.mutate({ id: m.id, index: hit.index });
  });
  const dragging = dnd.drag?.item ?? null;
  const slot = dragging && dnd.drag?.hit?.zone === 'milestones-open' ? dnd.drag.hit.index : null;
  const shownOpen = dragging ? groups.open.filter((m) => m.id !== dragging.id) : groups.open;
  const step = (m: MilestoneView, e: KeyboardEvent<HTMLElement>) => {
    if (!draggable || !e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    const i = groupIds.indexOf(m.id);
    reorder.mutate({ id: m.id, index: i + (e.key === 'ArrowUp' ? -1 : 1) });
  };
  const checkShown = moreCheck ? groups.check : groups.check.slice(0, 3);
  const row = (m: MilestoneView, extra: { drag?: boolean } = {}) => (
    <MilestoneRow
      key={m.id}
      project={project}
      m={m}
      info={info(m)}
      current={m.id === groups.current?.id}
      open={expanded === m.id}
      onToggle={() => setExpanded((x) => (x === m.id ? null : m.id))}
      onDetails={() => onDetails(m)}
      onCheck={() => setChecking(m)}
      drag={
        extra.drag && draggable
          ? {
              bind: dnd.bind(m, m.id),
              onKeyDown: (e) => step(m, e),
              busy: reorder.isPending,
            }
          : undefined
      }
    />
  );
  const gap = <div aria-hidden="true" className="h-11 border-b border-dashed border-ac/60 bg-s2" />;
  return (
    <section
      aria-label="Milestones"
      className="min-w-0 overflow-hidden rounded-lg border border-bd bg-s1"
      onClickCapture={(e) => {
        // The click that ends a drag does not toggle the row it lands on.
        if (dnd.consumeClick()) e.stopPropagation();
      }}
    >
      <div className={`${GRID} border-b border-bd px-3 py-1.5 text-[11px] text-tx3 max-md:hidden`} aria-hidden="true">
        <span>Key</span>
        <span>Milestone</span>
        <span>Progress</span>
        <span className="max-[900px]:hidden">Done by</span>
        <span className="max-[900px]:hidden">Status</span>
        <span />
      </div>
      {groups.current ? (
        <Group title="Current" count={1} phoneHidden>
          {row(groups.current)}
        </Group>
      ) : null}
      {groups.open.length ? (
        <Group
          title="Open, work left"
          count={groups.open.length}
          right={draggable ? <span className="text-tx3">plan order · drag to reorder</span> : null}
        >
          <div data-drop-zone="milestones-open">
            {shownOpen.map((m, i) => (
              <div key={m.id}>
                {slot === i ? gap : null}
                {row(m, { drag: true })}
              </div>
            ))}
            {slot !== null && slot >= shownOpen.length ? gap : null}
          </div>
        </Group>
      ) : null}
      {groups.check.length ? (
        <Group
          title="Nothing left — check acceptance"
          count={groups.check.length}
          right={
            groups.check.length > 3 ? (
              <button type="button" className="text-blue hover:underline" onClick={() => setMoreCheck((x) => !x)}>
                {moreCheck ? 'show fewer' : `show ${groups.check.length - 3} more`}
              </button>
            ) : null
          }
        >
          {checkShown.map((m) => row(m))}
        </Group>
      ) : null}
      {groups.done.length ? (
        <Group
          title="Done"
          count={groups.done.length}
          collapsed={!showDone}
          onToggle={() => setShowDone((x) => !x)}
          right={<span className="text-tx3">{showDone ? 'hide' : 'show'}</span>}
        >
          {showDone ? groups.done.map((m) => row(m)) : null}
        </Group>
      ) : null}
      {reorder.error ? (
        <p role="alert" className="border-t border-bd px-3 py-2 text-[13px] text-red">
          {errorMessage(reorder.error)}
        </p>
      ) : null}
      {dnd.drag ? (
        <div
          ref={dnd.previewRef}
          aria-hidden="true"
          className="pointer-events-none fixed top-0 left-0 z-50 flex items-center gap-2 rounded-md bg-s1 px-3 py-2 text-[13px] shadow-2xl ring-1 ring-ac/60 will-change-transform"
          style={{ width: dnd.drag.width }}
        >
          <GripVertical size={14} className="shrink-0 text-tx3" aria-hidden="true" />
          <span className="font-mono text-[12px] text-tx3">{dnd.drag.item.key}</span>
          <span className="min-w-0 truncate font-semibold">{dnd.drag.item.title}</span>
        </div>
      ) : null}
      {checking ? <CheckDialog m={checking} onClose={() => setChecking(null)} /> : null}
    </section>
  );
}

function Group({
  title,
  count,
  right,
  collapsed,
  onToggle,
  phoneHidden = false,
  children,
}: {
  title: string;
  count: number;
  /** Phones (VM-1633): no header line (the current milestone's accent edge says it). */
  phoneHidden?: boolean;
  right?: ReactNode;
  /** Set for a collapsible group: the header is a button. */
  collapsed?: boolean;
  onToggle?: () => void;
  children: ReactNode;
}) {
  const id = useId();
  const head = (
    <>
      {onToggle ? (
        collapsed ? (
          <ChevronRight size={14} aria-hidden="true" />
        ) : (
          <ChevronDown size={14} aria-hidden="true" />
        )
      ) : null}
      <span id={id}>{title}</span>
      <span className="font-mono font-normal text-tx3">{count}</span>
      {right ? <span className="ml-auto font-normal">{right}</span> : null}
    </>
  );
  const cls =
    'flex w-full min-w-0 items-center gap-2 border-b border-bd bg-s2 px-3 py-[7px] text-start text-[12px] font-semibold text-tx2';
  return (
    <div role="group" aria-labelledby={id} data-group={title}>
      {onToggle ? (
        <button
          type="button"
          className={`${cls} hover:text-tx max-md:min-h-11`}
          aria-expanded={!collapsed}
          onClick={onToggle}
        >
          {head}
        </button>
      ) : (
        <div className={`${cls} ${phoneHidden ? 'max-md:sr-only' : ''}`}>{head}</div>
      )}
      {children}
    </div>
  );
}

function MilestoneRow({
  project,
  m,
  info,
  current,
  open,
  onToggle,
  onDetails,
  onCheck,
  drag,
}: {
  project: Project;
  m: MilestoneView;
  info: RowInfo;
  current: boolean;
  open: boolean;
  onToggle: () => void;
  onDetails: () => void;
  onCheck: () => void;
  drag?: RowDrag | undefined;
}) {
  const { done, total } = progressOf(m);
  const left = total - done;
  const check = nothingLeft(m);
  const tint = current ? 'bg-[color-mix(in_srgb,var(--ac)_6%,transparent)]' : '';
  return (
    <article
      aria-label={`${m.key} ${m.title}`}
      data-current={current || undefined}
      data-milestone={m.key}
      className={`border-b border-bd ${tint} ${current ? 'shadow-[inset_3px_0_0_var(--ac)]' : open ? 'bg-s2' : ''}`}
    >
      <div
        {...(drag ? { 'data-drag-item': m.id, onPointerDown: drag.bind.onPointerDown } : {})}
        tabIndex={drag ? 0 : undefined}
        onKeyDown={drag?.onKeyDown}
        // The whole line expands the row (the chevron is its keyboard control); its buttons and links keep their own.
        onClick={(e) => {
          if (!(e.target as HTMLElement).closest('button, a')) onToggle();
        }}
        title={drag ? 'Drag or Alt+↑/↓ to reorder' : undefined}
        className={`${GRID} min-h-11 items-center px-3 py-[5px] text-[13px] max-md:gap-y-1 max-md:py-1 ${
          drag ? 'cursor-grab touch-pan-y' : 'cursor-pointer'
        }`}
      >
        <span className="font-mono text-[12px] text-tx3">{m.key}</span>
        <span className="min-w-0" title={m.title}>
          <b className="block leading-[18px] font-semibold text-tx max-md:truncate md:max-[900px]:line-clamp-2 min-[900px]:truncate">
            {m.title}
          </b>
          <small className="block truncate text-[12px] leading-4 text-tx3" data-testid="milestone-status-line">
            {statusLine(m, info)}
          </small>
        </span>
        <span className="col-start-2 col-end-3 row-start-2 flex min-w-0 items-center gap-2 md:col-start-3 md:col-end-4 md:row-start-1">
          <StackedProgress m={m} breakdown={info.breakdown} />
          <span
            className="w-[8ch] shrink-0 text-right font-mono text-[11px] whitespace-nowrap text-tx2 tabular-nums"
            data-testid="milestone-progress-label"
          >{`${done}/${total}`}</span>
        </span>
        <span
          className="text-[12px] text-tx2 max-[900px]:hidden"
          data-testid="milestone-eta"
          title={info.eta && info.eta !== '—' ? 'Expected finish at the pace of the last 7–28 days' : undefined}
        >
          {info.eta ?? ''}
        </span>
        <span className="max-[900px]:hidden">
          {check ? (
            <Button onClick={onCheck} title={`Check the acceptance of ${m.key}`}>
              Check…
            </Button>
          ) : current ? (
            <Pill tone="ac">current</Pill>
          ) : (
            <StatusPill status={m.status} />
          )}
        </span>
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          aria-label={`${open ? 'Collapse' : 'Expand'} ${m.key}`}
          className="col-start-3 row-start-1 flex size-8 items-center justify-center rounded-md text-tx2 hover:bg-s3 hover:text-tx md:max-[900px]:col-start-4 min-[900px]:col-start-6 max-md:row-span-2 max-md:size-11"
        >
          {open ? <ChevronDown size={15} aria-hidden="true" /> : <ChevronRight size={15} aria-hidden="true" />}
        </button>
      </div>
      {open ? (
        <div className="px-3 pb-2.5 text-[12px] leading-[18px] text-tx2 md:pl-[68px]" data-testid="milestone-expanded">
          {m.acceptance.length ? (
            <div>
              <b className="text-tx">Acceptance:</b>
              <ul className="mt-0.5 flex flex-col gap-0.5">
                {m.acceptance.map((a, i) => (
                  <li key={i} className="flex gap-1.5 break-words">
                    <span aria-hidden="true" className={m.checked ? 'text-green' : 'text-tx3'}>
                      {m.checked ? '✓' : '·'}
                    </span>
                    <span className="min-w-0">{a}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="text-tx3">No acceptance criteria. Edit the milestone in Details to add them.</p>
          )}
          <p className="mt-1">
            <CheckedMeta project={project} m={m} />
          </p>
          {m.failed_check?.note ? (
            <p className="line-clamp-4 break-words whitespace-pre-line text-tx">{m.failed_check.note}</p>
          ) : null}
          <div className="mt-2 flex flex-wrap gap-2">
            <Link
              to={boardHref(project, `milestone=${encodeURIComponent(m.id)}`)}
              className="inline-flex h-8 items-center rounded-md border border-bd bg-s2 px-3 text-[12px] text-tx hover:bg-s3 max-md:h-11"
            >
              {`Tasks · ${left} open`}
            </Link>
            <Button onClick={onDetails}>Details</Button>
            <Button onClick={onCheck}>Check acceptance…</Button>
          </div>
        </div>
      ) : null}
    </article>
  );
}

export function CheckedMeta({ project, m }: { project: Project; m: MilestoneView }) {
  const check = m.checked ?? m.failed_check;
  if (!check) return <span className="text-tx3">Acceptance not checked yet</span>;
  const by = check.by;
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
  if (!m.checked) {
    return (
      <span className="text-tx2">
        <X size={12} className="mr-1 inline text-red" aria-hidden="true" />
        <span className="font-semibold text-red">Last check failed</span> · by {who} · {ago(check.at)}
      </span>
    );
  }
  return (
    <span className="text-tx2">
      <Check size={12} className="mr-1 inline text-green" aria-hidden="true" />
      Checked by {who} · {ago(check.at)}
    </span>
  );
}

/**
 * "Check acceptance…" (VM-1443): the criteria, an optional note and the verdict — Record pass sets the check (the
 * milestone is done once its tasks are), Record failure clears it and stays on the milestone with its note.
 */
export function CheckDialog({ m, onClose }: { m: MilestoneView; onClose: () => void }) {
  const client = useQueryClient();
  const [note, setNote] = useState('');
  const id = useId();
  const save = useMutation({
    mutationFn: (passed: boolean) => checkMilestone(m, passed, note),
    onSuccess: (v) => {
      client.setQueryData<MilestoneView[]>(milestonesKey(m.project_id), (l) => upsertMilestones(l, [v]));
      void client.invalidateQueries({ queryKey: ['milestones'] });
      onClose();
    },
  });
  return (
    <Dialog
      title={`Check ${m.key} acceptance`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="danger" disabled={save.isPending} onClick={() => save.mutate(false)}>
            <X size={13} aria-hidden="true" /> Record failure
          </Button>
          <Button kind="primary" disabled={save.isPending} onClick={() => save.mutate(true)}>
            <Check size={13} aria-hidden="true" /> Record pass
          </Button>
        </>
      }
    >
      <p className="mb-2 font-semibold break-words">{m.title}</p>
      {m.acceptance.length ? (
        <ul className="mb-3 flex list-disc flex-col gap-0.5 pl-5 text-[13px]">
          {m.acceptance.map((a, i) => (
            <li key={i} className="break-words">
              {a}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mb-3 text-[13px] text-tx3">No acceptance criteria.</p>
      )}
      <p className="mb-2 text-[12px] text-tx2">
        A pass marks the acceptance as checked: the milestone is done once all its tasks are done too. A failure clears
        the last pass, so it stays (or goes back to) open and shows your note.
      </p>
      <label htmlFor={id} className="mb-1 block text-[12px] text-tx2">
        Note (optional)
      </label>
      <textarea id={id} value={note} rows={3} onChange={(e) => setNote(e.target.value)} className={AREA} />
      {save.error ? <ErrorLine className="mt-2">{errorMessage(save.error)}</ErrorLine> : null}
    </Dialog>
  );
}
