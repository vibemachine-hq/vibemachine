// Requests from runs in a controller's chat (task VM-3159): a run's request, an owner check the controller does, a failure
// to diagnose, … as a compact card: who asks, what, its state. Opened, it has the request, the thread (the owner may
// write in it) and the controller's work. One that needs the owner is open and carries the answer buttons of its inbox
// item; neighbouring ones that need nothing are one row.
import type { ControllerEvent, ControllerEventState, InboxItem } from '@vibem/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Workflow } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, errorMessage } from '../lib/api.js';
import { AREA, Button } from '../pages/controls.js';
import { AnsweredRow, CardAnswers } from '../pages/inbox/CardAnswers.js';
import { useHeldAnswers } from '../pages/inbox/pending.js';
import { entityHref } from '../ui/EntityLink.js';
import { messageFullTime, messageTime, plural } from '../ui/format.js';
import { Pill, type Tone } from '../ui/kit.js';
import { TaskKeyText } from '../ui/TaskRef.js';
import { Markdown } from './markdown.js';
import type { Block, WorkerCard } from './model.js';
import { useRequestDraft } from './requestDraft.js';
import { forOwner, groupLabel, workOf } from './workerEvents.js';

/** Under `runs` so every live run event refreshes it (lib/events.tsx domainsOf). */
export const workerEventsKey = (runId: string) => ['runs', runId, 'controller-events'] as const;

/** The requests from runs in a controller session's chat; `enabled` false = a chat that gets none. */
export function useWorkerEvents(runId: string, enabled = true) {
  return useQuery({
    queryKey: workerEventsKey(runId),
    queryFn: async () => (await api.ops.getRunControllerEvents({ params: { id: runId } })).items as ControllerEvent[],
    enabled,
  });
}

const STATE: Record<ControllerEventState, { label: string; tone: Tone }> = {
  new: { label: 'new', tone: 'gray' },
  in_work: { label: 'in work', tone: 'blue' },
  done: { label: 'done', tone: 'green' },
  declined: { label: 'declined', tone: 'gray' },
  needs_you: { label: 'needs you', tone: 'ac' },
};

export interface WorkerEventsProps {
  cards: readonly WorkerCard[];
  /** The owner's own toggle of a card or group, by key; undefined = as it starts. */
  openOf: (key: string) => boolean | undefined;
  onToggle: (key: string, open: boolean) => void;
  /** Renders the controller's work as transcript rows. */
  renderSteps: (blocks: readonly Block[]) => ReactNode;
}

const groupKey = (cards: readonly WorkerCard[]) => `events-${cards[0]!.event.id}`;
const cardKey = (e: ControllerEvent) => `event-${e.id}`;
const startsOpen = (e: ControllerEvent) => e.state === 'needs_you';

/** Rough height before it was measured (px). */
export function workerEventsHeight(cards: readonly WorkerCard[], openOf: WorkerEventsProps['openOf']): number {
  if (cards.length > 1 && !openOf(groupKey(cards))) return 40;
  return cards.reduce(
    (n, { event }) => n + ((openOf(cardKey(event)) ?? startsOpen(event)) ? 360 : forOwner(event) ? 110 : 62),
    cards.length > 1 ? 48 : 0,
  );
}

export function WorkerEvents({ cards, ...rest }: WorkerEventsProps) {
  const [only] = cards;
  if (cards.length === 1) return <WorkerEventCard card={only!} {...rest} />;
  const key = groupKey(cards);
  const open = rest.openOf(key) ?? false;
  return (
    <section
      data-testid="worker-events"
      data-count={cards.length}
      className="min-w-0 rounded-lg border border-bd bg-s1"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => rest.onToggle(key, !open)}
        className="flex min-h-9 w-full min-w-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-start text-[12px] text-tx2 hover:bg-s2 max-md:min-h-11"
      >
        <Chevron open={open} />
        <Workflow size={13} className="shrink-0 text-tx3" aria-hidden="true" />
        <span className="min-w-0 flex-1 font-semibold">{groupLabel(cards)}</span>
        <Time at={cards.at(-1)!.event.settled_at ?? cards.at(-1)!.event.created_at} />
      </button>
      {open ? (
        <div className="flex min-w-0 flex-col gap-1.5 border-t border-bd p-1.5">
          {cards.map((c) => (
            <WorkerEventCard key={c.event.id} card={c} {...rest} />
          ))}
        </div>
      ) : null}
    </section>
  );
}

