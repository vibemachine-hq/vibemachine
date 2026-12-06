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
  type Environment,
  type Project,
  type Runbook,
  type Schedule,
  type ScheduleAction,
} from '@vibem/shared';
import { Pencil, Play, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { useEventListener } from '../../lib/events.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, Note, StatusPill } from '../../ui/kit.js';
import { AREA, Button, Dialog, INPUT, Toggle } from '../controls.js';
import { envKey } from '../environments/EnvironmentsSection.js';

export const schedulesKey = (projectId: string | null) => ['schedules', projectId ?? 'global'] as const;
const TZ_KEY = ['config', 'effective', 'timezone'] as const;

type Kind = ScheduleAction['kind'];
const KIND_LABELS: Record<Kind, string> = {
  create_task: 'Create a task',
  inbox: 'Ask in the inbox',
  start_run: 'Start a run',
  deploy: 'Deploy',
  runbook: 'Run a runbook (asks first unless the runbook is auto)',
  event: 'Only fire the event (for automation rules)',
  integration_smoke: 'Live smoke tests of cloud integrations',
};
/** Kinds only a global schedule may have. */
const GLOBAL_KINDS: readonly Kind[] = ['integration_smoke'];
const PROJECT_KINDS: readonly Kind[] = ['create_task', 'start_run', 'deploy', 'runbook'];

/** "start a test run", "create task “Update deps”", "run runbook “Debloat TV”" (with its name when known). */
export function scheduleActionText(a: ScheduleAction, runbookName?: string): string {
  switch (a.kind) {
    case 'create_task':
      return `create task “${a.title}”`;
    case 'inbox':
      return `ask in the inbox “${a.title}”`;
    case 'start_run':
      return a.mode ? `start a ${a.mode} run` : 'start a run (scheduler picks the mode)';
    case 'deploy':
      return `deploy ${a.environment}`;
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
  const e = expr.trim().toLowerCase();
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
  if (d === '*') return `every ${WEEKDAYS[Number(wd) % 7]} at ${time}`;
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
  return q.data ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC';
}

const when = (iso: string, tz: string) =>
  new Date(iso).toLocaleString(undefined, {
    timeZone: tz,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });

export function SchedulesSection({ project }: { project: Project | null }) {
  const qc = useQueryClient();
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
  useEventListener((e) => {
    if (e.type.startsWith('schedule.')) void qc.invalidateQueries({ queryKey: ['schedules'] });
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
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Schedules">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-[15px] font-semibold">Schedules</h2>
        <span className="text-[12px] text-tx3">
          {`${items.length} schedule${items.length === 1 ? '' : 's'} · times in ${tz}`}
        </span>
        <span className="ml-auto">
          <Button onClick={() => setEditing('new')} label="Add schedule">
            <Plus size={14} aria-hidden="true" />
            <span>Schedule</span>
          </Button>
        </span>
      </div>
      {list.error ? (
        <Note tone="red">{errorMessage(list.error)}</Note>
      ) : list.isPending ? (
        <Note>Loading…</Note>
      ) : items.length === 0 ? (
        <Card>
          <p className="px-4 py-5 text-[13px] text-tx2">
            No schedules yet. A schedule acts at set times —{' '}
            <span className="text-tx">every night at 3, start a test run</span>;{' '}
            <span className="text-tx">every Monday, create a task to update dependencies</span>.
          </p>
        </Card>
      ) : (
        <Card className="min-w-0">
          <ul className="flex flex-col divide-y divide-bd" aria-label="Schedule list">
            {items.map((s) => (
              <ScheduleRow
                key={s.id}
                schedule={s}
                tz={tz}
                runbookName={runbookName(s.action)}
                onEdit={() => setEditing(s)}
              />
            ))}
          </ul>
        </Card>
      )}
      {editing ? (
        <ScheduleDialog
          project={project}
          schedule={editing === 'new' ? null : editing}
          tz={tz}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </section>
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
  runbookName,
  onEdit,
}: {
  schedule: Schedule;
  tz: string;
  runbookName: string | undefined;
  onEdit: () => void;
}) {
  const qc = useQueryClient();
  const [removing, setRemoving] = useState(false);
  const done = () => void qc.invalidateQueries({ queryKey: ['schedules'] });
  const toggle = useMutation({
    mutationFn: () =>
      api.ops.patchSchedule({ params: { id: s.id }, body: { enabled: !s.enabled } }, { ifVersion: s.version }),
    onSuccess: done,
  });
  const run = useMutation({ mutationFn: () => api.ops.runSchedule({ params: { id: s.id } }), onSuccess: done });
  const remove = useMutation({ mutationFn: () => api.ops.deleteSchedule({ params: { id: s.id } }), onSuccess: done });
  const words = cronInWords(s.cron);
  const error = toggle.error ?? run.error;
  return (
    <li className="flex flex-col gap-1 px-4 py-2.5 text-[13px]">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <Toggle
          on={s.enabled}
          disabled={toggle.isPending}
          onChange={() => toggle.mutate()}
          label={`${s.name} enabled`}
        />
        <span className="min-w-0 flex-1 font-[600] break-words md:truncate" title={s.name}>
          {s.name}
        </span>
        {/* Phones: the buttons get a row of their own, the name is never cut (VM-426). */}
        <span className="flex shrink-0 gap-1 max-md:basis-full max-md:justify-end">
          <Button onClick={() => run.mutate()} disabled={run.isPending} label={`Run ${s.name} now`} square>
            <Play size={13} aria-hidden="true" />
          </Button>
          <Button onClick={onEdit} label={`Edit ${s.name}`} square>
            <Pencil size={13} aria-hidden="true" />
          </Button>
          <Button onClick={() => setRemoving(true)} label={`Delete ${s.name}`} square>
            <Trash2 size={13} aria-hidden="true" />
          </Button>
        </span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-tx2">
        <span className="font-mono text-tx" title={words ?? undefined}>
          {s.cron}
        </span>
        {words ? <span className="text-tx3">{words}</span> : null}
        <span className="min-w-0 break-words">→ {scheduleActionText(s.action, runbookName)}</span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-tx3">
        <span>{s.enabled ? (s.next_run_at ? `next ${when(s.next_run_at, tz)}` : 'never fires') : 'disabled'}</span>
        {s.last_run_at ? (
          <span className="inline-flex items-center gap-1.5">
            last <StatusPill status={s.last_status ?? 'succeeded'} />
            <span title={fullTime(s.last_run_at)}>{ago(s.last_run_at)}</span>
          </span>
        ) : (
          <span>never ran</span>
        )}
      </div>
      {s.last_status === 'failed' || s.last_status === 'skipped' ? (
        <p className={`text-[12px] break-words ${s.last_status === 'failed' ? 'text-red' : 'text-tx3'}`}>
          {s.last_error}
        </p>
      ) : null}
      {error ? <p className="text-[12px] text-red">{errorMessage(error)}</p> : null}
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
          {remove.error ? <p className="mt-2 text-red">{errorMessage(remove.error)}</p> : null}
        </Dialog>
      ) : null}
    </li>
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
  const [cron, setCron] = useState(schedule?.cron ?? (preset ? '0 9 1 * *' : '0 3 * * *'));
  const [kind, setKind] = useState<Kind>(a?.kind ?? (project ? 'start_run' : 'inbox'));
  const [title, setTitle] = useState(a && 'title' in a ? a.title : '');
  const [text, setText] = useState(
    a?.kind === 'create_task' ? (a.description ?? '') : a?.kind === 'inbox' ? (a.context ?? '') : '',
  );
  const [mode, setMode] = useState(a?.kind === 'start_run' ? (a.mode ?? '') : 'test');
  const [env, setEnv] = useState(a?.kind === 'deploy' ? a.environment : '');
  const [runbookId, setRunbookId] = useState(a?.kind === 'runbook' ? a.runbook_id : '');
  const [values, setValues] = useState<Record<string, string>>(a?.kind === 'runbook' ? { ...(a.inputs ?? {}) } : {});
  const runbooks = useRunbooks(project, kind === 'runbook');
  const picked = runbooks.data?.find((r) => r.id === runbookId);
  const inputs = runbookInputs(picked, values);
  const envs = useQuery({
    queryKey: envKey(project?.id ?? ''),
    queryFn: async () =>
      (await api.ops.listEnvironments({ params: { id: project!.id }, query: { limit: 100 } as never }))
        .items as Environment[],
    enabled: Boolean(project) && kind === 'deploy',
  });
  const cronError = cronProblem(cron);
  const preview = cronError ? [] : nextCronTimes(cron, Date.now(), tz, 3);
  const action: ScheduleAction | null =
    kind === 'create_task'
      ? title.trim()
        ? { kind, title: title.trim(), ...(text.trim() ? { description: text.trim() } : {}) }
        : null
      : kind === 'inbox'
        ? title.trim()
          ? { kind, title: title.trim(), ...(text.trim() ? { context: text.trim() } : {}) }
          : null
        : kind === 'start_run'
          ? { kind, ...(mode ? { mode: mode as 'dev' } : {}) }
          : kind === 'deploy'
            ? env
              ? { kind, environment: env }
              : null
            : kind === 'runbook'
              ? picked && !inputs.error
                ? { kind, runbook_id: runbookId, ...(inputs.value ? { inputs: inputs.value } : {}) }
                : null
              : kind === 'integration_smoke'
                ? { kind, ...(a?.kind === 'integration_smoke' && a.providers ? { providers: a.providers } : {}) }
                : { kind: 'event' };
  const problem = !name.trim()
    ? 'Give the schedule a name.'
    : cronError
      ? `Cron: ${cronError}.`
      : !action
        ? kind === 'deploy'
          ? 'Pick the environment to deploy.'
          : kind === 'runbook'
            ? picked
              ? inputs.error
              : 'Pick the runbook.'
            : 'Give it a title.'
        : null;
  const save = useMutation({
    mutationFn: async () => {
      const body = { name: name.trim(), cron: cron.trim(), action: action! };
      return schedule
        ? api.ops.patchSchedule({ params: { id: schedule.id }, body }, { ifVersion: schedule.version })
        : api.ops.createSchedule({ body: { ...body, ...(project ? { project: project.id } : {}) } });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['schedules'] });
      onClose();
    },
  });
  const kinds = (Object.keys(KIND_LABELS) as Kind[]).filter((k) =>
    project ? !GLOBAL_KINDS.includes(k) : !PROJECT_KINDS.includes(k),
  );
  const words = cronError ? null : cronInWords(cron);
  return (
    <Dialog
      title={schedule ? `Edit “${schedule.name}”` : 'New schedule'}
      wide
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={save.isPending || problem !== null} onClick={() => save.mutate()}>
            {schedule ? 'Save' : 'Add schedule'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-[12px] text-tx2">
        <label className="flex flex-col gap-1">
          Name
          <input
            value={name}
            maxLength={200}
            onChange={(e) => setName(e.target.value)}
            placeholder="Nightly test"
            className={INPUT}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span>
            When — cron: minute hour day month weekday (<span className="font-mono">0 3 * * *</span> = every night at 3,{' '}
            <span className="font-mono">0 6 * * mon</span>, <span className="font-mono">@weekly</span>)
          </span>
          <input value={cron} onChange={(e) => setCron(e.target.value)} className={`${INPUT} font-mono`} />
          <span className={cronError ? 'text-yellow' : 'text-tx3'}>
            {cronError
              ? cronError
              : preview.length
                ? `${words ? `${words} · ` : ''}next: ${preview.map((t) => when(new Date(t).toISOString(), tz)).join(' · ')} (${tz})`
                : 'This expression never fires.'}
          </span>
        </label>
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
        ) : kind === 'deploy' ? (
          <label className="flex max-w-[320px] flex-col gap-1">
            Environment
            <select
              value={env}
              onChange={(e) => setEnv(e.target.value)}
              disabled={!envs.data?.length}
              className={`${INPUT} font-mono`}
            >
              <option value="">
                {envs.isPending ? 'Loading…' : envs.data?.length ? 'Pick one' : 'No environments yet'}
              </option>
              {(envs.data ?? []).map((e) => (
                <option key={e.id}>{e.name}</option>
              ))}
            </select>
          </label>
        ) : kind === 'runbook' ? (
          <>
            <label className="flex max-w-[420px] flex-col gap-1">
              Runbook
              <select
                value={runbookId}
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
            The master checks each cloud provider (GitHub, GitLab, Slack, Gemini, …) with one read-only call, using the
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
        {problem ? (
          <p className="text-yellow">{problem}</p>
        ) : save.error ? (
          <p className="text-red">{errorMessage(save.error)}</p>
        ) : null}
      </div>
    </Dialog>
  );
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
