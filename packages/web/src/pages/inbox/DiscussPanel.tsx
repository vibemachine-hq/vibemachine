/**
 * Discuss without leaving the inbox (task VM-932, design VM-928 artboard 08): a 400 px column beside the list on
 * desktop, a full-screen sheet on phones. The card goes to its controller (the project's, the global one for Platform
 * items) through `POST /inbox/:id/discuss`; the conversation is the item's thread (the controller replies with
 * `vibem inbox say`, the owner's messages reach it); its proposed answer (`suggestion`) is applied with one click.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { InboxItem } from '@vibem/shared';
import { ExternalLink, Loader2, MessageSquare, SendHorizontal, Sparkles, Star, X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { afterSend } from '../../ui/drafts.js';
import { ago, clock } from '../../ui/format.js';
import { useDiscardGuard } from '../DiscardGuard.js';
import { letterOf } from './answers.js';
import { awaitingReply, isDiscussed, suggestionView, threadView, type SuggestionView } from './discuss.js';
import { recommendedOf } from './answers.js';
import { typeLabel } from './ItemCard.js';
import { itemTitle } from './reasons.js';
import { isImeKey } from '../../ui/ime.js';

/** The controller's proposed answer on a card (design `SuggestionStrip`): Apply answers, Open discussion opens the panel. */
export function SuggestionStrip({
  item,
  name,
  onApply,
  onOpen,
}: {
  item: InboxItem;
  name: string;
  onApply: (s: SuggestionView) => void;
  onOpen: () => void;
}) {
  const s = suggestionView(item);
  if (!s) return null;
  return (
    <div
      data-row-stop=""
      data-testid="suggestion-strip"
      className="mx-3 mb-2.5 flex min-w-0 cursor-default flex-wrap items-center gap-x-2 gap-y-1 rounded-md border px-2.5 py-1.5 text-[12px]"
      style={{
        borderColor: 'color-mix(in srgb, var(--blue) 45%, transparent)',
        background: 'color-mix(in srgb, var(--blue) 8%, var(--s1))',
      }}
    >
      <Sparkles size={13} aria-hidden className="shrink-0 text-blue" />
      <span className="min-w-0 flex-1 break-words text-tx2">
        <span className="font-semibold text-tx">{`${name} suggests ${s.letter ?? s.label ?? 'an answer'}`}</span>
        {s.text ? <span>{` · “${s.text}”`}</span> : null}
      </span>
      <button
        type="button"
        onClick={() => onApply(s)}
        className="inline-flex h-7 shrink-0 items-center rounded-md bg-ac px-2.5 text-[12px] font-semibold text-ac-tx hover:opacity-90 max-md:h-10"
      >
        {s.apply.replace(' with the note', '')}
      </button>
      <button
        type="button"
        onClick={onOpen}
        className="inline-flex h-7 shrink-0 items-center rounded-md px-1.5 text-[12px] text-blue hover:underline max-md:h-10"
      >
        Open discussion
      </button>
    </div>
  );
}