function Chevron({ open }: { open: boolean }) {
  return (
    <ChevronRight
      size={14}
      aria-hidden="true"
      className={`shrink-0 text-tx3 transition-transform ${open ? 'rotate-90' : ''}`}
    />
  );
}

function Time({ at }: { at: string }) {
  return (
    <time dateTime={at} title={messageFullTime(at)} className="shrink-0 font-mono text-[11px] text-tx3">
      {messageTime(at)}
    </time>
  );
}

function WorkerEventCard({
  card,
  openOf,
  onToggle,
  renderSteps,
}: { card: WorkerCard } & Omit<WorkerEventsProps, 'cards'>) {
  const { event } = card;
  const key = cardKey(event);
  const open = openOf(key) ?? startsOpen(event);
  const asks = event.state === 'needs_you';
  const state = STATE[event.state];
  // What the owner reads without opening it; the other notes are one line.
  const tells = asks || event.tell_owner;
  return (
    <section
      data-testid="worker-event"
      data-state={event.state}
      data-asks={asks || undefined}
      aria-labelledby={`chat-request-${event.id}`}
      className={`min-w-0 rounded-lg border bg-s1 ${asks ? 'border-l-[3px] border-ac' : 'border-bd'}`}
      style={asks ? { background: 'color-mix(in srgb, var(--ac) 6%, var(--s1))' } : undefined}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => onToggle(key, !open)}
        className="flex w-full min-w-0 items-start gap-2 rounded-lg px-2.5 py-2 text-start hover:bg-s2 max-md:min-h-11"
      >
        <span className="mt-0.5 flex shrink-0">
          <Chevron open={open} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-x-2 text-[11px] text-tx3">
            <span className="min-w-0 truncate">{event.source}</span>
            <Time at={event.created_at} />
            {event.urgent ? <Pill tone="yellow">urgent</Pill> : null}
          </span>
          <span
            id={`chat-request-${event.id}`}
            className={`text-[13px] font-semibold text-tx ${open || tells ? '[overflow-wrap:anywhere]' : 'truncate'}`}
          >
            {event.title}
          </span>
          {event.note && !tells ? (
            <span className={`text-[12px] text-tx2 ${open ? '[overflow-wrap:anywhere]' : 'truncate'}`}>
              {event.note}
            </span>
          ) : null}
        </span>
        <span className="shrink-0">
          <Pill tone={state.tone}>{state.label}</Pill>
        </span>
      </button>
      {tells && event.note ? (
        <Markdown text={event.note} className="max-w-[72ch] px-3 pb-2 text-[13px]" breaks />
      ) : null}
      {asks && event.inbox_item_id ? <ItemAnswers itemId={event.inbox_item_id} /> : null}
      {open ? <CardBody card={card} renderSteps={renderSteps} /> : null}
    </section>
  );
}

/** The answer buttons of the inbox item that asks the owner; answering here or in the Inbox is the same. */
function ItemAnswers({ itemId }: { itemId: string }) {
  const navigate = useNavigate();
  const answers = useHeldAnswers();
  const [note, setNote] = useState('');
  const { data: item } = useQuery({
    queryKey: ['inbox', 'item', itemId],
    queryFn: () => api.ops.getInboxItem({ params: { id: itemId } }) as Promise<InboxItem>,
  });
  const href = entityHref({ kind: 'inbox', id: itemId });
  const held = answers.held.get(itemId);
  if (held) {
    return <AnsweredRow held={held} onUndo={() => answers.undo(itemId)} onRetry={() => answers.retry(itemId)} />;
  }
  if (item?.status !== 'open') return null;
  return (
    <CardAnswers
      item={item}
      focused={false}
      armed={null}
      keptNote={note}
      onNote={setNote}
      onWords={() => void navigate(href)}
      onAnswer={(option, text, label, attachments) =>
        answers.hold({
          id: itemId,
          option,
          label,
          where: null,
          ...(text ? { text } : {}),
          ...(attachments?.length && item.task_ids[0] ? { attachments, taskId: item.task_ids[0] } : {}),
        })
      }
      footStart={
        <Link to={href} className="text-blue hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center">
          Open in the Inbox
        </Link>
      }
    />
  );
}

