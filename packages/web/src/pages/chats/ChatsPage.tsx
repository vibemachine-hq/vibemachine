/**
 * Project › Chats (SPEC §10, task 80): manual chats — free interactive sessions with Claude or Codex in the project.
 * Left the chat list (title = the first message, provider · model · age, state), right the chosen chat in the
 * controller chat component (messages, End chat, the `vibem/chat-<id>` branch). "New chat" opens with provider,
 * model, effort, node and the first message; what a chat commits merges like a run when it ends.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ActivityEvent, Node, Project, Provider, Run, RunListQuery } from '@vibem/shared';
import { PROVIDER_NAMES, chatRightsNote } from '@vibem/shared';
import { Bot, ChevronLeft, GitBranch, Plus } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { isRunStream, useEventListener } from '../../lib/events.js';
import { DRAFT_DOT_CLASS, dropDraft, newChatDraft, useDraft, useHasDraft } from '../../ui/drafts.js';
import { usePhoneFrame } from '../../ui/media.js';
import { useKitMode } from '../../ui/simple.js';
import { ago } from '../../ui/format.js';
import { Card, EmptyState, ErrorLine, Note, RunStatusPill } from '../../ui/kit.js';
import { ExpertOnly } from '../../ui/simple.js';
import { ModelPicker } from '../../ui/ModelPicker.js';
import { ControllerChat } from '../controller/ControllerChat.js';
import { AttachButtons, AttachmentTray, DropOverlay, useComposerAttachments } from '../../ui/Attachments.js';
import { Button, Dialog, Segmented } from '../controls.js';
import { forceableOf, StartAnyway } from '../../ui/StartAnyway.js';
import { WorkshopSide } from '../workshop/WorkshopSide.js';
import { useSectionExtra } from '../sectionExtra.js';
import { SHEET_ROW, SHEET_ROW_ON } from '../../ui/Sheet.js';

const EFFORT_CHOICES = ['default', 'low', 'medium', 'high'] as const;
type EffortChoice = (typeof EFFORT_CHOICES)[number];

export const chatsKey = (projectId: string) => ['projects', projectId, 'chats'] as const;

export interface ChatRow {
  run: Run;
  title: string;
}

/** Chats with their titles: the message that opened each (a `run.input` with `started`), else the run id. */
export function chatRows(
  runs: readonly Run[],
  inputs: readonly Pick<ActivityEvent, 'run_id' | 'ts' | 'data'>[],
): ChatRow[] {
  const first = new Map<string, { ts: string; text: string }>();
  for (const e of inputs) {
    const text = typeof e.data.text === 'string' ? e.data.text.trim() : '';
    if (!e.run_id || !text) continue;
    const seen = first.get(e.run_id);
    if (!seen || e.ts < seen.ts) first.set(e.run_id, { ts: e.ts, text });
  }
  return [...runs]
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .map((run) => ({ run, title: (first.get(run.id)?.text ?? `Chat ${run.id.slice(-6)}`).replace(/\s+/g, ' ') }));
}

/** `GET /runs` query of the Chats tab: this project's chats (task 433 — `project`, not `project_id`). */
export const chatListQuery = (projectId: string): RunListQuery => ({ project: projectId, mode: 'chat', limit: 100 });

/**
 * A chat's page (VM-1440, design VM-1426): a workshop's Chat tab (`chats/<id>`); a product project lists its chats in
 * the Controller tab beside the controller (VM-1444: `controller?chat=<id>`, no id = the controller itself).
 */
export function chatHref(project: Pick<Project, 'slug' | 'kind'>, id?: string): string {
  const base = `/projects/${encodeURIComponent(project.slug)}`;
  if (project.kind === 'workshop') return `${base}/chats${id ? `/${id}` : ''}`;
  return id ? `${base}/controller?chat=${encodeURIComponent(id)}` : `${base}/controller`;
}

