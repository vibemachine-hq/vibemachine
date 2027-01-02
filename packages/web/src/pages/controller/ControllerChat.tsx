/**
 * Chat with a controller (task 406: the project's pinned controller; task 418: the Controller): the session's
 * state, its transcript as a chat (the owner's messages from `run.input` events merged in by time, tool calls
 * collapsed — the run transcript components) and a message box. A message starts a session, goes into the running
 * one or resumes an idle one (`POST …/controller`). Refresh (task 78) ends the session after a summary; the next message
 * starts a fresh one that gets the summary. Slash commands (task VM-80): `/help`, `/status`, `/fresh`, `/compact`,
 * `/stop`, `/model`, `/effort`, `/attach` call the view's actions; their results are local system lines at the end of
 * the chat, never messages to the agent. Any other `/something` goes to the agent as text.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { usePageStatus } from '../../ui/StatusStrip.js';
import { STATUS_ORDER } from '../../ui/status.js';
import {
  contextShare,
  contextThresholds,
  type ContextLimit,
  type ActivityEvent,
  type ControllerPendingList,
  type MessageAttachment,
  type Node,
  type Run,
  type RunInputRecord,
} from '@vibem/shared';
import { FoldVertical, ListChevronsUpDown, Loader2, Moon, Pencil, RotateCcw, Square, Workflow } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError, api, errorMessage } from '../../lib/api.js';
import { isRunStream, useEventListener } from '../../lib/events.js';
import { openClean } from '../../lib/openClean.js';
import {
  buildBlocks,
  compactionsOf,
  sessionCommandsOf,
  withCompactionState,
  type Compaction,
} from '../../transcript/model.js';
import {
  deliveryKey,
  editableInput,
  inputsKey,
  ownerInputsQuery,
  linkAnswers,
  mergeByTime,
  ownerBlocks,
  stoppedBlocks,
  stopsKey,
  useRunDelivery,
} from '../../transcript/owner.js';
import { OwnerEditProvider, type OwnerEdit } from '../../transcript/ownerEdit.js';
import { reposFetchedOf, wakeBlock, type ReposFetched } from '../workshop/wake.js';
import { QueuedInputs, queuedOf } from '../../transcript/QueuedInputs.js';
import {
  PendingDivider,
  TranscriptView,
  useElapsed,
  useRunTranscript,
  type ExpandAllControl,
  type OnlyMineControl,
} from '../../transcript/Transcript.js';
import { ErrorLine, Note, Pill, RunStatusPill, QueryLoadError } from '../../ui/kit.js';
import { refusalText } from '../../ui/runRefusal.js';
import { useKitMode, usePlain } from '../../ui/simple.js';
import { usd } from '../../ui/format.js';
import type { TranscriptStats } from '../../transcript/model.js';
import { Button, Dialog } from '../controls.js';
import { LIVE_STATUSES } from '../runs/model.js';
import { Confirmations } from './Confirmations.js';
import { DangerModeStrip } from './DangerModeStrip.js';
import { SessionMenu, type SessionMenuItem } from './SessionMenu.js';
import { LimitStatus } from './LimitStatus.js';
import { currentEdit, editDraft, type MessageEdit } from './messageEdit.js';
import { EarlierSessions, useEarlierSessions } from './EarlierSessions.js';
import { Composer, ComposerChip } from '../../ui/Composer.js';
import { ComposerNoteProvider } from '../../transcript/composerNote.js';
import { attachIntent, StickToBottom } from '../../ui/stick-bottom.js';
import { useComposerAttachments } from '../../ui/Attachments.js';
import { afterSend, draftSent, type SentMessage, useDraft, writeDraft } from '../../ui/drafts.js';
import { builtinOf, helpLines, slashRegistry, type SlashCommand } from '../../ui/slash.js';
import { useModelCatalog } from '../../ui/modelCatalog.js';
import { builtinCommands, settingCommand, statusLines, SystemLines, type SystemLine } from './commands.js';
import { ActivityButton, useRunActivity } from '../../ui/activity.js';
import { placeAnswers, requestCardAt, requestsShownIn } from '../../transcript/answers.js';
import { chatRequestBlocks, useChatRequests } from '../../transcript/ChatRequestCard.js';
import { useWorkerEvents } from '../../transcript/WorkerEventCard.js';
import { placeWorkerEvents, quietCards } from '../../transcript/workerEvents.js';
import { confirmationBlocks, useRunConfirmations } from '../../transcript/ConfirmationCard.js';
import { RequestsButton } from '../../transcript/RequestsButton.js';
import { REVEAL_ROW } from '../../transcript/VirtualList.js';
import { useBackCloses } from '../../ui/backClose.js';

export interface ControllerChatProps {
  /**
   * Draft target of the composer (task VM-83): `controller:<project id>`, `controller:global`, `chat:<project id>:<run id>` — the
   * typed text and pending attachments survive tab switches and reloads.
   */
  draftKey?: string;
  /** Query key of the session (`GET …/controller`). */
  queryKey: readonly unknown[];
  /** The current session; a 404 means there is none yet. */
  load: () => Promise<Run | null>;
  /** The message with its attachments (task 537). */
  /** Null = the message is held and no session exists to show (VM-3181): the status line says why it waits. */
  send: (text: string, attachments: MessageAttachment[]) => Promise<Run | null>;
  /**
   * Messages held for the controller's usage limit (task VM-645, `GET …/controller/pending`): a status line above the
   * composer. Manual chats have none.
   */
  loadPending?: () => Promise<ControllerPendingList>;
  /** Fresh context (task 78): ends the session after a summary (`POST …/controller/refresh`). */
  refresh?: () => Promise<Run>;
  /**
   * The controller's automatic refresh settings (tasks 78, VM-78): the meter marks the threshold and warns past it.
   * Manual chats have none (they are never refreshed automatically).
   */
  refreshConfig?: RefreshConfig | undefined;
  /**
   * The model the next session starts with (the effective `controller.*` config, VM-708): the composer shows it as its
   * model · effort chip while there is no session yet.
   */
  nextModel?: NextModel | undefined;
  /**
   * Compact in place (task VM-79, `POST …/compact`): the provider's `/compact [instructions]` goes into the same
   * session; `/compact` typed in the composer goes here too.
   */
  compact?: (instructions?: string) => Promise<Run>;
  /** Ends a manual chat (task 80, `POST /runs/:id/stop`); an ended chat takes no more messages. */
  end?: () => Promise<Run>;
  /** Extra header items for the session (a chat's branch pill). */
  headerExtra?: ((run: Run) => ReactNode) | undefined;
  /** A title row above the status bar, inside the sticky block so it stays in view (a chat's title, VM-399). */
  title?: ReactNode;
  /** Phones name the chat above the card already (the Controller's chat select, VM-2766): no title row there. */
  titleOnPhone?: boolean;
  /** Actions on the chat itself (rename, make main, close), after the session's in the ⋯ menu. */
  chatActions?: SessionMenuItem[] | undefined;
  /** Token scope of the session, shown in the header in expert mode (`controller:<slug>`, `controller:global`). */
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
  /**
   * One Controller chat (VM-2117; null = the main chat): its earlier sessions only. Undefined = every controller
   * session of the project.
   */
  chat?: string | null | undefined;
  /** Shown while there is no session yet. */
  intro: ReactNode;
  placeholder: string;
}

