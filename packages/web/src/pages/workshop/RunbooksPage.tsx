/**
 * Runbooks tab (task 331, SPEC §17.34, DESIGN `Workshop` → `RunbookCard`): the project's saved procedures with Run now
 * (asks for the inputs when it has any, then opens the chat), Schedule… (a schedule that runs it, ask-first unless the
 * runbook is auto), the ask | auto policy, the newest run and the schedules that run it; add, edit and delete.
 */
import { chatHref } from '../chats/ChatsPage.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  Node,
  Project,
  Run,
  Runbook,
  RunbookInput,
  RunbookTrigger,
  Schedule,
  ServiceReservation,
} from '@vibem/shared';
import { isTestNode, TEXT_LIMITS } from '@vibem/shared';
import { BookOpen, Play, Plus, X } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { REOPEN_WAY, saveErrorText, useBaseVersion } from '../../lib/baseVersion.js';
import { openClean } from '../../lib/openClean.js';
import { ago, fullTime } from '../../ui/format.js';
import { EmptyState, ErrorLine, faultProps, LoadError, Note, Pill } from '../../ui/kit.js';
import { RunbookScheduleDialog, cronInWords, schedulesKey } from '../automations/SchedulesSection.js';
import { AutomationRow, AutomationRows, AutomationSection, ROW_BUTTON } from '../automations/AutomationRow.js';
import { Button, Dialog, Segmented } from '../controls.js';
import { AREA, INPUT } from '../../ui/fields.js';
import { FormMessage } from '../../ui/FormMessage.js';
import { useFormProblems, type FormProblem } from '../../ui/formProblems.js';
import { useNodesQuery } from '../../ui/nodeDown.js';
import { useKitMode } from '../../ui/simple.js';
import { useMe } from '../../auth/AuthGate.js';
import { nodeOption, useReadyNodes } from '../board/StartRun.js';
import { NOT_ALLOWED } from '../settings/CheckAction.js';
import { inTrash } from '../ProjectTrash.js';

/**
 * One schedule on a runbook card: the cron in words, prefixed with the schedule's name when another schedule of the
 * runbook has the same timing (task 465), "(off)" when disabled.
 */
export function scheduleSummary(s: Schedule, all: readonly Schedule[]): string {
  const words = (x: Schedule) => cronInWords(x.cron) ?? x.cron;
  const twin = all.some((o) => o.id !== s.id && words(o) === words(s));
  return `${twin ? `${s.name}: ` : ''}${words(s)}${s.enabled ? '' : ' (off)'}`;
}

export const runbooksKey = (projectId: string) => ['projects', projectId, 'runbooks'] as const;

export function useRunbookList(projectId: string) {
  return useQuery({
    queryKey: runbooksKey(projectId),
    queryFn: async () =>
      (await api.ops.listRunbooks({ params: { id: projectId }, query: { limit: 200 } as never })).items as Runbook[],
  });
}

/** The project's schedules (those of runbooks among them). */
export function useProjectSchedules(projectId: string) {
  return useQuery({
    queryKey: schedulesKey(projectId),
    queryFn: async () =>
      (
        (await api.ops.listSchedules({ query: { limit: 200, project: projectId } as never })).items as Schedule[]
      ).filter((s) => s.project_id === projectId),
  });
}

/** The schedules that run this runbook. */
export function runbookSchedules(all: readonly Schedule[] | undefined, runbookId: string): Schedule[] {
  return (all ?? []).filter((s) => s.action.kind === 'runbook' && s.action.runbook_id === runbookId);
}

/** The empty state's text by project kind (VM-429): a workshop saves runbooks from chats, a product via its controller. */
export function runbooksEmptyText({ kind, status }: Pick<Project, 'kind' | 'status'>): string {
  const [what, how] =
    kind === 'workshop'
      ? [
          'A runbook is a procedure you want to repeat — “debloat the TV again after an update”.',
          'Ask the agent in a chat to save what it did as a runbook, or add one here.',
        ]
      : [
          'A runbook is a procedure you want to repeat on demand or on a schedule — “rotate the staging certificates”.',
          'Ask the controller to save one, or add one here.',
        ];
  // Nothing can be added in the trash (VM-3048).
  return inTrash({ status }) ? what : `${what} ${how}`;
}