/** `GET /runs` query telling whether `chatId` is a chat of this project (VM-616): one item or none, never a 404. */
export const chatProbeQuery = (projectId: string, chatId: string): RunListQuery => ({
  project: projectId,
  mode: 'chat',
  limit: 1,
  filter: { id: chatId },
});

/** `GET /runs` query of the New chat dialog's "A run is active" note: this project's running runs. */
export const liveRunsQuery = (projectId: string): RunListQuery => ({ project: projectId, status: 'running', limit: 5 });

function useChats(project: Project) {
  const qc = useQueryClient();
  const runs = useQuery({
    queryKey: chatsKey(project.id),
    queryFn: async () => (await api.ops.listRuns({ query: chatListQuery(project.id) })).items as Run[],
  });
  const inputs = useQuery({
    queryKey: [...chatsKey(project.id), 'inputs'],
    queryFn: async () =>
      (await api.ops.listActivity({ query: { project: project.id, type: 'run.input', limit: 500 } }))
        .items as ActivityEvent[],
  });
  useEventListener((e) => {
    if (e.project_id !== project.id || !e.type.startsWith('run.') || isRunStream(e.type)) return;
    void qc.invalidateQueries({ queryKey: chatsKey(project.id) });
  });
  return {
    rows: chatRows(runs.data ?? [], inputs.data ?? []),
    loading: runs.isPending,
    error: runs.error,
  };
}

/** A workshop's Chat tab (VM-712); a product project's chats live in its Controller tab (`ControllerChats`). */
export function ChatsPage({ project, chatId }: { project: Project; chatId: string | undefined }) {
  const { rows, loading, error } = useChats(project);
  const [creating, setCreating] = useState<{ text: string; draftKey?: string } | null>(null);
  // The composer loads its draft again when Options… closes: files may have been added or removed there.
  const [closed, setClosed] = useState(0);
  const href = (id?: string) => chatHref(project, id);
  const selected = rows.find((r) => r.run.id === chatId);
  const list = (
    <>
      <div className="flex items-center gap-2 border-b border-bd px-4 py-2.5">
        <h2 className="text-[13px] font-semibold">Chats</h2>
        <span className="ml-auto" />
        <Button kind="primary" onClick={() => setCreating({ text: '' })} label="New chat">
          <Plus size={14} aria-hidden="true" />
          <span>New chat</span>
        </Button>
      </div>
      {error ? (
        <Note tone="red">{errorMessage(error)}</Note>
      ) : loading ? (
        <Note>Loading…</Note>
      ) : rows.length === 0 ? (
        <p className="px-4 py-5 text-[13px] text-tx3">
          No chats yet. Write what you want done in the message box — the first message starts a chat.
        </p>
      ) : (
        <ul className="flex max-h-[40vh] flex-col overflow-y-auto py-1 md:max-h-72">
          <ChatItems project={project} rows={rows} chatId={chatId} />
        </ul>
      )}
    </>
  );
  const pane = chatId ? (
    <>
      {/* The project tabs' back link (VM-709): chevron 16 px, 40 px tall, as on Memory. */}
      <Link to={href()} className="mb-2 hidden h-10 items-center gap-1 text-[13px] text-tx2 max-md:inline-flex">
        <ChevronLeft size={16} aria-hidden="true" />
        Chats
      </Link>
      <ChatView key={chatId} project={project} chatId={chatId} title={selected?.title} />
    </>
  ) : (
    <WorkshopStart
      key={`${project.id}:${closed}`}
      project={project}
      href={href}
      onOptions={(text) => setCreating({ text, draftKey: newChatDraft(project.id) })}
    />
  );
  const dialog = creating ? (
    <NewChatDialog
      project={project}
      onClose={() => {
        setCreating(null);
        setClosed((n) => n + 1);
      }}
      href={href}
      initialText={creating.text}
      draftKey={creating.draftKey}
    />
  ) : null;
  // A workshop is chat-first (VM-712, DESIGN `Workshop`): the chat — or a composer that starts one — in the main
  // column, a right column with the chat list, runbooks, attached repos and chat summaries. Phones: the composer,
  // then the column; an open chat alone.
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_300px] items-start gap-3 max-lg:grid-cols-[minmax(0,1fr)_260px] max-md:grid-cols-1">
      <div className="min-w-0">{pane}</div>
      <div
        className={`flex min-w-0 flex-col gap-3 md:sticky md:top-[var(--vm-head,0px)] md:max-h-[calc(100dvh-var(--vm-head,0px)-1rem)] md:overflow-y-auto ${chatId ? 'max-md:hidden' : ''}`}
      >
        <Card className="flex min-w-0 flex-col">{list}</Card>
        <WorkshopSide project={project} />
      </div>
      {dialog}
    </div>
  );
}

