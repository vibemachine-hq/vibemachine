/**
 * Chat with a controller (task 406: the project's pinned controller; task 418: the global controller): the session's
 * state, its transcript as a chat (the owner's messages from `run.input` events merged in by time, tool calls
 * collapsed — the run transcript components) and a message box. A message starts a session, goes into the running
 * one or resumes an idle one (`POST …/controller`). Refresh (task 78) ends the session after a summary; the next message
 * starts a fresh one that gets the summary.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ActivityEvent, MessageAttachment, Node, Run } from '@vibem/shared';
import { RotateCcw, Send, Square } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, api, errorMessage } from '../../lib/api.js';
import { useEventListener } from '../../lib/events.js';
import { buildBlocks } from '../../transcript/model.js';
import { inputsKey, mergeByTime, ownerBlocks } from '../../transcript/owner.js';
import { TranscriptView, useRunTranscript } from '../../transcript/Transcript.js';
import { Note, Pill, StatusPill } from '../../ui/kit.js';
import { Button, Dialog } from '../controls.js';
import { LIVE_STATUSES } from '../runs/model.js';
import { Confirmations } from './Confirmations.js';
import { EarlierSessions } from './EarlierSessions.js';
import { useComposerKeys } from '../../ui/composer.js';
import { attachIntent, StickToBottom } from '../../ui/stick-bottom.js';
import { AttachButtons, AttachmentTray, DropOverlay, useComposerAttachments } from '../../ui/Attachments.js';

export interface ControllerChatProps {
  /** Query key of the session (`GET …/controller`). */
  queryKey: readonly unknown[];
  /** The current session; a 404 means there is none yet. */
  load: () => Promise<Run | null>;
  /** The message with its attachments (task 537). */
  send: (text: string, attachments: MessageAttachment[]) => Promise<Run>;
  /** Fresh context (task 78): ends the session after a summary (`POST …/controller/refresh`). */
  refresh?: () => Promise<Run>;
  /** `controller.refresh_after_tokens`: shown as `context 118k / 150k` (task 78). */
  contextLimit?: number | undefined;
  /** Ends a manual chat (task 80, `POST /runs/:id/stop`); an ended chat takes no more messages. */
  end?: () => Promise<Run>;
  /** Extra header items for the session (a chat's branch pill). */
  headerExtra?: ((run: Run) => ReactNode) | undefined;
  /** Token scope of the session, shown in the header (`controller:<slug>`, `controller:global`). */
  scope: string;
  /**
   * Actor of the controller (`controller:<project id>` / `controller:global`): its open confirmations of destructive
   * calls are answered above the transcript (task 147).
   */
  confirmActor?: string | undefined;
  /** Project whose `run.*` events refresh the chat (the session's project). */
  projectId?: string | undefined;
  /**
   * Controllers (task VM-96): earlier sessions of the project can be loaded above the current one, each closed by a
   * divider saying why it ended. Manual chats are separate sessions and leave it off.
   */
  history?: boolean;
  /** Shown while there is no session yet. */
  intro: ReactNode;
  placeholder: string;
}

/** What the session's state means for the next message; `nodeDown` = its node is not connected (task 430). */
export function sessionHint(run: Run | null, nodeDown?: string | null): string {
  if (!run) return 'Your first message starts the session.';
  if (nodeDown && (run.status === 'running' || run.status === 'idle')) {
    return `Node ${nodeDown} is not connected — messages reach the session once it is back.`;
  }
  switch (run.status) {
    case 'queued':
    case 'starting':
      return 'The session is starting — send your next message once it runs.';
    case 'running':
      return 'Running — your message goes straight into the session.';
    case 'idle':
      return 'Idle — it resumes on your next message.';
    default:
      return 'This session ended — your next message starts a new one.';
  }
}

