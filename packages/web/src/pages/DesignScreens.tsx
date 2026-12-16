/**
 * Screenshots of a design under review (VM-218): the inbox item of a finished design (gate `design`) shows the design
 * task's screenshots as thumbnails; a tap opens them in the lightbox. The item's context still links them by name.
 */
import { useQuery } from '@tanstack/react-query';
import type { Artifact, InboxItem, Task } from '@vibem/shared';
import { Check } from 'lucide-react';
import { useState } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { Lightbox } from '../ui/Lightbox.js';
import { isViewableImage, taskAttachmentsKey } from './board/TaskAttachments.js';
import { contentUrl } from './runs/RunArtifacts.js';
import { useTaskRuns } from './board/TaskDrawer.js';
import { usd } from '../ui/format.js';
import { ErrorLine } from '../ui/kit.js';

/** Whether an inbox item is a design's review item. */
export const isDesignReview = (item: Pick<InboxItem, 'type' | 'gate'>) =>
  item.type === 'approval' && item.gate === 'design';

/** The design's screenshots, desktop before phone (name order). */
export function designShots(items: readonly Artifact[]): Artifact[] {
  return items
    .filter((a) => a.kind === 'screenshot' && isViewableImage(a))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function DesignScreens({ taskId }: { taskId: string }) {
  const [viewing, setViewing] = useState<number | null>(null);
  const list = useQuery({
    queryKey: taskAttachmentsKey(taskId),
    queryFn: async () =>
      (await api.ops.listTaskAttachments({ params: { id: taskId }, query: { limit: 200 } })).items as Artifact[],
  });
  const shots = designShots(list.data ?? []);
  if (list.error) return <ErrorLine className="text-[12px]">{errorMessage(list.error)}</ErrorLine>;
  if (list.isPending) return <p className="text-[12px] text-tx3">Loading screenshots…</p>;
  if (!shots.length) return <p className="text-[12px] text-tx3">The design run attached no screenshots.</p>;
  return (
    <>
      <ul className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-2 max-md:grid-cols-2">
        {shots.map((s, i) => (
          <li key={s.id} className="min-w-0">
            <button
              type="button"
              aria-label={`View ${s.name}`}
              onClick={() => setViewing(i)}
              className="flex w-full min-w-0 flex-col gap-1 rounded-md border border-bd p-1.5 text-start hover:bg-s2"
            >
              <img
                src={contentUrl(s.id)}
                alt=""
                loading="lazy"
                className="aspect-[4/3] w-full rounded-sm bg-s2 object-cover object-top"
              />
              <span className="truncate font-mono text-[11px] text-tx2" title={s.name}>
                {s.name}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {viewing !== null ? (
        <Lightbox
          images={shots.map((a) => ({ src: contentUrl(a.id), name: a.name }))}
          index={viewing}
          onIndex={setViewing}
          onClose={() => setViewing(null)}
        />
      ) : null}
    </>
  );
}

/** Option key prefix of a variants review (VM-504): `pick:<name>`. */
export const VARIANT_PICK = 'pick:';

/** Whether an inbox item reviews a design's variants (VM-504): one `pick:<name>` option per variant. */
export const isVariantsReview = (item: Pick<InboxItem, 'type' | 'gate' | 'options'>) =>
  isDesignReview(item) && item.options.some((o) => o.key.startsWith(VARIANT_PICK));

/** The variants of a variants review: name and subtask id (`task_ids` = design, variants in option order, …). */
export function reviewedVariants(item: Pick<InboxItem, 'options' | 'task_ids'>): { name: string; taskId: string }[] {
  return item.options
    .filter((o) => o.key.startsWith(VARIANT_PICK))
    .map((o, i) => ({ name: o.key.slice(VARIANT_PICK.length), taskId: item.task_ids[i + 1] ?? '' }))
    .filter((v) => v.taskId !== '');
}

/**
 * A design's variants side by side (VM-504): per variant its provider/model, the cost of its runs, its screenshots
 * (lightbox), its summary and Pick (while the item is open). On a phone the columns stack.
 */
export function DesignVariants({
  item,
  onPick,
  disabled,
}: {
  item: InboxItem;
  onPick?: ((key: string) => void) | undefined;
  disabled?: boolean | undefined;
}) {
  const variants = reviewedVariants(item);
  return (
    <ul
      className="grid gap-3 md:grid-cols-[repeat(auto-fit,minmax(220px,1fr))]"
      aria-label="Design variants"
      data-testid="design-variants"
    >
      {variants.map((v) => (
        <VariantColumn
          key={v.taskId}
          name={v.name}
          taskId={v.taskId}
          picked={item.answer?.option === `${VARIANT_PICK}${v.name}`}
          onPick={onPick ? () => onPick(`${VARIANT_PICK}${v.name}`) : undefined}
          disabled={disabled}
        />
      ))}
    </ul>
  );
}

function VariantColumn({
  name,
  taskId,
  picked,
  onPick,
  disabled,
}: {
  name: string;
  taskId: string;
  picked: boolean;
  onPick?: (() => void) | undefined;
  disabled?: boolean | undefined;
}) {
  const task = useQuery({
    queryKey: ['task', taskId],
    queryFn: () => api.ops.getTask({ params: { id: taskId } }) as Promise<Task>,
  });
  const runs = useTaskRuns(taskId);
  const latest = runs.data?.[0];
  const cost = (runs.data ?? []).reduce((sum, r) => sum + (r.usage?.cost_usd ?? 0), 0);
  const summary = task.data?.handoff?.trim();
  return (
    <li
      className={`flex min-w-0 flex-col gap-2 rounded-lg border p-3 ${picked ? 'border-ac' : 'border-bd'}`}
      data-testid={`variant-${name}`}
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <h4 className="text-[14px] font-semibold break-words">Variant {name}</h4>
        {task.data ? <span className="font-mono text-[12px] text-tx3">{task.data.key}</span> : null}
        {picked ? <span className="rounded border border-ac px-1 text-[10px] font-bold text-ac">picked</span> : null}
      </div>
      <p className="text-[12px] break-words text-tx2">
        {latest
          ? `${latest.provider} · ${latest.model} · ${latest.effort}`
          : runs.isPending
            ? 'Loading run…'
            : 'No run'}
        {runs.data?.length ? ` · ${usd(cost)}` : ''}
      </p>
      <DesignScreens taskId={taskId} />
      {summary ? (
        <details className="text-[12px] text-tx2">
          <summary className="cursor-pointer text-tx">Summary</summary>
          <p className="mt-1 break-words whitespace-pre-wrap">{summary}</p>
        </details>
      ) : null}
      {onPick ? (
        <button
          type="button"
          disabled={disabled}
          onClick={onPick}
          className="mt-auto flex min-h-9 w-full items-center justify-center gap-2 rounded-md border border-ac bg-ac px-3 py-1.5 text-[13px] font-semibold text-ac-tx hover:bg-ac2 disabled:opacity-60 max-md:min-h-12 max-md:text-[14px]"
        >
          <Check size={16} aria-hidden />
          Pick {name}
        </button>
      ) : null}
    </li>
  );
}