/** What the session's state means for the next message; `nodeDown` = its node is not connected (task 430). */
export function sessionHint(
  run: Run | null,
  nodeDown?: string | null,
  hadEarlier = false,
  nodeUnread: 'loading' | 'failed' | null = null,
  simple = false,
): string {
  // Earlier sessions on the page (task VM-613): the next message starts a new one, not the first.
  if (!run) return hadEarlier ? 'Your next message starts a new session.' : 'Your first message starts the session.';
  if (nodeDown && (run.status === 'running' || run.status === 'idle')) {
    return simple
      ? `Machine ${nodeDown} is offline — your message waits until it is back.`
      : `Node ${nodeDown} is not connected — messages reach the session once it is back.`;
  }
  // Whether the node is connected is not read (VM-2628): no promise about the next message.
  if (nodeUnread && (run.status === 'running' || run.status === 'idle')) {
    return nodeUnread === 'failed'
      ? `Could not read whether the session’s ${simple ? 'machine' : 'node'} is connected — a message waits if it is not.`
      : 'Loading the session…';
  }
  switch (run.status) {
    case 'queued':
    case 'starting':
      return 'The session is starting — send your next message once it runs.';
    case 'running':
      return 'Running — your message goes straight into the session.';
    case 'idle':
      // The provider named no session (stopped in its first seconds, VM-2631): there is nothing to wake.
      if (!run.session_ref) {
        return run.mode === 'controller'
          ? "This session can't wake (the provider recorded no session) — your next message starts a new one."
          : "This session can't wake (the provider recorded no session) — start a new chat to go on.";
      }
      return 'Sleeping — it wakes on your next message (its container is gone, its context is kept).';
    default:
      return 'This session ended — your next message starts a new one.';
  }
}

/**
 * The session this view showed until `next` took its place (task VM-453), or null: a new session the platform started
 * (the provider lost the old one, an automatic refresh, a start from another tab) or the end of the one shown. The view
 * reveals it above the current one with its divider, as after its own Fresh context.
 */
export function replacedSession(shown: string | null, next: string | null): string | null {
  return shown !== null && shown !== next ? shown : null;
}