export function ControllerChat({
  queryKey,
  load,
  send,
  refresh,
  contextLimit,
  end,
  headerExtra,
  scope,
  confirmActor,
  projectId,
  history = false,
  intro,
  placeholder,
}: ControllerChatProps) {
  const qc = useQueryClient();
  const session = useQuery({
    queryKey,
    queryFn: async () => {
      try {
        return await load();
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
    // A starting session turns `running` on the node's report; poll until then (events refresh it too).
    // No session (a 404, the normal empty state): no polling — `run.*` events refresh it (task 437).
    refetchInterval: (q) =>
      q.state.data ? (['queued', 'starting'].includes(q.state.data.status) ? 2000 : 30_000) : false,
  });
  const run = session.data ?? null;
  // The project of the history: given, else the session's (kept after a fresh context leaves no session).
  const [historyProject, setHistoryProject] = useState<string | null>(projectId ?? null);
  useEffect(() => {
    if (!historyProject && run?.project_id) setHistoryProject(run.project_id);
  }, [historyProject, run?.project_id]);
  // The session's node (task 430): a running session on an unreachable node takes no message.
  const sessionOpen = run?.status === 'running' || run?.status === 'idle';
  const node = useQuery({
    queryKey: ['nodes', 'detail', run?.node_id ?? ''],
    queryFn: () => api.ops.getNode({ params: { id: run!.node_id! } }) as Promise<Node>,
    enabled: Boolean(run?.node_id) && sessionOpen,
    staleTime: 15_000,
  });
  const nodeDown = node.data?.status === 'unreachable' ? node.data.name : null;
  useEventListener((e) => {
    if (e.type === 'node.status' && run?.node_id) {
      void qc.invalidateQueries({ queryKey: ['nodes', 'detail', run.node_id] });
      return;
    }
    if (!e.type.startsWith('run.') || e.type === 'run.event') return;
    if (projectId && e.project_id !== projectId) return;
    void qc.invalidateQueries({ queryKey });
    if (run) void qc.invalidateQueries({ queryKey: inputsKey(run.id) });
  });
  const [text, setText] = useState('');
  const att = useComposerAttachments();
  // Transcript blocks shown: opening a chat starts at its end, new messages follow while the owner is at the bottom.
  const [count, setCount] = useState(0);
  const scroll = useChatScroll(count, run?.id ?? null);
  const say = useMutation({
    mutationFn: (m: { text: string; attachments: MessageAttachment[] }) => send(m.text, m.attachments),
    onSuccess: (r) => {
      setText('');
      att.clear();
      qc.setQueryData(queryKey, r);
      void qc.invalidateQueries({ queryKey: inputsKey(r.id) });
    },
  });
  const [confirmRefresh, setConfirmRefresh] = useState(false);
  const [refreshed, setRefreshed] = useState(false);
  const doRefresh = useMutation({
    mutationFn: () => refresh!(),
    onSuccess: () => {
      setConfirmRefresh(false);
      setRefreshed(true);
      qc.setQueryData(queryKey, null);
      void qc.invalidateQueries({ queryKey });
    },
  });
  const [confirmEnd, setConfirmEnd] = useState(false);
  const doEnd = useMutation({
    mutationFn: () => end!(),
    onSuccess: (r) => {
      setConfirmEnd(false);
      qc.setQueryData(queryKey, r);
      void qc.invalidateQueries({ queryKey });
    },
  });
  const starting = run?.status === 'queued' || run?.status === 'starting';
  const open = run?.status === 'running' || run?.status === 'idle';
  const canRefresh = Boolean(refresh) && open;
  // A chat that ended is closed: a new chat is a new session (the controller's next message starts one instead).
  const closed = Boolean(end) && run !== null && !open && !starting;
  const used = run ? contextTokens(run) : 0;
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    const t = text.trim();
    if (!t && att.drafts.length === 0) return;
    if (att.busy || att.problem || say.isPending || starting) return;
    say.mutate({ text: t, attachments: att.payload() });
  };
  // Task 529: Enter sends by default (Settings › General › Send messages with).
  const keys = useComposerKeys(() => submit(), setText);

  const fill = useFillMain<HTMLElement>();

  return (
    // Task 559: the chat fills the visible height, so the composer sits at the bottom even with a short transcript.
    <section
      ref={fill.ref}
      style={fill.minHeight ? { minHeight: fill.minHeight } : undefined}
      className="flex min-w-0 flex-col rounded-lg border border-bd bg-s1"
    >
      <div className="border-b border-bd px-4 py-2.5">
        {/* Meta and actions on one row, what the next message does below it (task 437). */}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px]">
          <span className="font-mono text-tx2">{scope}</span>
          {run ? (
            <>
              <StatusPill status={run.status} />
              {nodeDown ? <Pill tone="red">node offline</Pill> : null}
              <span className="font-mono text-tx3">{`${run.provider} ${run.model}`}</span>
              {headerExtra?.(run)}
              {contextLimit && open ? (
                <span
                  className={`font-mono ${used >= contextLimit * 0.8 ? 'text-yellow' : 'text-tx3'}`}
                  title="Approximate context of this session; a fresh session starts past the limit"
                >
                  {`context ${kTokens(used)} / ${kTokens(contextLimit)}`}
                </span>
              ) : null}
            </>
          ) : null}
          <span className="ml-auto" />
          {canRefresh ? (
            <Button
              onClick={() => setConfirmRefresh(true)}
              title="End this session and start the next one from a summary"
              label="Fresh context"
            >
              <RotateCcw size={13} aria-hidden="true" />
              <span>Fresh context</span>
            </Button>
          ) : null}
          {end && open ? (
            <Button onClick={() => setConfirmEnd(true)} title="End the chat; its commits merge" label="End chat">
              <Square size={12} aria-hidden="true" />
              <span>End chat</span>
            </Button>
          ) : null}
        </div>
        <p className="mt-1 text-[12px] text-tx3" aria-live="polite">
          {refreshed && !run
            ? 'Fresh context — your next message starts a new session with a summary.'
            : closed
              ? 'This chat ended — what it committed merges like a run. Start a new chat to go on.'
              : sessionHint(run, nodeDown)}
        </p>
      </div>
      {confirmEnd ? (
        <Dialog
          title="End this chat?"
          onClose={() => setConfirmEnd(false)}
          actions={
            <>
              <Button onClick={() => setConfirmEnd(false)}>Keep chatting</Button>
              <Button kind="primary" disabled={doEnd.isPending} onClick={() => doEnd.mutate()}>
                End chat
              </Button>
            </>
          }
        >
          The session stops. What it committed on its branch is merged into the base branch like a run's work (conflicts
          become merge tasks).
          {doEnd.error ? <p className="mt-2 text-red">{errorMessage(doEnd.error)}</p> : null}
        </Dialog>
      ) : null}
      {confirmRefresh ? (
        <Dialog
          title="Start with fresh context?"
          onClose={() => setConfirmRefresh(false)}
          actions={
            <>
              <Button onClick={() => setConfirmRefresh(false)}>Keep session</Button>
              <Button kind="primary" disabled={doRefresh.isPending} onClick={() => doRefresh.mutate()}>
                Fresh context
              </Button>
            </>
          }
        >
          This session ends. VibeMachine writes a summary — your last messages, open items and recent decisions — and
          your next message starts a fresh session that reads it. Use it when the conversation got long or off track.
          {doRefresh.error ? <p className="mt-2 text-red">{errorMessage(doRefresh.error)}</p> : null}
        </Dialog>
      ) : null}
      {confirmActor ? <Confirmations actor={confirmActor} /> : null}
      {session.error ? (
        <Note tone="red">{errorMessage(session.error)}</Note>
      ) : session.isPending ? (
        <Note>Loading…</Note>
      ) : (
        <div className="flex-1">
          {history && historyProject ? (
            <EarlierSessions projectId={historyProject} currentId={run?.id ?? null} Transcript={ChatTranscript} />
          ) : null}
          {run ? (
            <ChatTranscript run={run} onCount={setCount} />
          ) : (
            <div className="px-4 py-6 text-[13px] text-tx2">{intro}</div>
          )}
        </div>
      )}
      {/* Task 538: the composer stays pinned to the bottom of the page while the transcript scrolls above it; its shadow
          paints the page background over main's bottom padding (phone: the bottom-nav strip), so nothing shows below it. */}
      <div className="sticky bottom-0 z-10 rounded-b-lg border-t border-bd bg-s1 shadow-[0_22px_0_0_var(--bg)] max-md:shadow-[0_28px_0_0_var(--bg)]">
        {/* Live sessions follow the end in the transcript list itself (its own "Jump to latest"). */}
        {scroll.unseen > 0 && !(run && LIVE_STATUSES.has(run.status)) ? (
          <button
            type="button"
            onClick={scroll.jump}
            className="absolute -top-10 left-1/2 -translate-x-1/2 rounded-full border border-bd bg-s1 px-3 py-1 text-[12px] font-semibold text-tx shadow-md hover:bg-s2"
          >
            {`↓ New messages (${scroll.unseen})`}
          </button>
        ) : null}
        <form className="relative flex flex-col gap-2 px-4 py-3" onSubmit={submit} {...(closed ? {} : att.dropProps)}>
          <DropOverlay att={att} />
          <AttachmentTray att={att} />
          <div className="flex items-end gap-2">
            {closed ? null : <AttachButtons att={att} disabled={starting} />}
            <textarea
              aria-label="Message"
              className="max-h-[40dvh] min-h-[44px] flex-1 resize-none overflow-y-auto rounded-md border border-bd bg-s2 px-3 py-2 text-[13px] text-tx [field-sizing:content] placeholder:text-tx3 max-md:text-[16px]"
              rows={2}
              maxLength={20_000}
              disabled={closed}
              value={text}
              placeholder={closed ? 'This chat ended — start a new chat to go on.' : placeholder}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={keys.onKeyDown}
              onPaste={closed ? undefined : att.onPaste}
            />
            <Button
              type="submit"
              kind="primary"
              disabled={
                (!text.trim() && att.drafts.length === 0) ||
                att.busy ||
                Boolean(att.problem) ||
                say.isPending ||
                starting ||
                closed
              }
              label="Send"
            >
              <Send size={14} aria-hidden="true" />
              <span className="max-md:sr-only">Send</span>
            </Button>
          </div>
        </form>
        {closed ? null : (
          <p className="-mt-2 px-4 pb-2 text-[11px] text-tx3">{`${keys.hint} · paste or drop images and files`}</p>
        )}
        {say.error ? <p className="px-4 pb-3 text-[12px] text-red">{errorMessage(say.error)}</p> : null}
      </div>
    </section>
  );
}

