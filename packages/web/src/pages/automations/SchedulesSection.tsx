/**
 * Schedules (task 104, SPEC §17.38) in a project's Automations tab and in Settings › Automations (global ones): rows
 * with the cron expression in words, the action, next and last fire, an enable switch, Run now, edit and delete; a
 * dialog with a live check of the expression and its next three fire times in the owner's timezone.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  cronProblem,
  nextCronTimes,
  WORK_MODES,
  type Project,
  type Runbook,
  type Schedule,
  type ScheduleAction,
  TEXT_LIMITS,
} from '@vibem/shared';
import { CalendarClock, Play, Plus } from 'lucide-react';
import { useId, useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { REOPEN_WAY, saveErrorText, useBaseVersion } from '../../lib/baseVersion.js';
import { ago, fullTime } from '../../ui/format.js';
import { ErrorLine, LoadError, Note, StatusPill } from '../../ui/kit.js';
import { isPutAway } from '../../ui/projects.js';
import { cronWeekdayNumbers, describeCron } from '../../ui/SettingField.js';
import { AREA, Button, Dialog, INPUT, Toggle } from '../controls.js';
import { inTrash } from '../ProjectTrash.js';
import { FormMessage } from '../../ui/FormMessage.js';
import { useFormProblems, type FormProblem } from '../../ui/formProblems.js';
import { cronFormOf, cronOfForm, EVERY, EVERY_LABELS, type CronForm, type Every } from './cronForm.js';
import { AutomationRow, AutomationRows, AutomationSection, ROW_BUTTON } from './AutomationRow.js';
import { latestError } from '../../lib/latestError.js';
import { openClean } from '../../lib/openClean.js';

export const schedulesKey = (projectId: string | null) => ['schedules', projectId ?? 'global'] as const;
const TZ_KEY = ['config', 'effective', 'timezone'] as const;

type Kind = ScheduleAction['kind'];
const KIND_LABELS: Record<Kind, string> = {
  create_task: 'Create a task',
  inbox: 'Ask in the inbox',
  start_run: 'Start a run',
  runbook: 'Run a runbook (asks first unless the runbook is auto)',
  event: 'Only fire the event (for automation rules)',
  integration_smoke: 'Live smoke tests of cloud integrations',
};
/** Kinds only a global schedule may have. */
const GLOBAL_KINDS: readonly Kind[] = ['integration_smoke'];
const PROJECT_KINDS: readonly Kind[] = ['create_task', 'start_run', 'runbook'];