/** The chat list's items: title, draft dot and state, then provider · model and age; the open one is marked. */
function ChatItems({ project, rows, chatId }: { project: Project; rows: readonly ChatRow[]; chatId?: string }) {
  return rows.map(({ run, title }) => (
    <li key={run.id}>
      <Link
        to={chatHref(project, run.id)}
        aria-current={run.id === chatId ? 'page' : undefined}
        className={`flex min-w-0 flex-col gap-0.5 px-4 py-2 hover:bg-s2 max-md:py-3 ${run.id === chatId ? 'bg-s2' : ''}`}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-[13px] font-[550] text-tx" title={title}>
            {title}
          </span>
          <ChatDraftDot target={`chat:${project.id}:${run.id}`} />
          {/* An idle chat sleeps (task VM-957): its context is kept, the next message wakes it. */}
          <RunStatusPill status={run.status} />
        </span>
        <span className="flex min-w-0 items-center gap-2 text-[12px] text-tx3">
          {/* Provider and model are expert detail (VM-2203); simple mode keeps the age. */}
          <ExpertOnly>
            <span className="min-w-0 truncate font-mono">{`${run.provider} · ${run.model}`}</span>
          </ExpertOnly>
          <span className="ml-auto shrink-0">{ago(run.created_at)}</span>
        </span>
      </Link>
    </li>
  ));
}

/** `<option>` text of a chat in the phone switcher: its title, cut to fit a select. */
export const switcherLabel = (title: string) => (title.length > 60 ? `${title.slice(0, 59)}…` : title);

/**
 * A product project's Controller tab (VM-1444, design VM-1426 artboard 06): one conversation surface. Desktop: a
 * 248 px chat list — the controller pinned first, then the manual chats with New — beside the open conversation
 * (`?chat=<id>`, none = the controller). Phones: a switcher (a select of the same list) and a New button above the
 * conversation. No empty "Pick a chat" pane: the tab always shows a conversation.
 */