export function ControllerChat({
  draftKey,
  queryKey,
  load,
  send,
  loadPending,
  refresh,
  refreshConfig,
  nextModel,
  compact,
  end,
  headerExtra,
  title,
  titleOnPhone = true,
  chatActions = [],
  scope,
  confirmActor,
  projectId,
  history = false,
  chat: chatOf,
  intro,
  placeholder,
}: ControllerChatProps) {
  const qc = useQueryClient();
  const modelCatalog = useModelCatalog();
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
  // Background tasks and the wake-up of the session (task VM-242).
  const activity = useRunActivity(run?.id, run?.status).data;
  // The project of the history: given (it may arrive after the first render, task VM-613: the Controller's
  // internal project), else the session's (kept after a fresh context leaves no session).
  const [sessionProject, setSessionProject] = useState<string | null>(null);
  useEffect(() => {
    if (!sessionProject && run?.project_id) setSessionProject(run.project_id);
  }, [sessionProject, run?.project_id]);
  const historyProject = projectId ?? sessionProject;
  const hadEarlier = useEarlierSessions(history ? historyProject : null, run?.id ?? null, chatOf).sessions.length > 0;
  // The session's node (task 430): a running session on an unreachable node takes no message.
  const sessionOpen = run?.status === 'running' || run?.status === 'idle';
  const node = useQuery({
    queryKey: ['nodes', 'detail', run?.node_id ?? ''],
    queryFn: () => api.ops.getNode({ params: { id: run!.node_id! } }) as Promise<Node>,
    enabled: Boolean(run?.node_id) && sessionOpen,
    staleTime: 15_000,
  });
  const nodeDown = node.data?.status === 'unreachable' ? node.data.name : null;
  const nodeUnread = node.data ? null : node.isError ? 'failed' : node.isLoading ? 'loading' : null;
  const pendingKey = useMemo(() => [...queryKey, 'pending'], [queryKey]);
  const pending = useQuery({
    queryKey: pendingKey,
    queryFn: () => loadPending!(),
    enabled: Boolean(loadPending),
    staleTime: 15_000,
  });
  useEventListener((e) => {
    // The controller queue changed (task VM-645).
    if (loadPending && e.type === 'controller.pending') {
      if (!projectId || e.project_id === projectId) void qc.invalidateQueries({ queryKey: pendingKey });
      return;
    }
    if (e.type === 'node.status' && run?.node_id) {
      void qc.invalidateQueries({ queryKey: ['nodes', 'detail', run.node_id] });
      return;
    }
    if (!e.type.startsWith('run.') || isRunStream(e.type)) return;
    if (projectId && e.project_id !== projectId) return;
    void qc.invalidateQueries({ queryKey });
    if (run) void qc.invalidateQueries({ queryKey: inputsKey(run.id) });
    // A stopped reply (task VM-1415) ends the turn: the Stop button goes with it.
    if (run && e.type === 'run.turn_stopped') void qc.invalidateQueries({ queryKey: deliveryKey(run.id) });
    if (history) void qc.invalidateQueries({ queryKey: ['runs', 'controller-history'] });
  });
  const [text, setText] = useDraft(draftKey ?? null);
  const att = useComposerAttachments(draftKey ?? null);
  // The server took it: gone from the composer, also when this page was left meanwhile (VM-2637).
  const sent = (message: SentMessage) => {
    if (draftKey) return void draftSent(draftKey, message);
    setText('');
    att.clear();
  };
  // Messages waiting for the agent's turn (task VM-173): the composer says how many.
  // A sleeping session too: its last message may be edited (task VM-1415).
  const holds = !!run && (LIVE_STATUSES.has(run.status) || run.status === 'idle');
  const delivery = useRunDelivery(run?.id ?? '', holds).data;
  // An ended session has no queue: what was read before its end does not count (VM-2631).
  const queuedCount = holds ? queuedOf(delivery?.items).length : 0;
  const queueTitle =
    run?.status === 'idle'
      ? 'Messages the sleeping session has not got'
      : "Messages waiting for the agent's turn to end";
  // Transcript blocks shown: opening a chat starts at its end, new messages follow while the owner is at the bottom.
  const [count, setCount] = useState(0);
  const scroll = useChatScroll(count, run?.id ?? null);
  const taken = (r: Run | null) => {
    if (r) {
      qc.setQueryData(queryKey, r);
      void qc.invalidateQueries({ queryKey: inputsKey(r.id) });
      void qc.invalidateQueries({ queryKey: deliveryKey(r.id) });
    }
    if (loadPending) void qc.invalidateQueries({ queryKey: pendingKey });
  };
  const say = useMutation({
    mutationFn: async (m: { text: string; attachments: MessageAttachment[] }) => {
      const files = att.ids();
      const r = await send(m.text, m.attachments);
      sent({ text: m.text, files });
      return r;
    },
    onSuccess: taken,
  });
  // Stop the reply in progress (task VM-1415): the turn ends, what it wrote stays; the session waits for a message.
  const turnRunning = run?.status === 'running' && delivery?.busy === true;
  const doStopTurn = useMutation({
    mutationFn: (id: string) => api.ops.stopRunTurn({ params: { id } }) as Promise<Run>,
    onSuccess: (r) => {
      qc.setQueryData(queryKey, r);
      void qc.invalidateQueries({ queryKey: inputsKey(r.id) });
      void qc.invalidateQueries({ queryKey: deliveryKey(r.id) });
    },
  });
  // Edit of the owner's last sent message (task VM-1415): its text goes into the composer; sending re-runs the turn.
  // It has a draft of its own (VM-2618), `text` stays the unsent message.
  const [editing, setEditing] = useState<MessageEdit | null>(null);
  const edit = useCallback((inputId: string, value: string) => {
    setEditing({ inputId, text: value });
    writeDraft(editDraft(inputId), value);
  }, []);
  const editable = run && (run.status === 'running' || run.status === 'idle') ? editableInput(delivery?.items) : null;
  const editableId = editable?.id ?? null;
  useEffect(() => setEditing((e) => currentEdit(e, editableId)), [editableId]);
  const doRerun = useMutation({
    mutationFn: async (m: { runId: string; inputId: string; text: string }) => {
      const r = (await api.ops.rerunRunInput({
        params: { id: m.runId, input_id: m.inputId },
        body: { text: m.text },
      })) as RunInputRecord;
      writeDraft(editDraft(m.inputId), '');
      return r;
    },
    onSuccess: (r, m) => {
      // Typed on behind the edit while it was sent: goes to the unsent message.
      const rest = editing ? afterSend(editing.text, m.text) : '';
      if (rest.trim()) setText(text.trim() ? `${text}\n\n${rest}` : rest);
      setEditing(null);
      void qc.invalidateQueries({ queryKey });
      void qc.invalidateQueries({ queryKey: inputsKey(r.run_id) });
      void qc.invalidateQueries({ queryKey: deliveryKey(r.run_id) });
    },
  });
  const cancelEdit = () => {
    if (editing) writeDraft(editDraft(editing.inputId), '');
    setEditing(null);
    doRerun.reset();
  };
  const ownerEdit = useMemo<OwnerEdit>(
    () => ({
      inputId: editableId,
      editing: editing?.inputId ?? null,
      start: (inputId, original) => {
        edit(inputId, original);
        doRerun.reset();
      },
    }),
    [editableId, editing?.inputId, edit],
  );
  const [confirmRefresh, setConfirmRefresh] = useState(false);
  const [refreshed, setRefreshed] = useState(false);
  // The session a Fresh context just ended: shown above with its divider and summary link (task VM-77).
  const [refreshedFrom, setRefreshedFrom] = useState<string | null>(null);
  const [refreshStarted, setRefreshStarted] = useState<string | null>(null);
  // A session replaced or ended without this tab's Fresh context (task VM-453: the platform started a new one after the
  // provider lost it, an automatic refresh, a start from another tab or the CLI): the view follows the new session and
  // shows the one it was on above it with its divider, as after its own Fresh context.
  const shownRun = useRef<string | null>(null);
  useEffect(() => {
    const id = run?.id ?? null;
    const prev = shownRun.current;
    shownRun.current = id;
    const from = replacedSession(prev, id);
    if (from) setRefreshedFrom(from);
  }, [run?.id]);
  const doRefresh = useMutation({
    mutationFn: () => refresh!(),
    onMutate: () => {
      setConfirmRefresh(false);
      setRefreshStarted(new Date().toISOString());
    },
    onSuccess: (old) => {
      setRefreshed(true);
      setRefreshedFrom(old.id);
      qc.setQueryData(queryKey, null);
      void qc.invalidateQueries({ queryKey });
      void qc.invalidateQueries({ queryKey: ['runs', 'controller-history'] });
    },
    onError: () => setConfirmRefresh(true),
  });
  const askRefresh = () => {
    openClean(doRefresh);
    setConfirmRefresh(true);
  };
  const [compaction, setCompactionState] = useState<Compaction | null>(null);
  // Every transcript update recomputes it; keep the state (and this view) unchanged unless a number moved.
  const setCompaction = useCallback(
    (c: Compaction) =>
      setCompactionState((p) => (p && p.count === c.count && p.pendingSince === c.pendingSince ? p : c)),
    [],
  );
  const compactingFor = useElapsed(compaction?.pendingSince ?? null);
  const refreshingFor = useElapsed(doRefresh.isPending ? refreshStarted : null);
  // A running step takes the scope's place in the bar.
  const busy = Boolean(compaction?.pendingSince) || doRefresh.isPending;
  const [confirmEnd, setConfirmEnd] = useState(false);
  const doEnd = useMutation({
    mutationFn: () => end!(),
    onSuccess: (r) => {
      setConfirmEnd(false);
      qc.setQueryData(queryKey, r);
      void qc.invalidateQueries({ queryKey });
    },
  });
  const askEnd = () => {
    openClean(doEnd);
    setConfirmEnd(true);
  };
  // Sleep (task VM-957): the session goes idle after its current turn and frees its node; the next message wakes it.
  const doSleep = useMutation({
    mutationFn: (id: string) => api.ops.controlRun({ params: { id }, body: { action: 'sleep' } }) as Promise<Run>,
    onSuccess: () => void qc.invalidateQueries({ queryKey }),
  });
  const starting = run?.status === 'queued' || run?.status === 'starting';
  const open = run?.status === 'running' || run?.status === 'idle';
  const canRefresh = Boolean(refresh) && open;
  const canEnd = Boolean(end) && open;
  // Only a running session can be put to sleep; an idle one already sleeps (task VM-957).
  const sleepable = run?.status === 'running' ? run : null;
  // A chat that ended is closed: a new chat is a new session (the controller's next message starts one instead).
  const closed = Boolean(end) && run !== null && !open && !starting;
  const used = run ? contextTokens(run) : 0;
  // Window of the session's model and the refresh threshold (task VM-78).
  const meter = useMemo(() => {
    const window = run?.context_window ?? null;
    if (!refreshConfig) return { window, threshold: null, source: null };
    // The controllers' context warning (VM-1679): tokens, or a share of the window when ≤ 1.
    const t = contextThresholds(refreshConfig, window);
    const source = contextShare(refreshConfig.warn) === null ? 'tokens' : window ? 'share' : 'fallback';
    return { window, threshold: t.warn, source } as const;
  }, [run?.context_window, refreshConfig]);
  const pastThreshold = Boolean(run && open && meter.threshold && used >= meter.threshold);
  const simple = useKitMode() === 'simple';
  // The phone frame's status strip (VM-1626) takes the node-offline line and the refresh-threshold note.
  const inStrip = usePageStatus(`chat:${scope}`, [
    ...(run && nodeDown
      ? [
          {
            key: `chat-node`,
            tone: 'red' as const,
            short: `${nodeDown} offline`,
            text: simple
              ? `Machine ${nodeDown} is offline — your message waits until it is back.`
              : `Node ${nodeDown} offline — messages reach the session once it is back.`,
            order: STATUS_ORDER.node,
          },
        ]
      : []),
    ...(pastThreshold
      ? [
          {
            key: 'chat-context',
            tone: 'yellow' as const,
            short: `Context ${kTokens(used)}`,
            text: `Context past the refresh threshold (${kTokens(meter.threshold!)}). ${
              run?.status === 'running'
                ? 'A running session is never cut off: it is refreshed on your next message once it is idle.'
                : 'Your next message refreshes it first: a summary is written and a fresh session continues.'
            }`,
            order: STATUS_ORDER.context,
            ...(canRefresh
              ? {
                  action: {
                    kind: 'button' as const,
                    label: 'Fresh context now',
                    onClick: askRefresh,
                  },
                }
              : {}),
          },
        ]
      : []),
  ]);
  const hint =
    refreshed && !run
      ? 'Fresh context — your next message starts a new session with a summary.'
      : closed
        ? 'This chat ended — what it committed merges like a run. Start a new chat to go on.'
        : session.data === undefined
          ? // Not known yet (VM-2087): no "first message" claim before the session state is read.
            session.isError
            ? 'Could not read the session state.'
            : 'Loading the session…'
          : sessionHint(run, nodeDown, hadEarlier, nodeUnread, simple);
  // The status bar's slot for the transcript's filters and stats (task VM-76).
  const [toolbarIn, setToolbarIn] = useState<HTMLDivElement | null>(null);
  const [compactOpen, setCompactOpen] = useState(false);
  // Simple mode (VM-2203): the conversation, not the session — housekeeping, stats and the model in the ⋯ menu.
  const plain = usePlain();
  const [stats, setStats] = useState<TranscriptStats | null>(null);
  const [expandAll, setExpandAll] = useState<ExpandAllControl | null>(null);
  const [onlyMine, setOnlyMine] = useState<OnlyMineControl | null>(null);
  const doCompact = useMutation({
    mutationFn: (instructions: string) => compact!(instructions || undefined),
    onSuccess: (r) => {
      if (!editing) setText('');
      setCompactOpen(false);
      qc.setQueryData(queryKey, r);
      void qc.invalidateQueries({ queryKey: inputsKey(r.id) });
    },
  });
  // Claude compacts in place; other providers cannot (task VM-79), Fresh context is their way.
  const canCompact = Boolean(compact) && open && run?.provider === 'claude';

  // Slash commands (task VM-80): the registry of this view, the session's own commands and the system lines.
  const [agentCommands, setAgentCommands] = useState<string[]>([]);
  const onCommands = useCallback(
    (c: string[]) => setAgentCommands((p) => (p.length === c.length && p.every((x, i) => x === c[i]) ? p : c)),
    [],
  );
  const [lines, setLines] = useState<SystemLine[]>([]);
  const say_ = (command: string, body: string[], tone: SystemLine['tone'] = 'info') => {
    setLines((p) => [...p.slice(-19), { id: `${Date.now()}-${p.length}`, command, body, tone }]);
    scroll.jump();
  };
  const [confirmStop, setConfirmStop] = useState(false);
  const doStop = useMutation({
    mutationFn: () => api.ops.stopRun({ params: { id: run!.id }, body: {} }) as Promise<Run>,
    onSuccess: (r) => {
      setConfirmStop(false);
      qc.setQueryData(queryKey, r);
      void qc.invalidateQueries({ queryKey });
      say_('/stop', ['Stopping the session — your next message starts a new one.']);
    },
  });
  const askStop = () => {
    openClean(doStop);
    setConfirmStop(true);
  };
  const chat = Boolean(end);
  const configProject = run?.project_id ?? projectId ?? null;
  const builtins = useMemo<SlashCommand[]>(
    () =>
      builtinCommands({
        open,
        chat,
        hasRun: Boolean(run),
        refresh: Boolean(refresh),
        compact: Boolean(compact),
        canCompact,
        provider: run?.provider ?? null,
        configProject,
        attach: !closed,
        mode: simple ? 'simple' : 'expert',
      }),
    [open, chat, run, refresh, compact, canCompact, configProject, closed, simple],
  );
  const commands = useMemo(() => slashRegistry(builtins, agentCommands), [builtins, agentCommands]);
  // The controller row of the model table (VM-1675), in the column of the session's provider (the one the command
  // checked the value against), else the provider of the next session.
  const setConfig = async (key: 'model' | 'effort', value: string | null) => {
    const provider = run?.provider || nextModel?.provider || 'claude';
    await api.ops.patchProjectConfig({
      params: { id: configProject! },
      body: { models: { controller: { [provider]: { [key]: value } } } } as never,
    });
    void qc.invalidateQueries({ queryKey: ['projects', configProject, 'config'] });
    void qc.invalidateQueries({ queryKey: ['config'] });
  };
  const runCommand = (c: SlashCommand, args: string) => {
    const name = `/${c.name}`;
    if (c.unavailable) {
      say_(name, [`Not available: ${c.unavailable}.`], 'error');
      return;
    }
    switch (c.name) {
      case 'help':
        say_(name, [
          ...helpLines(commands),
          'Any other /command goes to the agent as text (provider commands and skills).',
        ]);
        return;
      case 'status':
        void statusLines(
          run,
          {
            used,
            window: meter.window,
            threshold: meter.threshold,
            compacted: compaction?.count ?? 0,
          },
          simple ? 'simple' : 'expert',
        ).then((body) => say_(name, body));
        return;
      case 'fresh':
        askRefresh();
        say_(name, ['Fresh context: confirm in the dialog.']);
        return;
      case 'compact':
        doCompact.mutate(args, {
          onSuccess: () =>
            say_(name, [`Compacting in place${args ? ` — keeping: ${args}` : ''}. The session goes on afterwards.`]),
          onError: (err) => say_(name, [errorMessage(err)], 'error'),
        });
        return;
      case 'stop':
        if (chat) askEnd();
        else askStop();
        say_(name, ['Confirm in the dialog.']);
        return;
      case 'model':
      case 'effort': {
        const r = settingCommand(c.name, args, { run, chat }, modelCatalog);
        if (r.kind === 'show' || r.kind === 'error') {
          say_(name, r.body, r.kind === 'error' ? 'error' : 'info');
          return;
        }
        if (!configProject) {
          say_(
            name,
            ['No session yet — send a message first, then change it here (or in Settings → Controller).'],
            'error',
          );
          return;
        }
        setConfig(c.name, r.value).then(
          () => say_(name, r.body),
          (err) => say_(name, [errorMessage(err)], 'error'),
        );
        return;
      }
      case 'attach':
        if (!att.pickFiles()) say_(name, ['No file picker here right now.'], 'error');
        return;
    }
  };
  // The composer checks text, attachments and busy state before it calls this (task VM-70). A built-in command runs
  // here (task VM-80); anything else — also an unknown `/something` — goes to the agent unchanged.
  const submit = () => {
    if (editing && run) {
      doRerun.mutate({ runId: run.id, inputId: editing.inputId, text: editing.text.trim() });
      return;
    }
    const t = text.trim();
    const builtin = builtinOf(commands, t);
    if (builtin) {
      setText('');
      runCommand(builtin.command, builtin.args);
      return;
    }
    say.mutate({ text: t, attachments: att.payload() });
  };

  const fill = useFillMain<HTMLElement>();
  // Text in the composer goes with a widget answer as the owner's note (task VM-1417); an edit is none.
  const noteText = editing ? '' : text;
  const composerNote = useMemo(
    () => ({
      text: noteText,
      clear: () => (draftKey ? void draftSent(draftKey, { text: noteText, files: [] }) : setText('')),
    }),
    [noteText, setText, draftKey],
  );

  return (
    // Task 559: the chat fills the visible height, so the composer sits at the bottom even with a short transcript.
    <ComposerNoteProvider value={composerNote}>
      <OwnerEditProvider value={ownerEdit}>
        <section
          ref={fill.ref}
          style={fill.minHeight ? { minHeight: fill.minHeight } : undefined}
          className="flex min-w-0 flex-col rounded-lg border border-bd bg-s1"
        >
          {/* Danger mode (task VM-471): only the Controller has it. */}
          {scope === 'controller:global' ? <DangerModeStrip /> : null}
          {/* The query container is this sticky block, not the card: a container contains its fixed descendants, and the
          card's dialogs (Fresh context, End chat) must cover the page. */}
          {/* Task VM-76: one slim bar that stays on screen below the project header (VM-71): session, state (what the next
          message does is its tooltip), context, the transcript's filters and stats, and the session actions. */}
          <div className="@container sticky top-[calc(var(--vm-head,0px)-20px)] z-[15] rounded-t-lg bg-s1 max-md:top-[calc(var(--vm-head,0px)-12px)]">
            {title ? (
              <div
                data-testid="chat-title"
                className={`flex min-w-0 items-center gap-2 border-b border-bd px-3 py-2 ${titleOnPhone ? '' : 'max-md:hidden'}`}
              >
                {title}
              </div>
            ) : null}
            <div
              data-testid="chat-status-bar"
              className="flex min-h-11 items-center gap-2 rounded-t-lg border-b border-bd bg-s1 px-3 py-1.5 text-[12px] max-md:gap-1.5 max-md:px-2 max-md:py-0"
            >
              {/* What shows depends on the chat card's width (container queries: the chats page is narrower than the
            controller tab): the scope, branch and stats give way first; this group clips rather than pushing the
            filters and actions out, and a running step comes right after the state so it stays in view. */}
              <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden max-md:gap-1.5">
                {/* Without a session the hint is the only explanation: the scope gives way on narrow cards (VM-708).
                    Simple mode never shows this internal name (VM-2528). */}
                {simple ? null : (
                  <span
                    className={`min-w-0 truncate font-mono text-tx2 ${run ? `hidden ${busy ? '' : '@5xl:inline'}` : 'hidden @xl:inline'}`}
                  >
                    {scope}
                  </span>
                )}
                {run ? (
                  <>
                    {/* While the session waits, its activity control says more than "running": the pill gives way on
                    narrow cards (task VM-242). */}
                    <span
                      title={hint}
                      className={`${activity?.waiting ? 'hidden @xl:inline-flex' : 'inline-flex'} shrink-0 cursor-help`}
                    >
                      {/* An idle session sleeps (task VM-957): no container, its context kept. */}
                      <RunStatusPill status={run.status} />
                    </span>
                    {open ? <ActivityButton activity={activity} /> : null}
                    {compaction?.pendingSince && open ? (
                      <LiveStep label="Compacting context…" elapsed={compactingFor} />
                    ) : null}
                    {/* Wide cards: a pill in the bar; narrow ones get a line of its own below (task VM-286). */}
                    {nodeDown ? (
                      <span className="hidden shrink-0 @xl:inline-flex">
                        <Pill tone="red">{plain('node offline')}</Pill>
                      </span>
                    ) : nodeUnread === 'failed' ? (
                      <span className="inline-flex shrink-0" title={hint}>
                        <Pill tone="tx3">{simple ? 'machine unknown' : 'node unknown'}</Pill>
                      </span>
                    ) : null}
                    {/* Simple mode: no meter; the refresh warning below still shows past the threshold. */}
                    {!simple && open && (used > 0 || meter.window || meter.threshold) ? (
                      <ContextMeter
                        used={used}
                        window={meter.window}
                        threshold={meter.threshold}
                        source={meter.source}
                        model={run.model}
                        compacted={compaction?.count ?? 0}
                        reset={run.context_tokens === null && (compaction?.count ?? 0) > 0}
                      />
                    ) : null}
                    {headerExtra ? <span className="hidden min-w-0 @xl:inline-flex">{headerExtra(run)}</span> : null}
                  </>
                ) : (
                  <span className="min-w-0 text-tx3 @xl:truncate">{hint}</span>
                )}
                {doRefresh.isPending ? <LiveStep label="Writing summary…" elapsed={refreshingFor} /> : null}
              </div>
              <span className="sr-only" aria-live="polite">
                {hint}
              </span>
              <div ref={setToolbarIn} className="flex shrink-0 items-center" />
              {/* Armed follow-ups and open requests of the session (VM-1363): a count and a panel. */}
              {run ? <RequestsButton runId={run.id} /> : null}
              {compact && open ? (
                <CompactPopover
                  running={run?.status === 'running'}
                  open={compactOpen && canCompact}
                  setOpen={setCompactOpen}
                  pending={doCompact.isPending}
                  error={doCompact.error ? errorMessage(doCompact.error) : null}
                  onCompact={(instructions) => doCompact.mutate(instructions)}
                />
              ) : null}
              {/* Every session and chat action in words, in one menu at every width (VM-2766). */}
              <SessionMenu
                footer={
                  run ? (
                    <SessionFacts
                      stats={stats}
                      context={
                        !simple && open && used > 0
                          ? `context ${kTokens(used)}${(meter.window ?? meter.threshold) ? ` / ${kTokens((meter.window ?? meter.threshold)!)}` : ''}`
                          : null
                      }
                      model={`${run.model}${run.effort ? ` · ${plain('effort')} ${run.effort}` : ''}`}
                    />
                  ) : null
                }
                items={[
                  ...(sleepable
                    ? [
                        {
                          label: plain('Sleep'),
                          icon: <Moon size={14} />,
                          hint: `Frees its ${plain('node')} after this turn; your next message wakes it with its context`,
                          disabled: doSleep.isPending,
                          onSelect: () => doSleep.mutate(sleepable.id),
                        },
                      ]
                    : []),
                  ...(compact && open
                    ? [
                        {
                          label: 'Compact',
                          icon: <FoldVertical size={14} />,
                          hint: canCompact
                            ? 'Summarises its context in place; the same session goes on'
                            : `${run?.provider || 'This'} sessions cannot compact in place — use Fresh context`,
                          disabled: !canCompact,
                          onSelect: () => setCompactOpen(true),
                        },
                      ]
                    : []),
                  ...(canRefresh
                    ? [
                        {
                          label: plain('Fresh context'),
                          icon: <RotateCcw size={14} />,
                          hint: 'Ends this session; the next one starts from a summary',
                          onSelect: askRefresh,
                        },
                      ]
                    : []),
                  ...(expandAll && !simple
                    ? [
                        {
                          label: expandAll.on ? 'Collapse tool calls' : 'Expand all tool calls',
                          icon: <ListChevronsUpDown size={14} />,
                          hint: expandAll.on
                            ? 'Folds them again; failed ones stay open'
                            : 'Shows every call in the transcript; remembered in this browser',
                          onSelect: () => expandAll.set(!expandAll.on),
                        },
                      ]
                    : []),
                  ...(onlyMine
                    ? [
                        {
                          label: onlyMine.on ? 'Show requests from runs' : 'Show only my conversation',
                          icon: <Workflow size={14} />,
                          hint: onlyMine.on
                            ? 'Shows all their cards again'
                            : 'Hides the cards of runs that need nothing from you',
                          onSelect: () => onlyMine.set(!onlyMine.on),
                        },
                      ]
                    : []),
                  ...chatActions,
                  ...(canEnd
                    ? [
                        {
                          label: 'End chat',
                          icon: <Square size={13} />,
                          hint: 'Stops the session; its commits merge',
                          danger: true,
                          onSelect: askEnd,
                        },
                      ]
                    : []),
                ]}
              />
            </div>
            {/* Node offline on a narrow card (task VM-286): a line of its own instead of a pill the bar would clip. */}
            {run && nodeDown && !inStrip ? (
              <div
                role="note"
                aria-label={plain('node offline')}
                className="flex items-center gap-1.5 border-b border-bd px-3 py-1.5 text-[12px] text-red max-md:px-2 @xl:hidden"
                style={{ background: 'color-mix(in srgb, var(--red) 8%, transparent)' }}
              >
                <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-red" />
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {simple
                    ? `Machine ${nodeDown} is offline — your message waits until it is back.`
                    : `Node ${nodeDown} offline — messages reach the session once it is back.`}
                </span>
              </div>
            ) : null}
            {/* A failed Sleep (task VM-967): the closed menu cannot carry it. */}
            {doSleep.error ? (
              <div role="alert" className="border-b border-bd px-3 py-1.5 text-[12px] text-red max-md:px-2">
                {`Sleep failed: ${errorMessage(doSleep.error)}`}
              </div>
            ) : null}
            {/* Past the refresh threshold (task VM-78): say when the automatic refresh happens and offer it now. */}
            {pastThreshold && !inStrip ? (
              <div
                role="note"
                className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-bd px-3 py-1.5 text-[12px] text-tx2 max-md:px-2"
                style={{ background: 'color-mix(in srgb, var(--yellow) 10%, transparent)' }}
              >
                <span className="min-w-0 flex-1">
                  {`Context past the refresh threshold (${kTokens(meter.threshold!)}). `}
                  {run?.status === 'running'
                    ? 'A running session is never cut off: it is refreshed on your next message once it is idle.'
                    : 'Your next message refreshes it first: a summary is written and a fresh session continues.'}
                </span>
                {canRefresh ? (
                  <button
                    type="button"
                    onClick={askRefresh}
                    className="h-7 shrink-0 rounded-md border border-bd bg-s2 px-2.5 text-[12px] font-semibold text-tx hover:bg-s3 max-md:h-9"
                  >
                    {`${plain('Fresh context')} now`}
                  </button>
                ) : null}
              </div>
            ) : null}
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
              The session stops. What it committed on its branch is merged into the base branch like a run's work
              (conflicts become merge tasks).
              {doEnd.error ? <ErrorLine className="mt-2">{errorMessage(doEnd.error)}</ErrorLine> : null}
            </Dialog>
          ) : null}
          {confirmStop ? (
            <Dialog
              title="Stop this session?"
              onClose={() => setConfirmStop(false)}
              actions={
                <>
                  <Button onClick={() => setConfirmStop(false)}>Keep session</Button>
                  <Button kind="primary" disabled={doStop.isPending} onClick={() => doStop.mutate()}>
                    Stop session
                  </Button>
                </>
              }
            >
              The session stops now, without a summary. Your next message starts a new session (Fresh context instead
              writes a summary first).
              {doStop.error ? <ErrorLine className="mt-2">{errorMessage(doStop.error)}</ErrorLine> : null}
            </Dialog>
          ) : null}
          {confirmRefresh ? (
            <Dialog
              title={simple ? 'Start over from a summary?' : 'Start with fresh context?'}
              onClose={() => setConfirmRefresh(false)}
              actions={
                <>
                  <Button onClick={() => setConfirmRefresh(false)}>Keep session</Button>
                  <Button kind="primary" disabled={doRefresh.isPending} onClick={() => doRefresh.mutate()}>
                    {plain('Fresh context')}
                  </Button>
                </>
              }
            >
              This session ends. VibeMachine writes a summary — your last messages, open items and recent decisions —
              and your next message starts a fresh session that reads it. Use it when the conversation got long or off
              track.
              {doRefresh.error ? <ErrorLine className="mt-2">{errorMessage(doRefresh.error)}</ErrorLine> : null}
            </Dialog>
          ) : null}
          {confirmActor ? <Confirmations actor={confirmActor} runId={run?.id ?? null} /> : null}
          {session.error ? (
            <QueryLoadError what="the chat" q={session} />
          ) : session.isPending ? (
            <Note>Loading…</Note>
          ) : (
            <div className="flex-1">
              {history && historyProject ? (
                <EarlierSessions
                  projectId={historyProject}
                  currentId={run?.id ?? null}
                  Transcript={simple ? PlainChatTranscript : ChatTranscript}
                  reveal={refreshedFrom}
                  chat={chatOf}
                />
              ) : null}
              {run ? (
                <ChatTranscript
                  key={run.id}
                  run={run}
                  onCount={setCount}
                  onCompaction={setCompaction}
                  onCommands={onCommands}
                  toolbarIn={toolbarIn}
                  plain={simple}
                  onStats={setStats}
                  onExpandAll={setExpandAll}
                  onOnlyMine={setOnlyMine}
                />
              ) : refreshedFrom && history ? null : (
                // Short inline code (a CLI line) never breaks inside a flag (VM-708); a `data-wrap` code (a long slug)
                // may break anywhere, or it ran past the panel on phones (VM-2104).
                <div className="px-4 py-6 text-[13px] text-tx2 [&_code:not([data-wrap])]:whitespace-nowrap [&_code[data-wrap]]:[overflow-wrap:anywhere]">
                  {intro}
                </div>
              )}
              {/* Fresh context (task VM-77): the summary is written before the session ends; show that it is under way. */}
              {doRefresh.isPending && refreshStarted ? (
                <div className="px-3">
                  <PendingDivider label="Writing summary… then a fresh session starts" since={refreshStarted} />
                </div>
              ) : null}
              <SystemLines lines={lines} />
            </div>
          )}
          {/* Task 538: the composer stays pinned to the bottom of the page while the transcript scrolls above it; its shadow
          paints the page background over main's bottom padding (phone: the bottom-nav strip), so nothing shows below it.
          VM-614: while the slash menu is open the composer rises above the sticky status block (z-[15]) and the
          project header (z-20), so no row of the menu slides under them; closed, it stays below their popovers. */}
          <div className="sticky bottom-0 z-10 rounded-b-lg has-[[data-testid=slash-menu]]:z-30 border-t border-bd bg-s1 shadow-[0_22px_0_0_var(--bg)] max-md:shadow-[0_28px_0_0_var(--bg)]">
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
            {loadPending ? <LimitStatus list={pending.data} /> : null}
            {run ? (
              <QueuedInputs
                key={draftKey ?? scope}
                run={run}
                // Not through `say`: the composer keeps its own text and files.
                {...(closed ? {} : { onSend: async (t: string) => taken(await send(t, [])) })}
              />
            ) : null}
            <Composer
              className="px-4 pt-3 pb-2 max-md:px-2 max-md:pt-1.5 max-md:pb-1.5"
              value={editing ? editing.text : text}
              onChange={editing ? (v) => edit(editing.inputId, v) : setText}
              onSend={submit}
              att={att}
              commands={commands}
              onCommand={(c) => runCommand(c, '')}
              busy={say.isPending || doRerun.isPending || starting}
              {...(turnRunning && !closed
                ? { onStop: () => doStopTurn.mutate(run!.id), stopping: doStopTurn.isPending }
                : {})}
              above={
                editing ? (
                  <div
                    role="status"
                    data-testid="composer-editing"
                    className="flex min-w-0 items-center gap-2 rounded-md border border-ac/50 px-2.5 py-1.5 text-[12px] text-tx2"
                    style={{ background: 'color-mix(in srgb, var(--ac) 8%, transparent)' }}
                  >
                    <Pencil size={12} className="shrink-0 text-ac" aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      {turnRunning
                        ? 'Editing your last message — sending stops the reply and answers the edited text.'
                        : 'Editing your last message — sending answers the edited text; the earlier answer is collapsed.'}
                    </span>
                    <button
                      type="button"
                      onClick={cancelEdit}
                      className="shrink-0 rounded-md px-2 py-0.5 font-semibold text-tx hover:bg-s3 max-md:min-h-9"
                    >
                      Cancel
                    </button>
                  </div>
                ) : null
              }
              closed={closed}
              running={run?.status === 'running' || starting}
              keysHint={!simple}
              placeholder={closed ? 'This chat ended — start a new chat to go on.' : placeholder}
              right={
                simple ? (
                  // The model · effort chip sits in the ⋯ menu in simple mode; the queue count stays.
                  queuedCount > 0 ? (
                    <ComposerChip keep title={queueTitle}>
                      {`${queuedCount} queued`}
                    </ComposerChip>
                  ) : null
                ) : run ? (
                  <>
                    {queuedCount > 0 ? (
                      <ComposerChip keep title={queueTitle}>
                        {`${queuedCount} queued`}
                      </ComposerChip>
                    ) : null}
                    <ComposerChip title={`${run.provider} ${run.model}${run.effort ? ` · effort ${run.effort}` : ''}`}>
                      {run.model}
                      {run.effort ? <span className="max-md:hidden">{` · ${run.effort}`}</span> : null}
                    </ComposerChip>
                  </>
                ) : nextModel && !closed ? (
                  <ComposerChip
                    title={`The first message starts a ${nextModel.provider} session on ${nextModel.model}${nextModel.effort ? ` · effort ${nextModel.effort}` : ''} (Settings → Controller)`}
                  >
                    {nextModel.model}
                    {nextModel.effort ? <span className="max-md:hidden">{` · ${nextModel.effort}`}</span> : null}
                  </ComposerChip>
                ) : null
              }
              error={
                say.error
                  ? refusalText(errorMessage(say.error), simple ? 'simple' : 'expert')
                  : doRerun.error
                    ? `Edit failed: ${errorMessage(doRerun.error)}`
                    : doStopTurn.error
                      ? `Stop failed: ${errorMessage(doStopTurn.error)}`
                      : doCompact.error
                        ? errorMessage(doCompact.error)
                        : null
              }
            />
          </div>
        </section>
      </OwnerEditProvider>
    </ComposerNoteProvider>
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

