/**
 * The Controller's chats (VM-2117, master VM-2120): up to 5 conversations with the Controller at once, each its
 * own session and history; memory, inbox and workspace are shared. Desktop: a 248 px list beside the open conversation
 * (`?chat=<id>`, none = the main chat) — title, state (working / active / sleeping), last activity and an unread dot;
 * the main chat is marked as the one where inbox cards, health items and notices land. Phones: a switcher and New above
 * the conversation. The open chat's bar renames it, makes it the main chat or closes it (the main chat cannot be
 * closed). New chat is disabled with the reason at the limit.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MAIN_CONTROLLER_CHAT, type ControllerChat, type ControllerChatList } from '@vibem/shared';
import { Inbox, Pencil, Plus, Star, X } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { isRunStream, useEventListener } from '../../lib/events.js';
import { ago } from '../../ui/format.js';
import { ErrorLine, Note, Pill, type Tone } from '../../ui/kit.js';
import { ExpertOnly, usePlain } from '../../ui/simple.js';
import { DRAFT_DOT_CLASS, swapDrafts, useHasDraft } from '../../ui/drafts.js';
import { AREA, Button, Dialog, INPUT } from '../controls.js';

export const globalChatsKey = ['controller', 'global', 'chats'] as const;

/** The chat's page: the main chat is the Controller page itself. */
export const globalChatHref = (id: string) =>
  id === MAIN_CONTROLLER_CHAT ? '/controller' : `/controller?chat=${encodeURIComponent(id)}`;

/** The composer draft of a chat (VM-83): the main chat keeps the Controller's old target. */
export const globalChatDraft = (id: string) =>
  id === MAIN_CONTROLLER_CHAT ? 'controller:global' : `controller:global:${id}`;

/** A chat's state in the list: working (a turn runs), active, sleeping, starting, ended or no session yet. */
export function chatState(c: Pick<ControllerChat, 'status' | 'working'>): { label: string; tone: Tone } {
  if (c.working) return { label: 'working', tone: 'blue' };
  switch (c.status) {
    case 'running':
      return { label: 'active', tone: 'green' };
    case 'idle':
      return { label: 'sleeping', tone: 'gray' };
    case 'queued':
    case 'starting':
      return { label: 'starting', tone: 'blue' };
    case null:
    case undefined:
      return { label: 'no session', tone: 'tx3' };
    default:
      return { label: c.status, tone: 'tx3' };
  }
}

/** Why New chat is disabled, or null: the open chats are at the limit (the main one included). */
export function newChatBlocked(list: Pick<ControllerChatList, 'items' | 'limit'> | undefined): string | null {
  if (!list || list.items.length < list.limit) return null;
  return `${list.items.length} of ${list.limit} chats are open — close one to start another.`;
}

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
    if (e.type.startsWith('run.') && !isRunStream(e.type)) void qc.invalidateQueries({ queryKey: globalChatsKey });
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

function DraftDot({ id }: { id: string }) {
  return useHasDraft(globalChatDraft(id)) ? (
    <span className={DRAFT_DOT_CLASS} title="Unsent draft" aria-label="(unsent draft)" />
  ) : null;
}

function ChatItem({ chat, open, unread }: { chat: ControllerChat; open: boolean; unread: boolean }) {
  const state = chatState(chat);
  // Simple mode (VM-2203): plain state words; the star alone marks the main chat.
  const plain = usePlain();
  return (
    <li>
      <Link
        to={globalChatHref(chat.id)}
        aria-current={open ? 'page' : undefined}
        data-chat={chat.id}
        className={`flex min-w-0 flex-col gap-0.5 px-4 py-2 hover:bg-s2 max-md:py-3 ${open ? 'bg-s2' : ''}`}
      >
        <span className="flex min-w-0 items-center gap-2">
          {chat.main ? <Star size={12} aria-hidden="true" className="shrink-0 text-ac" /> : null}
          <span
            className={`min-w-0 flex-1 truncate text-[13px] text-tx ${unread ? 'font-[700]' : 'font-[550]'}`}
            title={chat.title}
          >
            {chat.title}
          </span>
          {unread ? <UnreadDot /> : null}
          <DraftDot id={chat.id} />
          <Pill tone={state.tone}>{plain(state.label)}</Pill>
        </span>
        <span className="flex min-w-0 items-center gap-2 text-[12px] text-tx3">
          {chat.main ? (
            <ExpertOnly>
              <span
                className="inline-flex min-w-0 items-center gap-1 truncate"
                title="Inbox cards, health items and notices land in the main chat"
              >
                <Inbox size={12} aria-hidden="true" className="shrink-0" />
                <span className="truncate">Main · inbox and notices</span>
              </span>
            </ExpertOnly>
          ) : (
            <span className="min-w-0 truncate">Chat</span>
          )}
          <span className="ml-auto shrink-0">{chat.last_activity_at ? ago(chat.last_activity_at) : 'no messages'}</span>
        </span>
      </Link>
    </li>
  );
}