export function DiscussPanel({
  itemId,
  fallback,
  nameOf,
  hrefOf,
  onClose,
  onApply,
}: {
  itemId: string;
  /** The item from the list, until its own query loaded. */
  fallback: InboxItem | undefined;
  /** "Shop controller" / "Controller". */
  nameOf: (item: InboxItem) => string;
  /** The controller's tab. */
  hrefOf: (item: InboxItem) => string;
  onClose: () => void;
  onApply: (item: InboxItem, s: SuggestionView) => void;
}) {
  const qc = useQueryClient();
  const id = useId();
  // The thread moves while the controller replies: a short poll while the panel is open.
  const query = useQuery({
    queryKey: ['inbox', 'item', itemId],
    queryFn: () => api.ops.getInboxItem({ params: { id: itemId } }) as Promise<InboxItem>,
    refetchInterval: 4_000,
    ...(fallback ? { placeholderData: fallback } : {}),
  });
  const item = query.data;
  const name = item ? nameOf(item) : 'controller';
  const controllerHref = item ? hrefOf(item) : '/controller';
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['inbox'] });
  };
  const discuss = useMutation({
    mutationFn: () => api.ops.discussInboxItem({ params: { id: itemId } }),
    onSettled: refresh,
  });
  const say = useMutation({
    mutationFn: (text: string) => api.ops.addInboxMessage({ params: { id: itemId }, body: { text } }),
    // What was typed while it was on its way stays (VM-2584).
    onSuccess: (_r, said) => setText((now) => afterSend(now, said)),
    onSettled: refresh,
  });
  const ignore = useMutation({
    mutationFn: () => api.ops.dismissInboxSuggestion({ params: { id: itemId } }),
    onSettled: refresh,
  });
  const [text, setText] = useState('');
  // The card goes to the controller once, when the panel first opens on an item nobody discussed yet.
  const sent = useRef<string | null>(null);
  useEffect(() => {
    if (!item || sent.current === item.id || query.isPlaceholderData) return;
    sent.current = item.id;
    if (!isDiscussed(item)) discuss.mutate();
  }, [item, query.isPlaceholderData, discuss]);
  // Esc closes. Registered while the panel commits, not after paint (VM-1468): the panel opens through a navigation the
  // router renders in a transition, whose effects may run after the panel is on screen, and an Esc pressed in that
  // gap was lost. One listener for the panel's life (`requestClose` is stable).
  // An unsent message is asked about first (VM-2585).
  const { requestClose, question } = useDiscardGuard({ dirty: !!text.trim(), what: 'the message', onClose });
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !(e.target as HTMLElement | null)?.closest?.('[role="dialog"][aria-modal="true"]')) {
        requestClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [requestClose]);
  const end = useRef<HTMLDivElement>(null);
  const count = item?.thread.length ?? 0;
  // A block body: scrollIntoView() returns a Promise in current Chromium, and an effect must not return one (VM-1072).
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: 'nearest' });
  }, [count]);

  const entries = item ? threadView(item.thread, name) : [];
  const waiting = discuss.isPending || say.isPending || (item ? awaitingReply(item.thread) : false);
  const suggestion = item ? suggestionView(item) : null;
  const send = () => {
    const t = text.trim();
    if (t && !say.isPending) say.mutate(t);
  };
  const error = [discuss, say, ignore].find((m) => m.isError)?.error;

  return (
    <>
      <aside
        aria-labelledby={id}
        data-testid="discuss-panel"
        className="flex min-w-0 flex-col overflow-hidden border-bd bg-s1 md:sticky md:top-3 md:max-h-[calc(100dvh-24px)] md:rounded-lg md:border max-md:fixed max-md:inset-0 max-md:z-50"
      >
        <header className="flex shrink-0 items-center gap-2 border-b border-bd px-3 py-2.5">
          <MessageSquare size={15} aria-hidden className="shrink-0 text-tx3" />
          <h2 id={id} className="text-[14px] font-[650]">
            Discuss
          </h2>
          <span className="inline-flex h-6 min-w-0 items-center truncate rounded-full border border-bd bg-s2 px-2 text-[12px] text-tx2">
            {name}
          </span>
          <span className="ml-auto" />
          <Link
            to={controllerHref}
            title={`Open the ${name} tab`}
            aria-label={`Open the ${name} tab`}
            className="grid size-8 shrink-0 place-items-center rounded-md text-tx3 hover:bg-s2 hover:text-tx max-md:size-11"
          >
            <ExternalLink size={15} aria-hidden />
          </Link>
          <button
            type="button"
            aria-label="Close the discussion"
            onClick={requestClose}
            className="grid size-8 shrink-0 place-items-center rounded-md text-tx3 hover:bg-s2 hover:text-tx max-md:size-11"
          >
            <X size={16} aria-hidden />
          </button>
        </header>
        <p className="shrink-0 border-b border-bd px-3 py-1.5 text-[11px] text-tx3">
          About this card · the controller sees its context, options and thread
        </p>
        <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3 py-3">
          {item ? <PinnedCard item={item} /> : null}
          {entries.map((e, i) =>
            e.kind === 'sent' || e.kind === 'note' ? (
              <p key={i} className="text-center text-[11px] break-words text-tx3" data-testid="thread-note">
                {`${e.text} · ${clock(e.at)}`}
              </p>
            ) : (
              <div
                key={i}
                data-testid={e.kind === 'you' ? 'thread-you' : 'thread-controller'}
                className={`flex max-w-[92%] min-w-0 flex-col gap-0.5 ${e.kind === 'you' ? 'self-end items-end' : 'self-start'}`}
              >
                <span className="text-[11px] text-tx3">{`${e.kind === 'you' ? 'you' : e.by} · ${clock(e.at)}`}</span>
                <span
                  className={`rounded-lg px-3 py-2 text-[13px] break-words whitespace-pre-wrap ${
                    e.kind === 'you' ? 'bg-s3 text-tx' : 'border border-bd bg-s2 text-tx'
                  }`}
                >
                  {e.text}
                </span>
              </div>
            ),
          )}
          {suggestion && item ? (
            <SuggestedAnswer
              s={suggestion}
              busy={ignore.isPending}
              onApply={() => onApply(item, suggestion)}
              onIgnore={() => ignore.mutate()}
            />
          ) : null}
          {waiting ? (
            <p className="inline-flex items-center gap-1.5 text-[12px] text-tx3" data-testid="discuss-waiting">
              <Loader2 size={12} aria-hidden className="animate-spin" />
              {discuss.isPending ? `Sending the card to the ${name}…` : `Waiting for the ${name}…`}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="text-[12px] break-words text-red">
              {errorMessage(error)}
            </p>
          ) : null}
          <div ref={end} />
        </div>
        <div className="shrink-0 border-t border-bd px-3 py-2.5 max-md:pb-[max(10px,env(safe-area-inset-bottom))]">
          <div className="flex min-w-0 items-end gap-2">
            <label className="min-w-0 flex-1">
              <span className="sr-only">Message to the controller</span>
              <textarea
                value={text}
                rows={2}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !isImeKey(e)) {
                    e.preventDefault();
                    send();
                  }
                }}
                placeholder="Ask or tell the controller…"
                className="max-h-40 w-full min-w-0 resize-none rounded-md border border-bd bg-s1 px-3 py-2 text-[13px] text-tx focus:border-ac max-md:text-[16px]"
              />
            </label>
            <button
              type="button"
              aria-label="Send"
              disabled={!text.trim() || say.isPending}
              onClick={send}
              className="grid size-9 shrink-0 place-items-center rounded-md bg-ac text-ac-tx disabled:opacity-50 max-md:size-11"
            >
              <SendHorizontal size={16} aria-hidden />
            </button>
          </div>
          <p className="mt-1 text-[11px] text-tx3">
            The controller answers the card only when you say so (or Apply) · Enter sends
          </p>
        </div>
      </aside>
      {/* Beside the sticky panel: inside its layer the cards showed through the question. */}
      {question}
    </>
  );
}