/** The controller's refresh settings in an effective config document (tasks 78, VM-78). */
/** Run statuses after which a controller session is over (master `ENDED_RUN_STATUSES`). */
const RUN_ENDED: ReadonlySet<string> = new Set(['succeeded', 'failed', 'stopped', 'lost', 'yielded', 'limited']);

/**
 * Whether a project has a live controller session, asked as a run list (tasks 526, VM-616): no session is the normal
 * empty state, and asking the session itself would be a 404 the browser logs as a console error.
 */
export async function hasControllerSession(projectId: string): Promise<boolean> {
  const recent = (await api.ops.listRuns({ query: { project: projectId, mode: 'controller', limit: 20 } })).items;
  return recent.some((r) => !RUN_ENDED.has(r.status));
}

/**
 * The controllers' context thresholds in an effective config document (VM-1679, `context_limits.controller`, or
 * `global_controller` on the Controller page); undefined when the document has none.
 */
export function refreshAfter(
  doc: { effective?: unknown } | undefined,
  kind: 'controller' | 'global_controller' = 'controller',
): RefreshConfig | undefined {
  const c = (doc?.effective as { context_limits?: Record<string, { warn?: unknown; critical?: unknown }> } | undefined)
    ?.context_limits?.[kind];
  // Tokens or a share like "40%" (VM-1730).
  const limit = (v: unknown): ContextLimit | null =>
    (typeof v === 'number' && v > 0) || (typeof v === 'string' && contextShare(v) !== null) ? v : null;
  const warn = limit(c?.warn);
  if (warn === null) return undefined;
  return { warn, critical: limit(c?.critical) };
}

