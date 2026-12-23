/**
 * Create / edit task dialog (task 63): title, description, acceptance (one per line), type, priority, milestone,
 * labels, mode, dependencies and parent (task keys), owner review, max attempts; new tasks start ready or in the
 * backlog. Edits send only the changed fields with If-Match on the version the dialog opened at; a conflict says so
 * and offers to reload. Under the type: which run mode takes it (VM-1618) and, for a side mode, a hint when the text
 * asks for code changes (no block). The run profile (VM-1913): account, model, effort and fallback of its dev runs.
 * Closing it with changed fields asks first (VM-2529).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  codeChangeHint,
  taskRoute,
  taskRouteText,
  type MilestoneView,
  type Project,
  type TaskTypeRouting,
  type Task,
} from '@vibem/shared';
import { X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { onOwnScrollbar } from '../../ui/scrollbar.js';
import { isTopModal, useModal } from '../../ui/useModal.js';
import { api, ApiError, errorMessage } from '../../lib/api.js';
import { RunProfileFields, useProfileAccounts } from '../../ui/RunProfile.js';
import { taskHref } from '../../ui/TaskRef.js';
import { useSimple } from '../../ui/uiMode.js';
import { Button, Segmented } from '../controls.js';
import { useDiscardGuard } from '../DiscardGuard.js';
import {
  boardKey,
  createTask,
  duplicateCandidates,
  editTask,
  EMPTY_FORM,
  formDirty,
  formFields,
  formOf,
  formProblem,
  priorityOption,
  TASK_MODES,
  TASK_TYPES,
  TEST_RUN_LABEL,
  taskKey,
  upsert,
  type FormField,
  type TaskForm,
} from './model.js';

const input =
  'h-9 w-full min-w-0 rounded-md border border-bd bg-bg px-2.5 text-[13px] text-tx placeholder:text-tx3 max-md:h-11';
/** Textareas size by `rows` with a floor: the input's fixed (phone) height would collapse them to one line. */
const textarea =
  'min-h-24 w-full min-w-0 rounded-md border border-bd bg-bg px-2.5 py-2 text-[13px] text-tx placeholder:text-tx3';

/** The input class with a red border on an invalid field (VM-418, DESIGN §4: field errors at the field). */
const bad = (on: boolean) => (on ? input.replace('border-bd', 'border-red') : input);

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