export function ControllerChats({
  project,
  chatId,
  controller,
}: {
  project: Project;
  chatId: string | undefined;
  controller: ReactNode;
}) {
  const { rows, loading, error } = useChats(project);
  const navigate = useNavigate();
  const phone = usePhoneFrame();
  const [creating, setCreating] = useState(false);
  const selected = rows.find((r) => r.run.id === chatId);
  const controllerHas = useHasDraft(`controller:${project.id}`);
  const newChat = (
    <Button onClick={() => setCreating(true)} label="New chat" square className="md:hidden">
      <Plus size={16} aria-hidden="true" />
    </Button>
  );
  // Phones (VM-1632): the conversations live in the title's Section sheet, the bar names the open one.
  const inSheet = useSectionExtra(
    {
      label: 'Conversations',
      subtitle: selected
        ? `Chat · ${switcherLabel(selected.title)}`
        : rows.length
          ? `Controller · ${rows.length} chat${rows.length === 1 ? '' : 's'}`
          : 'Controller',
      body: (close) => (
        <>
          <Link
            to={chatHref(project)}
            onClick={close}
            aria-current={chatId ? undefined : 'page'}
            className={`${SHEET_ROW} ${chatId ? '' : SHEET_ROW_ON}`}
          >
            <Bot size={18} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-tx2" />
            <span className="min-w-0 truncate">Controller</span>
            {controllerHas ? (
              <span className={DRAFT_DOT_CLASS} title="Unsent draft" aria-label="(unsent draft)" />
            ) : null}
          </Link>
          {rows.map(({ run, title }) => (
            <Link
              key={run.id}
              to={chatHref(project, run.id)}
              onClick={close}
              aria-current={run.id === chatId ? 'page' : undefined}
              className={`${SHEET_ROW} ${run.id === chatId ? SHEET_ROW_ON : ''}`}
            >
              <span className="w-[18px] shrink-0" aria-hidden="true" />
              <span className="min-w-0 truncate">{switcherLabel(title)}</span>
            </Link>
          ))}
          <button
            type="button"
            className={SHEET_ROW}
            onClick={() => {
              close();
              setCreating(true);
            }}
          >
            <Plus size={18} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-tx2" />
            New chat
          </button>
        </>
      ),
    },
    `${chatId ?? ''}|${controllerHas}|${rows.map((r) => `${r.run.id}:${r.title}`).join(',')}`,
  );
  return (
    <div className="grid min-w-0 grid-cols-[248px_minmax(0,1fr)] items-start gap-3 max-md:grid-cols-1">
      <nav
        className="flex min-w-0 flex-col rounded-lg border border-bd bg-s1 max-md:hidden md:sticky md:top-[var(--vm-head,0px)] md:max-h-[calc(100dvh-var(--vm-head,0px)-1rem)] md:overflow-y-auto"
        aria-label="Conversations"
      >
        <Link
          to={chatHref(project)}
          aria-current={chatId ? undefined : 'page'}
          className={`flex min-w-0 items-center gap-2 border-b border-bd px-4 py-2.5 hover:bg-s2 ${chatId ? '' : 'bg-s2'}`}
        >
          <Bot size={14} aria-hidden="true" className="shrink-0 text-tx2" />
          <span className="min-w-0 flex-1 truncate text-[13px] font-[600] text-tx">Controller</span>
          {controllerHas ? <span className={DRAFT_DOT_CLASS} title="Unsent draft" aria-label="(unsent draft)" /> : null}
        </Link>
        <div className="flex items-center gap-2 px-4 pt-2.5 pb-1">
          <h2 className="text-[12px] font-semibold text-tx2">Chats</h2>
          {rows.length ? <span className="text-[12px] text-tx3">{rows.length}</span> : null}
          <span className="ml-auto" />
          <Button onClick={() => setCreating(true)} label="New chat">
            <Plus size={14} aria-hidden="true" />
            <span>New</span>
          </Button>
        </div>
        {error ? (
          <Note tone="red">{errorMessage(error)}</Note>
        ) : loading ? (
          <Note>Loading…</Note>
        ) : rows.length === 0 ? (
          <p className="px-4 pt-1 pb-3 text-[12px] text-tx3">
            No chats yet — a free session with Claude or Codex in this project.
          </p>
        ) : (
          <ul className="flex flex-col pb-1">
            <ChatItems project={project} rows={rows} chatId={chatId} />
          </ul>
        )}
      </nav>
      <div className="flex min-w-0 flex-col gap-2">
        {/* Phones: the list as a switcher; the open conversation below (DESIGN `Controller`). */}
        <div className={`flex min-w-0 items-center gap-2 md:hidden ${inSheet && phone ? 'hidden' : ''}`}>
          <select
            aria-label="Conversation"
            value={chatId ?? ''}
            onChange={(e) => void navigate(chatHref(project, e.target.value || undefined))}
            className="h-11 min-w-0 flex-1 rounded-md border border-bd bg-s1 px-2 text-[13px] text-tx"
          >
            <option value="">{rows.length ? `Controller · ${rows.length} chats` : 'Controller'}</option>
            {chatId && !selected ? <option value={chatId}>{`Chat ${chatId.slice(-6)}`}</option> : null}
            {rows.map(({ run, title }) => (
              <option key={run.id} value={run.id}>
                {switcherLabel(title)}
              </option>
            ))}
          </select>
          {newChat}
        </div>
        {chatId ? <ChatView key={chatId} project={project} chatId={chatId} title={selected?.title} /> : controller}
      </div>
      {creating ? (
        <NewChatDialog
          project={project}
          onClose={() => setCreating(false)}
          href={(id?: string) => chatHref(project, id)}
          initialText=""
        />
      ) : null}
    </div>
  );
}