/** The controller model of the next session (VM-708). */
export interface NextModel {
  provider: string;
  model: string;
  effort: string | null;
}

/**
 * The cell of the model table (`models.controller.<provider>`, VM-1675) a controller session on `provider` uses, in an
 * effective config document (VM-708). A session's provider is the provider of the account it gets (VM-1906), which
 * the config does not tell: the caller passes the provider it knows (a session's), else the cell of `claude`.
 */
export function controllerModel(
  doc: { effective?: unknown } | undefined,
  provider: string = 'claude',
): NextModel | undefined {
  const eff = doc?.effective as
    { models?: { controller?: Record<string, { model?: unknown; effort?: unknown }> } } | undefined;
  const c = eff?.models?.controller?.[provider];
  if (!c || typeof c.model !== 'string' || !c.model) return undefined;
  return {
    provider,
    model: c.model,
    effort: typeof c.effort === 'string' && c.effort ? c.effort : null,
  };
}

/** The context thresholds of a controller session (VM-1679): tokens, or a share of the window (`"40%"`, VM-1730). */
export interface RefreshConfig {
  warn: ContextLimit;
  critical: ContextLimit | null;
}

/**
 * Current context of a session, as the master counts it (task VM-78): the provider-reported latest call (prompt +
 * output, reset by a compaction); older sessions fall back to the estimate of task 78 (input + cache writes + output).
 */