export function RunbooksPage({
  project,
  primary = true,
}: {
  project: Project;
  /** + Runbook is the view's primary button (the workshop's Runbooks tab); not on the Automation tab (VM-1445). */
  primary?: boolean;
}) {
  const list = useRunbookList(project.id);
  const schedules = useProjectSchedules(project.id);
  const [editing, setEditing] = useState<Runbook | 'new' | null>(null);
  const items = list.data ?? [];
  const none = list.data?.length === 0;
  // The trash is read-only (VM-2997): nothing to add, run or change until the project is restored.
  const add = inTrash(project) ? null : (
    <Button kind={primary ? 'primary' : 'secondary'} onClick={() => setEditing('new')} label="Add runbook">
      <Plus size={14} aria-hidden="true" />
      <span>Runbook</span>
    </Button>
  );
  return (
    <AutomationSection
      id="Runbooks"
      title="Runbooks"
      count={items.length || undefined}
      empty={
        none && !primary ? (
          <>
            <span>No runbooks yet. {runbooksEmptyText(project)}</span>
            {add}
          </>
        ) : undefined
      }
      page={
        none && primary ? (
          <EmptyState title="No runbooks yet" action={add}>
            {runbooksEmptyText(project)}
          </EmptyState>
        ) : undefined
      }
      actions={none ? undefined : add}
      dialog={
        editing ? (
          <RunbookDialog
            project={project}
            runbook={editing === 'new' ? null : editing}
            onClose={() => setEditing(null)}
          />
        ) : null
      }
    >
      {list.error && !list.data ? (
        <LoadError
          what="the runbooks"
          error={list.error}
          retrying={list.isFetching}
          onRetry={() => void list.refetch()}
        />
      ) : list.isPending ? (
        <Note>Loading…</Note>
      ) : items.length === 0 ? null : (
        <AutomationRows label="Runbook list">
          {items.map((rb) => (
            <RunbookRow
              key={rb.id}
              project={project}
              runbook={rb}
              schedules={runbookSchedules(schedules.data, rb.id)}
              onEdit={() => setEditing(rb)}
            />
          ))}
        </AutomationRows>
      )}
    </AutomationSection>
  );
}

/** "ip (required), packages = com.tcl.ads". */
export function inputsText(inputs: readonly RunbookInput[]): string {
  return inputs.map((i) => (i.default === undefined ? `${i.name} (required)` : `${i.name} = ${i.default}`)).join(', ');
}

