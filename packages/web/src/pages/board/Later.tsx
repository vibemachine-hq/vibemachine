/**
 * Work that waits or goes elsewhere (VM-2827). In the New task form: "Later, when…" (a follow-up: the event and who
 * gets it) and "Project" (a request to another project, with the task that asks). On the board and in the drawer: what
 * a waiting follow-up waits for, in words.
 */
import type { BoardTask } from './boardData.js';
import { useQuery } from '@tanstack/react-query';
import type { FollowupView, InboxItem, Pipeline, Project, Task } from '@vibem/shared';
import { Hourglass } from 'lucide-react';
import { createContext, type ReactNode } from 'react';
import { api } from '../../lib/api.js';
import { listInboxAll } from '../../lib/inbox.js';
import { EntityLink } from '../../ui/EntityLink.js';
import { Pill, StatusPill } from '../../ui/kit.js';
import { useProjects } from '../../ui/projects.js';
import { useSimple } from '../../ui/uiMode.js';
import { Segmented } from '../controls.js';
import { followupsKey, followupText, REQUEST_ASKING, type FormField, type LaterForm, type TaskForm } from './model.js';
import { SearchPick, type PickEntry } from './SearchPick.js';
import { duplicateChoices } from './TaskDialogs.js';
import { INPUT } from '../../ui/fields.js';

const select = INPUT;

/** Follow-up task id → what it waits for; cards read it from the board. */
export const Followups = createContext<ReadonlyMap<string, FollowupView>>(new Map());

/** The project's waiting follow-ups by their task (expert mode only; task events refresh `['tasks', …]`). */
export function useFollowups(projectId: string): ReadonlyMap<string, FollowupView> {
  const simple = useSimple();
  const q = useQuery({
    queryKey: followupsKey(projectId),
    queryFn: async () =>
      (
        (await api.ops.listFollowups({
          params: { id: projectId },
          query: { status: 'waiting', limit: 500 } as never,
        })) as { items: FollowupView[] }
      ).items,
    enabled: !simple,
  });
  return new Map((simple ? [] : (q.data ?? [])).map((f) => [f.task_id, f]));
}

/** "Waits until SH-1 is merged" on a card or list row. */
export function FollowupNote({ followup, compact = false }: { followup: FollowupView; compact?: boolean }) {
  const text = followupText(followup);
  return (
    <p
      title={text}
      data-testid="followup-note"
      className={`flex min-w-0 items-start gap-1.5 text-[12px] leading-4 text-tx2 ${compact ? 'mt-1' : 'mt-1.5'}`}
    >
      <Hourglass size={12} aria-hidden="true" className="mt-0.5 shrink-0" />
      <span className={`min-w-0 flex-1 break-words ${compact ? 'line-clamp-1' : 'line-clamp-2'}`}>{text}</span>
    </p>
  );
}

/** The drawer's block: the condition in words, what happens then, and a link to what it waits for. */
export function FollowupWait({ followup: f, link }: { followup: FollowupView; link: ReactNode }) {
  return (
    <div className="mt-2 text-[13px]" data-testid="task-followup">
      <FollowupNote followup={f} />
      {f.kind === 'answered' && f.ref ? (
        <EntityLink to={{ kind: 'inbox', id: f.ref_id }} className="inline-flex items-center max-md:min-h-11">
          Open the inbox item
        </EntityLink>
      ) : (
        <div className="max-md:[&>button]:min-h-11">{link}</div>
      )}
      <p className="text-[12px] text-tx3">
        {`${f.for === 'controller' ? 'Then the project controller is told to do it.' : 'Then it becomes ready for a dev run.'} Cancel the task to drop it.`}
      </p>
    </div>
  );
}

const taskEntry = (t: BoardTask): PickEntry => ({
  id: t.key,
  lead: t.key,
  title: t.title,
  end: <StatusPill status={t.status} />,
});

type ItemRow = Pick<InboxItem, 'id' | 'title' | 'type' | 'status'>;

/** Item types somebody answers; reports, health, limits and updates only close. */
const ANSWERED_TYPES: ReadonlySet<InboxItem['type']> = new Set([
  'question',
  'decision',
  'approval',
  'blocked',
  'owner_task',
  'proposal',
  'assumption',
]);

/** Inbox items to wait for by the words of their title: open ones first, then the answered ones. */
export function itemChoices(items: readonly ItemRow[], query: string): ItemRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return items
    .filter((i) => ANSWERED_TYPES.has(i.type))
    .filter((i) => (words.length ? i.status === 'open' || i.status === 'answered' : i.status === 'open'))
    .filter((i) => words.every((w) => i.title.toLowerCase().includes(w)))
    .sort((a, b) => Number(b.status === 'open') - Number(a.status === 'open'));
}

