/**
 * The Controller's chats (VM-2117, master VM-2120): up to `sessions.global_controller_chats` (VM-3181) conversations
 * with the Controller at once, each its own session and history; memory, inbox and workspace are shared. Desktop: a 248 px list beside the open conversation
 * (`?chat=<id>`, none = the main chat) — title over up to two lines, under it the state in the words of the open chat's
 * bar and the last activity, an unread dot; a star marks the main chat, where inbox cards, health items and notices
 * land. Phones: a switcher and New above the conversation, which has no title row there. The open chat's ⋯ menu
 * renames it, makes it the main chat or closes it (the main chat cannot be closed; VM-2766). New chat is disabled with
 * the reason at the limit.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MAIN_CONTROLLER_CHAT, type ControllerChat, type ControllerChatList, type UiMode } from '@vibem/shared';
import { Pencil, Plus, Star, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { isRunStream, useEventListener } from '../../lib/events.js';
import { ago } from '../../ui/format.js';
import { ErrorLine, Note, Pill, RunStatusPill, runStatusWord, QueryLoadError } from '../../ui/kit.js';
import { ExpertOnly, useKitMode } from '../../ui/simple.js';
import { DRAFT_DOT_CLASS, swapDrafts, useHasDraft } from '../../ui/drafts.js';
import { AREA, Button, Dialog, INPUT } from '../controls.js';
import type { SessionMenuItem } from './SessionMenu.js';

export const globalChatsKey = ['controller', 'global', 'chats'] as const;

/** The chat's page: the main chat is the Controller page itself. */
export const globalChatHref = (id: string) =>
  id === MAIN_CONTROLLER_CHAT ? '/controller' : `/controller?chat=${encodeURIComponent(id)}`;

/** The composer draft of a chat (VM-83): the main chat keeps the Controller's old target. */
export const globalChatDraft = (id: string) =>
  id === MAIN_CONTROLLER_CHAT ? 'controller:global' : `controller:global:${id}`;

const NO_SESSION = 'no session';
const WAITING = 'waiting';
const MAIN_HINT = 'The main chat: inbox cards, health items and notices land here';

/** Why New chat is disabled, or null: the open chats are at the limit (the main one included). */
export function newChatBlocked(list: Pick<ControllerChatList, 'items' | 'limit'> | undefined): string | null {
  if (!list || list.items.length < list.limit) return null;
  return `${list.items.length} of ${list.limit} chats are open — close one to start another.`;
}

/** The reason at the limit with the way to the setting (VM-3181). */
function LimitNote({ text, className = '' }: { text: string; className?: string }) {
  return (
    <p className={`text-[12px] text-tx3 ${className}`}>
      {text}{' '}
      <Link
        className="whitespace-nowrap text-blue hover:underline"
        to="/settings?setting=sessions.global_controller_chats"
      >
        Change the limit
      </Link>
    </p>
  );
}

/** Messages wait for this chat and no session of it runs (VM-3181): its state is "waiting", the reason on hover. */
const isWaiting = (c: Pick<ControllerChat, 'waiting' | 'status'>) => !!c.waiting && c.status !== 'running';

const SEEN_KEY = 'vm-controller-chats-seen';
type Seen = Record<string, string>;

function readSeen(): Seen {
  try {
    const raw = globalThis.localStorage?.getItem(SEEN_KEY);
    const v: unknown = raw ? JSON.parse(raw) : {};
    return v && typeof v === 'object' ? (v as Seen) : {};
  } catch {
    return {};
  }
}

function writeSeen(seen: Seen): void {
  try {
    globalThis.localStorage?.setItem(SEEN_KEY, JSON.stringify(seen));
  } catch {
    // Private mode or a full store: the markers just do not survive a reload.
  }
}

/** Unread: something happened in a chat that is not open since the owner last had it open (kept per browser). */
export function isUnread(c: Pick<ControllerChat, 'id' | 'last_activity_at'>, seen: Seen, openId: string): boolean {
  if (c.id === openId || !c.last_activity_at) return false;
  const at = seen[c.id];
  return !at || c.last_activity_at > at;
}

/** The seen marks after a chat became the main one: its mark and the former main chat's swap with their sessions. */
export function swapSeen(seen: Seen, id: string): Seen {
  const out = { ...seen };
  const main = seen[MAIN_CONTROLLER_CHAT];
  const other = seen[id];
  if (other) out[MAIN_CONTROLLER_CHAT] = other;
  else delete out[MAIN_CONTROLLER_CHAT];
  if (main) out[id] = main;
  else delete out[id];
  return out;
}