function RunbookRow({
  project,
  runbook: rb,
  schedules,
  onEdit,
}: {
  project: Project;
  runbook: Runbook;
  schedules: Schedule[];
  onEdit: () => void;
}) {
  const qc = useQueryClient();
  const [scheduling, setScheduling] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const done = () => void qc.invalidateQueries({ queryKey: runbooksKey(project.id) });
  const remove = useMutation({
    mutationFn: () => api.ops.deleteRunbook({ params: { id: rb.id } }),
    onSuccess: done,
  });
  const expert = useKitMode() !== 'simple';
  const reserved = expert ? reservationText(rb.requires.resources) : null;
  const needs = [...rb.requires.tools, ...rb.requires.devices];
  const details = [
    rb.inputs.length ? `Inputs ${inputsText(rb.inputs)}` : null,
    needs.length ? `Needs ${needs.join(', ')}` : null,
    reserved ? `Reserves ${reserved}` : null,
    rb.expected_result ? `Expect ${rb.expected_result}` : null,
  ].filter(Boolean);
  const trigger = [
    ...schedules.map((s) => scheduleSummary(s, schedules)),
    ...(rb.trigger ? [triggerText(rb.trigger)] : []),
  ];
  return (
    <AutomationRow
      label={`Runbook ${rb.name}`}
      icon={<BookOpen size={14} aria-hidden="true" />}
      name={<span title={rb.name}>{rb.name}</span>}
      summary={<span title={rb.prompt}>{rb.prompt.split('\n')[0]}</span>}
      trigger={
        trigger.length ? (
          <span title={schedules.map((s) => s.cron).join(' · ') || undefined}>{trigger.join(' · ')}</span>
        ) : (
          'on demand only'
        )
      }
      last={<RunbookLastRun project={project} runbook={rb} />}
      actions={<RunbookRunNow project={project} runbook={rb} row onError={setRunError} />}
      menuLabel={`${rb.name}: edit, schedule, delete`}
      menu={
        inTrash(project)
          ? []
          : [
              { label: 'Edit…', aria: `Edit ${rb.name}`, onSelect: onEdit },
              { label: 'Schedule…', aria: `Schedule ${rb.name}`, onSelect: () => setScheduling(true) },
              {
                label: 'Delete…',
                aria: `Delete ${rb.name}`,
                danger: true,
                onSelect: () => {
                  openClean(remove);
                  setRemoving(true);
                },
              },
            ]
      }
      extra={
        runError || details.length || schedules.length || rb.trigger ? (
          <span className="flex min-w-0 flex-col gap-1">
            {runError ? <span className="text-red">{runError}</span> : null}
            {details.length || schedules.length || rb.trigger ? (
              <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-tx3">
                {details.length ? <span className="min-w-0 break-words">{details.join(' · ')}</span> : null}
                {/* The policy only matters for scheduled or triggered runs (VM-429, VM-31). */}
                {schedules.length || rb.trigger ? (
                  <span className="flex items-center gap-2">
                    {schedules.length && rb.trigger
                      ? 'When scheduled or triggered'
                      : schedules.length
                        ? 'When scheduled'
                        : 'When triggered'}
                    <RunbookPolicy project={project} runbook={rb} />
                  </span>
                ) : null}
              </span>
            ) : null}
          </span>
        ) : null
      }
    >
      {scheduling ? (
        <RunbookScheduleDialog project={project} runbook={rb} onClose={() => setScheduling(false)} />
      ) : null}
      {removing ? (
        <Dialog
          title={`Delete “${rb.name}”?`}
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
          {schedules.length
            ? `Its ${schedules.length} schedule${schedules.length > 1 ? 's' : ''} will fail until you delete or change them. `
            : ''}
          Past chats and their summaries stay.
          {remove.error ? <ErrorLine className="mt-2">{errorMessage(remove.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </AutomationRow>
  );
}

/** "ended 3 days ago" (a link to its chat), "running now" or "never run". */
export function RunbookLastRun({ project, runbook: rb }: { project: Project; runbook: Runbook }) {
  if (!rb.last_run_id) return <>never run</>;
  return (
    <Link to={chatHref(project, rb.last_run_id)} className="whitespace-nowrap text-blue hover:underline">
      {rb.last_run_at ? <span title={fullTime(rb.last_run_at)}>{`ended ${ago(rb.last_run_at)}`}</span> : 'running now'}
    </Link>
  );
}

/**
 * Run now: asks for the inputs when the runbook has any, in expert mode also for the node (VM-2846), then opens the
 * chat it started. Not offered in the trash (VM-2997).
 */
export function RunbookRunNow({
  project,
  runbook: rb,
  row = false,
  onError,
}: {
  project: Project;
  runbook: Runbook;
  /** An Automation row's Run button (VM-1445): the icon alone on a phone. Else Run now in words. */
  row?: boolean;
  /** Keeps a row action's error below the row instead of inside its grid cell. */
  onError?: (message: string | null) => void;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [running, setRunning] = useState(false);
  const expert = useKitMode() !== 'simple';
  const run = useMutation({
    mutationFn: async ({ inputs, node }: { inputs: Record<string, string>; node: string }) =>
      (await api.ops.runRunbook({ params: { id: rb.id }, body: runbookRunBody(inputs, node) })) as Run,
    onSuccess: (r) => {
      onError?.(null);
      void qc.invalidateQueries({ queryKey: runbooksKey(project.id) });
      void qc.invalidateQueries({ queryKey: ['runs'] });
      void navigate(chatHref(project, r.id));
    },
    onError: (error) => onError?.(errorMessage(error)),
  });
  const start = () => {
    onError?.(null);
    return rb.inputs.length || expert ? setRunning(true) : run.mutate({ inputs: {}, node: '' });
  };
  if (inTrash(project)) return null;
  return (
    <>
      {row ? (
        <button
          type="button"
          disabled={run.isPending}
          onClick={start}
          aria-label={`Run ${rb.name} now`}
          className={ROW_BUTTON}
        >
          <Play size={12} aria-hidden="true" />
          <span className="max-md:sr-only">Run</span>
        </button>
      ) : (
        // A normal button everywhere: a view's main action is not a runbook (VM-2763).
        <Button disabled={run.isPending} onClick={start} label={`Run ${rb.name} now`}>
          <Play size={12} aria-hidden="true" /> Run now
        </Button>
      )}
      {run.error && !running && !row ? (
        <ErrorLine className="basis-full text-[12px]">{errorMessage(run.error)}</ErrorLine>
      ) : null}
      {running ? (
        <RunDialog
          runbook={rb}
          pending={run.isPending}
          error={run.error}
          onRun={(inputs, node) => run.mutate({ inputs, node })}
          onClose={() => {
            run.reset();
            setRunning(false);
          }}
        />
      ) : null}
    </>
  );
}

/** ask first | auto: what a scheduled run does; in the trash it only shows the choice (VM-2997). */
export function RunbookPolicy({ project, runbook: rb }: { project: Project; runbook: Runbook }) {
  const qc = useQueryClient();
  const policy = useMutation({
    mutationFn: (p: 'ask' | 'auto') =>
      api.ops.patchRunbook({ params: { id: rb.id }, body: { policy: p } }, { ifVersion: rb.version }),
    onSuccess: () => qc.invalidateQueries({ queryKey: runbooksKey(project.id) }),
  });
  return (
    <>
      <Segmented
        label={`${rb.name}: when scheduled`}
        value={rb.policy}
        options={['ask', 'auto'] as const}
        labels={{ ask: 'ask first', auto: 'auto' }}
        disabled={inTrash(project)}
        saving={policy.isPending}
        onChange={(p) => policy.mutate(p)}
      />
      {policy.error ? (
        <span role="alert" className="text-[12px] text-red">
          {errorMessage(policy.error)}
        </span>
      ) : null}
    </>
  );
}

/** `POST /runbooks/:id/run`: what was left out is the master's choice. */
export function runbookRunBody(inputs: Record<string, string>, node: string) {
  return { ...(Object.keys(inputs).length ? { inputs } : {}), ...(node ? { node } : {}) };
}

export function RunDialog({
  runbook: rb,
  pending,
  error,
  onRun,
  onClose,
}: {
  runbook: Runbook;
  pending: boolean;
  error: unknown;
  onRun: (inputs: Record<string, string>, node: string) => void;
  onClose: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [node, setNode] = useState('');
  const expert = useKitMode() !== 'simple';
  const nodes = useReadyNodes(expert);
  const refused = useRunbookRefusal();
  const missing = rb.inputs.filter((i) => i.default === undefined && !values[i.name]?.trim()).map((i) => i.name);
  const { shown, form, attempt } = useFormProblems(
    missing.length ? [{ field: missing[0]!, text: `Fill ${missing.join(', ')}.` }] : [],
  );
  const errId = `${useId()}-err`;
  const inputs = Object.fromEntries(
    Object.entries(values)
      .map(([k, v]) => [k, v.trim()] as const)
      .filter(([, v]) => v !== ''),
  );
  return (
    <Dialog
      title={`Run “${rb.name}”`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind="primary"
            disabled={pending || refused !== null}
            onClick={() => attempt(() => onRun(inputs, node))}
          >
            <Play size={13} aria-hidden="true" /> Run now
          </Button>
        </>
      }
    >
      <div {...form} className="flex flex-col gap-3 text-[12px] text-tx2">
        {rb.inputs.map((i) => (
          <label key={i.name} className="flex flex-col gap-1">
            <span>
              <span className="font-mono text-tx">{i.name}</span>
              {i.default === undefined ? <span className="text-tx3"> · required</span> : null}
              {i.description ? <span className="text-tx3"> — {i.description}</span> : null}
            </span>
            <input
              value={values[i.name] ?? ''}
              data-field={i.name}
              {...(shown?.field === i.name ? { 'aria-invalid': true, 'aria-describedby': errId } : {})}
              maxLength={2000}
              onChange={(e) => setValues((v) => ({ ...v, [i.name]: e.target.value }))}
              placeholder={i.default !== undefined ? `default: ${i.default || '(empty)'}` : 'value'}
              aria-label={`Input ${i.name}`}
              className={`${INPUT} font-mono`}
            />
          </label>
        ))}
        {expert ? (
          <label className="flex flex-col gap-1">
            Node
            <select value={node} onChange={(e) => setNode(e.target.value)} className={INPUT}>
              <option value="">
                {nodes.isPending ? 'Any node (loading the list…)' : 'Any node (the master picks one with room)'}
              </option>
              {(nodes.data ?? []).map((n) => (
                <option key={n.id} value={n.id}>
                  {`${nodeOption(n, '')}${canHold(n, rb.requires.resources ?? {}) ? '' : ' · too small for what it reserves'}`}
                </option>
              ))}
            </select>
            {nodes.error && !nodes.data ? (
              <span className="text-red">{`The nodes could not be loaded: ${errorMessage(nodes.error)}`}</span>
            ) : null}
          </label>
        ) : null}
        {refused ? <p>{refused}</p> : null}
        <p className="text-tx3">It opens a chat with the steps; you can follow and answer it there.</p>
        <FormMessage id={errId} problem={shown?.text} error={error ? errorMessage(error) : null} />
      </div>
    </Dialog>
  );
}

export type InputRow = { name: string; default: string; hasDefault: boolean; description: string };

const INPUT_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const PLACEHOLDER = /\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g;

/** `when TCL TV comes online` — a runbook's trigger in words (task VM-31). */
export function triggerText(trigger: RunbookTrigger): string {
  return `when ${trigger.device} comes online`;
}

/** A trigger needs a default for every input: nobody is there to give its value (task VM-31). */
export function runbookTriggerProblem(device: string, rows: readonly InputRow[]): string | null {
  if (!device.trim()) return null;
  const missing = rows.filter((r) => !r.hasDefault && r.name.trim()).map((r) => r.name.trim());
  return missing.length ? `A device trigger needs a default for every input (${missing.join(', ')}).` : null;
}

/** Problems of the runbook form, in the order they are shown (mirrors the master's checks, task 460). */
export function runbookFormProblems(
  name: string,
  steps: string,
  rows: readonly InputRow[],
  device = '',
): FormProblem[] {
  const names = rows.map((r) => r.name.trim());
  const bad = names.find((n) => !INPUT_NAME.test(n));
  const undeclared = [...new Set([...steps.matchAll(PLACEHOLDER)].map((m) => m[1]!))].filter((n) => !names.includes(n));
  return [
    { field: 'name', text: name.trim() ? null : 'Give the runbook a name.' },
    { field: 'steps', text: steps.trim() ? null : 'Write the steps.' },
    {
      field: 'inputs',
      text:
        bad !== undefined
          ? `Input “${bad}”: lower-case letters, digits and _, starting with a letter.`
          : new Set(names).size !== names.length
            ? 'Input names must be unique.'
            : null,
    },
    {
      field: 'steps',
      text: undeclared.length
        ? `The steps use ${undeclared.map((n) => `{{${n}}}`).join(', ')} — add it as an input.`
        : null,
    },
    { field: 'device', text: runbookTriggerProblem(device, rows) },
  ].filter((p): p is FormProblem => p.text !== null);
}

/** Why the reader may not change or run runbooks; null when they may (the master has the last word). */
function useRunbookRefusal(): string | null {
  const me = useMe().data;
  return me && me.scope !== 'owner' ? NOT_ALLOWED : null;
}

/** The typed amounts of More options; empty = nothing reserved. */
export type ReserveForm = { memory_mb: string; cpus: string; pids: string };

const RESERVE_FIELDS = [
  { key: 'memory_mb', label: 'Memory, MB', placeholder: '6144', max: 1_048_576, whole: true },
  { key: 'cpus', label: 'CPUs', placeholder: '2', max: 1024, whole: false },
  { key: 'pids', label: 'Processes', placeholder: '4096', max: 1_048_576, whole: true },
] as const;

export const reserveForm = (r: ServiceReservation | undefined): ReserveForm => ({
  memory_mb: r?.memory_mb ? String(r.memory_mb) : '',
  cpus: r?.cpus ? String(r.cpus) : '',
  pids: r?.pids ? String(r.pids) : '',
});

/** The first amount the master would refuse. */
export function reserveProblem(form: ReserveForm): { field: string; text: string } | null {
  for (const f of RESERVE_FIELDS) {
    const text = form[f.key].trim();
    const ok = (f.whole ? /^\d+$/ : /^\d+(\.\d+)?$/).test(text) && Number(text) <= f.max;
    if (text && !ok) {
      return { field: f.key, text: `${f.label}: a ${f.whole ? 'whole number' : 'number'} from 0 to ${f.max}.` };
    }
  }
  return null;
}

/** What the form reserves; null = nothing. */
export function reservationOf(form: ReserveForm): ServiceReservation | null {
  const out: ServiceReservation = {};
  for (const { key } of RESERVE_FIELDS) if (Number(form[key].trim()) > 0) out[key] = Number(form[key].trim());
  return Object.keys(out).length ? out : null;
}

/** `6144 MB, 2 CPUs, 4096 processes`, or null when nothing is reserved. */
export function reservationText(r: ServiceReservation | null | undefined): string | null {
  const parts = [
    r?.memory_mb ? `${r.memory_mb} MB` : null,
    r?.cpus ? `${r.cpus} ${r.cpus === 1 ? 'CPU' : 'CPUs'}` : null,
    r?.pids ? `${r.pids} processes` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

type NodeSize = Pick<Node, 'name'> & { effective_resources?: Pick<Node['effective_resources'], 'allocatable'> };

/** Whether the node could hold all of it when empty; an amount the node did not report is no refusal. */
export function canHold(n: NodeSize, r: ServiceReservation): boolean {
  const has = n.effective_resources?.allocatable;
  return RESERVE_FIELDS.every(({ key }) => (r[key] ?? 0) <= (has?.[key] ?? Infinity));
}

/** The warning when no node could hold the reservation even when empty; null when one can or none is known. */
export function reservationWarning(
  r: ServiceReservation | null,
  nodes: readonly NodeSize[] | undefined,
): string | null {
  if (!r || !nodes?.length || nodes.some((n) => canHold(n, r))) return null;
  const sizes = nodes.slice(0, 4).map((n) => {
    const has = n.effective_resources!.allocatable;
    const asked = Object.fromEntries(RESERVE_FIELDS.filter((f) => r[f.key]).map((f) => [f.key, has[f.key] ?? 0]));
    return `${n.name} has ${reservationText(asked) ?? 'none of it'}`;
  });
  const more = nodes.length > 4 ? `; ${nodes.length - 4} more are too small too` : '';
  return `No node can hold this, so the runbook would not start: ${sizes.join('; ')}${more}.`;
}

/** Runbook dialog › More options (VM-2846, expert mode): what the test services its run starts need. */
export function ReserveFields({
  value,
  onChange,
  problem,
  errId,
  initiallyOpen = false,
}: {
  value: ReserveForm;
  onChange: (v: ReserveForm) => void;
  /** The field shown as wrong: the fold opens with it. */
  problem: string | null;
  errId: string;
  initiallyOpen?: boolean;
}): ReactNode {
  const [open, setOpen] = useState(initiallyOpen);
  const nodes = useNodesQuery();
  const warning = reserveProblem(value)
    ? null
    : reservationWarning(
        reservationOf(value),
        nodes.data?.filter((n) => !isTestNode(n)),
      );
  return (
    <details className="group" open={open || problem !== null} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="inline-flex min-h-8 cursor-pointer items-center gap-1 text-tx2 hover:text-tx max-md:min-h-11">
        <span aria-hidden className="inline-block transition-transform group-open:rotate-90">
          ›
        </span>
        More options
      </summary>
      <fieldset className="mt-1 flex min-w-0 flex-col gap-2">
        <legend className="mb-1">
          Reserve for the test services it starts, on top of the run itself (empty = none)
        </legend>
        <div className="grid min-w-0 grid-cols-3 gap-2 max-md:grid-cols-1">
          {RESERVE_FIELDS.map((f) => (
            <label key={f.key} className="flex min-w-0 flex-col gap-1">
              {f.label}
              <input
                value={value[f.key]}
                data-field={f.key}
                inputMode={f.whole ? 'numeric' : 'decimal'}
                {...(problem === f.key ? { 'aria-invalid': true, 'aria-describedby': errId } : {})}
                onChange={(e) => onChange({ ...value, [f.key]: e.target.value })}
                placeholder={f.placeholder}
                className={INPUT}
              />
            </label>
          ))}
        </div>
        {warning ? (
          <p role="status" className="break-words text-yellow">
            {warning}
          </p>
        ) : null}
        {nodes.error && !nodes.data && reservationOf(value) ? (
          <p className="text-tx3">The nodes could not be loaded, so it is not checked whether one can hold this.</p>
        ) : null}
      </fieldset>
    </details>
  );
}

export function RunbookDialog({
  project,
  runbook,
  onClose,
}: {
  project: Project;
  runbook: Runbook | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState(runbook?.name ?? '');
  const [steps, setSteps] = useState(runbook?.prompt ?? '');
  const [rows, setRows] = useState<InputRow[]>(
    (runbook?.inputs ?? []).map((i) => ({
      name: i.name,
      default: i.default ?? '',
      hasDefault: i.default !== undefined,
      description: i.description ?? '',
    })),
  );
  const [needs, setNeeds] = useState(runbook?.requires.tools.join(', ') ?? '');
  const [expect, setExpect] = useState(runbook?.expected_result ?? '');
  const [device, setDevice] = useState(runbook?.trigger?.device ?? '');
  // Simple mode does not show the reservation: it is left out of the save, so the stored one stays.
  const expert = useKitMode() !== 'simple';
  const refused = useRunbookRefusal();
  const [reserve, setReserve] = useState(() => reserveForm(runbook?.requires.resources));
  const reserveWrong = expert ? reserveProblem(reserve) : null;
  const { shown, form, attempt } = useFormProblems([
    ...runbookFormProblems(name, steps, rows, device),
    ...(reserveWrong ? [reserveWrong] : []),
  ]);
  const errId = `${useId()}-err`;
  const bad = (field: string) => (shown?.field === field ? { 'aria-invalid': true, 'aria-describedby': errId } : {});
  const base = useBaseVersion(runbook?.version, true);
  const save = useMutation({
    mutationFn: async () => {
      const body = {
        name: name.trim(),
        prompt: steps,
        inputs: rows.map((r) => ({
          name: r.name.trim(),
          ...(r.hasDefault ? { default: r.default } : {}),
          ...(r.description.trim() ? { description: r.description.trim() } : {}),
        })),
        requires: {
          tools: needs
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean),
          devices: runbook?.requires.devices ?? [],
          ...(expert ? { resources: reservationOf(reserve) } : {}),
        },
        expected_result: expect.trim(),
        ...(device.trim()
          ? { trigger: { kind: 'device_online' as const, device: device.trim() } }
          : runbook?.trigger
            ? { trigger: null }
            : {}),
      };
      return runbook
        ? api.ops.patchRunbook({ params: { id: runbook.id }, body }, { ifVersion: base.version })
        : api.ops.createRunbook({ params: { id: project.id }, body });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: runbooksKey(project.id) });
      onClose();
    },
    onError: (err) => {
      base.failed(err);
      void qc.invalidateQueries({ queryKey: runbooksKey(project.id) });
    },
  });
  const setRow = (i: number, patch: Partial<InputRow>) =>
    setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <Dialog
      title={runbook ? `Edit “${runbook.name}”` : 'New runbook'}
      size="wide"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind="primary"
            disabled={save.isPending || refused !== null}
            onClick={() => attempt(() => save.mutate())}
          >
            {runbook ? 'Save' : 'Add runbook'}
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
            {...faultProps(save.error, 'name', errId)}
            {...bad('name')}
            maxLength={TEXT_LIMITS.name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Re-apply debloat"
            className={INPUT}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span>
            Steps — what the agent should do; <span className="font-mono">{'{{name}}'}</span> is replaced by an input
          </span>
          <textarea
            value={steps}
            data-field="steps"
            {...faultProps(save.error, 'prompt', errId)}
            {...bad('steps')}
            rows={5}
            onChange={(e) => setSteps(e.target.value)}
            placeholder={'Connect to the TV at {{ip}} with adb.\nUninstall the packages in debloat.txt.\nReboot.'}
            className={`${AREA} min-h-[110px] font-mono`}
          />
        </label>
        <fieldset className="flex min-w-0 flex-col gap-2">
          <legend className="mb-1">Inputs</legend>
          {rows.map((r, i) => (
            <div
              key={i}
              className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.5fr)_auto] items-center gap-2 max-md:grid-cols-[minmax(0,1fr)_auto]"
            >
              <input
                value={r.name}
                data-field="inputs"
                {...bad('inputs')}
                onChange={(e) => setRow(i, { name: e.target.value })}
                placeholder="name"
                aria-label={`Input ${i + 1} name`}
                className={`${INPUT} font-mono`}
              />
              <input
                value={r.default}
                onChange={(e) => setRow(i, { default: e.target.value, hasDefault: e.target.value !== '' })}
                placeholder="default (empty = required)"
                aria-label={`Input ${i + 1} default`}
                className={`${INPUT} font-mono max-md:order-3 max-md:col-span-2`}
              />
              <input
                value={r.description}
                onChange={(e) => setRow(i, { description: e.target.value })}
                placeholder="description"
                aria-label={`Input ${i + 1} description`}
                className={`${INPUT} max-md:order-4 max-md:col-span-2`}
              />
              <Button
                square
                label={`Remove input ${i + 1}`}
                onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}
              >
                <X size={13} aria-hidden="true" />
              </Button>
            </div>
          ))}
          <span>
            <Button
              onClick={() => setRows((rs) => [...rs, { name: '', default: '', hasDefault: false, description: '' }])}
            >
              <Plus size={13} aria-hidden="true" /> Input
            </Button>
          </span>
        </fieldset>
        <label className="flex flex-col gap-1">
          Needs (tools, comma-separated)
          <input
            value={needs}
            {...faultProps(save.error, 'requires', errId)}
            onChange={(e) => setNeeds(e.target.value)}
            placeholder="adb"
            className={INPUT}
          />
        </label>
        <label className="flex flex-col gap-1">
          Expected result
          <input
            value={expect}
            {...faultProps(save.error, 'expected_result', errId)}
            maxLength={4000}
            onChange={(e) => setExpect(e.target.value)}
            placeholder="No ad apps left after the reboot"
            className={INPUT}
          />
        </label>
        <label className="flex flex-col gap-1">
          Run when this device comes online (its label, name or vendor:product; empty = never)
          <input
            value={device}
            data-field="device"
            {...faultProps(save.error, 'trigger', errId)}
            {...bad('device')}
            maxLength={100}
            onChange={(e) => setDevice(e.target.value)}
            placeholder="TCL TV"
            className={INPUT}
          />
        </label>
        {expert ? (
          <ReserveFields
            value={reserve}
            onChange={setReserve}
            problem={RESERVE_FIELDS.find((f) => f.key === shown?.field)?.key ?? null}
            errId={errId}
            initiallyOpen={reservationOf(reserve) !== null}
          />
        ) : null}
        {refused ? <p>{refused}</p> : null}
        {runbook?.requires.devices.length ? (
          <p className="text-tx3">
            Devices: <Pill tone="teal">{runbook.requires.devices.join(', ')}</Pill>
          </p>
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
