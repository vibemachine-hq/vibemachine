/**
 * A lane's task list in the lane details (VM-863): numbered in order, the task an ordered lane's next run takes marked
 * "next"; for an ordered lane drag (or ↑/↓, Alt+↑/↓) to reorder; remove a task, add one at the start or the end; switch
 * the strict order on or off, its policy (stop/skip) and wait-for-merge. Subtasks and filter matches of the lane are
 * listed in their place but are not part of the explicit list, so they are not moved or removed here.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { LanePatch, LaneView, Project, Task } from '@vibem/shared';
import { ArrowDown, ArrowUp, GripVertical, X } from 'lucide-react';
import { useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { usePointerDrag } from '../../ui/dnd.js';
import { StatusPill } from '../../ui/kit.js';
import { Segmented } from '../controls.js';
import { laneSaved } from './model.js';

type LaneTask = LaneView['tasks'][number];

/** Statuses an ordered lane's dev run passes over: finished, or in review/verified (test work, not dev work). */
const PASSED = new Set(['done', 'cancelled', 'verified', 'review']);

/**
 * The task of an ordered lane its next dev run takes, as far as the list tells: the first one not finished nor in
 * review (`wait_for_merge` and the policies are the master's: its `idle_reason` says when the lane waits).
 */
export function orderHead(lane: Pick<LaneView, 'ordered' | 'tasks'>): string | null {
  if (!lane.ordered) return null;
  return lane.tasks.find((t) => !PASSED.has(t.status))?.key ?? null;
}

/**
 * The `move` patch for dropping task `key` of the explicit list (keys, in order) at insertion index `index` among the
 * other tasks of the list; null when it lands where it was.
 */
export function movePatch(list: readonly string[], key: string, index: number): LanePatch['move'] | null {
  const from = list.indexOf(key);
  if (from < 0) return null;
  const rest = list.filter((k) => k !== key);
  const to = Math.max(0, Math.min(index, rest.length));
  if (to === from || rest.length === 0) return null;
  return to === 0 ? { task: key, before: rest[0]! } : { task: key, after: rest[to - 1]! };
}

const small =
  'inline-flex size-7 shrink-0 items-center justify-center rounded text-tx3 hover:bg-s3 hover:text-tx disabled:opacity-30 disabled:hover:bg-transparent max-md:size-11';
const control = 'h-7 min-w-0 rounded-md border border-bd bg-s1 px-1.5 text-[12px] text-tx hover:border-tx3 max-md:h-11';

