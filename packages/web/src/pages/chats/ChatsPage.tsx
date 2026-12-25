/**
 * Project › Chats (SPEC §10, task 80): manual chats — free interactive sessions with Claude or Codex in the project.
 * Left the chat list (title = the first message, state, age), right the chosen chat in the
 * controller chat component (messages, End chat, the `vibem/chat-<id>` branch). "New chat" opens with provider,
 * model, effort, node and the first message (a workshop: the message box of its start page); what a chat commits merges like a run when it ends.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ChatStart, Node, Project, Provider, Run, RunListQuery } from '@vibem/shared';
import { PROVIDER_NAMES, chatRightsNote } from '@vibem/shared';
import { Bot, ChevronDown, ChevronLeft, GitBranch, Plus } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { isRunStream, useEventListener } from '../../lib/events.js';
import {
  afterSend,
  DRAFT_DOT_CLASS,
  dropDraft,
  keepDraft,
  newChatDraft,
  useDraft,
  useHasDraft,
} from '../../ui/drafts.js';
import { Composer } from '../../ui/Composer.js';
import { usePhoneFrame } from '../../ui/media.js';
import { OnDemand, useKitMode, usePlain } from '../../ui/simple.js';
import { ago } from '../../ui/format.js';
import { Card, EmptyState, ErrorLine, Note, RunStatusPill } from '../../ui/kit.js';
import { ModelPicker } from '../../ui/ModelPicker.js';
import { ControllerChat } from '../controller/ControllerChat.js';
import { AttachButtons, AttachmentTray, DropOverlay, useComposerAttachments } from '../../ui/Attachments.js';
import { Button, Dialog, Segmented } from '../controls.js';
import { forceableOf, StartAnyway } from '../../ui/StartAnyway.js';
import { SummariesSection, WorkshopSide } from '../workshop/WorkshopSide.js';
import { isPutAway } from '../../ui/projects.js';
import { inTrash } from '../ProjectTrash.js';
import { useSectionExtra } from '../sectionExtra.js';
import { SHEET_ROW, SHEET_ROW_ON } from '../../ui/Sheet.js';
import { INPUT } from '../../ui/fields.js';

const EFFORT_CHOICES = ['default', 'low', 'medium', 'high'] as const;
type EffortChoice = (typeof EFFORT_CHOICES)[number];

export const chatsKey = (projectId: string) => ['projects', projectId, 'chats'] as const;

export interface ChatRow {
  run: Run;
  title: string;
}

/** What a chat is called: its first message (`title`, from the master; VM-2695), else the end of its run id. */
export const chatTitle = (run: Pick<Run, 'id' | 'title'>): string => run.title || `Chat ${run.id.slice(-6)}`;