/**
 * A workshop's composer with no chat open (VM-712, DESIGN `Workshop`): the first message starts a chat with the
 * project's defaults; Options… opens New chat (provider, model, effort, node) with the message. What is typed is a
 * draft; New workshop leaves its request here when the first chat could not start (VM-2593).
 */
function WorkshopStart({
  project,
  href,
  onOptions,
}: {
  project: Project;
  href: (id?: string) => string;
  onOptions: (text: string) => void;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const target = newChatDraft(project.id);
  const [text, setText] = useDraft(target);
  const att = useComposerAttachments(target);
  const ready = (text.trim() !== '' || att.drafts.length > 0) && !att.busy && !att.problem;
  // Simple mode (VM-2204): the git wording goes; what happens on Send is the button's tooltip.
  const simple = useKitMode() === 'simple';
  const start = useMutation({
    mutationFn: async (force: boolean = false) =>
      (await api.ops.startChat({
        params: { id: project.id },
        body: {
          text: text.trim(),
          ...(att.drafts.length ? { attachments: att.payload() } : {}),
          ...(force ? { force: true } : {}),
        },
      })) as Run,
    onSuccess: (run) => {
      setText('');
      void dropDraft(target);
      void qc.invalidateQueries({ queryKey: chatsKey(project.id) });
      void navigate(href(run.id));
    },
  });
  const send = () => {
    if (ready && !start.isPending) start.mutate(false);
  };
  return (
    <Card className="min-w-0">
      <form
        aria-label="Start a chat"
        className="relative flex min-w-0 flex-col gap-2 p-3"
        {...att.dropProps}
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <DropOverlay att={att} />
        <label className="flex flex-col gap-1 text-[12px] text-tx2">
          <span className="font-semibold text-tx">
            {project.dormant_since ? 'Pick up where you left off' : 'What should we do?'}
          </span>
          <textarea
            value={text}
            rows={3}
            maxLength={20_000}
            onChange={(e) => setText(e.target.value)}
            onPaste={att.onPaste}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                send();
              }
            }}
            placeholder="Message"
            className="min-h-[72px] w-full resize-y rounded-md border border-ac bg-s1 px-3 py-2 text-[13px] text-tx placeholder:text-tx3"
          />
        </label>
        <AttachmentTray att={att} />
        <div className="flex flex-wrap items-center gap-2">
          <AttachButtons att={att} disabled={start.isPending} />
          {simple ? (
            <span className="min-w-0 flex-1" />
          ) : (
            <span className="min-w-0 flex-1 text-[12px] text-tx3 max-md:order-first max-md:basis-full">
              {project.dormant_since ? 'Wakes the workshop · ' : ''}files auto-committed after each turn
            </span>
          )}
          <Button onClick={() => onOptions(text)}>Options…</Button>
          <Button
            kind="primary"
            type="submit"
            disabled={!ready || start.isPending}
            {...(simple
              ? {
                  title: `${project.dormant_since ? 'Wakes the workshop. ' : ''}Your files are saved after every reply.`,
                }
              : {})}
          >
            Send
          </Button>
        </div>
        {start.error ? <ErrorLine className="text-[12px]">{errorMessage(start.error)}</ErrorLine> : null}
        {forceableOf(start.error) ? (
          <StartAnyway
            forceable={forceableOf(start.error)!}
            pending={start.isPending}
            onForce={() => start.mutate(true)}
          />
        ) : null}
      </form>
    </Card>
  );
}