/** The chat list with the browser's seen marks; the open chat is marked seen as its activity moves. */
export function useGlobalChats(openId: string) {
  const qc = useQueryClient();
  const list = useQuery({
    queryKey: globalChatsKey,
    queryFn: () => api.ops.getControllerChats({}) as Promise<ControllerChatList>,
    // States change with turns the run events report; a slow poll covers the gaps (a turn ending without one).
    refetchInterval: 30_000,
  });
  useEventListener((e) => {
    if ((e.type.startsWith('run.') && !isRunStream(e.type)) || e.type === 'controller.pending')
      void qc.invalidateQueries({ queryKey: globalChatsKey });
  });
  const [seen, setSeen] = useState<Seen>(readSeen);
  const open = list.data?.items.find((c) => c.id === openId);
  const openAt = open?.last_activity_at ?? null;
  useEffect(() => {
    if (!openAt) return;
    setSeen((s) => {
      if (s[openId] && s[openId] >= openAt) return s;
      const next = { ...s, [openId]: openAt };
      writeSeen(next);
      return next;
    });
  }, [openId, openAt]);
  const promoted = useCallback((id: string) => {
    setSeen((s) => {
      const next = swapSeen(s, id);
      writeSeen(next);
      return next;
    });
  }, []);
  return { list, seen, promoted };
}

function UnreadDot() {
  return <span className="size-2 shrink-0 rounded-full bg-ac" title="New activity" aria-label="(unread)" />;
}

function MainStar({ className = '' }: { className?: string }) {
  return (
    <span role="img" aria-label="Main chat" title={MAIN_HINT} className={`shrink-0 text-ac ${className}`}>
      <Star size={12} aria-hidden="true" />
    </span>
  );
}

function ChatItem({ chat, open, unread }: { chat: ControllerChat; open: boolean; unread: boolean }) {
  const draft = useHasDraft(globalChatDraft(chat.id));
  return (
    <li>
      <Link
        to={globalChatHref(chat.id)}
        aria-current={open ? 'page' : undefined}
        data-chat={chat.id}
        className={`flex min-w-0 flex-col gap-1 px-4 py-2 hover:bg-s2 max-md:py-3 ${open ? 'bg-s2' : ''}`}
      >
        <span className="flex min-w-0 items-start gap-2">
          {chat.main ? <MainStar className="mt-1" /> : null}
          <span
            className={`line-clamp-2 min-w-0 flex-1 text-[13px] [overflow-wrap:anywhere] text-tx ${unread ? 'font-[700]' : 'font-[550]'}`}
            title={chat.title}
          >
            {chat.title}
          </span>
          {unread || draft ? (
            <span className="mt-1.5 flex shrink-0 items-center gap-2">
              {unread ? <UnreadDot /> : null}
              {draft ? <span className={DRAFT_DOT_CLASS} title="Unsent draft" aria-label="(unsent draft)" /> : null}
            </span>
          ) : null}
        </span>
        <span className="flex min-w-0 items-center gap-2 text-[12px] text-tx3">
          <span
            className="inline-flex shrink-0"
            title={chat.working ? 'Working on an answer' : isWaiting(chat) ? (chat.waiting ?? undefined) : undefined}
          >
            {isWaiting(chat) ? (
              <Pill tone="yellow">{WAITING}</Pill>
            ) : chat.status ? (
              <RunStatusPill status={chat.status} />
            ) : (
              <Pill tone="tx3">{NO_SESSION}</Pill>
            )}
          </span>
          <span className="ml-auto shrink-0">{chat.last_activity_at ? ago(chat.last_activity_at) : 'no messages'}</span>
        </span>
      </Link>
    </li>
  );
}

/** `<option>` text of a chat in the phone switcher. */
function optionLabel(c: ControllerChat, unread: boolean, mode: UiMode): string {
  const title = c.title.length > 48 ? `${c.title.slice(0, 47)}…` : c.title;
  return `${c.main ? '★ ' : ''}${title} · ${isWaiting(c) ? WAITING : c.status ? runStatusWord(c.status, mode) : NO_SESSION}${unread ? ' · new' : ''}`;
}

/**
 * The Controller page's chats around the open conversation. `children` renders the open chat (its key changes with
 * the chat, so each keeps its own history, request windows and follow-up cards).
 */