export function LaneOrder({
  project,
  lane,
  addable,
  inline = false,
}: {
  project: Project;
  lane: LaneView;
  /** Open tasks outside every lane that can join this one. */
  addable: readonly Pick<Task, 'id' | 'key' | 'title'>[];
  /**
   * In a swimlane on Board › Lanes (VM-1458): the list and "Add a task…" only; the order settings stay in the
   * lane's header tag, its ⋮ menu and the LaneDrawer.
   */
  inline?: boolean;
}) {
  const client = useQueryClient();
  const [adding, setAdding] = useState('');
  const [where, setWhere] = useState<'end' | 'start'>('end');
  const listed = new Set(lane.task_ids);
  const list = lane.tasks.filter((t) => listed.has(t.id));
  const keys = list.map((t) => t.key);
  const head = orderHead(lane);
  const save = useMutation({
    mutationFn: (body: LanePatch) =>
      api.ops.updateLane({ params: { id: project.id, lane: lane.key }, body }, { ifVersion: lane.version }),
    onSuccess: (saved) => laneSaved(client, project.id, saved as LaneView),
  });
  const busy = save.isPending;
  const dnd = usePointerDrag<LaneTask>((t, hit) => {
    if (hit.zone !== `lane-order-${lane.key}`) return;
    const move = movePatch(keys, t.key, hit.index);
    if (move) save.mutate({ move });
  });
  const step = (t: LaneTask, by: -1 | 1) => {
    const move = movePatch(keys, t.key, keys.indexOf(t.key) + by);
    if (move) save.mutate({ move });
  };
  const altMove = (t: LaneTask, e: KeyboardEvent<HTMLElement>) => {
    if (!lane.ordered || !e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    step(t, e.key === 'ArrowUp' ? -1 : 1);
  };
  const add = () => {
    if (!adding) return;
    save.mutate({
      add_tasks: { tasks: [adding], ...(where === 'start' && keys.length ? { before: keys[0]! } : {}) },
    });
    setAdding('');
  };
  // While a task is dragged: the list without it and where it would land.
  const dragging = dnd.drag?.item ?? null;
  const slot = dragging && dnd.drag?.hit?.zone === `lane-order-${lane.key}` ? dnd.drag.hit.index : null;
  const shown = dragging ? lane.tasks.filter((t) => t.id !== dragging.id) : lane.tasks;
  const gap = (
    <li aria-hidden="true" className="h-8 list-none rounded-md border border-dashed border-ac/60 bg-s2 max-md:h-11" />
  );
  let listedSeen = 0;
  let number = 0;
  return (
    <section
      aria-label={`Lane ${lane.key} task order`}
      className={`flex min-w-0 flex-col pt-0.5 ${inline ? 'gap-1.5' : '@container gap-2'}`}
    >
      {inline ? null : (
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
            <h3 className="text-[11px] font-semibold tracking-wide text-tx3 uppercase">Order</h3>
            <span className="text-[12px] text-tx3">saved at once</span>
          </div>
          <Segmented
            label={`How runs of lane ${lane.key} pick tasks`}
            options={['order', 'priority'] as const}
            labels={{ order: 'In this order', priority: 'By priority' }}
            value={lane.ordered ? 'order' : 'priority'}
            saving={busy}
            unavailable={!lane.ordered && list.length === 0 ? { order: 'The lane lists no task of its own yet' } : {}}
            onChange={(v) => save.mutate({ ordered: v === 'order' })}
          />
          <p className="text-[12px] text-tx2">
            {lane.ordered
              ? 'Runs take the first unfinished task of the list.'
              : 'Runs take the ready task with the highest priority.'}
          </p>
          {lane.ordered ? (
            <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1.5 text-[12px] text-tx2">
              <label className="inline-flex items-center gap-1.5">
                When it is held
                <select
                  className={control}
                  value={lane.order_policy}
                  disabled={busy}
                  onChange={(e) => save.mutate({ order_policy: e.target.value as 'stop' | 'skip' })}
                  aria-label="When the first task is held"
                >
                  <option value="stop">stop (wait)</option>
                  <option value="skip">skip it</option>
                </select>
              </label>
              <label className="inline-flex items-center gap-1.5 max-md:min-h-11">
                <input
                  type="checkbox"
                  checked={lane.wait_for_merge}
                  disabled={busy}
                  onChange={(e) => save.mutate({ wait_for_merge: e.target.checked })}
                />
                Wait for merge
              </label>
            </div>
          ) : null}
        </>
      )}
      <ol
        data-drop-zone={`lane-order-${lane.key}`}
        aria-label={`Lane ${lane.key} tasks`}
        className="flex min-w-0 flex-col gap-0.5"
      >
        {shown.map((t) => {
          const inList = listed.has(t.id);
          const before = inList && slot === listedSeen ? gap : null;
          if (inList) listedSeen++;
          number++;
          const index = keys.indexOf(t.key);
          return (
            <li key={t.id} className="flex min-w-0 flex-col gap-0.5">
              {before}
              <div
                {...(inList && lane.ordered
                  ? { 'data-drag-item': t.id, onPointerDown: dnd.bind(t, t.id).onPointerDown }
                  : {})}
                tabIndex={inList && lane.ordered ? 0 : undefined}
                onKeyDown={(e) => altMove(t, e)}
                aria-label={inList && lane.ordered ? `${t.key}: drag or Alt+↑/↓ to move` : undefined}
                className={`flex min-w-0 items-center gap-x-1.5 rounded-md border px-1.5 py-0.5 text-[12px] max-md:min-h-11 ${inline ? '' : 'flex-wrap'} ${
                  t.key === head ? 'border-ac/60 bg-s2' : 'border-transparent'
                } ${inList && lane.ordered ? 'cursor-grab touch-pan-y' : ''}`}
              >
                {lane.ordered ? (
                  inList ? (
                    <GripVertical size={14} className="shrink-0 text-tx3" aria-hidden="true" />
                  ) : (
                    <span className="w-3.5 shrink-0" />
                  )
                ) : null}
                {lane.ordered ? (
                  <span className="w-5 shrink-0 text-right font-mono text-[11px] text-tx3">{`${number}.`}</span>
                ) : null}
                <Link
                  to={`/projects/${project.slug}/board?task=${t.key}`}
                  className="shrink-0 font-mono text-[11px] text-blue hover:underline"
                >
                  {t.key}
                </Link>
                <span className={`min-w-0 grow truncate ${inline ? '' : 'hidden w-0 @[560px]:block'}`} title={t.title}>
                  {t.title}
                </span>
                {t.key === head ? <span className="shrink-0 text-[11px] font-semibold text-ac">next</span> : null}
                {!inList ? (
                  <span
                    className="shrink-0 text-[11px] text-tx3"
                    title="A subtask of a lane task or a filter match: it follows its parent"
                  >
                    sub/filter
                  </span>
                ) : null}
                <StatusPill status={t.status} />
                {inline ? null : <span className="grow @[560px]:hidden" />}
                {inList && lane.ordered ? (
                  <>
                    <button
                      type="button"
                      className={`${small} max-md:hidden`}
                      disabled={busy || index === 0}
                      onClick={() => step(t, -1)}
                      aria-label={`Move ${t.key} up`}
                    >
                      <ArrowUp size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={`${small} max-md:hidden`}
                      disabled={busy || index === keys.length - 1}
                      onClick={() => step(t, 1)}
                      aria-label={`Move ${t.key} down`}
                    >
                      <ArrowDown size={13} aria-hidden="true" />
                    </button>
                  </>
                ) : null}
                {inList ? (
                  <button
                    type="button"
                    className={small}
                    disabled={busy || list.length === 1}
                    onClick={() => save.mutate({ remove_tasks: [t.key] })}
                    aria-label={`Remove ${t.key} from the lane`}
                    title={list.length === 1 ? 'The last task of the list stays' : 'Remove from the lane'}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                ) : (
                  <span className={`${small} invisible`} />
                )}
                {/* A narrow panel: the title has a line of its own, under the key (VM-2752). */}
                {inline ? null : (
                  <span
                    className={`min-w-0 basis-full pb-1 break-words text-tx @[560px]:hidden ${lane.ordered ? 'pl-[46px]' : ''}`}
                  >
                    {t.title}
                  </span>
                )}
              </div>
            </li>
          );
        })}
        {slot !== null && slot >= listedSeen ? gap : null}
      </ol>
      {addable.length > 0 ? (
        <div className="flex min-w-0 items-center gap-1.5">
          <select
            className={`${control} w-0 flex-1`}
            value={adding}
            onChange={(e) => setAdding(e.target.value)}
            aria-label={`Task to add to lane ${lane.key}`}
          >
            <option value="">Add a task…</option>
            {addable.map((t) => (
              <option key={t.id} value={t.key}>{`${t.key} ${t.title}`}</option>
            ))}
          </select>
          {lane.ordered ? (
            <select
              className={control}
              value={where}
              onChange={(e) => setWhere(e.target.value as 'end' | 'start')}
              aria-label="Where to add it"
            >
              <option value="end">at the end</option>
              <option value="start">first</option>
            </select>
          ) : null}
          <button
            type="button"
            disabled={!adding || busy}
            onClick={add}
            className="inline-flex h-7 items-center rounded-md border border-bd bg-s2 px-2 text-[12px] text-tx hover:bg-s3 disabled:opacity-50 max-md:h-11"
          >
            Add
          </button>
        </div>
      ) : null}
      {save.error ? (
        <p role="alert" className="text-[12px] break-words text-red">
          {errorMessage(save.error)}
        </p>
      ) : null}
      {dnd.drag ? (
        <div
          ref={dnd.previewRef}
          aria-hidden="true"
          className="pointer-events-none fixed top-0 left-0 z-50 flex items-center gap-1.5 rounded-md bg-s1 px-1.5 py-1 text-[12px] shadow-2xl ring-1 ring-ac/60 will-change-transform"
          style={{ width: dnd.drag.width }}
        >
          <GripVertical size={14} className="shrink-0 text-tx3" aria-hidden="true" />
          <span className="font-mono text-[11px] text-tx3">{dnd.drag.item.key}</span>
          <span className="min-w-0 truncate">{dnd.drag.item.title}</span>
        </div>
      ) : null}
    </section>
  );
}