/** Chats with their titles, the newest first. */
export function chatRows(runs: readonly Run[]): ChatRow[] {
  return [...runs]
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .map((run) => ({ run, title: chatTitle(run) }));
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

/** `GET /runs` query of this project's running runs. */
export const liveRunsQuery = (projectId: string): RunListQuery => ({ project: projectId, status: 'running', limit: 5 });

function useChats(project: Project) {
  const qc = useQueryClient();
  const runs = useQuery({
    queryKey: chatsKey(project.id),
    queryFn: async () => (await api.ops.listRuns({ query: chatListQuery(project.id) })).items as Run[],
  });
  useEventListener((e) => {
    if (e.project_id !== project.id || !e.type.startsWith('run.') || isRunStream(e.type)) return;
    void qc.invalidateQueries({ queryKey: chatsKey(project.id) });
  });
  return {
    rows: chatRows(runs.data ?? []),
    loading: runs.isPending,
    error: runs.error,
  };
}

/** Router state of the start page: put the caret into its message box (New chat in an open chat). */
const FOCUS_START = { focusStart: true };

/**
 * A workshop's Chat tab (VM-712, VM-2763); a product project's chats live in its Controller tab (`ControllerChats`).
 * No chat open: the message box that starts one, the chat list and the last summaries, beside them the runbooks and
 * attached repos. A chat open: the chat, beside it all of these. Below 1024 px one column; an open chat stands alone.
 */
export function ChatsPage({ project, chatId }: { project: Project; chatId: string | undefined }) {
  const { rows, loading, error } = useChats(project);
  const navigate = useNavigate();
  const box = useRef<HTMLTextAreaElement>(null);
  const href = (id?: string) => chatHref(project, id);
  const selected = rows.find((r) => r.run.id === chatId);
  const list = (
    <Card className="flex min-w-0 flex-col">
      <div className="flex items-center gap-2 border-b border-bd px-3.5 py-2">
        <h2 className="text-[13px] font-semibold">Chats</h2>
        <span className="ml-auto" />
        {inTrash(project) || isPutAway(project) ? null : (
          <Button
            onClick={() => (chatId ? void navigate(href(), { state: FOCUS_START }) : box.current?.focus())}
            label="New chat"
          >
            <Plus size={14} aria-hidden="true" />
            <span>New chat</span>
          </Button>
        )}
      </div>
      {error ? (
        <Note tone="red">{errorMessage(error)}</Note>
      ) : loading ? (
        <Note>Loading…</Note>
      ) : rows.length === 0 ? (
        <p className="px-3.5 py-3 text-[12px] text-tx3">
          No chats yet. Write what you want done in the message box — the first message starts a chat.
        </p>
      ) : (
        <ul className={`flex flex-col overflow-y-auto py-1 ${chatId ? 'max-h-72' : 'max-h-[50vh]'}`}>
          <ChatItems project={project} rows={rows} {...(chatId ? { chatId } : {})} />
        </ul>
      )}
    </Card>
  );
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_300px] items-start gap-3 max-lg:grid-cols-1">
      {chatId ? (
        <div className="min-w-0">
          {/* The project tabs' back link (VM-709): chevron 16 px, 40 px tall, as on Memory. */}
          <Link to={href()} className="mb-2 hidden h-10 items-center gap-1 text-[13px] text-tx2 max-lg:inline-flex">
            <ChevronLeft size={16} aria-hidden="true" />
            Chats
          </Link>
          <ChatView key={chatId} project={project} chatId={chatId} title={selected?.title} />
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-3">
          <WorkshopStart key={project.id} project={project} href={href} box={box} />
          {list}
          <SummariesSection project={project} />
        </div>
      )}
      <div
        className={`flex min-w-0 flex-col gap-3 lg:sticky lg:top-[var(--vm-head,0px)] lg:max-h-[calc(100dvh-var(--vm-head,0px)-1rem)] lg:overflow-y-auto ${chatId ? 'max-lg:hidden' : ''}`}
      >
        {chatId ? list : null}
        <WorkshopSide project={project} />
        {chatId ? <SummariesSection project={project} /> : null}
      </div>
    </div>
  );
}

/** The chat list's items: title over two lines and draft dot, then state and age (the model: in the open chat, VM-2766). */
function ChatItems({ project, rows, chatId }: { project: Project; rows: readonly ChatRow[]; chatId?: string }) {
  return rows.map(({ run, title }) => (
    <li key={run.id}>
      <Link
        to={chatHref(project, run.id)}
        aria-current={run.id === chatId ? 'page' : undefined}
        className={`flex min-w-0 flex-col gap-1 px-4 py-2 hover:bg-s2 max-md:py-3 ${run.id === chatId ? 'bg-s2' : ''}`}
      >
        <span className="flex min-w-0 items-start gap-2">
          <span
            className="line-clamp-2 min-w-0 flex-1 text-[13px] font-[550] [overflow-wrap:anywhere] text-tx"
            title={title}
          >
            {title}
          </span>
          <ChatDraftDot target={`chat:${project.id}:${run.id}`} />
        </span>
        <span className="flex min-w-0 items-center gap-2 text-[12px] text-tx3">
          {/* An idle chat sleeps (task VM-957): its context is kept, the next message wakes it. */}
          <RunStatusPill status={run.status} />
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
  const noNew = inTrash(project) || isPutAway(project);
  const newChat = noNew ? null : (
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
          {noNew ? null : (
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
          )}
        </>
      ),
    },
    `${chatId ?? ''}|${noNew}|${controllerHas}|${rows.map((r) => `${r.run.id}:${r.title}`).join(',')}`,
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
          {noNew ? null : (
            <Button onClick={() => setCreating(true)} label="New chat">
              <Plus size={14} aria-hidden="true" />
              <span>New</span>
            </Button>
          )}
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
        {chatId ? (
          <ChatView
            key={chatId}
            project={project}
            chatId={chatId}
            title={selected?.title}
            // Phones: the top bar or the switcher names a listed chat already (VM-2927); an older one only its title.
            titleOnPhone={!selected}
          />
        ) : (
          controller
        )}
      </div>
      {creating ? (
        <NewChatDialog
          project={project}
          onClose={() => setCreating(false)}
          href={(id?: string) => chatHref(project, id)}
        />
      ) : null}
    </div>
  );
}