export function contextTokens(run: Pick<Run, 'usage'> & { context_tokens?: number | null }): number {
  if (typeof run.context_tokens === 'number') return run.context_tokens;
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
        window.removeEventListener(REVEAL_ROW, onReveal);
        offIntent();
      };
    }
    // A jump to a row far up (the requests panel's Show, VM-1363) leaves the end: unpin before the rows it mounts grow.
    const onReveal = () => {
      s.pinned = false;
    };
    window.addEventListener(REVEAL_ROW, onReveal);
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
      window.removeEventListener(REVEAL_ROW, onReveal);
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

/** A session's `run.repos_fetched` events (VM-772); under `activity`, so run events refresh it. */
export const reposFetchedKey = (runId: string) => ['activity', 'repos-fetched', runId] as const;

function ChatTranscript({
  run,
  onCount,
  onCompaction,
  onCommands,
  toolbarIn,
  plain = false,
  onStats,
  onExpandAll,
  onOnlyMine,
}: {
  run: Run;
  /** Simple mode (VM-2203): the conversation without session detail ({@link TranscriptView} `plain`). */
  plain?: boolean;
  onStats?: (stats: TranscriptStats) => void;
  onExpandAll?: (control: ExpandAllControl | null) => void;
  onOnlyMine?: (control: OnlyMineControl | null) => void;
  onCount?: (n: number) => void;
  onCompaction?: (c: Compaction) => void;
  /** The session's own slash commands (task VM-80). */
  onCommands?: (commands: string[]) => void;
  /** The chat's status bar slot for filters and stats (task VM-76); earlier sessions keep theirs inline. */
  toolbarIn?: HTMLElement | null;
}) {
  const live = LIVE_STATUSES.has(run.status);
  const ended = !live && run.status !== 'idle';
  const snap = useRunTranscript(run.id, live);
  const inputs = useQuery(ownerInputsQuery(useQueryClient(), run.id));
  // Delivery state (task VM-173): queued messages wait in the Queued block, delivered ones sit where the agent got them.
  const delivery = useRunDelivery(run.id, !ended);
  // The wake step (VM-772): what fetching the session's other repos brought, as a system row of its own.
  const fetched = useQuery({
    queryKey: reposFetchedKey(run.id),
    queryFn: async () =>
      (await api.ops.listActivity({ query: { run: run.id, type: 'run.repos_fetched', limit: 5 } }))
        .items as ActivityEvent[],
  });
  const requests = useChatRequests(run.id);
  // Its calls that need the owner's confirmation: the inbox items as cards where they were asked (VM-3111).
  const confirmations = useRunConfirmations(run.id);
  // Replies the owner stopped (task VM-1415): a divider where each ended.
  const stops = useQuery({
    queryKey: stopsKey(run.id),
    queryFn: async () =>
      (await api.ops.listActivity({ query: { run: run.id, type: 'run.turn_stopped', limit: 50 } }))
        .items as ActivityEvent[],
  });
  // Requests from runs (VM-3159) go to the controller's main chat only.
  const events = useWorkerEvents(run.id, run.mode === 'controller' && !run.chat_id);
  const flat = useMemo(() => {
    const wake = (fetched.data ?? [])
      .map(reposFetchedOf)
      .filter((w): w is ReposFetched => w !== null && w.repos.length > 0)
      .sort((a, b) => a.ts.localeCompare(b.ts))
      .map(wakeBlock);
    // Requests the session sent into the chat (task VM-994) sit where they were asked.
    const owner = [
      // Answers whose card is not in this chat read as answer rows labelled from the request (VM-1150).
      ...linkAnswers(ownerBlocks(inputs.data ?? [], delivery.data?.items, ended), requests.data ?? []),
      ...wake,
      ...stoppedBlocks(stops.data ?? []),
      // Follow-ups of an earlier controller session are listed in the header's requests panel only (VM-1363); a request
      // of one whose answer went into this session has its card here (VM-3158).
      ...chatRequestBlocks(requestsShownIn(requests.data ?? [], run.id), (r) => requestCardAt(r, run.id)),
      ...confirmationBlocks((confirmations.data ?? []).filter((c) => c.run_id === run.id)),
    ].sort((a, b) => a.at.localeCompare(b.at));
    // An answer shows on its card, not as a message (VM-3158).
    return withCompactionState(placeAnswers(mergeByTime(buildBlocks(snap.items, snap.facts), owner), run.id), live);
  }, [
    snap,
    inputs.data,
    delivery.data,
    fetched.data,
    requests.data,
    confirmations.data,
    stops.data,
    live,
    ended,
    run.id,
  ]);
  // Their turns show on their cards, not in the conversation.
  const blocks = useMemo(() => placeWorkerEvents(flat, events.data ?? []), [flat, events.data]);
  // Until the cards are read, their turns would flash as messages.
  const cardsLoading = events.isLoading && flat.some((b) => b.type === 'owner' && b.eventId);
  // A card that needs nothing of the owner is no new message.
  const count = useMemo(() => blocks.filter((b) => !quietCards(b)).length, [blocks]);
  useEffect(() => onCount?.(count), [count, onCount]);
  // Compactions for the status bar's meter and live state (task VM-77).
  const compaction = useMemo(() => compactionsOf(flat), [flat]);
  useEffect(() => onCompaction?.(compaction), [compaction, onCompaction]);
  const commands = useMemo(() => sessionCommandsOf(flat), [flat]);
  useEffect(() => onCommands?.(commands), [commands, onCommands]);
  return (
    <div className="px-2 py-2 max-md:pt-1">
      {blocks.length === 0 && !snap.loading && !snap.error ? (
        <p className="px-2 py-4 text-[13px] text-tx3">
          {live ? 'Waiting for the first reply…' : 'Nothing in this session yet.'}
        </p>
      ) : (
        <TranscriptView
          blocks={cardsLoading ? [] : blocks}
          live={live}
          loading={snap.loading || cardsLoading}
          error={snap.error ? errorMessage(snap.error) : null}
          onRetry={() => void snap.retry()}
          {...(toolbarIn !== undefined ? { toolbarIn } : {})}
          plain={plain}
          {...(onStats ? { onStats } : {})}
          {...(onExpandAll ? { onExpandAll } : {})}
          {...(onOnlyMine ? { onOnlyMine } : {})}
        />
      )}
    </div>
  );
}