function ChatView({ project, chatId, title }: { project: Project; chatId: string; title: string | undefined }) {
  const qc = useQueryClient();
  // The same query ControllerChat loads the session with: a stale or wrong id is a not-found state, never a live
  // chat with a composer (VM-402).
  // Asked as a list first (VM-616): an unknown id is an empty page, not a 404 the browser logs as a console error.
  const exists = useQuery({
    queryKey: ['runs', chatId, 'exists', project.id],
    queryFn: async () => (await api.ops.listRuns({ query: chatProbeQuery(project.id, chatId) })).items.length > 0,
    retry: false,
  });
  const run = useQuery({
    queryKey: ['runs', chatId],
    queryFn: async () => (await api.ops.getRun({ params: { id: chatId } })) as Run,
    retry: false,
    enabled: exists.data === true,
  });
  if (
    exists.data === false ||
    exists.error ||
    run.error ||
    (run.data && (run.data.mode !== 'chat' || run.data.project_id !== project.id))
  ) {
    return <ChatNotFound project={project} />;
  }
  if (!run.data) return <Note>Loading…</Note>;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ControllerChat
        // The title rides in the chat's sticky bar (VM-399): following a long transcript never scrolls it away.
        title={
          title ? (
            <h2 className="min-w-0 truncate text-[15px] font-semibold" title={title}>
              {title}
            </h2>
          ) : undefined
        }
        draftKey={`chat:${project.id}:${chatId}`}
        queryKey={['runs', chatId]}
        load={async () => (await api.ops.getRun({ params: { id: chatId } })) as Run}
        send={async (text, attachments) =>
          (await api.ops.inputRun({
            params: { id: chatId },
            body: { text, ...(attachments.length ? { attachments } : {}) },
          })) as Run
        }
        compact={async (instructions) =>
          (await api.ops.compactRun({ params: { id: chatId }, body: instructions ? { instructions } : {} })) as Run
        }
        end={async () => {
          const r = (await api.ops.stopRun({ params: { id: chatId }, body: {} })) as Run;
          void qc.invalidateQueries({ queryKey: chatsKey(project.id) });
          return r;
        }}
        headerExtra={(run) => (
          <span
            className="inline-flex max-w-[220px] min-w-0 items-center gap-1 font-mono text-tx3"
            title={`vibem/chat-${run.id}`}
          >
            <GitBranch size={12} aria-hidden="true" className="shrink-0" />
            <span className="truncate">{`vibem/chat-${run.id}`}</span>
          </span>
        )}
        scope="chat"
        projectId={project.id}
        placeholder="Message"
        intro={<p>This chat could not be found.</p>}
      />
    </div>
  );
}

/** An unknown chat id (a stale link, a deleted chat, another kind of run): title, one line, the way back. */
function ChatNotFound({ project }: { project: Project }) {
  return (
    <EmptyState title="Chat not found">
      This chat does not exist in {project.name} (an old link or a removed chat).{' '}
      <Link to={chatHref(project)} className="text-blue hover:underline">
        {project.kind === 'workshop' ? 'Back to the chats' : 'Back to the controller'}
      </Link>
    </EmptyState>
  );
}