/** "start a test run", "create task “Update deps”", "run runbook “Debloat TV”" (with its name when known). */
export function scheduleActionText(a: ScheduleAction, runbookName?: string): string {
  switch (a.kind) {
    case 'create_task':
      return `create task “${a.title}”`;
    case 'inbox':
      return `ask in the inbox “${a.title}”`;
    case 'start_run':
      return a.mode ? `start a ${a.mode} run` : 'start a run (scheduler picks the mode)';
    case 'event':
      return 'fire schedule.fired';
    case 'runbook':
      return runbookName ? `run runbook “${runbookName}”` : 'run a runbook';
    case 'integration_smoke':
      return a.providers?.length ? `live smoke of ${a.providers.join(', ')}` : 'live smoke of every cloud provider';
  }
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Common expressions in words ("every day at 03:00"); null when it is not one of them. */
export function cronInWords(expr: string): string | null {
  // Weekday names as numbers (VM-2078: the dialog's own example is `0 6 * * mon`).
  const e = cronWeekdayNumbers(expr);
  const short: Record<string, string> = {
    '@hourly': 'every hour',
    '@daily': 'every day at 00:00',
    '@midnight': 'every day at 00:00',
    '@weekly': 'every Sunday at 00:00',
    '@monthly': 'on the 1st of every month at 00:00',
    '@yearly': 'every 1 January at 00:00',
    '@annually': 'every 1 January at 00:00',
  };
  if (short[e]) return short[e]!;
  const m = /^(\d{1,2}) (\d{1,2}|\*) (\d{1,2}|\*) \* (\d|\*|1-5)$/.exec(e);
  if (!m) return null;
  const [, mi, h, d, wd] = m;
  if (h === '*') return d === '*' && wd === '*' ? `every hour at :${mi!.padStart(2, '0')}` : null;
  const time = `${h!.padStart(2, '0')}:${mi!.padStart(2, '0')}`;
  if (d === '*' && wd === '*') return `every day at ${time}`;
  if (d === '*' && wd === '1-5') return `every weekday at ${time}`;
  if (d === '*') return `every ${WEEKDAYS[Number(wd) % 7]} at ${time}`; // 0 and 7 are Sunday
  if (wd === '*') return `on day ${d} of every month at ${time}`;
  return null;
}

function useOwnerTimeZone(): string {
  const q = useQuery({
    queryKey: TZ_KEY,
    queryFn: async () => {
      const doc = (await api.ops.getConfig({ query: { effective: true } as never })) as {
        effective?: { schedule?: { timezone?: string | null } };
      };
      return doc.effective?.schedule?.timezone ?? null;
    },
    staleTime: 60_000,
  });
  // An unset owner timezone is UTC (VM-1736), as the master reads it.
  return q.data ?? 'UTC';
}

const when = (iso: string, tz: string) =>
  new Date(iso).toLocaleString('en-GB', {
    timeZone: tz,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });

export function SchedulesSection({ project }: { project: Project | null }) {
  const tz = useOwnerTimeZone();
  const key = schedulesKey(project?.id ?? null);
  const list = useQuery({
    queryKey: key,
    queryFn: async () => {
      const items = (
        await api.ops.listSchedules({ query: { limit: 200, ...(project ? { project: project.id } : {}) } as never })
      ).items as Schedule[];
      return items.filter((s) => s.project_id === (project?.id ?? null));
    },
  });
  const [editing, setEditing] = useState<Schedule | 'new' | null>(null);
  const items = list.data ?? [];
  // Rows of runbook schedules name their runbook (task 461).
  const runbooks = useRunbooks(
    project,
    items.some((s) => s.action.kind === 'runbook'),
  );
  const runbookName = (a: ScheduleAction) =>
    a.kind === 'runbook' ? runbooks.data?.find((r) => r.id === a.runbook_id)?.name : undefined;
  // The trash is read-only (VM-3034): nothing to add, run or change until the project is restored.
  const trashed = project !== null && inTrash(project);
  const add = trashed ? null : (
    <Button onClick={() => setEditing('new')} label="Add schedule">
      <Plus size={14} aria-hidden="true" />
      <span>Schedule</span>
    </Button>
  );
  return (
    <AutomationSection
      id="Schedules"
      title="Schedules"
      count={`${items.length ? `${items.length} · ` : ''}times in ${tz}`}
      actions={items.length ? add : undefined}
      empty={
        list.isPending || list.error || items.length > 0 ? undefined : (
          <>
            <span>
              No schedules yet. A schedule acts at set times: every night at 3, start a test run; every Monday, create a
              task.
            </span>
            {add}
          </>
        )
      }
      dialog={
        editing ? (
          <ScheduleDialog
            project={project}
            schedule={editing === 'new' ? null : editing}
            tz={tz}
            onClose={() => setEditing(null)}
          />
        ) : null
      }
    >
      {list.error && !list.data ? (
        <LoadError
          what="the schedules"
          error={list.error}
          retrying={list.isFetching}
          onRetry={() => void list.refetch()}
        />
      ) : list.isPending ? (
        <Note>Loading…</Note>
      ) : (
        <AutomationRows label="Schedule list">
          {items.map((s) => (
            <ScheduleRow
              key={s.id}
              schedule={s}
              tz={tz}
              trashed={trashed}
              putAway={project && isPutAway(project) ? project.status : null}
              runbookName={runbookName(s.action)}
              onEdit={() => setEditing(s)}
            />
          ))}
        </AutomationRows>
      )}
    </AutomationSection>
  );
}

function useRunbooks(project: Project | null, enabled: boolean) {
  return useQuery({
    queryKey: ['projects', project?.id ?? '', 'runbooks'],
    queryFn: async () =>
      (await api.ops.listRunbooks({ params: { id: project!.id }, query: { limit: 200 } as never })).items as Runbook[],
    enabled: Boolean(project) && enabled,
  });
}

function ScheduleRow({
  schedule: s,
  tz,
  trashed,
  putAway,
  runbookName,
  onEdit,
}: {
  schedule: Schedule;
  tz: string;
  /** Its project is in the trash: it does not fire there. */
  trashed: boolean;
  /** The status of an archived or done project: the schedule does not fire there (VM-2716). */
  putAway: Project['status'] | null;
  runbookName: string | undefined;
  onEdit: () => void;
}) {
  const qc = useQueryClient();
  const [removing, setRemoving] = useState(false);
  const done = () => void qc.invalidateQueries({ queryKey: ['schedules'] });
  const toggle = useMutation({
    mutationFn: () =>
      api.ops.patchSchedule({ params: { id: s.id }, body: { enabled: !s.enabled } }, { ifVersion: s.version }),
    // Awaited: the next press needs the new version.
    onSuccess: () => qc.invalidateQueries({ queryKey: ['schedules'] }),
  });
  const run = useMutation({ mutationFn: () => api.ops.runSchedule({ params: { id: s.id } }), onSuccess: done });
  const remove = useMutation({ mutationFn: () => api.ops.deleteSchedule({ params: { id: s.id } }), onSuccess: done });
  const words = cronInWords(s.cron) ?? describeCron(s.cron);
  const error = latestError(toggle, run);
  const failed = s.last_status === 'failed' || s.last_status === 'skipped' ? s.last_error : null;
  return (
    <AutomationRow
      label={`Schedule ${s.name}`}
      off={!s.enabled || trashed || putAway !== null}
      narrow={s.project_id === null}
      icon={<CalendarClock size={14} aria-hidden="true" />}
      name={<span title={s.name}>{s.name}</span>}
      summary={scheduleActionText(s.action, runbookName)}
      trigger={
        // In words; the expression is in the tooltip and the editor (VM-2761), or here when it has no words.
        words ? <span title={s.cron}>{words}</span> : <span className="font-mono">{s.cron}</span>
      }
      last={
        // Side by side where they fit, else below each other; neither breaks inside.
        <span className="flex flex-wrap gap-x-3 whitespace-nowrap">
          <span>
            {!s.enabled
              ? 'disabled'
              : trashed
                ? 'off in the trash'
                : putAway
                  ? `off while ${putAway}`
                  : s.next_run_at
                    ? `next ${when(s.next_run_at, tz)}`
                    : 'never fires'}
          </span>
          {s.last_run_at ? (
            <span className="inline-flex items-center gap-1.5">
              last <StatusPill status={s.last_status ?? 'succeeded'} />
              <span title={fullTime(s.last_run_at)}>{ago(s.last_run_at)}</span>
            </span>
          ) : (
            <span>never run</span>
          )}
        </span>
      }
      actions={
        <>
          <Toggle
            on={s.enabled}
            disabled={trashed}
            saving={toggle.isPending}
            onChange={() => toggle.mutate()}
            label={`${s.name} enabled`}
          />
          {trashed ? null : (
            <button
              type="button"
              className={ROW_BUTTON}
              onClick={() => run.mutate()}
              disabled={run.isPending}
              aria-label={`Run ${s.name} now`}
            >
              <Play size={12} aria-hidden="true" />
              <span className="max-md:sr-only">Run</span>
            </button>
          )}
        </>
      }
      menuLabel={`${s.name}: edit, delete`}
      menu={
        trashed
          ? []
          : [
              { label: 'Edit…', aria: `Edit ${s.name}`, onSelect: onEdit },
              {
                label: 'Delete…',
                aria: `Delete ${s.name}`,
                danger: true,
                onSelect: () => {
                  openClean(remove);
                  setRemoving(true);
                },
              },
            ]
      }
      extra={
        error || failed ? (
          <span className={error || s.last_status === 'failed' ? 'text-red' : 'text-tx3'}>
            {error ? errorMessage(error) : failed}
          </span>
        ) : null
      }
    >
      {removing ? (
        <Dialog
          title={`Delete “${s.name}”?`}
          onClose={() => setRemoving(false)}
          actions={
            <>
              <Button onClick={() => setRemoving(false)}>Keep</Button>
              <Button kind="danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
                Delete
              </Button>
            </>
          }
        >
          The schedule stops firing. What it created stays.
          {remove.error ? <ErrorLine className="mt-2">{errorMessage(remove.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </AutomationRow>
  );
}

/** A new schedule that runs a given runbook (the Runbooks tab's Schedule button, task 331). */
export function RunbookScheduleDialog({
  project,
  runbook,
  onClose,
}: {
  project: Project;
  runbook: Runbook;
  onClose: () => void;
}) {
  const tz = useOwnerTimeZone();
  return <ScheduleDialog project={project} schedule={null} tz={tz} onClose={onClose} preset={runbook} />;
}

/** The When choice that opens the cron field. */
const CRON = 'cron';

function ScheduleDialog({
  project,
  schedule,
  tz,
  onClose,
  preset,
}: {
  project: Project | null;
  schedule: Schedule | null;
  tz: string;
  onClose: () => void;
  preset?: Runbook;
}) {
  const qc = useQueryClient();
  const a: ScheduleAction | undefined =
    schedule?.action ?? (preset ? { kind: 'runbook', runbook_id: preset.id } : undefined);
  const [name, setName] = useState(schedule?.name ?? (preset ? preset.name : ''));
  const stored = schedule?.cron ?? (preset ? '0 9 1 * *' : '0 3 * * *');
  const [cronText, setCronText] = useState(stored);
  // "Every day at 03:00" as selects (VM-2768), or null while the cron expression itself is written.
  const [every, setEvery] = useState<CronForm | null>(() => cronFormOf(stored));
  const start = cronFormOf(stored);
  // Times nobody changed go back as they are stored (`@daily`, `mon`).
  const cron = !every ? cronText : start && cronOfForm(start) === cronOfForm(every) ? stored : cronOfForm(every);
  const [kind, setKind] = useState<Kind>(a?.kind ?? (project ? 'start_run' : 'inbox'));
  const [title, setTitle] = useState(a && 'title' in a ? a.title : '');
  const [text, setText] = useState(
    a?.kind === 'create_task' ? (a.description ?? '') : a?.kind === 'inbox' ? (a.context ?? '') : '',
  );
  const [priority, setPriority] = useState(a?.kind === 'create_task' ? (a.priority?.toString() ?? '') : '');
  const [mode, setMode] = useState(a?.kind === 'start_run' ? (a.mode ?? '') : 'test');
  const [runbookId, setRunbookId] = useState(a?.kind === 'runbook' ? a.runbook_id : '');
  const [values, setValues] = useState<Record<string, string>>(a?.kind === 'runbook' ? { ...(a.inputs ?? {}) } : {});
  const runbooks = useRunbooks(project, kind === 'runbook');
  const picked = runbooks.data?.find((r) => r.id === runbookId);
  const inputs = runbookInputs(picked, values);
  const cronError = every && !cron ? 'Pick a time.' : cronProblem(cron);
  const preview = cronError ? [] : nextCronTimes(cron, Date.now(), tz, 3);
  const action: ScheduleAction | null =
    kind === 'create_task'
      ? createTaskAction(title, text, priority)
      : kind === 'inbox'
        ? title.trim()
          ? { kind, title: title.trim(), ...(text.trim() ? { context: text.trim() } : {}) }
          : null
        : kind === 'start_run'
          ? { kind, ...(mode ? { mode: mode as 'dev' } : {}) }
          : kind === 'runbook'
            ? picked && !inputs.error
              ? { kind, runbook_id: runbookId, ...(inputs.value ? { inputs: inputs.value } : {}) }
              : null
            : kind === 'integration_smoke'
              ? { kind, ...(a?.kind === 'integration_smoke' && a.providers ? { providers: a.providers } : {}) }
              : { kind: 'event' };
  const missing = kind === 'runbook' ? (picked ? inputs.error : 'Pick the runbook.') : 'Give it a title.';
  const problems: FormProblem[] = [
    { field: 'name', text: name.trim() ? null : 'Give the schedule a name.' },
    { field: 'cron', text: cronError ? (every ? cronError : `Cron: ${cronError}.`) : null },
    { field: kind === 'runbook' ? (picked ? 'inputs' : 'runbook') : 'title', text: action ? null : missing },
  ].filter((p): p is FormProblem => p.text !== null);
  const { shown, form, attempt } = useFormProblems(problems);
  const errId = `${useId()}-err`;
  const bad = (field: string) => (shown?.field === field ? { 'aria-invalid': true, 'aria-describedby': errId } : {});
  const pickEvery = (v: string) => {
    if (v === CRON) {
      setCronText(cron);
      setEvery(null);
    } else setEvery({ ...(every ?? cronFormOf(cronText) ?? cronFormOf('0 3 * * *')!), every: v as Every });
  };
  const base = useBaseVersion(schedule?.version, true);
  const save = useMutation({
    mutationFn: async () => {
      const body = { name: name.trim(), cron: cron.trim(), action: action! };
      return schedule
        ? api.ops.patchSchedule({ params: { id: schedule.id }, body }, { ifVersion: base.version })
        : api.ops.createSchedule({ body: { ...body, ...(project ? { project: project.id } : {}) } });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['schedules'] });
      onClose();
    },
    onError: (err) => {
      base.failed(err);
      void qc.invalidateQueries({ queryKey: ['schedules'] });
    },
  });
  const kinds = (Object.keys(KIND_LABELS) as Kind[]).filter((k) =>
    project ? !GLOBAL_KINDS.includes(k) : !PROJECT_KINDS.includes(k),
  );
  const words = cronError ? null : cronInWords(cron);
  return (
    <Dialog
      title={schedule ? `Edit “${schedule.name}”` : 'New schedule'}
      size="wide"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={save.isPending} onClick={() => attempt(() => save.mutate())}>
            {schedule ? 'Save' : 'Add schedule'}
          </Button>
        </>
      }
    >
      <div {...form} className="flex flex-col gap-3 text-[12px] text-tx2">
        <label className="flex flex-col gap-1">
          Name
          <input
            value={name}
            data-field="name"
            {...bad('name')}
            maxLength={TEXT_LIMITS.name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Nightly test"
            className={INPUT}
          />
        </label>
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-end gap-2">
            <label className="flex min-w-[200px] flex-1 flex-col gap-1">
              When
              <select value={every?.every ?? CRON} onChange={(e) => pickEvery(e.target.value)} className={INPUT}>
                {EVERY.map((v) => (
                  <option key={v} value={v}>
                    {EVERY_LABELS[v]}
                  </option>
                ))}
                <option value={CRON}>Write a cron expression…</option>
              </select>
            </label>
            {every?.every === 'week' ? (
              <label className="flex min-w-[130px] flex-1 flex-col gap-1">
                On
                <select
                  value={every.weekday}
                  onChange={(e) => setEvery({ ...every, weekday: Number(e.target.value) })}
                  className={INPUT}
                >
                  {[1, 2, 3, 4, 5, 6, 0].map((d) => (
                    <option key={d} value={d}>
                      {WEEKDAYS[d]}
                    </option>
                  ))}
                </select>
              </label>
            ) : every?.every === 'month' ? (
              <label className="flex min-w-[110px] flex-1 flex-col gap-1">
                Day of the month
                <select
                  value={every.day}
                  onChange={(e) => setEvery({ ...every, day: Number(e.target.value) })}
                  className={INPUT}
                >
                  {Array.from({ length: 31 }, (_, i) => (
                    <option key={i + 1}>{i + 1}</option>
                  ))}
                </select>
              </label>
            ) : null}
            {every ? (
              <label className="flex w-[130px] flex-col gap-1">
                At
                <input
                  type="time"
                  value={every.time}
                  data-field="cron"
                  {...bad('cron')}
                  onChange={(e) => setEvery({ ...every, time: e.target.value })}
                  className={`${INPUT} font-mono`}
                />
              </label>
            ) : null}
          </div>
          {every ? null : (
            <label className="mt-2 flex flex-col gap-1">
              <span>
                Cron: minute hour day month weekday (<span className="font-mono whitespace-nowrap">0 6 * * mon</span>,{' '}
                <span className="font-mono whitespace-nowrap">*/30 * * * *</span>,{' '}
                <span className="font-mono">@hourly</span>)
              </span>
              <input
                value={cronText}
                data-field="cron"
                {...bad('cron')}
                onChange={(e) => setCronText(e.target.value)}
                className={`${INPUT} font-mono`}
              />
            </label>
          )}
          <span className={cronError ? 'text-yellow' : 'text-tx3'}>
            {cronError
              ? cronError
              : preview.length
                ? `${words ? `${words} · ` : ''}next: ${preview.map((t) => when(new Date(t).toISOString(), tz)).join(' · ')} (${tz})`
                : 'This expression never fires.'}
          </span>
          {every?.every === 'month' && every.day > 28 ? (
            <span className="text-tx3">{`Months without a day ${every.day} are skipped.`}</span>
          ) : null}
        </div>
        <label className="flex flex-col gap-1">
          Then
          <select value={kind} onChange={(e) => setKind(e.target.value as Kind)} className={INPUT}>
            {kinds.map((k) => (
              <option key={k} value={k}>
                {KIND_LABELS[k]}
              </option>
            ))}
          </select>
        </label>
        {kind === 'create_task' || kind === 'inbox' ? (
          <>
            <label className="flex flex-col gap-1">
              Title
              <input
                value={title}
                data-field="title"
                {...bad('title')}
                maxLength={300}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={kind === 'inbox' ? 'Weekly review' : 'Update dependencies'}
                className={INPUT}
              />
            </label>
            <label className="flex flex-col gap-1">
              {kind === 'inbox' ? 'Context (optional)' : 'Description (optional)'}
              <textarea value={text} rows={2} onChange={(e) => setText(e.target.value)} className={AREA} />
            </label>
            {kind === 'create_task' ? (
              <label className="flex max-w-[220px] flex-col gap-1">
                Priority
                <select value={priority} onChange={(e) => setPriority(e.target.value)} className={INPUT}>
                  <option value="">default</option>
                  {['0', '1', '2', '3'].map((p) => (
                    <option key={p}>{p}</option>
                  ))}
                </select>
              </label>
            ) : null}
          </>
        ) : kind === 'start_run' ? (
          <label className="flex max-w-[320px] flex-col gap-1">
            Mode
            <select value={mode} onChange={(e) => setMode(e.target.value)} className={INPUT}>
              <option value="">auto (merge → due test → dev)</option>
              {WORK_MODES.map((m) => (
                <option key={m}>{m}</option>
              ))}
            </select>
          </label>
        ) : kind === 'runbook' ? (
          <>
            <label className="flex max-w-[420px] flex-col gap-1">
              Runbook
              <select
                value={runbookId}
                data-field="runbook"
                {...bad('runbook')}
                onChange={(e) => setRunbookId(e.target.value)}
                disabled={!runbooks.data?.length}
                className={INPUT}
              >
                <option value="">
                  {runbooks.isPending ? 'Loading…' : runbooks.data?.length ? 'Pick one' : 'No runbooks yet'}
                </option>
                {(runbooks.data ?? []).map((r) => (
                  <option key={r.id} value={r.id}>
                    {`${r.name} (${r.policy === 'auto' ? 'runs' : 'asks first'})`}
                  </option>
                ))}
              </select>
            </label>
            {picked?.inputs.length ? (
              <fieldset className="flex flex-col gap-2">
                <legend className="mb-1">Inputs</legend>
                {picked.inputs.map((i) => (
                  <label key={i.name} className="flex flex-col gap-1">
                    <span>
                      <span className="font-mono text-tx">{i.name}</span>
                      {i.default === undefined ? <span className="text-tx3"> · required</span> : null}
                      {i.description ? <span className="text-tx3"> — {i.description}</span> : null}
                    </span>
                    <input
                      value={values[i.name] ?? ''}
                      {...(i.default === undefined && !values[i.name]?.trim()
                        ? { 'data-field': 'inputs', ...bad('inputs') }
                        : {})}
                      maxLength={2000}
                      onChange={(e) => setValues((v) => ({ ...v, [i.name]: e.target.value }))}
                      placeholder={i.default !== undefined ? `default: ${i.default || '(empty)'}` : 'value'}
                      aria-label={`Input ${i.name}`}
                      className={`${INPUT} font-mono`}
                    />
                  </label>
                ))}
              </fieldset>
            ) : picked ? (
              <p className="text-tx3">This runbook has no inputs.</p>
            ) : null}
            <p className="text-tx3">
              A runbook that asks first opens an inbox question — Run now, Skip, or ask again in 24 hours.
            </p>
          </>
        ) : kind === 'integration_smoke' ? (
          <p className="text-tx3">
            The master checks each cloud provider (GitHub, GitLab, Slack, …) with one read-only call, using the
            test-account tokens stored as <span className="font-mono">SMOKE_*</span> secrets. Providers without tokens
            are skipped and listed in one owner check; failures raise a health item.
          </p>
        ) : (
          <p className="text-tx3">
            Fires <span className="font-mono">schedule.fired</span> only — add an automation rule on it for a script or
            a webhook.
          </p>
        )}
        {!project ? (
          <p className="text-tx3">Global schedules can ask in the inbox, fire the event or run the live smoke tests.</p>
        ) : null}
        <FormMessage
          id={errId}
          problem={shown?.text}
          error={save.error ? saveErrorText(save.error, REOPEN_WAY) : null}
        />
      </div>
    </Dialog>
  );
}

/** The dialog's fields as a "create a task" action; `priority` '' = the default (VM-2577); null without a title. */
export function createTaskAction(title: string, description: string, priority: string): ScheduleAction | null {
  if (!title.trim()) return null;
  return {
    kind: 'create_task',
    title: title.trim(),
    ...(description.trim() ? { description: description.trim() } : {}),
    ...(priority ? { priority: Number(priority) } : {}),
  };
}

/**
 * The inputs a schedule sends for the picked runbook (task 460): the filled fields of its declared inputs (empty ones
 * fall back to the default when the runbook runs); an error names a required input left empty. Values of inputs the
 * runbook no longer has are dropped.
 */
export function runbookInputs(
  rb: Pick<Runbook, 'inputs'> | undefined,
  values: Readonly<Record<string, string>>,
): { value: Record<string, string> | undefined; error: string | null } {
  if (!rb) return { value: undefined, error: null };
  const out: Record<string, string> = {};
  const missing: string[] = [];
  for (const i of rb.inputs) {
    const v = values[i.name]?.trim() ?? '';
    if (v) out[i.name] = v;
    else if (i.default === undefined) missing.push(i.name);
  }
  if (missing.length) {
    return {
      value: undefined,
      error: `Fill the required input${missing.length > 1 ? 's' : ''} ${missing.join(', ')}.`,
    };
  }
  return { value: Object.keys(out).length ? out : undefined, error: null };
}
