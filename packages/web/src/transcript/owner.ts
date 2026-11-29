/**
 * The owner's messages of a session in its transcript (tasks 537, 552): `run.input` activity events become `owner`
 * blocks, merged by time with the provider's blocks. Used by the controller/chat view and the Run page (Transcript and
 * Live tabs, e.g. after a takeover).
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ActivityEvent } from '@vibem/shared';
import { api } from '../lib/api.js';
import { useEventListener } from '../lib/events.js';
import { attachmentsOf, type Block } from './model.js';

export const inputsKey = (runId: string) => ['runs', runId, 'inputs'] as const;

/** The owner's messages of a session (`run.input` activity, oldest first) as transcript blocks. */
export function ownerBlocks(events: readonly Pick<ActivityEvent, 'id' | 'ts' | 'actor' | 'data'>[]): Block[] {
  return [...events]
    .sort((a, b) => a.ts.localeCompare(b.ts))
    .map((e) => ({
      type: 'owner' as const,
      key: `input-${e.id}`,
      seq: 0,
      at: e.ts,
      action: 'message',
      text: typeof e.data.text === 'string' ? e.data.text : '',
      by: e.actor,
      ...(Array.isArray(e.data.attachments) ? { attachments: attachmentsOf(e.data.attachments) } : {}),
    }));
}

/** Transcript blocks with the owner's messages placed before the first block that came after them. */
export function mergeByTime(blocks: readonly Block[], owner: readonly Block[]): Block[] {
  if (owner.length === 0) return [...blocks];
  const out: Block[] = [];
  let i = 0;
  for (const b of blocks) {
    while (i < owner.length && owner[i]!.at <= b.at) out.push(owner[i++]!);
    out.push(b);
  }
  while (i < owner.length) out.push(owner[i++]!);
  return out;
}

/** `run.input` events of a run, refreshed when a new one arrives on the event stream. */
export function useOwnerInputs(runId: string) {
  const qc = useQueryClient();
  useEventListener((e) => {
    // The live event carries no run id at the top level: any owner message refreshes the (small) list.
    if (e.type === 'run.input') void qc.invalidateQueries({ queryKey: inputsKey(runId) });
  });
  return useQuery({
    queryKey: inputsKey(runId),
    queryFn: async () =>
      (await api.ops.listActivity({ query: { run: runId, type: 'run.input', limit: 200 } })).items as ActivityEvent[],
  });
}