/** What a new chat runs with; '' = the project's default. */
export interface ChatOptions {
  provider: Provider | '';
  model: string;
  effort: EffortChoice;
  node: string;
}

const DEFAULT_OPTIONS: ChatOptions = { provider: '', model: '', effort: 'default', node: '' };

/** The options with another provider ('' = the project's default): a model belongs to its provider (VM-2988). */
export function withProvider(o: ChatOptions, provider: ChatOptions['provider']): ChatOptions {
  return provider === o.provider ? o : { ...o, provider, model: '' };
}

/** The options as `POST /projects/:id/chats` takes them; a default is left out. */
export function chatOptionsBody(o: ChatOptions): Partial<Pick<ChatStart, 'provider' | 'model' | 'effort' | 'node'>> {
  return {
    ...(o.provider ? { provider: o.provider } : {}),
    ...(o.model.trim() ? { model: o.model.trim() } : {}),
    ...(o.effort !== 'default' ? { effort: o.effort } : {}),
    ...(o.node ? { node: o.node } : {}),
  };
}

/** The chip in the start box: "Default model", "Codex · high · steamdeck". */
export function chatOptionsLabel(o: ChatOptions): string {
  return [
    o.model.trim() || (o.provider ? PROVIDER_NAMES[o.provider] : 'Default model'),
    ...(o.effort !== 'default' ? [o.effort] : []),
    ...(o.node ? [o.node] : []),
  ].join(' · ');
}

/**
 * A workshop's message box with no chat open (VM-712, VM-2763): the first message starts a chat with the project's
 * defaults, or with what the chip in the box says (model, effort, node). What is typed is a draft; New workshop leaves
 * its request here when the first chat could not start (VM-2593).
 */
