/**
 * Create / edit task dialog (task 63): title, description, acceptance (one per line), type, priority, milestone,
 * labels, mode, dependencies and parent (task keys), owner review, max attempts; new tasks start ready or in the
 * backlog. Edits send only the changed fields with If-Match on the version the dialog opened at; a conflict says so
 * and offers to reload. Under the type: which run mode takes it (VM-1618) and, for a side mode, a hint when the text
 * asks for code changes (no block). The run profile (VM-1913): account, model, effort and fallback of its dev runs.
 * Closing it with changed fields asks first (VM-2529). The fields scroll between the header and the bottom row; the
 * ones most tasks leave alone sit under More fields, which counts what is set there (VM-2745). Expert mode, new tasks
 * (VM-2827): Start in › Later, when… makes it a follow-up, another Project makes it a request there.
 */
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  codeChangeHint,
  GPU_VENDORS,
  hasRequirements,
  unmetRequirements,
  taskRoute,
  type MilestoneView,
  type Project,
  type TaskTypeRouting,
  type Task,
} from '@vibem/shared';
import { ChevronRight, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { isTopModal, useModal } from '../../ui/useModal.js';
import { api, ApiError, errorMessage } from '../../lib/api.js';
import { useNodesQuery } from '../../ui/nodeDown.js';
import { RunProfileFields, useProfileAccounts } from '../../ui/RunProfile.js';
import { taskHref } from '../../ui/TaskRef.js';
import { plainTerm } from '../../ui/simple.js';
import { useSimple } from '../../ui/uiMode.js';
import { useMe } from '../../auth/AuthGate.js';
import { EntityLink } from '../../ui/EntityLink.js';
import { useProjectMap } from '../../ui/projects.js';
import { Button, Dialog, Segmented } from '../controls.js';
import { useDiscardGuard } from '../DiscardGuard.js';
import { bulkRefusal } from './bulkTasks.js';
import { LaterFields, RequestFields } from './Later.js';
import {
  boardKey,
  createTask,
  duplicateCandidates,
  editTask,
  EMPTY_FORM,
  FILES_TASKS_TYPES,
  formDirty,
  formFields,
  formOf,
  formProblem,
  moreFieldsSet,
  priorityOption,
  requirementsBody,
  routeSentence,
  settledEvent,
  TASK_MODES,
  TASK_TYPES,
  TEST_RUN_LABEL,
  taskKey,
  upsert,
  withTaskKeys,
  type FormField,
  type RequirementsForm,
  type TaskForm,
} from './model.js';
import { isImeKey } from '../../ui/ime.js';
import { CRITERIA_HINT } from '../../ui/criteria.js';

const input =
  'h-9 w-full min-w-0 rounded-md border border-bd bg-bg px-2.5 text-[13px] text-tx placeholder:text-tx3 max-md:h-11';
/** Textareas size by `rows` with a floor: the input's fixed (phone) height would collapse them to one line. */
const textarea =
  'min-h-24 w-full min-w-0 rounded-md border border-bd bg-bg px-2.5 py-2 text-[13px] text-tx placeholder:text-tx3';

/** The title: one line that grows to three, then scrolls; as high as an input while it is one line (VM-2745). */
const titleArea =
  'block min-h-9 max-h-[calc(3lh+16px)] w-full min-w-0 resize-none overflow-y-auto rounded-md border border-bd bg-bg px-2.5 py-[7px] text-[13px] text-tx [field-sizing:content] placeholder:text-tx3 max-md:min-h-11 max-md:max-h-[calc(3lh+24px)] max-md:py-[11px]';

/** A field's class with a red border on an invalid field (VM-418, DESIGN §4: field errors at the field). */
const bad = (on: boolean, field = input) => (on ? field.replace('border-bd', 'border-red') : field);

function Row({
  label,
  htmlFor,
  children,
  hint,
  error,
}: {
  label: string;
  htmlFor?: string;
  children: ReactNode;
  hint?: string;
  /** Validation message shown under the field (id `${htmlFor}-err` for aria-describedby). */
  error?: string | null;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={htmlFor} className="text-[12px] text-tx2">
        {label}
      </label>
      {children}
      {error ? (
        <p id={htmlFor ? `${htmlFor}-err` : undefined} role="alert" className="text-[12px] text-red">
          {error}
        </p>
      ) : null}
      {hint ? <p className="text-[11px] text-tx3">{hint}</p> : null}
    </div>
  );
}

/**
 * The project's effective `task_types` (VM-1618, VM-1840): the rules research and design tasks follow in dev runs.
 * Shares the effective project config query of the other project views (same key and answer).
 */
function useProjectModes(projectId: string): Record<string, Partial<TaskTypeRouting>> | undefined {
  const config = useQuery({
    queryKey: ['config', 'project', projectId, 'effective'],
    queryFn: async () =>
      (
        (await api.ops.getProjectConfig({ params: { id: projectId }, query: { effective: true } as never })) as {
          effective?: { task_types?: unknown };
        }
      ).effective ?? null,
    staleTime: 60_000,
  });
  return (config.data as { task_types?: Record<string, Partial<TaskTypeRouting>> } | null | undefined)?.task_types;
}

/** The keys of tasks by id, as far as they are known: from the cache (the drawer fetched them), else fetched. */
function useTaskKeysOf(ids: readonly string[]): ReadonlyMap<string, string> {
  const tasks = useQueries({
    queries: [...new Set(ids)].map((id) => ({
      queryKey: taskKey(id),
      queryFn: () => api.ops.getTask({ params: { id } }) as Promise<Task>,
      staleTime: 60_000,
    })),
  });
  return new Map(tasks.flatMap((q) => (q.data ? [[q.data.id, q.data.key] as const] : [])));
}

/** The mode line under the type and the code-change hint of a side-mode type (VM-1618); nothing until it is known. */
export function TaskRouteNote({
  type,
  text,
  modes,
  id,
  className = '',
}: {
  type: string;
  text: string;
  modes: Record<string, Partial<TaskTypeRouting>> | undefined;
  /** Of the sentence, for the Type field's description. */
  id?: string;
  className?: string;
}) {
  if (!modes) return null;
  const route = taskRoute(type, modes);
  const hint = codeChangeHint(type, text, route);
  return (
    <div className={`-mt-2 flex min-w-0 flex-col gap-1 ${className}`} data-testid="task-route">
      <p id={id} className="break-words text-[11px] text-tx3">
        {routeSentence(type, route)}
      </p>
      {hint ? (
        <p role="note" className="break-words text-[12px] text-yellow">
          {`The text asks for code changes, removals or migrations: ${route.kind ?? route.mode} work only files them as dev tasks. ` +
            'For the change itself, pick feature, bug or chore.'}
        </p>
      ) : null}
    </div>
  );
}

/** What the node of the task's runs must have (VM-2826), with a warning when no node of the installation has it. */
export function RequirementsFields({
  id,
  value,
  onChange,
  projectId,
  invalid,
}: {
  id: string;
  value: RequirementsForm;
  onChange: (v: RequirementsForm) => void;
  projectId: string;
  invalid: { field: FormField; message: string } | null;
}) {
  const nodes = useNodesQuery();
  const req = requirementsBody(value);
  const unmet = unmetRequirements(req, nodes.data ?? [], projectId);
  const set = (patch: Partial<RequirementsForm>) => onChange({ ...value, ...patch });
  const errorOf = (field: FormField) => (invalid?.field === field ? invalid.message : null);
  const text = (field: FormField, name: string) => ({
    id: `${id}-${name}`,
    className: `${bad(!!errorOf(field))} disabled:opacity-50`,
    ...(errorOf(field) ? { 'aria-invalid': true, 'aria-describedby': `${id}-${name}-err` } : {}),
  });
  const noGpu = !value.gpus.trim();
  return (
    <fieldset className="flex min-w-0 flex-col gap-3" data-testid="task-requirements">
      <legend className="mb-1 text-[12px] font-semibold text-tx2">Requirements</legend>
      <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
        <Row
          label="Node labels"
          htmlFor={`${id}-req-labels`}
          hint="Comma-separated. Every node also has arch, name and os."
          error={errorOf('req_labels')}
        >
          <input
            {...text('req_labels', 'req-labels')}
            value={value.labels}
            onChange={(e) => set({ labels: e.target.value })}
            placeholder="arch=arm64, os=linux"
          />
        </Row>
        <Row label="Devices" htmlFor={`${id}-req-devices`} hint="Device labels from the node's page, comma-separated.">
          <input
            id={`${id}-req-devices`}
            className={input}
            value={value.devices}
            onChange={(e) => set({ devices: e.target.value })}
            placeholder="usb-serial"
          />
        </Row>
      </div>
      <div className="grid grid-cols-3 gap-3 max-md:grid-cols-1">
        <Row label="GPUs" htmlFor={`${id}-req-gpus`} error={errorOf('req_gpus')}>
          <input
            {...text('req_gpus', 'req-gpus')}
            inputMode="numeric"
            value={value.gpus}
            onChange={(e) => set({ gpus: e.target.value })}
            placeholder="none"
          />
        </Row>
        <Row label="GPU vendor" htmlFor={`${id}-req-vendor`}>
          <select
            id={`${id}-req-vendor`}
            className={`${input} disabled:opacity-50`}
            disabled={noGpu}
            value={value.gpu_vendor}
            onChange={(e) => set({ gpu_vendor: e.target.value as RequirementsForm['gpu_vendor'] })}
          >
            <option value="">Any</option>
            {GPU_VENDORS.map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
        </Row>
        <Row label="VRAM per GPU, MB" htmlFor={`${id}-req-vram`} error={errorOf('req_vram')}>
          <input
            {...text('req_vram', 'req-vram')}
            inputMode="numeric"
            disabled={noGpu}
            value={value.gpu_vram}
            onChange={(e) => set({ gpu_vram: e.target.value })}
            placeholder="any"
          />
        </Row>
      </div>
      {unmet ? (
        <div role="status" className="text-[12px] text-yellow" data-testid="requirements-unmet">
          <p>No node can run this task now. It would wait until one can.</p>
          <ul className="mt-0.5">
            {unmet.slice(0, 4).map((u) => (
              <li key={u.node} className="break-words">{`${u.node}: ${u.why}`}</li>
            ))}
            {unmet.length > 4 ? <li>{`and ${unmet.length - 4} more`}</li> : null}
          </ul>
        </div>
      ) : nodes.error && !nodes.data && hasRequirements(req) ? (
        <p role="status" className="text-[12px] text-tx3">
          {`Could not load the nodes, so nobody checked whether one can run this: ${errorMessage(nodes.error)}`}
        </p>
      ) : null}
    </fieldset>
  );
}

export function TaskFormDialog({
  project,
  task,
  all,
  milestones,
  onClose,
  onSaved,
  openMore = false,
  initial = EMPTY_FORM,
}: {
  project: Project;
  /** null = new task. */
  task: Task | null;
  all: Task[];
  milestones: MilestoneView[];
  onClose: () => void;
  onSaved: (t: Task) => void;
  /** Start with More fields open (an invalid field there opens it too). */
  openMore?: boolean;
  /** What a new task's form opens with. */
  initial?: TaskForm;
}) {
  const client = useQueryClient();
  const modes = useProjectModes(project.id);
  const accounts = useProfileAccounts();
  const id = useId();
  const localKey = (tid: string) => all.find((t) => t.id === tid)?.key;
  const [opened, setBase] = useState<{ task: Task | null; form: TaskForm }>(() => ({
    task,
    form: task ? formOf(task, localKey) : initial,
  }));
  const [typed, setForm] = useState<TaskForm>(opened.form);
  // Dependencies of other projects are not on this board: their keys come from the tasks themselves (VM-2533). Both
  // the opened and the edited form get them, so a key that arrives late is no change of the owner's.
  const otherKeys = useTaskKeysOf(
    opened.task ? [...opened.task.depends_on, opened.task.parent_id ?? ''].filter((x) => x && !localKey(x)) : [],
  );
  const keyOf = (tid: string) => localKey(tid) ?? otherKeys.get(tid);
  const base = { task: opened.task, form: withTaskKeys(opened.form, keyOf) };
  const form = withTaskKeys(typed, keyOf);
  const [filed, setFiled] = useState<Task | null>(null);
  const [invalid, setInvalid] = useState<{ field: FormField; message: string } | null>(null);
  const title = useRef<HTMLTextAreaElement>(null);
  // Always open: title, description, acceptance, type, priority, size and milestone; "More fields" opens the rest
  // (VM-2745). Simple mode (VM-1779) keeps only priority of that row and has the others under More fields; mode,
  // verification, test run, paths, max attempts and the run profile are expert only (VM-2199).
  const simple = useSimple();
  const mode = simple ? 'simple' : 'expert';
  const [more, setMore] = useState(openMore);
  const fields = formFields(mode);
  // A stored value simple mode does not show but refuses (max attempts of an old task): show its field to fix it.
  const shows = (k: Parameters<typeof fields.has>[0]) =>
    fields.has(k) || (k === 'max_attempts' && invalid?.field === 'max_attempts');
  const root = useRef<HTMLDivElement>(null);
  // Tab stays inside, the board behind is inert, focus returns to '+ Task' (or the card) on close (VM-2052).
  useModal(root, { onBack: () => requestClose() });
  // After useModal: it notes the opener first, while that still has the focus.
  useEffect(() => title.current?.focus(), []);
  const { requestClose, question } = useDiscardGuard({
    dirty: formDirty(base.form, form),
    what: base.task ? `changes to ${base.task.key}` : 'new task',
    onClose,
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && isTopModal(root.current) && requestClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [requestClose]);

  const save = useMutation({
    mutationFn: ({ form: f, allowDuplicate }: { form: TaskForm; allowDuplicate?: boolean }) =>
      base.task ? editTask(base.task, base.form, f) : createTask(project.id, f, undefined, allowDuplicate),
    onSuccess: (t) => {
      const elsewhere = t.project_id !== project.id;
      if (!elsewhere) client.setQueryData<Task[]>(boardKey(project.id), (l) => upsert(l, t));
      client.setQueryData(taskKey(t.key), t);
      void client.invalidateQueries({ queryKey: ['tasks'] });
      void client.invalidateQueries({ queryKey: ['milestones'] });
      // A request lives in the other project (VM-2827): this board cannot open it, so the dialog links it.
      if (elsewhere) setFiled(t);
      else onSaved(t);
    },
  });
  const projects = useProjectMap();
  // Who may not change tasks here sees why instead of a refused request (VM-2827).
  const refusal = bulkRefusal(useMe().data?.scope);
  const settled = settledEvent(save.error);
  const request = !base.task && form.to_project !== '';
  const conflict = save.error instanceof ApiError && save.error.code === 'version_conflict';
  // Open tasks the new one looks like (task VM-1021): listed, and "Create anyway" repeats with allow_duplicate.
  const duplicates = duplicateCandidates(save.error);
  const reload = () => {
    // Take the current task from the conflict answer when the master sent it, else from the board list.
    const details = (save.error as ApiError).details as { current?: Task } | undefined;
    const current = details?.current ?? all.find((t) => t.id === base.task?.id) ?? base.task;
    if (!current) return;
    const fresh = formOf(current, keyOf);
    setBase({ task: current, form: fresh });
    setForm(fresh);
    save.reset();
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const problem = formProblem(form);
    if (!problem) {
      setInvalid(null);
      save.mutate({ form });
      return;
    }
    // Move to the field at fault: focus it and bring it into view. One under More fields must be rendered first.
    flushSync(() => {
      setInvalid(problem);
      if (problem.field !== 'title') setMore(true);
    });
    const el = document.getElementById(f(fieldId[problem.field]));
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: 'center' });
  };
  const set = <K extends keyof TaskForm>(k: K, v: TaskForm[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
    // Editing the field at fault clears its error; the next submit validates again.
    if (invalid?.field === k || (k === 'requirements' && invalid?.field.startsWith('req_'))) setInvalid(null);
    if (k === 'later' && invalid?.field.startsWith('later_')) setInvalid(null);
    // The answer about the old event says nothing about the new one.
    if ((k === 'later' || k === 'status') && settled) save.reset();
  };
  const f = (name: string) => `${id}-${name}`;
  const fieldId: Record<FormField, string> = {
    title: 'title',
    labels: 'labels',
    max_attempts: 'max',
    req_labels: 'req-labels',
    req_gpus: 'req-gpus',
    req_vram: 'req-vram',
    later_task: 'later-task',
    later_item: 'later-item',
  };
  const errorOf = (field: FormField) => (invalid?.field === field ? invalid.message : null);
  const invalidProps = (field: FormField) =>
    invalid?.field === field ? { 'aria-invalid': true, 'aria-describedby': `${f(fieldId[field])}-err` } : {};

  const setCount = moreFieldsSet(form, mode, !base.task);
  const typeField = (
    <Row label="Type" htmlFor={f('type')}>
      <select
        id={f('type')}
        value={form.type}
        onChange={(e) => set('type', e.target.value as TaskForm['type'])}
        className={input}
        aria-describedby={simple || !modes ? undefined : f('route')}
      >
        {TASK_TYPES.map((t) => (
          <option key={t} value={t}>
            {t}
          </option>
        ))}
      </select>
    </Row>
  );
  const priorityField = (
    <Row label="Priority" htmlFor={f('prio')}>
      <select
        id={f('prio')}
        value={form.priority}
        onChange={(e) => set('priority', Number(e.target.value))}
        className={input}
      >
        {[0, 1, 2, 3].map((p) => (
          <option key={p} value={p}>
            {priorityOption(p, mode)}
          </option>
        ))}
      </select>
    </Row>
  );
  const sizeField = (
    <Row label="Size" htmlFor={f('size')}>
      <select
        id={f('size')}
        value={form.size}
        onChange={(e) => set('size', e.target.value as TaskForm['size'])}
        className={input}
        title="S runs on the cheaper model, L with more effort (model policy)"
      >
        {(['S', 'M', 'L'] as const).map((z) => (
          <option key={z} value={z}>
            {z === 'S' ? 'S small' : z === 'M' ? 'M medium' : 'L large'}
          </option>
        ))}
      </select>
    </Row>
  );
  const milestoneField = (
    <Row label="Milestone" htmlFor={f('ms')}>
      <select
        id={f('ms')}
        value={form.milestone_id}
        onChange={(e) => set('milestone_id', e.target.value)}
        className={input}
      >
        <option value="">None</option>
        {form.milestone_id && !milestones.some((m) => m.id === form.milestone_id) ? (
          <option value={form.milestone_id}>Its milestone (not loaded)</option>
        ) : null}
        {milestones.map((m) => (
          <option key={m.id} value={m.id}>
            {`${m.key} ${m.title}`}
          </option>
        ))}
      </select>
    </Row>
  );

  if (filed) {
    const to = projects.get(filed.project_id);
    return (
      <Dialog title="Request filed" onClose={onClose} actions={<Button onClick={onClose}>Close</Button>}>
        <p className="text-[13px]" data-testid="request-filed">
          <EntityLink
            to={to ? { kind: 'task', project: to.slug, key: filed.key } : null}
            className="inline-flex items-center max-md:min-h-11"
          >
            {`${filed.key} ${filed.title}`}
          </EntityLink>
          {` is now a task of ${to?.name ?? 'the other project'}.`}
          {form.ref_task ? ` ${form.ref_task} waits until it is done.` : ''}
        </p>
      </Dialog>
    );
  }

  return (
    <div
      ref={root}
      className="fixed inset-0 z-50 flex items-start justify-center p-4 pt-[6vh] max-md:p-0"
      style={{ background: 'var(--scrim)' }}
      onMouseDown={(e) => {
        // Only the backdrop: the fields scroll inside the form, so their scrollbar is not on it (VM-2642).
        if (e.target !== e.currentTarget) return;
        // The press must not take the focus away from the question it opens.
        e.preventDefault();
        requestClose();
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby={f('title-h')}
        onSubmit={submit}
        noValidate
        className="flex max-h-full w-full max-w-[600px] flex-col rounded-lg border border-bd bg-s1 shadow-xl max-md:h-full max-md:rounded-none max-md:border-0"
      >
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-bd px-5 py-3 max-md:px-4">
          <h2 id={f('title-h')} className="min-w-0 truncate text-[16px] font-[650]">
            {base.task ? `Edit ${base.task.key}` : 'New task'}
          </h2>
          <button
            type="button"
            aria-label="Close"
            onClick={requestClose}
            className="flex size-8 shrink-0 items-center justify-center rounded-md text-tx2 hover:bg-s2 max-md:size-11"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4 max-md:px-4">
          <Row label="Title" htmlFor={f('title')} error={errorOf('title')}>
            <textarea
              id={f('title')}
              ref={title}
              value={form.title}
              rows={1}
              maxLength={200}
              onChange={(e) => set('title', e.target.value.replace(/\s*[\r\n]+\s*/g, ' '))}
              onKeyDown={(e) => {
                // One line of text that wraps: Enter sends the form, as in an input.
                if (e.key !== 'Enter' || isImeKey(e)) return;
                e.preventDefault();
                if (!save.isPending) e.currentTarget.form?.requestSubmit();
              }}
              placeholder="What should be done"
              className={bad(!!errorOf('title'), titleArea)}
              {...invalidProps('title')}
            />
          </Row>
          <Row label="Description" htmlFor={f('desc')}>
            <textarea
              id={f('desc')}
              value={form.description}
              rows={4}
              onChange={(e) => set('description', e.target.value)}
              className={textarea}
            />
          </Row>
          <Row label={plainTerm('Acceptance', mode)} htmlFor={f('acc')} hint={CRITERIA_HINT}>
            <textarea
              id={f('acc')}
              value={form.acceptance}
              rows={3}
              onChange={(e) => set('acceptance', e.target.value)}
              className={textarea}
            />
          </Row>
          {simple || request ? (
            <div className="grid grid-cols-3 gap-3 max-md:grid-cols-2">{priorityField}</div>
          ) : (
            <div className="grid grid-cols-4 gap-3 max-md:grid-cols-2">
              {typeField}
              {priorityField}
              {/* Right under Type: below the row of four, on phones below its own row of two. */}
              <TaskRouteNote
                id={f('route')}
                type={form.type}
                text={[form.title, form.description, form.acceptance].join('\n')}
                modes={modes}
                className="order-last col-span-full max-md:order-none"
              />
              {sizeField}
              {milestoneField}
            </div>
          )}
          {request ? null : (
            <button
              type="button"
              aria-expanded={more}
              onClick={() => setMore(!more)}
              className="inline-flex min-h-9 items-center gap-1 self-start text-[13px] text-blue hover:underline max-md:min-h-11"
            >
              <ChevronRight size={14} aria-hidden="true" className={more ? 'rotate-90' : ''} />
              {setCount ? `More fields · ${setCount} set` : 'More fields'}
            </button>
          )}
          {/* A request has none of these; the Project field below stays where it is. */}
          {more && !request ? (
            <>
              {simple ? (
                <div className="grid grid-cols-3 gap-3 max-md:grid-cols-2">
                  {typeField}
                  {sizeField}
                  {milestoneField}
                </div>
              ) : null}
              {shows('mode') ? (
                <div className="flex flex-col gap-1">
                  <span className="text-[12px] text-tx2">Mode</span>
                  <Segmented
                    label="Mode"
                    value={form.mode}
                    options={TASK_MODES}
                    onChange={(m) => set('mode', m as TaskForm['mode'])}
                  />
                </div>
              ) : null}
              <Row label="Labels" htmlFor={f('labels')} hint="Comma-separated." error={errorOf('labels')}>
                <input
                  id={f('labels')}
                  value={form.labels}
                  onChange={(e) => set('labels', e.target.value)}
                  placeholder="ui, api"
                  className={bad(!!errorOf('labels'))}
                  {...invalidProps('labels')}
                />
              </Row>
              {shows('verification') ? (
                <Row
                  label="Verification"
                  htmlFor={f('verification')}
                  hint="Extra checks on top of the standard verification, one per line; runs report each one in the handoff."
                >
                  <textarea
                    id={f('verification')}
                    value={form.verification}
                    onChange={(e) => set('verification', e.target.value)}
                    rows={3}
                    placeholder="run scripts/cluster-it.sh"
                    className={`${textarea} resize-y`}
                  />
                </Row>
              ) : null}
              {shows('test_run') ? (
                <Row
                  label="Test run"
                  htmlFor={f('test-run')}
                  hint="By task type: research needs none when only documents changed. A change to anything else always gets one."
                >
                  <select
                    id={f('test-run')}
                    value={form.test_run}
                    onChange={(e) => set('test_run', e.target.value as TaskForm['test_run'])}
                    className={input}
                  >
                    {(['', 'if-needed', 'always'] as const).map((v) => (
                      <option key={v} value={v}>
                        {TEST_RUN_LABEL[v]}
                      </option>
                    ))}
                  </select>
                </Row>
              ) : null}
              {shows('paths') ? (
                <Row
                  label="Paths"
                  htmlFor={f('paths')}
                  hint="Repo paths it will change, one per line or separated by commas; globs work. Parallel dev runs keep overlapping tasks apart."
                >
                  <textarea
                    id={f('paths')}
                    value={form.paths}
                    onChange={(e) => set('paths', e.target.value)}
                    rows={2}
                    placeholder={'src/**\ndocs/*.md'}
                    className={`${textarea} resize-y font-mono`}
                  />
                </Row>
              ) : null}
              <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
                <Row label="Depends on" htmlFor={f('deps')} hint="Task keys, e.g. SH-3, SH-7 (any project).">
                  <input
                    id={f('deps')}
                    value={form.depends_on}
                    onChange={(e) => set('depends_on', e.target.value)}
                    className={`${input} font-mono`}
                  />
                </Row>
                <Row label="Parent" htmlFor={f('parent')} hint="Task key in this project.">
                  <input
                    id={f('parent')}
                    value={form.parent}
                    onChange={(e) => set('parent', e.target.value)}
                    className={`${input} font-mono`}
                  />
                </Row>
              </div>
              <div className="grid grid-cols-2 items-end gap-3 max-md:grid-cols-1">
                <label className="flex min-h-9 items-center gap-2 text-[13px] max-md:min-h-11">
                  <input
                    type="checkbox"
                    checked={form.owner_review}
                    onChange={(e) => set('owner_review', e.target.checked)}
                    className="size-4 accent-[var(--ac)]"
                  />
                  {simple ? 'Check before done' : 'Owner review before done'}
                </label>
                {shows('max_attempts') ? (
                  <Row label="Max attempts" htmlFor={f('max')} error={errorOf('max_attempts')}>
                    <input
                      id={f('max')}
                      type="number"
                      min={1}
                      value={form.max_attempts}
                      onChange={(e) => set('max_attempts', Number(e.target.value))}
                      className={bad(!!errorOf('max_attempts'))}
                      {...invalidProps('max_attempts')}
                    />
                  </Row>
                ) : null}
              </div>
              {shows('run_profile') ? (
                <div className="flex min-w-0 flex-col gap-1" data-testid="task-run-profile">
                  <span className="text-[12px] font-semibold text-tx2">Run profile</span>
                  <RunProfileFields
                    value={form.run_profile}
                    onChange={(v) => set('run_profile', v)}
                    accounts={accounts}
                  />
                </div>
              ) : null}
              {shows('requirements') ? (
                <RequirementsFields
                  id={id}
                  value={form.requirements}
                  onChange={(v) => set('requirements', v)}
                  projectId={project.id}
                  invalid={invalid}
                />
              ) : null}
              {/* Research and design runs only; also shown where another type has it, to take it back. */}
              {shows('allow_tasks') && (FILES_TASKS_TYPES.has(form.type) || base.form.allow_tasks) ? (
                <div className="flex flex-col">
                  <label className="flex min-h-9 items-center gap-2 text-[13px] max-md:min-h-11">
                    <input
                      type="checkbox"
                      checked={form.allow_tasks}
                      onChange={(e) => set('allow_tasks', e.target.checked)}
                      aria-describedby={f('allow-hint')}
                      className="size-4 accent-[var(--ac)]"
                    />
                    May file ready tasks
                  </label>
                  <p id={f('allow-hint')} className="text-[11px] text-tx3">
                    Tasks its run files start as ready. Without it they wait in the backlog.
                  </p>
                </div>
              ) : null}
            </>
          ) : null}
          {(more || request) && !base.task ? (
            <>
              {shows('to_project') ? (
                <RequestFields
                  id={id}
                  form={form}
                  onProject={(p) => set('to_project', p)}
                  onAsking={(key) => set('ref_task', key)}
                  project={project}
                  all={all}
                  refusal={refusal}
                />
              ) : null}
              {request ? null : (
                <div className="flex min-w-0 flex-col gap-1">
                  <span className="text-[12px] text-tx2">Start in</span>
                  <Segmented
                    label="Start in"
                    value={form.status}
                    options={
                      shows('later') ? (['ready', 'backlog', 'later'] as const) : (['ready', 'backlog'] as const)
                    }
                    labels={simple ? { ready: 'Ready to start', backlog: 'Not ready yet' } : { later: 'Later, when…' }}
                    {...(refusal ? { unavailable: { later: refusal } } : {})}
                    onChange={(s) => set('status', s)}
                  />
                </div>
              )}
              {!request && shows('later') && form.status === 'later' ? (
                <LaterFields
                  id={id}
                  value={form.later}
                  onChange={(v) => set('later', v)}
                  project={project}
                  all={all}
                  invalid={invalid}
                />
              ) : null}
            </>
          ) : null}
        </div>
        {/* Outside the scrolling fields: the answer to Create or Save shows wherever they are scrolled to. */}
        {duplicates || save.error ? (
          <div className="max-h-[40dvh] shrink-0 overflow-y-auto border-t border-bd px-5 py-3 max-md:px-4">
            {duplicates ? (
              <div role="alert" className="flex flex-col gap-1.5 text-[13px]" data-testid="duplicate-warning">
                <p className="text-yellow">This looks like an open task. Create it anyway?</p>
                <ul className="flex flex-col gap-1">
                  {duplicates.map((c) => (
                    <li key={c.key} className="flex min-w-0 gap-2">
                      <a
                        href={taskHref({ project_slug: project.slug, key: c.key })}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="shrink-0 font-mono text-blue hover:underline"
                      >
                        {c.key}
                      </a>
                      <span className="min-w-0 break-words">{c.title}</span>
                      <span className="shrink-0 text-tx3">{c.status}</span>
                    </li>
                  ))}
                </ul>
                <div>
                  <Button onClick={() => save.mutate({ form, allowDuplicate: true })} disabled={save.isPending}>
                    Create anyway
                  </Button>
                </div>
              </div>
            ) : settled ? (
              <div role="alert" className="flex flex-col gap-1.5 text-[13px]" data-testid="event-settled">
                <p className="break-words text-yellow">{settled}</p>
                <p>There is nothing to wait for. You can file it as a normal task that is ready now.</p>
                <div>
                  <Button
                    disabled={save.isPending}
                    onClick={() => {
                      const now: TaskForm = { ...form, status: 'ready' };
                      setForm(now);
                      save.mutate({ form: now });
                    }}
                  >
                    File a normal task
                  </Button>
                </div>
              </div>
            ) : save.error ? (
              <p role="alert" className="text-[13px] text-red">
                {conflict ? 'The task changed while you were editing. ' : errorMessage(save.error)}
                {conflict ? (
                  <button type="button" onClick={reload} className="text-blue hover:underline">
                    Reload it (your changes are dropped)
                  </button>
                ) : null}
              </p>
            ) : null}
          </div>
        ) : null}
        <footer className="flex shrink-0 justify-end gap-2 border-t border-bd px-5 py-3 max-md:px-4">
          {/* The shared Button styles (VM-424): the same Cancel / primary pair as every other dialog. */}
          <Button onClick={requestClose}>Cancel</Button>
          <Button kind="primary" type="submit" disabled={save.isPending}>
            {save.isPending ? 'Saving…' : base.task ? 'Save' : request ? 'File request' : 'Create task'}
          </Button>
        </footer>
      </form>
      {question}
    </div>
  );
}