/** The mode line under the type and the code-change hint of a side-mode type (VM-1618); nothing until it is known. */
export function TaskRouteNote({
  type,
  text,
  modes,
}: {
  type: string;
  text: string;
  modes: Record<string, Partial<TaskTypeRouting>> | undefined;
}) {
  if (!modes) return null;
  const route = taskRoute(type, modes);
  const hint = codeChangeHint(type, text, route);
  return (
    <div className="-mt-1 flex min-w-0 flex-col gap-1" data-testid="task-route">
      <p className="break-words text-[11px] text-tx3">{taskRouteText(type, route)}</p>
      {hint ? (
        <p role="note" className="break-words text-[12px] text-yellow">
          {`The text asks for code changes, removals or migrations: ${route.kind ?? route.mode} work only files them as dev tasks. ` +
            'For the change itself, pick feature, bug or chore.'}
        </p>
      ) : null}
    </div>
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
}: {
  project: Project;
  /** null = new task. */
  task: Task | null;
  all: Task[];
  milestones: MilestoneView[];
  onClose: () => void;
  onSaved: (t: Task) => void;
  /** Simple mode: start with More fields open (an invalid field there opens it too). */
  openMore?: boolean;
}) {
  const client = useQueryClient();
  const modes = useProjectModes(project.id);
  const accounts = useProfileAccounts();
  const id = useId();
  const keyOf = (tid: string) => all.find((t) => t.id === tid)?.key;
  const [base, setBase] = useState<{ task: Task | null; form: TaskForm }>(() => ({
    task,
    form: task ? formOf(task, keyOf) : EMPTY_FORM,
  }));
  const [form, setForm] = useState<TaskForm>(base.form);
  const [invalid, setInvalid] = useState<{ field: FormField; message: string } | null>(null);
  const title = useRef<HTMLInputElement>(null);
  const labels = useRef<HTMLInputElement>(null);
  const maxAttempts = useRef<HTMLInputElement>(null);
  // Simple mode (VM-1779, onboarding audit VM-1749): title, description, acceptance and priority; "More fields" opens
  // the rest: type, size, milestone, labels, dependencies, parent, Check before done and Start in. Mode, verification,
  // test run, paths, max attempts and the run profile are expert only (VM-2199).
  const simple = useSimple();
  const mode = simple ? 'simple' : 'expert';
  const [more, setMore] = useState(openMore);
  const full = !simple || more || (!!invalid && invalid.field !== 'title');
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
      client.setQueryData<Task[]>(boardKey(project.id), (l) => upsert(l, t));
      client.setQueryData(taskKey(t.key), t);
      void client.invalidateQueries({ queryKey: ['tasks'] });
      void client.invalidateQueries({ queryKey: ['milestones'] });
      onSaved(t);
    },
  });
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
    setInvalid(problem);
    if (!problem) {
      save.mutate({ form });
      return;
    }
    // Move to the field at fault: focus it and bring it into view (on phones the form is taller than the screen).
    const el = { title, labels, max_attempts: maxAttempts }[problem.field].current;
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: 'center' });
  };
  const set = <K extends keyof TaskForm>(k: K, v: TaskForm[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
    // Editing the field at fault clears its error; the next submit validates again.
    if (invalid?.field === k) setInvalid(null);
  };
  const f = (name: string) => `${id}-${name}`;
  const fieldId: Record<FormField, string> = { title: 'title', labels: 'labels', max_attempts: 'max' };
  const errorOf = (field: FormField) => (invalid?.field === field ? invalid.message : null);
  const invalidProps = (field: FormField) =>
    invalid?.field === field ? { 'aria-invalid': true, 'aria-describedby': `${f(fieldId[field])}-err` } : {};

  return (
    <div
      ref={root}
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto p-4 pt-[6vh] max-md:p-0"
      style={{ background: 'var(--scrim)' }}
      onMouseDown={(e) => {
        // The backdrop scrolls a long form: a press on its scrollbar scrolls (VM-2642).
        if (e.target !== e.currentTarget || onOwnScrollbar(e.currentTarget, e.clientX)) return;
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
        className="flex w-full max-w-[600px] flex-col rounded-lg border border-bd bg-s1 shadow-xl max-md:min-h-full max-md:rounded-none max-md:border-0"
      >
        <header className="flex items-center justify-between gap-2 border-b border-bd px-5 py-3 max-md:px-4">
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
        <div className="flex flex-col gap-3 px-5 py-4 max-md:px-4">
          <Row label="Title" htmlFor={f('title')} error={errorOf('title')}>
            <input
              id={f('title')}
              ref={title}
              value={form.title}
              maxLength={200}
              onChange={(e) => set('title', e.target.value)}
              placeholder="What should be done"
              className={bad(!!errorOf('title'))}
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
          <Row label="Acceptance" htmlFor={f('acc')} hint="One criterion per line.">
            <textarea
              id={f('acc')}
              value={form.acceptance}
              rows={3}
              onChange={(e) => set('acceptance', e.target.value)}
              className={textarea}
            />
          </Row>
          {full ? null : (
            <div className="grid grid-cols-3 gap-3 max-md:grid-cols-2">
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
            </div>
          )}
          {full ? (
            <>
              <div className="grid grid-cols-3 gap-3 max-md:grid-cols-2">
                <Row label="Type" htmlFor={f('type')}>
                  <select
                    id={f('type')}
                    value={form.type}
                    onChange={(e) => set('type', e.target.value as TaskForm['type'])}
                    className={input}
                  >
                    {TASK_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </Row>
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
                <Row label="Milestone" htmlFor={f('ms')}>
                  <select
                    id={f('ms')}
                    value={form.milestone_id}
                    onChange={(e) => set('milestone_id', e.target.value)}
                    className={input}
                  >
                    <option value="">None</option>
                    {milestones.map((m) => (
                      <option key={m.id} value={m.id}>
                        {`${m.key} ${m.title}`}
                      </option>
                    ))}
                  </select>
                </Row>
              </div>
              {simple ? null : (
                // Which run mode takes the type: a run-mode concept, expert only (VM-2199).
                <TaskRouteNote
                  type={form.type}
                  text={[form.title, form.description, form.acceptance].join('\n')}
                  modes={modes}
                />
              )}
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
                  ref={labels}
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
                  hint="Repo paths it will change, one per line; globs work. Parallel dev runs keep overlapping tasks apart."
                >
                  <textarea
                    id={f('paths')}
                    value={form.paths}
                    onChange={(e) => set('paths', e.target.value)}
                    rows={2}
                    placeholder="src/**, docs/*.md"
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
                      ref={maxAttempts}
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
              {!base.task ? (
                <div className="flex flex-col gap-1">
                  <span className="text-[12px] text-tx2">Start in</span>
                  <Segmented
                    label="Start in"
                    value={form.status}
                    options={['ready', 'backlog'] as const}
                    labels={simple ? { ready: 'Ready to start', backlog: 'Not ready yet' } : undefined}
                    onChange={(s) => set('status', s)}
                  />
                </div>
              ) : null}
            </>
          ) : (
            <div>
              <button
                type="button"
                onClick={() => setMore(true)}
                className="inline-flex min-h-9 items-center text-[13px] text-blue hover:underline max-md:min-h-11"
              >
                More fields
              </button>
            </div>
          )}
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
        <footer className="mt-auto flex justify-end gap-2 border-t border-bd px-5 py-3 max-md:px-4">
          {/* The shared Button styles (VM-424): the same Cancel / primary pair as every other dialog. */}
          <Button onClick={requestClose}>Cancel</Button>
          <Button kind="primary" type="submit" disabled={save.isPending}>
            {save.isPending ? 'Saving…' : base.task ? 'Save' : 'Create task'}
          </Button>
        </footer>
      </form>
      {question}
    </div>
  );
}
