/**
 * Owner confirmations of a controller's destructive calls (task 147), answered right in the controller chat: the
 * master refused the call with `confirmation_required` and raised an approval inbox item (gate `confirm`); Approve
 * makes the master execute exactly that call once as the controller (task VM-1035), Reject refuses it. An item the
 * owner approved here stays until dismissed and shows the outcome: running, done (exit code of a job), failed, or why
 * it was not executed, with the card's Result section. The same items are in the Inbox.
 *
 * A call of the session shown here is a card in its transcript (task VM-3111, ConfirmationCard); this bar has only the
 * open ones without a card there: of the chat's ended sessions, and of callers without a session.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CONFIRMATION_FINAL, type Confirmation, type InboxItem } from '@vibem/shared';
import { hideMarkers } from '@vibem/shared/light';
import { ShieldAlert, X } from 'lucide-react';
import { useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { useEventListener } from '../../lib/events.js';
import { InboxConfirmationBatch } from '../../transcript/ConfirmationBatch.js';
import { useRunConfirmations } from '../../transcript/ConfirmationCard.js';
import { Markdown } from '../../transcript/markdown.js';
import { Button } from '../controls.js';
import { ErrorLine } from '../../ui/kit.js';

/** Open confirmation items raised for this controller (`controller:<project id>` / `controller:global`). */
export function openConfirmations(items: readonly InboxItem[], actor: string): InboxItem[] {
  return items.filter(
    (i) => i.type === 'approval' && i.gate === 'confirm' && i.status === 'open' && i.created_by === actor,
  );
}

const key = (actor: string) => ['inbox', 'confirmations', actor] as const;
const confirmationKey = (id: string) => ['inbox', 'confirmation', id] as const;

/** One line for an approved call's outcome (task VM-1035). */
export function outcomeText(c: Confirmation | undefined): string {
  if (!c || c.state === 'pending') return 'Approved — starting…';
  if (c.state === 'running') return 'Approved — running…';
  const r = c.result;
  if (c.state === 'done' && r) {
    if (r.job_id && !r.job_status) return `Approved — executed (HTTP ${r.status}), job running…`;
    if (r.job_status) {
      return `Approved — job ${r.job_status}${typeof r.exit_code === 'number' ? `, exit code ${r.exit_code}` : ''}`;
    }
    return `Approved — executed (HTTP ${r.status})`;
  }
  if (c.state === 'failed') return `Approved — the call failed (HTTP ${r?.status ?? '?'})`;
  if (c.state === 'rejected') return 'Rejected';
  return `Not executed (${c.state})${c.reason ? `: ${c.reason}` : ''}`;
}

/** Whether nothing more will change: final, and a started job has ended. */
const settled = (c: Confirmation | undefined) =>
  !!c && CONFIRMATION_FINAL.has(c.state) && !(c.result?.job_id && !c.result.job_status);

function ApprovedRow({ id, title, onDismiss }: { id: string; title: string; onDismiss: () => void }) {
  const conf = useQuery({
    queryKey: confirmationKey(id),
    queryFn: async () => (await api.ops.getConfirmation({ params: { id }, query: {} })) as Confirmation,
    refetchInterval: (q) => (settled(q.state.data) ? false : 2000),
  });
  const item = useQuery({
    queryKey: ['inbox', 'item', id],
    queryFn: async () => (await api.ops.getInboxItem({ params: { id } })) as InboxItem,
    enabled: settled(conf.data),
  });
  const text = outcomeText(conf.data);
  const bad = conf.data && ['failed', 'expired', 'invalid'].includes(conf.data.state);
  return (
    <li className="flex min-w-0 flex-col gap-1.5 px-4 py-2.5">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <ShieldAlert size={15} aria-hidden="true" className="shrink-0 text-tx3" />
        <span className="min-w-0 flex-1 text-[13px] font-semibold [overflow-wrap:anywhere]">{title}</span>
        <span role="status" className={`text-[12px] [overflow-wrap:anywhere] ${bad ? 'text-red' : 'text-tx2'}`}>
          {text}
        </span>
        <Button square onClick={onDismiss} label={`Dismiss: ${title}`} title="Dismiss">
          <X size={14} aria-hidden="true" />
        </Button>
      </div>
      {item.data ? (
        <details className="text-[12px] text-tx2">
          <summary className="cursor-pointer text-tx3">Request and result</summary>
          <Markdown text={hideMarkers(item.data.context)} className="mt-1 [overflow-wrap:anywhere]" breaks />
        </details>
      ) : null}
    </li>
  );
}