/**
 * Min height for a chat card so that it reaches the bottom of the page's main area (task 559): the card's top offset
 * in main's content is measured, and the card grows to `main.clientHeight - offset - main's bottom padding`. A long
 * transcript grows past it (the composer is sticky); a short one leaves the composer at the bottom of the viewport.
 */
export function useFillMain<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [minHeight, setMinHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const main = typeof document === 'undefined' ? null : document.getElementById('main');
    if (!el || !main) return;
    const measure = () => {
      const top = el.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop;
      const pad = parseFloat(getComputedStyle(main).paddingBottom) || 0;
      const h = Math.floor(main.clientHeight - top - pad);
      setMinHeight(h > 200 ? h : null);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(main);
    // Content above the card (confirmations, headers) moves its top.
    if (el.parentElement) ro.observe(el.parentElement);
    return () => ro.disconnect();
  }, []);
  return { ref, minHeight };
}

/** `controller.refresh_after_tokens` of an effective config document (task 78). */
export function refreshAfter(doc: { effective?: unknown } | undefined): number | undefined {
  const v = (doc?.effective as { controller?: { refresh_after_tokens?: unknown } } | undefined)?.controller
    ?.refresh_after_tokens;
  return typeof v === 'number' && v > 0 ? v : undefined;
}

/** Approximate context of a session (as the master counts it, task 78): input + cache writes + output. */
export function contextTokens(run: Pick<Run, 'usage'>): number {
  const u = run.usage;
  return u ? u.input + u.cache_write + u.output : 0;
}