const EVENT_LABEL = { merged: 'Task merged', deployed: 'Task deployed', answered: 'Question answered' } as const;

function Labelled({
  label,
  htmlFor,
  error = null,
  hint,
  children,
}: {
  label: string;
  htmlFor?: string;
  error?: string | null;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {htmlFor ? (
        <label htmlFor={htmlFor} className="text-[12px] text-tx2">
          {label}
        </label>
      ) : (
        <span className="text-[12px] text-tx2">{label}</span>
      )}
      {children}
      {error ? (
        <p id={`${htmlFor}-err`} role="alert" className="text-[12px] text-red">
          {error}
        </p>
      ) : null}
      {hint ? <p className="text-[11px] text-tx3">{hint}</p> : null}
    </div>
  );
}

/** "Later, when…": the event, what it is about, and who gets the work then. */
export function LaterFields({
  id,
  value,
  onChange,
  project,
  all,
  invalid,
}: {
  id: string;
  value: LaterForm;
  onChange: (v: LaterForm) => void;
  project: Pick<Project, 'id'>;
  all: readonly BoardTask[];
  invalid: { field: FormField; message: string } | null;
}) {
  const set = (patch: Partial<LaterForm>) => onChange({ ...value, ...patch });
  const errorOf = (field: FormField) => (invalid?.field === field ? invalid.message : null);
  const pipelines = useQuery({
    queryKey: ['pipelines', 'later', project.id],
    queryFn: async () =>
      (await api.ops.listPipelines({ query: { limit: 200, project: project.id } as never })).items as Pipeline[],
    enabled: value.event === 'deployed',
  });
  const inbox = useQuery({
    queryKey: ['inbox', 'later', project.id],
    queryFn: async () =>
      (await listInboxAll<ItemRow>({ project: project.id, fields: 'id,title,type,status' }, 1000)).items,
    enabled: value.event === 'answered',
  });
  const task = all.find((t) => t.key === value.task);
  const item = inbox.data?.find((i) => i.id === value.item);
  const itemEntry = (i: ItemRow): PickEntry => ({
    id: i.id,
    title: i.title,
    end: <Pill tone={i.status === 'open' ? 'blue' : 'gray'}>{i.status}</Pill>,
  });
  return (
    <fieldset className="flex min-w-0 flex-col gap-3 rounded-md border border-bd p-3" data-testid="later-fields">
      <legend className="px-1 text-[12px] font-semibold text-tx2">Later, when</legend>
      <Segmented
        label="Event"
        value={value.event}
        options={['merged', 'deployed', 'answered'] as const}
        labels={EVENT_LABEL}
        onChange={(event) => set({ event })}
      />
      {value.event === 'answered' ? (
        <Labelled label="Inbox item" htmlFor={`${id}-later-item`} error={errorOf('later_item')}>
          <SearchPick
            id={`${id}-later-item`}
            pick={item ? itemEntry(item) : null}
            onPick={(i) => set({ item: i ?? '' })}
            search={(q) => itemChoices(inbox.data ?? [], q).map(itemEntry)}
            loaded={!!inbox.data}
            error={inbox.error}
            what="inbox items"
            placeholder="Words of its title"
            changeLabel="Change the inbox item"
            none="No open or answered inbox item of this project matches."
            invalid={errorOf('later_item')}
          />
        </Labelled>
      ) : (
        <Labelled label="Task" htmlFor={`${id}-later-task`} error={errorOf('later_task')}>
          <SearchPick
            id={`${id}-later-task`}
            pick={task ? taskEntry(task) : null}
            onPick={(key) => set({ task: key ?? '' })}
            search={(q) => duplicateChoices(all, { id: '' }, q).map(taskEntry)}
            loaded
            error={null}
            what="tasks"
            placeholder="Task key or words of its title"
            changeLabel="Change the task to wait for"
            none="No open or done task matches."
            invalid={errorOf('later_task')}
          />
        </Labelled>
      )}
      {value.event === 'deployed' ? (
        <Labelled
          label="Deployed by"
          htmlFor={`${id}-later-pipeline`}
          {...(pipelines.error ? { hint: 'Could not load the pipelines, so only any deploy can be chosen.' } : {})}
        >
          <select
            id={`${id}-later-pipeline`}
            className={select}
            value={value.pipeline}
            onChange={(e) => set({ pipeline: e.target.value })}
          >
            <option value="">Any deploy</option>
            {(pipelines.data ?? []).map((p) => (
              <option key={p.id} value={p.name}>
                {`Pipeline ${p.name}`}
              </option>
            ))}
          </select>
        </Labelled>
      ) : null}
      <Labelled
        label="Then give it to"
        hint={
          value.for === 'controller'
            ? 'The project controller gets a message to do it.'
            : 'The task becomes ready and a dev run takes it.'
        }
      >
        <Segmented
          label="Then give it to"
          value={value.for}
          options={['dev', 'controller'] as const}
          labels={{ dev: 'Dev run', controller: 'Controller' }}
          onChange={(v) => set({ for: v })}
        />
      </Labelled>
    </fieldset>
  );
}