export function GlobalChats({
  chatId,
  children,
}: {
  /** The open chat (`main` = the main chat). */
  chatId: string;
  /** `title`: the open chat's title row; `actions`: rename, make main and close, for its ⋯ menu. */
  children: (chat: ControllerChat | undefined, title: ReactNode, actions: SessionMenuItem[]) => ReactNode;
}) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { list, seen, promoted } = useGlobalChats(chatId);
  const mode = useKitMode();
  const items = list.data?.items ?? [];
  const open = items.find((c) => c.id === chatId);
  const blocked = newChatBlocked(list.data);
  const [dialog, setDialog] = useState<'new' | 'rename' | 'close' | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: globalChatsKey });
  const makeMain = useMutation({
    mutationFn: (id: string) => api.ops.patchControllerChat({ params: { chat: id }, body: { main: true } }),
    onSuccess: (_c, id) => {
      promoted(id);
      // Unsent text and attachments stay with their conversation (VM-2527).
      void swapDrafts(globalChatDraft(MAIN_CONTROLLER_CHAT), globalChatDraft(id));
      // The sessions swapped: every chat's cached session and history is stale.
      void qc.invalidateQueries({ queryKey: ['controller', 'global'] });
      void qc.invalidateQueries({ queryKey: ['runs', 'controller-history'] });
      void navigate(globalChatHref(MAIN_CONTROLLER_CHAT));
    },
  });
  // The open chat is in sight in a long list (a link to it, a switch): only the list scrolls, never the page.
  const nav = useRef<HTMLElement>(null);
  const listed = open !== undefined;
  useEffect(() => {
    const box = nav.current;
    const row = box?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!box || !row || !listed) return;
    const a = box.getBoundingClientRect();
    const b = row.getBoundingClientRect();
    const head = box.firstElementChild?.getBoundingClientRect().height ?? 0;
    if (b.top < a.top + head) box.scrollTop -= a.top + head - b.top;
    else if (b.bottom > a.bottom) box.scrollTop += b.bottom - a.bottom;
  }, [chatId, listed]);
  const unreadElsewhere = items.filter((c) => isUnread(c, seen, chatId)).length;
  const newButton = (className = '') => (
    <Button
      onClick={() => setDialog('new')}
      label="New chat"
      disabled={blocked !== null}
      title={blocked ?? 'Start another chat with the Controller'}
      className={className}
    >
      <Plus size={14} aria-hidden="true" />
      <span>New</span>
    </Button>
  );
  const title = open ? (
    <>
      {open.main ? <MainStar /> : null}
      <h2 className="min-w-0 flex-1 truncate text-[15px] font-semibold" title={open.title}>
        {open.title}
      </h2>
    </>
  ) : null;
  const actions: SessionMenuItem[] = open
    ? [
        {
          label: 'Rename chat',
          icon: <Pencil size={14} />,
          hint: 'Its name in the chat list',
          onSelect: () => setDialog('rename'),
        },
        ...(open.main
          ? []
          : [
              {
                label: 'Make main chat',
                icon: <Star size={14} />,
                hint: 'Inbox cards, health items and notices land here',
                disabled: makeMain.isPending,
                onSelect: () => makeMain.mutate(open.id),
              },
              {
                label: 'Close chat',
                icon: <X size={14} />,
                hint: 'Ends its session after a summary; it leaves the list',
                danger: true,
                onSelect: () => setDialog('close'),
              },
            ]),
      ]
    : [];
  return (
    <div className="grid min-w-0 grid-cols-[248px_minmax(0,1fr)] items-start gap-3 max-md:grid-cols-1">
      <nav
        ref={nav}
        // As high as the page shows below the top bar: a long list (up to 30 chats, VM-3181) scrolls in itself.
        className="flex min-w-0 flex-col rounded-lg border border-bd bg-s1 max-md:hidden md:sticky md:top-[var(--vm-head,0px)] md:max-h-[calc(100dvh-var(--vm-head,0px)-6.25rem)] md:overflow-y-auto"
        aria-label="Controller chats"
      >
        <div className="sticky top-0 z-[1] flex items-center gap-2 rounded-t-lg border-b border-bd bg-s1 px-4 py-2.5">
          <h2 className="text-[13px] font-semibold">Chats</h2>
          {list.data ? (
            <ExpertOnly>
              <span className="text-[12px] text-tx3">{`${items.length} of ${list.data.limit}`}</span>
            </ExpertOnly>
          ) : null}
          <span className="ml-auto" />
          {newButton()}
        </div>
        {blocked ? <LimitNote text={blocked} className="px-4 pt-2" /> : null}
        {list.error ? (
          <QueryLoadError what="the chats" q={list} />
        ) : list.isPending ? (
          <Note>Loading…</Note>
        ) : (
          <ul className="flex flex-col py-1">
            {items.map((c) => (
              <ChatItem key={c.id} chat={c} open={c.id === chatId} unread={isUnread(c, seen, chatId)} />
            ))}
          </ul>
        )}
      </nav>
      <div className="flex min-w-0 flex-col gap-2">
        {/* Phones: the chats as a switcher; the open conversation below. */}
        <div className="flex min-w-0 items-center gap-2 md:hidden">
          <select
            aria-label="Chat"
            value={chatId}
            onChange={(e) => void navigate(globalChatHref(e.target.value))}
            className="h-11 min-w-0 flex-1 rounded-md border border-bd bg-s1 px-2 text-[13px] text-tx"
          >
            {open ? null : <option value={chatId}>{`Chat ${chatId.slice(-6)}`}</option>}
            {items.map((c) => (
              <option key={c.id} value={c.id}>
                {optionLabel(c, isUnread(c, seen, chatId), mode)}
              </option>
            ))}
          </select>
          {unreadElsewhere > 0 ? (
            <span className="shrink-0 text-[12px] text-ac" aria-label={`${unreadElsewhere} chats with new activity`}>
              {`${unreadElsewhere} new`}
            </span>
          ) : null}
          {newButton()}
        </div>
        {blocked ? <LimitNote text={blocked} className="md:hidden" /> : null}
        {makeMain.error ? <ErrorLine className="text-[12px]">{errorMessage(makeMain.error)}</ErrorLine> : null}
        {children(open, title, actions)}
      </div>
      {dialog === 'new' ? <NewChatDialog onClose={() => setDialog(null)} onDone={refresh} /> : null}
      {dialog === 'rename' && open ? (
        <RenameDialog chat={open} onClose={() => setDialog(null)} onDone={refresh} />
      ) : null}
      {dialog === 'close' && open ? <CloseDialog chat={open} onClose={() => setDialog(null)} onDone={refresh} /> : null}
    </div>
  );
}