/** Whether the owner wrote it, or somebody for them; the rest is the controller's. */
const byController = (by: string) => by.startsWith('controller:') || by === 'system';

function CardBody({ card, renderSteps }: Pick<WorkerEventsProps, 'renderSteps'> & { card: WorkerCard }) {
  const { event } = card;
  const [working, setWorking] = useState(false);
  const work = workOf(card);
  return (
    <div className="flex min-w-0 flex-col gap-2.5 border-t border-bd px-3 py-2.5">
      <details open={event.thread.length === 0 && event.state !== 'needs_you'} className="min-w-0 text-[12px]">
        <summary className="cursor-pointer text-tx3 hover:text-tx max-md:min-h-11 max-md:content-center">
          The request
        </summary>
        <Markdown text={event.text} className="mt-1 max-h-80 max-w-[72ch] overflow-y-auto text-tx2" breaks />
      </details>
      {event.thread.length ? (
        <ol aria-label="Thread" className="flex min-w-0 flex-col gap-2">
          {event.thread.map((m, i) => (
            <li
              key={i}
              className={`min-w-0 text-[13px] ${
                byController(m.by) ? '' : 'max-w-[min(85%,72ch)] self-end rounded-lg bg-s3 px-3 py-2'
              }`}
            >
              <p className="flex items-center gap-1.5 text-[11px] text-tx3">
                <span>{byController(m.by) ? 'Controller' : m.by === 'owner' ? 'You' : m.by}</span>
                <Time at={m.at} />
                {m.waiting ? <span>· waits for the controller</span> : null}
              </p>
              {byController(m.by) ? (
                <Markdown text={m.text} className="max-w-[72ch]" breaks />
              ) : (
                <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                  <TaskKeyText text={m.text} />
                </p>
              )}
            </li>
          ))}
        </ol>
      ) : null}
      {work.length ? (
        <div className="min-w-0">
          <button
            type="button"
            aria-expanded={working}
            onClick={() => setWorking(!working)}
            className="inline-flex items-center gap-1.5 text-[12px] text-tx3 hover:text-tx max-md:min-h-11"
          >
            <Chevron open={working} />
            {`Controller's work · ${plural(work.length, 'step')}`}
          </button>
          {working ? <div className="mt-1.5 min-w-0">{renderSteps(work)}</div> : null}
        </div>
      ) : null}
      <ThreadComposer event={event} />
    </div>
  );
}

function ThreadComposer({ event }: { event: ControllerEvent }) {
  const qc = useQueryClient();
  const [{ text }, setDraft] = useRequestDraft(cardKey(event), () => ({ text: '' }));
  const say = useMutation({
    mutationFn: (body: { text: string }) => api.ops.sayControllerEvent({ params: { id: event.id }, body }),
    onSuccess: () => {
      setDraft(() => ({ text: '' }));
      return qc.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'runs' && q.queryKey[2] === 'controller-events',
      });
    },
  });
  const send = () => {
    if (text.trim() && !say.isPending) say.mutate({ text: text.trim() });
  };
  return (
    <form
      className="flex min-w-0 flex-col gap-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
    >
      <div className="flex min-w-0 items-end gap-2">
        <textarea
          aria-label={`Write in the thread: ${event.title}`}
          className={`${AREA} min-w-0 flex-1`}
          rows={1}
          maxLength={20_000}
          placeholder="Write to the controller about this…"
          value={text}
          disabled={say.isPending}
          onChange={(e) => {
            const next = e.target.value;
            setDraft(() => ({ text: next }));
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              send();
            }
          }}
        />
        <Button type="submit" disabled={say.isPending || !text.trim()}>
          Send
        </Button>
      </div>
      {say.error ? (
        <p role="alert" className="text-[12px] text-red [overflow-wrap:anywhere]">
          {errorMessage(say.error)}
        </p>
      ) : null}
    </form>
  );
}