function WorkshopStart({
  project,
  href,
  box,
}: {
  project: Project;
  href: (id?: string) => string;
  /** The message box, focused by New chat. */
  box: RefObject<HTMLTextAreaElement | null>;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const target = newChatDraft(project.id);
  const [text, setText] = useDraft(target);
  const att = useComposerAttachments(target);
  const [options, setOptions] = useState<ChatOptions>(DEFAULT_OPTIONS);
  const [choosing, setChoosing] = useState(false);
  const focus = (location.state as Partial<typeof FOCUS_START> | null)?.focusStart === true;
  useEffect(() => {
    if (focus) box.current?.focus();
  }, [focus, box]);
  // Simple mode (VM-2204): the git wording goes; what happens on Send is the button's tooltip.
  const simple = useKitMode() === 'simple';
  const start = useMutation({
    mutationFn: async (force: boolean = false) =>
      (await api.ops.startChat({
        params: { id: project.id },
        body: {
          text: text.trim(),
          ...(att.drafts.length ? { attachments: att.payload() } : {}),
          ...chatOptionsBody(options),
          ...(force ? { force: true } : {}),
        },
      })) as Run,
    onMutate: () => ({ text, files: att.ids() }),
    onSuccess: async (run, _force, sent) => {
      // What was typed or added while the chat started goes on in its composer (VM-2584).
      const left = afterSend(text, sent.text);
      const files = att.drafts.filter((d) => !sent.files.includes(d.id));
      if (left.trim() || files.length) await keepDraft(`chat:${project.id}:${run.id}`, left, files);
      setText('');
      void dropDraft(target);
      void qc.invalidateQueries({ queryKey: chatsKey(project.id) });
      void navigate(href(run.id));
    },
  });
  const label = chatOptionsLabel(options);
  return (
    <section aria-label="Start a chat" className="flex min-w-0 flex-col gap-2">
      <h2 className="text-[13px] font-semibold">
        {project.dormant_since ? 'Pick up where you left off' : 'What should we do?'}
      </h2>
      <Composer
        value={text}
        onChange={setText}
        onSend={() => start.mutate(false)}
        att={att}
        areaRef={box}
        busy={start.isPending}
        placeholder="Message"
        rows={3}
        keysHint={!simple}
        note={
          simple
            ? undefined
            : `${project.dormant_since ? 'Wakes the workshop · ' : ''}files auto-committed after each turn`
        }
        sendTitle={
          simple
            ? `${project.dormant_since ? 'Wakes the workshop. ' : ''}Your files are saved after every reply.`
            : undefined
        }
        right={
          <button
            type="button"
            aria-label={`Model and node: ${label}`}
            title="Model, effort and node of the new chat"
            aria-haspopup="dialog"
            onClick={() => setChoosing(true)}
            className="inline-flex h-8 min-w-0 items-center gap-1 rounded-md border border-bd bg-s1 px-2 text-[12px] text-tx2 hover:bg-s3 max-md:h-11"
          >
            <span className="truncate">{label}</span>
            <ChevronDown size={12} className="shrink-0" aria-hidden="true" />
          </button>
        }
        error={start.error ? errorMessage(start.error) : null}
      />
      {forceableOf(start.error) ? (
        <StartAnyway
          forceable={forceableOf(start.error)!}
          pending={start.isPending}
          onForce={() => start.mutate(true)}
        />
      ) : null}
      {choosing ? (
        <Dialog
          title="Model and node of the new chat"
          onClose={() => setChoosing(false)}
          actions={
            <>
              <Button onClick={() => setOptions(DEFAULT_OPTIONS)}>Use the defaults</Button>
              <Button kind="primary" onClick={() => setChoosing(false)}>
                Done
              </Button>
            </>
          }
        >
          <div className="flex flex-col gap-3 text-[12px] text-tx2">
            <ChatOptionFields value={options} onChange={setOptions} />
            <p className="text-tx3">{chatRightsNote(project.internal === true)}</p>
          </div>
        </Dialog>
      ) : null}
    </section>
  );
}

const FIELD = INPUT;

const PROVIDER_LABELS = { default: 'Default', ...PROVIDER_NAMES };

/**
 * Provider, model, effort and node of a new chat: the workshop's start box, and the New chat dialog, where they share
 * one row (`row`, two by two on phones; VM-2770).
 */
function ChatOptionFields({
  value,
  onChange,
  row = false,
}: {
  value: ChatOptions;
  onChange: (o: ChatOptions) => void;
  row?: boolean;
}) {
  const plain = usePlain();
  const word = (term: string) => {
    const w = plain(term);
    return w[0]!.toUpperCase() + w.slice(1);
  };
  const nodes = useQuery({
    queryKey: ['nodes', 'list'],
    queryFn: async () => (await api.ops.listNodes({ query: { limit: 100 } })).items as Node[],
    staleTime: 30_000,
  });
  const set = (o: Partial<ChatOptions>) => onChange({ ...value, ...o });
  // One control style in the dialog (VM-709, DESIGN §2 inputs on s1): the model picker is mono (ids), so are the
  // selects beside it.
  const selectClass = `${FIELD} font-mono`;
  const pickProvider = (p: 'default' | 'claude' | 'codex') => onChange(withProvider(value, p === 'default' ? '' : p));
  const model = value.provider ? (
    <label className="flex min-w-0 flex-col gap-1">
      Model
      <ModelPicker
        value={value.model}
        onChange={(m) => set({ model: m })}
        provider={value.provider}
        label="Model"
        placeholder={row ? 'default' : 'default of the project'}
        inputClassName={FIELD}
        compact={row}
      />
    </label>
  ) : null;
  const effort = (
    <label className="flex min-w-0 flex-col gap-1">
      {word('effort')}
      <select
        value={value.effort}
        onChange={(e) => set({ effort: e.target.value as EffortChoice })}
        className={selectClass}
      >
        {EFFORT_CHOICES.map((e) => (
          <option key={e} value={e}>
            {e}
          </option>
        ))}
      </select>
    </label>
  );
  const node = (
    <label className="flex min-w-0 flex-col gap-1">
      {word('node')}
      <select value={value.node} onChange={(e) => set({ node: e.target.value })} className={selectClass}>
        <option value="">auto</option>
        {(nodes.data ?? []).map((n) => (
          <option key={n.id} value={n.name}>
            {n.name}
          </option>
        ))}
      </select>
    </label>
  );
  if (row) {
    return (
      <div
        className={`grid grid-cols-2 gap-3 ${
          model ? 'md:grid-cols-[1fr_minmax(0,1.7fr)_1fr_1fr]' : 'max-md:[&>:first-child]:col-span-2 md:grid-cols-3'
        }`}
      >
        <label className="flex min-w-0 flex-col gap-1">
          Provider
          <select
            value={value.provider || 'default'}
            onChange={(e) => pickProvider(e.target.value as 'default' | 'claude' | 'codex')}
            className={selectClass}
          >
            {(['default', 'claude', 'codex'] as const).map((p) => (
              <option key={p} value={p}>
                {PROVIDER_LABELS[p]}
              </option>
            ))}
          </select>
        </label>
        {model}
        {effort}
        {node}
      </div>
    );
  }
  return (
    <>
      <Segmented
        label="Provider"
        value={value.provider || 'default'}
        options={['default', 'claude', 'codex'] as const}
        labels={PROVIDER_LABELS}
        onChange={pickProvider}
      />
      {model}
      <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
        {effort}
        {node}
      </div>
    </>
  );
}

function ChatView({
  project,
  chatId,
  title,
  titleOnPhone = true,
}: {
  project: Project;
  chatId: string;
  title: string | undefined;
  titleOnPhone?: boolean;
}) {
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
  // A chat older than the listed ones brings its own title (VM-2695).
  const name = title ?? run.data.title;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ControllerChat
        // The title rides in the chat's sticky bar (VM-399): following a long transcript never scrolls it away.
        title={
          name ? (
            <h2 className="min-w-0 truncate text-[15px] font-semibold" title={name}>
              {name}
            </h2>
          ) : undefined
        }
        titleOnPhone={titleOnPhone}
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

/**
 * The New chat dialog: the message first, then what runs it (under More options in simple mode), one line about the
 * branch; the Controller's (`GlobalChats`) has the same order (VM-2770). It opens on the project's defaults: the master
 * then takes the provider that can run (VM-2613).
 */
export function NewChatDialog({
  project,
  onClose,
  href,
}: {
  project: Project;
  onClose: () => void;
  href: (id?: string) => string;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [options, setOptions] = useState<ChatOptions>(DEFAULT_OPTIONS);
  const [text, setText] = useState('');
  const message = useRef<HTMLTextAreaElement>(null);
  // Not `autoFocus`: opened from the phone's Sections sheet, the page is still inert when the field mounts.
  useEffect(() => message.current?.focus(), []);
  const att = useComposerAttachments(null);
  const start = useMutation({
    mutationFn: async (force: boolean = false) =>
      (await api.ops.startChat({
        params: { id: project.id },
        body: {
          text: text.trim(),
          ...(att.drafts.length ? { attachments: att.payload() } : {}),
          ...chatOptionsBody(options),
          ...(force ? { force: true } : {}),
        },
      })) as Run,
    onSuccess: (run) => {
      void qc.invalidateQueries({ queryKey: chatsKey(project.id) });
      onClose();
      void navigate(href(run.id));
    },
  });
  return (
    <Dialog
      size="form"
      title={`New chat · ${project.name}`}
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
        <div className="relative flex flex-col gap-1" {...att.dropProps}>
          <DropOverlay att={att} />
          <label className="flex flex-col gap-1">
            First message
            <textarea
              ref={message}
              value={text}
              rows={3}
              maxLength={20_000}
              // The dialog closes with the start: nothing typed meanwhile may go with it (VM-2584).
              disabled={start.isPending}
              onChange={(e) => setText(e.target.value)}
              onPaste={att.onPaste}
              placeholder="What should it look at? Paste or drop screenshots and files here."
              className="min-h-[72px] w-full resize-y rounded-md border border-bd bg-s1 px-3 py-2 text-[13px] text-tx placeholder:text-tx3"
            />
          </label>
          <AttachmentTray att={att} />
          <div className="flex gap-2">
            <AttachButtons att={att} disabled={start.isPending} />
          </div>
        </div>
        <OnDemand label="More options">
          <div className="flex flex-col gap-2">
            <ChatOptionFields value={options} onChange={setOptions} row />
            {/* Which rights the chat has (VM-893). */}
            <p className="text-tx3">{chatRightsNote(project.internal === true)}</p>
          </div>
        </OnDemand>
        <p className="text-tx3" title="Branch vibem/chat-…, merged like a run's">
          The chat works on its own branch, merged when it ends.
        </p>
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
