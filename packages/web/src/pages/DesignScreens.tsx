/**
 * Screenshots of a design under review (VM-218): the inbox item of a finished design (gate `design`) shows the design
 * task's screenshots as thumbnails; a tap opens them in the lightbox. The item's context still links them by name.
 */
import { useQuery } from '@tanstack/react-query';
import type { Artifact, InboxItem } from '@vibem/shared';
import { useState } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { Lightbox } from '../ui/Lightbox.js';
import { isViewableImage, taskAttachmentsKey } from './board/TaskAttachments.js';
import { contentUrl } from './runs/RunArtifacts.js';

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
  if (list.error) return <p className="text-[12px] text-red">{errorMessage(list.error)}</p>;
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
              className="flex w-full min-w-0 flex-col gap-1 rounded-md border border-bd p-1.5 text-left hover:bg-s2"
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