/** `118k`, `1.2M`, `950`. */
export function kTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

export { mergeByTime, ownerBlocks } from '../../transcript/owner.js';

/**
 * Scroll of the page's main area for a chat (task 538): jumps to the end when a chat opens (and when it switches to
 * another session), follows new blocks while the owner is near the bottom, and otherwise counts them for the
 * "New messages" button. The transcript is virtualised: rows render with estimated heights and grow once measured,
 * so a single jump lands short of the end — while the owner is at the bottom, every growth of the page content
 * re-pins it to the end (ResizeObserver on main's content).
 */
export function useChatScroll(count: number, sessionKey: string | null) {
  const [unseen, setUnseen] = useState(0);
  // Pinned by intent, not by position (task VM-114): an upward gesture unpins at once, only the very end re-pins.
  const stick = useRef(new StickToBottom());
  const shown = useRef(0);
  const opened = useRef<string | null>(null);
  const main = () => (typeof document === 'undefined' ? null : document.getElementById('main'));
  const toEnd = (el: HTMLElement, behavior?: ScrollBehavior) => {
    stick.current.expectScroll();
    el.scrollTo({ top: el.scrollHeight, ...(behavior ? { behavior } : {}) });
  };
  useEffect(() => {
    const el = main();
    if (!el) return;
    const s = stick.current;
    const onScroll = () => {
      s.scroll({ top: el.scrollTop, height: el.clientHeight, scrollHeight: el.scrollHeight });
      if (s.pinned) setUnseen(0);
    };
    onScroll();
    el.addEventListener('scroll', onScroll, { passive: true });
    const offIntent = attachIntent(el, s);
    if (typeof ResizeObserver === 'undefined') {
      return () => {
        el.removeEventListener('scroll', onScroll);
        offIntent();
      };
    }
    // Content growth fires no scroll event: keep the end in view while the owner is pinned (never during a touch).
    const ro = new ResizeObserver(() => {
      if (s.canFollow() && opened.current !== null) toEnd(el);
    });
    const observeChildren = () => {
      ro.disconnect();
      for (const c of Array.from(el.children)) ro.observe(c);
    };
    observeChildren();
    const mo = typeof MutationObserver === 'undefined' ? null : new MutationObserver(observeChildren);
    mo?.observe(el, { childList: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      offIntent();
      ro.disconnect();
      mo?.disconnect();
    };
  }, []);
  useEffect(() => {
    const el = main();
    if (!el || count === 0) return;
    const fresh = opened.current !== sessionKey;
    const s = stick.current;
    if (fresh) {
      opened.current = sessionKey;
      s.pin();
      requestAnimationFrame(() => toEnd(el));
      setUnseen(0);
    } else if (s.canFollow()) {
      requestAnimationFrame(() => toEnd(el));
      setUnseen(0);
    } else if (count > shown.current) setUnseen((u) => u + count - shown.current);
    shown.current = count;
  }, [count, sessionKey]);
  return {
    unseen,
    jump: () => {
      const el = main();
      if (!el) return;
      stick.current.pin();
      toEnd(el, 'smooth');
      setUnseen(0);
    },
  };
}

function ChatTranscript({ run, onCount }: { run: Run; onCount?: (n: number) => void }) {
  const live = LIVE_STATUSES.has(run.status);
  const snap = useRunTranscript(run.id, live);
  const inputs = useQuery({
    queryKey: inputsKey(run.id),
    queryFn: async () =>
      (await api.ops.listActivity({ query: { run: run.id, type: 'run.input', limit: 200 } })).items as ActivityEvent[],
  });
  const blocks = useMemo(
    () => mergeByTime(buildBlocks(snap.items, snap.facts), ownerBlocks(inputs.data ?? [])),
    [snap, inputs.data],
  );
  useEffect(() => onCount?.(blocks.length), [blocks.length, onCount]);
  return (
    <div className="px-2 py-2">
      {blocks.length === 0 && !snap.loading ? (
        <p className="px-2 py-4 text-[13px] text-tx3">
          {live ? 'Waiting for the first reply…' : 'Nothing in this session yet.'}
        </p>
      ) : (
        <TranscriptView
          blocks={blocks}
          live={live}
          loading={snap.loading}
          error={snap.error ? errorMessage(snap.error) : null}
        />
      )}
    </div>
  );
}