/** "Project": this one, or another one, which then gets a request; and the task that asks for it. */
export function RequestFields({
  id,
  form,
  onProject,
  onAsking,
  project,
  all,
  refusal = null,
}: {
  id: string;
  form: Pick<TaskForm, 'to_project' | 'ref_task'>;
  onProject: (id: string) => void;
  onAsking: (key: string) => void;
  project: Pick<Project, 'id' | 'name'>;
  all: readonly BoardTask[];
  /** Why this user may not file one (shown, the field disabled); null = allowed. */
  refusal?: string | null;
}) {
  const projects = useProjects();
  const others = (projects.data ?? []).filter(
    (p) => p.id !== project.id && (p.status === 'active' || p.status === 'paused'),
  );
  const asking = all.find((t) => t.key === form.ref_task);
  return (
    <>
      <Labelled
        label="Project"
        htmlFor={`${id}-project`}
        {...(refusal
          ? { hint: refusal }
          : form.to_project
            ? { hint: 'Files a request there. It has a title, a description, acceptance and a priority.' }
            : projects.error && !projects.data
              ? { hint: 'Could not load the other projects.' }
              : {})}
      >
        <select
          id={`${id}-project`}
          className={select}
          value={form.to_project}
          disabled={!!refusal}
          onChange={(e) => onProject(e.target.value)}
        >
          <option value="">{`${project.name} (this project)`}</option>
          {others.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </Labelled>
      {form.to_project ? (
        <Labelled
          label="Asking task (optional)"
          htmlFor={`${id}-asking`}
          hint="It waits until the request is done, then becomes ready with the answer in its handoff."
        >
          <SearchPick
            id={`${id}-asking`}
            pick={asking ? taskEntry(asking) : null}
            onPick={(key) => onAsking(key ?? '')}
            search={(q) =>
              duplicateChoices(all, { id: '' }, q)
                .filter((t) => REQUEST_ASKING.has(t.status))
                .map(taskEntry)
            }
            loaded
            error={null}
            what="tasks"
            placeholder="Task key or words of its title"
            changeLabel="Change the asking task"
            none="No task in the backlog, ready or in progress matches."
          />
        </Labelled>
      ) : null}
    </>
  );
}

/** The tasks that may get findings: open ones of this project, never the task itself. */
export function askingChoices(all: readonly BoardTask[], self: Pick<Task, 'id'> | null, query: string): BoardTask[] {
  return duplicateChoices(all, { id: self?.id ?? '' }, query).filter(
    (t) => t.status !== 'done' && t.status !== 'verified',
  );
}

/** "Findings go to" of a research or design task (VM-2849, `for_task_id`): the task that asked. */
export function FindingsField({
  id,
  value,
  onChange,
  type,
  task,
  all,
}: {
  id: string;
  /** Task key, or empty. */
  value: string;
  onChange: (key: string) => void;
  type: Task['type'];
  /** The edited task; null = a new one. */
  task: Task | null;
  all: readonly BoardTask[];
}) {
  const asking = value ? all.find((t) => t.key === value || t.id === value) : undefined;
  return (
    <Labelled
      label="Findings go to (optional)"
      htmlFor={`${id}-for`}
      hint={
        type === 'design'
          ? 'The task that asked. It waits for this design and gets its handoff.'
          : 'The task that asked. It gets the handoff of this task when that goes to review; it does not wait.'
      }
    >
      <SearchPick
        id={`${id}-for`}
        // One the board does not have (yet) still shows by its key and can be changed.
        pick={asking ? taskEntry(asking) : value ? { id: value, title: value } : null}
        onPick={(key) => onChange(key ?? '')}
        search={(q) => askingChoices(all, task, q).map(taskEntry)}
        loaded
        error={null}
        what="tasks"
        placeholder="Task key or words of its title"
        changeLabel="Change the task the findings go to"
        none="No open task of this project matches."
        testId="findings-pick"
      />
    </Labelled>
  );
}