export function Confirmations({ actor, runId = null }: { actor: string; runId?: string | null }) {
  const qc = useQueryClient();
  const cards = useRunConfirmations(runId);
  const items = useQuery({
    queryKey: key(actor),
    queryFn: async () =>
      (await api.ops.listInbox({ query: { status: 'open', type: 'approval', limit: 200 } })).items as InboxItem[],
    refetchInterval: 30_000,
  });
  useEventListener((e) => {
    if (e.type.startsWith('inbox.')) void qc.invalidateQueries({ queryKey: key(actor) });
  });
  // Items approved here (task VM-1035): shown with their outcome until dismissed.
  const [approved, setApproved] = useState<{ id: string; title: string }[]>([]);
  const answer = useMutation({
    mutationFn: (v: { id: string; title: string; option: 'approve' | 'reject' }) =>
      api.ops.answerInboxItem({ params: { id: v.id }, body: { option: v.option } }),
    onSuccess: (_res, v) => {
      if (v.option === 'approve') setApproved((a) => [...a.filter((x) => x.id !== v.id), { id: v.id, title: v.title }]);
      void qc.invalidateQueries({ queryKey: ['inbox'] });
    },
  });
  const inherited = new Set((cards.data ?? []).filter((c) => c.run_id !== runId).map((c) => c.id));
  const open = openConfirmations(items.data ?? [], actor).filter((i) => runId === null || inherited.has(i.id));
  // Calls of one kind are one card (VM-3125); once answered here it stays with its results until dismissed.
  const [kept, setKept] = useState<string[]>([]);
  const inBatch = new Map<string, InboxItem[]>(kept.map((g) => [g, []]));
  for (const i of open) if (i.group_key) inBatch.set(i.group_key, [...(inBatch.get(i.group_key) ?? []), i]);
  const batches = [...inBatch];
  const singles = open.filter((i) => !i.group_key);
  if (!open.length && !approved.length && !kept.length) return null;
  return (
    <section aria-label="Confirmations" className="border-b border-bd bg-yellow/5">
      <ul className="divide-y divide-bd">
        {approved.map((a) => (
          <ApprovedRow
            key={a.id}
            id={a.id}
            title={a.title}
            onDismiss={() => setApproved((list) => list.filter((x) => x.id !== a.id))}
          />
        ))}
        {batches.map(([group, members]) => (
          <li key={group} className="px-4 py-2.5">
            <InboxConfirmationBatch
              group={group}
              items={members}
              onAnswered={() => setKept((k) => [...k.filter((g) => g !== group), group])}
              {...(members.length
                ? {}
                : {
                    corner: (
                      <span className="absolute top-1.5 right-1.5">
                        <Button
                          square
                          onClick={() => setKept((k) => k.filter((g) => g !== group))}
                          label="Dismiss the answered confirmations"
                          title="Dismiss"
                        >
                          <X size={14} aria-hidden="true" />
                        </Button>
                      </span>
                    ),
                  })}
            />
          </li>
        ))}
        {singles.map((i) => (
          <li key={i.id} className="flex min-w-0 flex-col gap-1.5 px-4 py-2.5">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <ShieldAlert size={15} aria-hidden="true" className="shrink-0 text-yellow" />
              <span className="min-w-0 flex-1 text-[13px] font-semibold [overflow-wrap:anywhere]">{i.title}</span>
              <Button
                kind="primary"
                disabled={answer.isPending}
                onClick={() => answer.mutate({ id: i.id, title: i.title, option: 'approve' })}
                label={`Approve: ${i.title}`}
              >
                Approve
              </Button>
              <Button
                disabled={answer.isPending}
                onClick={() => answer.mutate({ id: i.id, title: i.title, option: 'reject' })}
                label={`Reject: ${i.title}`}
              >
                Reject
              </Button>
            </div>
            <details className="text-[12px] text-tx2">
              <summary className="cursor-pointer text-tx3">What it will do (Approve runs it at once)</summary>
              <Markdown text={hideMarkers(i.context)} className="mt-1 [overflow-wrap:anywhere]" breaks />
            </details>
          </li>
        ))}
      </ul>
      {answer.error ? <ErrorLine className="px-4 pb-2 text-[12px]">{errorMessage(answer.error)}</ErrorLine> : null}
    </section>
  );
}