function NewChatDialog({
  project,
  onClose,
  href,
  initialText = '',
  draftKey,
}: {
  project: Project;
  onClose: () => void;
  href: (id?: string) => string;
  initialText?: string;
  /** The composer whose message this is: its attachments come along, and its draft goes when the chat starts. */
  draftKey?: string | undefined;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [provider, setProvider] = useState<Provider>('claude');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState<EffortChoice>('default');
  const [node, setNode] = useState('');
  const [text, setText] = useState(initialText);
  const att = useComposerAttachments(draftKey ?? null);
  const nodes = useQuery({
    queryKey: ['nodes', 'list'],
    queryFn: async () => (await api.ops.listNodes({ query: { limit: 100 } })).items as Node[],
    staleTime: 30_000,
  });
  const liveRun = useQuery({
    queryKey: ['projects', project.id, 'live-runs'],
    queryFn: async () => (await api.ops.listRuns({ query: liveRunsQuery(project.id) })).items as Run[],
  });
  const active = (liveRun.data ?? []).some((r) => ['dev', 'test', 'merge'].includes(r.mode));
  const start = useMutation({
    mutationFn: async (force: boolean = false) =>
      (await api.ops.startChat({
        params: { id: project.id },
        body: {
          text: text.trim(),
          ...(att.drafts.length ? { attachments: att.payload() } : {}),
          provider,
          ...(model.trim() ? { model: model.trim() } : {}),
          ...(effort !== 'default' ? { effort } : {}),
          ...(node ? { node } : {}),
          ...(force ? { force: true } : {}),
        },
      })) as Run,
    onSuccess: (run) => {
      if (draftKey) void dropDraft(draftKey);
      void qc.invalidateQueries({ queryKey: chatsKey(project.id) });
      onClose();
      void navigate(href(run.id));
    },
  });
  // One control style in the dialog (VM-709, DESIGN §2 inputs on s1): the model picker is mono (ids), so are the
  // selects beside it.
  const inputClass = 'h-10 w-full rounded-md border border-bd bg-s1 px-3 text-[13px] text-tx placeholder:text-tx3';
  const selectClass = `${inputClass} font-mono`;
  return (
    <Dialog
      title="New chat"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind="primary"
            disabled={(!text.trim() && att.drafts.length === 0) || att.busy || Boolean(att.problem) || start.isPending}
            onClick={() => start.mutate(false)}
          >
            Start chat
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-[12px] text-tx2">
        <Segmented
          label="Provider"
          value={provider}
          options={['claude', 'codex'] as const}
          labels={PROVIDER_NAMES}
          onChange={setProvider}
        />
        <label className="flex flex-col gap-1">
          Model
          <ModelPicker
            value={model}
            onChange={setModel}
            provider={provider}
            label="Model"
            placeholder="default of the project"
            inputClassName={inputClass}
          />
        </label>
        <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
          <label className="flex flex-col gap-1">
            Effort
            <select value={effort} onChange={(e) => setEffort(e.target.value as EffortChoice)} className={selectClass}>
              {EFFORT_CHOICES.map((e) => (
                <option key={e} value={e}>
                  {e === 'default' ? 'default' : e}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            Node
            <select value={node} onChange={(e) => setNode(e.target.value)} className={selectClass}>
              <option value="">auto</option>
              {(nodes.data ?? []).map((n) => (
                <option key={n.id} value={n.name}>
                  {n.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="relative flex flex-col gap-1" {...att.dropProps}>
          <DropOverlay att={att} />
          <label className="flex flex-col gap-1">
            First message
            <textarea
              value={text}
              rows={3}
              maxLength={20_000}
              onChange={(e) => setText(e.target.value)}
              onPaste={att.onPaste}
              placeholder="What should it look at? Paste or drop screenshots and files here."
              className="min-h-[72px] w-full resize-y rounded-md border border-bd bg-s1 px-3 py-2 text-[13px] text-tx placeholder:text-tx3"
            />
          </label>
          <AttachmentTray att={att} />
          <div className="flex gap-2">
            <AttachButtons att={att} />
          </div>
        </div>
        <p className="text-tx3">
          {active ? 'A run is active: the chat' : 'The chat'} works on its own branch{' '}
          <span className="font-mono text-tx2">vibem/chat-…</span> and merges like a run when it ends.
        </p>
        {/* Which rights the chat has (VM-893). */}
        <p className="text-tx3">{chatRightsNote(project.internal === true)}</p>
        {start.error ? <ErrorLine>{errorMessage(start.error)}</ErrorLine> : null}
        {forceableOf(start.error) ? (
          <StartAnyway
            forceable={forceableOf(start.error)!}
            pending={start.isPending}
            onForce={() => start.mutate(true)}
          />
        ) : null}
      </div>
    </Dialog>
  );
}

/** "draft" dot on a chat with an unsent message (task VM-83). */
function ChatDraftDot({ target }: { target: string }) {
  return useHasDraft(target) ? (
    <span className={DRAFT_DOT_CLASS} title="Unsent draft" aria-label="(unsent draft)" />
  ) : null;
}