/** The card at the top of the panel: type, task, title and its options (the recommended one starred). */
function PinnedCard({ item }: { item: InboxItem }) {
  const rec = recommendedOf(item);
  const task = item.tasks?.[0];
  return (
    <div
      className="flex min-w-0 flex-col gap-1.5 rounded-md border border-bd bg-s2 px-3 py-2"
      data-testid="pinned-card"
    >
      <span className="text-[11px] text-tx3">
        {`${typeLabel(item.type)}${task ? ` · ${task.key}` : ''} · ${ago(item.created_at)}`}
      </span>
      <span className="text-[13px] font-semibold break-words">{itemTitle(item)}</span>
      {item.options.length ? (
        <ul className="flex flex-col gap-0.5 text-[12px] text-tx2">
          {item.options.map((o, i) => (
            <li key={o.key} className="min-w-0 break-words">
              {item.options.length > 1 ? <span className="mr-1 font-mono text-tx3">{letterOf(i)}</span> : null}
              {o.label}
              {o.key === rec ? (
                <Star size={10} aria-label="recommended" className="ml-1 inline text-ac" fill="currentColor" />
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {item.status !== 'open' && item.answer ? (
        <span className="text-[12px] text-tx3">{`Answered by ${item.answer.by}`}</span>
      ) : null}
    </div>
  );
}

function SuggestedAnswer({
  s,
  busy,
  onApply,
  onIgnore,
}: {
  s: SuggestionView;
  busy: boolean;
  onApply: () => void;
  onIgnore: () => void;
}) {
  return (
    <div
      data-testid="suggested-answer"
      className="flex min-w-0 flex-col gap-2 rounded-md border px-3 py-2.5"
      style={{ borderColor: 'var(--ac)', background: 'color-mix(in srgb, var(--ac) 8%, var(--s1))' }}
    >
      <span className="text-[11px] font-semibold tracking-[.04em] text-tx3 uppercase">Suggested answer</span>
      {s.label ? (
        <span className="flex min-w-0 items-center gap-2 text-[13px]">
          {s.letter ? (
            <span className="grid size-5 shrink-0 place-items-center rounded bg-ac font-mono text-[11px] font-semibold text-ac-tx">
              {s.letter}
            </span>
          ) : null}
          <span className="min-w-0 font-medium break-words">{s.label}</span>
          {s.recommended ? (
            <span className="shrink-0 text-[10px] font-bold tracking-[.04em] text-ac uppercase">recommended</span>
          ) : null}
        </span>
      ) : null}
      {s.text ? (
        <span className="text-[12px] break-words text-tx2">
          {s.label ? `With the note: “${s.text}”` : `“${s.text}”`}
        </span>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={onApply}
          className="inline-flex h-8 items-center rounded-md bg-ac px-3 text-[13px] font-semibold text-ac-tx hover:opacity-90 max-md:h-11 max-md:flex-1 max-md:justify-center"
        >
          {s.apply}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onIgnore}
          className="inline-flex h-8 items-center rounded-md border border-bd px-3 text-[13px] text-tx2 hover:bg-s2 disabled:opacity-50 max-md:h-11 max-md:flex-1 max-md:justify-center"
        >
          Ignore
        </button>
      </div>
    </div>
  );
}
