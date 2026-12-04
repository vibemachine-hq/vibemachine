/**
 * Owner confirmations of a controller's destructive calls (task 147), answered right in the controller chat: the
 * master refused the call with `confirmation_required` and raised an approval inbox item (gate `confirm`); Approve
 * lets the controller repeat exactly that call once, Reject refuses it. The same items are in the Inbox.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { InboxItem } from '@vibem/shared';
import { ShieldAlert } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import { useEventListener } from '../../lib/events.js';
import { Markdown } from '../../transcript/markdown.js';
import { Button } from '../controls.js';

/** Open confirmation items raised for this controller (`controller:<project id>` / `controller:global`). */
export function openConfirmations(items: readonly InboxItem[], actor: string): InboxItem[] {
  return items.filter(
    (i) => i.type === 'approval' && i.gate === 'confirm' && i.status === 'open' && i.created_by === actor,
  );
}

const key = (actor: string) => ['inbox', 'confirmations', actor] as const;

export function Confirmations({ actor }: { actor: string }) {
  const qc = useQueryClient();
  const items = useQuery({
    queryKey: key(actor),
    queryFn: async () =>
      (await api.ops.listInbox({ query: { status: 'open', type: 'approval', limit: 200 } })).items as InboxItem[],
    refetchInterval: 30_000,
  });
  useEventListener((e) => {
    if (e.type.startsWith('inbox.')) void qc.invalidateQueries({ queryKey: key(actor) });
  });
  const answer = useMutation({
    mutationFn: (v: { id: string; option: 'approve' | 'reject' }) =>
      api.ops.answerInboxItem({ params: { id: v.id }, body: { option: v.option } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['inbox'] }),
  });
  const open = openConfirmations(items.data ?? [], actor);
  if (!open.length) return null;
  return (
    <section aria-label="Confirmations" className="border-b border-bd bg-yellow/5">
      <ul className="divide-y divide-bd">
        {open.map((i) => (
          <li key={i.id} className="flex min-w-0 flex-col gap-1.5 px-4 py-2.5">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <ShieldAlert size={15} aria-hidden="true" className="shrink-0 text-yellow" />
              <span className="min-w-0 flex-1 text-[13px] font-semibold [overflow-wrap:anywhere]">{i.title}</span>
              <Button
                kind="primary"
                disabled={answer.isPending}
                onClick={() => answer.mutate({ id: i.id, option: 'approve' })}
                label={`Approve: ${i.title}`}
              >
                Approve
              </Button>
              <Button
                disabled={answer.isPending}
                onClick={() => answer.mutate({ id: i.id, option: 'reject' })}
                label={`Reject: ${i.title}`}
              >
                Reject
              </Button>
            </div>
            <details className="text-[12px] text-tx2">
              <summary className="cursor-pointer text-tx3">What it will do</summary>
              <Markdown text={i.context} className="mt-1 [overflow-wrap:anywhere]" breaks />
            </details>
          </li>
        ))}
      </ul>
      {answer.error ? <p className="px-4 pb-2 text-[12px] text-red">{errorMessage(answer.error)}</p> : null}
    </section>
  );
}