/** `<option>` text of a chat in the phone switcher. */
function optionLabel(c: ControllerChat, unread: boolean, plain: (term: string) => string = (t) => t): string {
  const title = c.title.length > 48 ? `${c.title.slice(0, 47)}…` : c.title;
  return `${c.main ? '★ ' : ''}${title} · ${plain(chatState(c).label)}${unread ? ' · new' : ''}`;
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
  children: (chat: ControllerChat | undefined, bar: ReactNode) => ReactNode;
}) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { list, seen, promoted } = useGlobalChats(chatId);
  const plain = usePlain();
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
  const bar = open ? (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
      {open.main ? <Star size={14} aria-hidden="true" className="shrink-0 text-ac" /> : null}
      <h2 className="min-w-0 flex-1 truncate text-[15px] font-semibold" title={open.title}>
        {open.title}
      </h2>
      {open.main ? (
        <ExpertOnly>
          <Pill tone="ac" title="Inbox cards, health items and notices land in this chat">
            Main
          </Pill>
        </ExpertOnly>
      ) : null}
      <span className="flex shrink-0 items-center gap-1">
        <Button onClick={() => setDialog('rename')} label="Rename chat" square title="Rename">
          <Pencil size={14} aria-hidden="true" />
        </Button>
        {open.main ? null : (
          <>
            <Button
              onClick={() => makeMain.mutate(open.id)}
              disabled={makeMain.isPending}
              label="Make main chat"
              square
              title="Make this the main chat: inbox cards, health items and notices land here"
            >
              <Star size={14} aria-hidden="true" />
            </Button>
            <Button onClick={() => setDialog('close')} label="Close chat" square title="Close this chat">
              <X size={14} aria-hidden="true" />
            </Button>
          </>
        )}
      </span>
      {makeMain.error ? <ErrorLine className="w-full text-[12px]">{errorMessage(makeMain.error)}</ErrorLine> : null}
    </div>
  ) : null;
  return (
    <div className="grid min-w-0 grid-cols-[248px_minmax(0,1fr)] items-start gap-3 max-md:grid-cols-1">
      <nav
        className="flex min-w-0 flex-col rounded-lg border border-bd bg-s1 max-md:hidden md:sticky md:top-[var(--vm-head,0px)] md:max-h-[calc(100dvh-var(--vm-head,0px)-1rem)] md:overflow-y-auto"
        aria-label="Controller chats"
      >
        <div className="flex items-center gap-2 border-b border-bd px-4 py-2.5">
          <h2 className="text-[13px] font-semibold">Chats</h2>
          {list.data ? (
            <ExpertOnly>
              <span className="text-[12px] text-tx3">{`${items.length} of ${list.data.limit}`}</span>
            </ExpertOnly>
          ) : null}
          <span className="ml-auto" />
          {newButton()}
        </div>
        {blocked ? <p className="px-4 pt-2 text-[12px] text-tx3">{blocked}</p> : null}
        {list.error ? (
          <Note tone="red">{errorMessage(list.error)}</Note>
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
                {optionLabel(c, isUnread(c, seen, chatId), plain)}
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
        {blocked ? <p className="text-[12px] text-tx3 md:hidden">{blocked}</p> : null}
        {children(open, bar)}
      </div>
      {dialog === 'new' ? <NewChatDialog onClose={() => setDialog(null)} onDone={refresh} /> : null}
      {dialog === 'rename' && open ? (
        <RenameDialog chat={open} onClose={() => setDialog(null)} onDone={refresh} />
      ) : null}
      {dialog === 'close' && open ? <CloseDialog chat={open} onClose={() => setDialog(null)} onDone={refresh} /> : null}
    </div>
  );
}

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
      title="New chat with the Controller"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" onClick={() => create.mutate()} disabled={create.isPending}>
            {text.trim() ? 'Start chat' : 'Open chat'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-[13px]">
        <p className="text-tx2">
          A chat of its own: its own session and context. Memory, the inbox and the workspace are shared with the other
          chats; inbox cards and notices keep landing in the main chat.
        </p>
        <label className="flex flex-col gap-1">
          <span className="text-tx2">Title (optional: the first line of the message)</span>
          <input className={INPUT} value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-tx2">First message (optional: starts the chat now)</span>
          <textarea
            className={AREA}
            rows={4}
            value={text}
            maxLength={20_000}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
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
          if (title.trim()) rename.mutate();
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