/** The same order as a project's New chat (`ChatsPage`, VM-2770): message, the rest, one line about the chat. */
function NewChatDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const navigate = useNavigate();
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const create = useMutation({
    mutationFn: () =>
      api.ops.createControllerChat({
        body: { ...(title.trim() ? { title: title.trim() } : {}), ...(text.trim() ? { text: text.trim() } : {}) },
      }) as Promise<ControllerChat>,
    onSuccess: (c) => {
      onDone();
      onClose();
      void navigate(globalChatHref(c.id));
    },
  });
  return (
    <Dialog
      title="New chat · Controller"
      size="form"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" onClick={() => create.mutate()} disabled={create.isPending}>
            Start chat
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-[12px] text-tx2">
        <label className="flex flex-col gap-1">
          First message
          <textarea
            autoFocus
            className={AREA}
            rows={3}
            value={text}
            maxLength={20_000}
            placeholder="What should the Controller do? Leave it empty to write later."
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1">
          Title (optional)
          <input
            className={INPUT}
            value={title}
            maxLength={120}
            placeholder="The first line of the message"
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <p className="text-tx3" title="Inbox cards and notices keep landing in the main chat.">
          Its own session; memory, inbox and workspace are shared with the other chats.
        </p>
        {create.error ? <ErrorLine className="text-[12px]">{errorMessage(create.error)}</ErrorLine> : null}
      </div>
    </Dialog>
  );
}

function RenameDialog({ chat, onClose, onDone }: { chat: ControllerChat; onClose: () => void; onDone: () => void }) {
  const [title, setTitle] = useState(chat.title);
  const rename = useMutation({
    mutationFn: () => api.ops.patchControllerChat({ params: { chat: chat.id }, body: { title: title.trim() } }),
    onSuccess: () => {
      onDone();
      onClose();
    },
  });
  return (
    <Dialog
      title="Rename chat"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind="primary"
            onClick={() => rename.mutate()}
            disabled={!title.trim() || title.trim() === chat.title || rename.isPending}
          >
            Rename
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (title.trim() && title.trim() !== chat.title && !rename.isPending) rename.mutate();
        }}
        className="flex flex-col gap-2 text-[13px]"
      >
        <label className="flex flex-col gap-1">
          <span className="text-tx2">Title</span>
          <input className={INPUT} value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} />
        </label>
        {rename.error ? <ErrorLine className="text-[12px]">{errorMessage(rename.error)}</ErrorLine> : null}
      </form>
    </Dialog>
  );
}

function CloseDialog({ chat, onClose, onDone }: { chat: ControllerChat; onClose: () => void; onDone: () => void }) {
  const navigate = useNavigate();
  const close = useMutation({
    mutationFn: () => api.ops.closeControllerChat({ params: { chat: chat.id } }),
    onSuccess: () => {
      onDone();
      onClose();
      void navigate(globalChatHref(MAIN_CONTROLLER_CHAT));
    },
  });
  return (
    <Dialog
      title="Close chat"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="danger" onClick={() => close.mutate()} disabled={close.isPending}>
            Close chat
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2 text-[13px]">
        <p className="[overflow-wrap:anywhere]">
          Close <span className="font-semibold">{chat.title}</span>? Its session ends after a summary and what it
          committed is merged; it leaves the list. Follow-ups and answers still waiting for it go to the main chat.
        </p>
        {close.error ? <ErrorLine className="text-[12px]">{errorMessage(close.error)}</ErrorLine> : null}
      </div>
    </Dialog>
  );
}