/** An earlier session's transcript in simple mode (VM-2203). */
function PlainChatTranscript({ run }: { run: Run }) {
  return <ChatTranscript run={run} plain />;
}

/** Under the ⋯ menu's actions (VM-2203): the session's model, stats and, in expert mode, its context. */
function SessionFacts({
  stats,
  model,
  context,
}: {
  stats: TranscriptStats | null;
  model: string;
  /** Phones show it in the bar only when it runs full (VM-2766). */
  context: string | null;
}) {
  return (
    <div data-testid="session-facts" className="flex flex-col gap-0.5 px-3 py-2 text-[12px] text-tx2">
      <p className="text-[11px] font-semibold tracking-[.06em] text-tx3 uppercase">This conversation</p>
      <p className="font-mono [overflow-wrap:anywhere]">{model}</p>
      {context ? <p className="font-mono">{context}</p> : null}
      {stats ? (
        <p className="font-mono">
          {`${stats.messages} msg · ${stats.tools === 1 ? '1 step' : `${stats.tools} steps`}${stats.cost !== null ? ` · ${usd(stats.cost)}` : ''}`}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The session's context in the status bar (tasks VM-76, VM-77, VM-78): `used / window` of its model with a tick at the
 * refresh threshold, yellow past the threshold, red from 95 % of the window. Without a known window it shows the
 * threshold as the limit; without either just the size. After a compaction it says how often, and `—` until the next
 * call reports the new size. Narrow cards (phones) show it only from 80 % or past the threshold (VM-2766): below that
 * the state and the filter need the room.
 */
export function ContextMeter({
  used,
  window,
  threshold = null,
  source = null,
  model,
  compacted = 0,
  reset = false,
}: {
  used: number;
  window: number | null;
  threshold?: number | null;
  source?: 'tokens' | 'share' | 'fallback' | null;
  model?: string;
  compacted?: number;
  /** Compacted and not measured since: the size is unknown until the next call. */
  reset?: boolean;
}) {
  const max = window ?? threshold;
  const pct = max ? Math.min(100, Math.round((used / max) * 100)) : null;
  const tick = window && threshold ? Math.min(100, Math.round((threshold / window) * 100)) : null;
  const tone =
    reset || pct === null
      ? 'muted'
      : window && used >= window * 0.95
        ? 'red'
        : threshold && used >= threshold
          ? 'yellow'
          : 'muted';
  const text = { muted: 'text-tx3', yellow: 'text-yellow', red: 'text-red' }[tone];
  const fill = { muted: 'bg-tx3', yellow: 'bg-yellow', red: 'bg-red' }[tone];
  const full = tone !== 'muted' || (!reset && pct !== null && pct >= 80);
  const sourceText =
    source === 'share'
      ? 'a share of the window (context warning)'
      : source === 'tokens'
        ? 'the context warning (controller settings)'
        : source === 'fallback'
          ? 'a share of a 200k window (window not known yet)'
          : null;
  const title = [
    `Current context of this session${model ? ` (${model})` : ''}: ${reset ? 'not measured since the compaction' : kTokens(used)}`,
    window ? `context window ${kTokens(window)}` : 'context window not known yet',
    threshold ? `refresh at ${kTokens(threshold)} — ${sourceText}` : null,
    compacted ? `compacted ${compacted}×` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <span
      title={title}
      className={`${full ? 'inline-flex' : 'hidden @md:inline-flex'} shrink-0 items-center gap-1.5 font-mono whitespace-nowrap ${text}`}
    >
      {pct !== null ? (
        <span aria-hidden="true" className="relative hidden h-1.5 w-12 rounded-full bg-s3 @xl:block">
          <span className={`block h-full rounded-full ${fill}`} style={{ width: `${reset ? 0 : pct}%` }} />
          {tick !== null ? <span className="absolute -top-0.5 h-2.5 w-px bg-tx2" style={{ left: `${tick}%` }} /> : null}
        </span>
      ) : null}
      <span className="hidden @xl:inline">context</span>
      <span>
        {reset ? '—' : kTokens(used)}
        {/* Narrow cards (phones) show the size only; the window is in the tooltip. */}
        {max ? <span className="hidden @md:inline">{` / ${kTokens(max)}`}</span> : null}
      </span>
      {!window && threshold ? <span className="hidden text-tx3 @5xl:inline">(refresh)</span> : null}
      {compacted ? <span className="hidden text-[11px] text-tx3 @5xl:inline">{`compacted ×${compacted}`}</span> : null}
    </span>
  );
}

/**
 * Compact in place (task VM-79): a small popover under the status bar with an optional "what to keep" field, opened
 * from the ⋯ menu.
 */
function CompactPopover({
  running,
  open,
  setOpen,
  pending,
  error,
  onCompact,
}: {
  running: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  pending: boolean;
  error: string | null;
  onCompact: (instructions: string) => void;
}) {
  const [instructions, setInstructions] = useState('');
  const root = useRef<HTMLDivElement>(null);
  useBackCloses(open, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e.type === 'keydown' && (e as globalThis.KeyboardEvent).key !== 'Escape') return;
      if (e.type === 'pointerdown' && root.current?.contains(e.target as globalThis.Node)) return;
      setOpen(false);
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', close);
    };
  }, [open, setOpen]);
  return (
    // Not positioned itself: the popover anchors to the status bar block, so it fits the card on a phone. No box of its
    // own either, so it leaves no gap in the bar.
    <div ref={root} className="contents">
      {open ? (
        <form
          role="dialog"
          aria-label="Compact context"
          onSubmit={(e) => {
            e.preventDefault();
            onCompact(instructions.trim());
          }}
          className="absolute top-full right-2 z-30 mt-1 flex w-80 max-w-[calc(100%-1rem)] flex-col gap-2 rounded-lg border border-bd bg-s1 p-3 shadow-xl"
        >
          <p className="text-[12px] text-tx2">
            {`The session summarises its context and goes on — same session, shorter context.${running ? ' It runs after the current turn.' : ''}`}
          </p>
          <label className="flex flex-col gap-1 text-[12px] text-tx2">
            What to keep (optional)
            <textarea
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              maxLength={2000}
              rows={2}
              placeholder="e.g. the open tasks and the decisions about checkout"
              className="resize-y rounded-md border border-bd bg-s2 px-2 py-1.5 text-[13px] text-tx"
            />
          </label>
          {error ? <ErrorLine className="text-[12px]">{error}</ErrorLine> : null}
          <div className="flex justify-end">
            <Button kind="primary" type="submit" disabled={pending}>
              Compact
            </Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

/** A running step in the status bar (task VM-77): spinner, label (icon only on narrow cards) and elapsed time. */
function LiveStep({ label, elapsed }: { label: string; elapsed: string }) {
  return (
    <span role="status" aria-label={label} className="inline-flex shrink-0 items-center gap-1.5 text-tx2">
      <Loader2 size={13} className="animate-spin" aria-hidden="true" />
      <span className="hidden @xl:inline">{label}</span>
      <span className="font-mono text-[11px] text-tx3">{elapsed}</span>
    </span>
  );
}
