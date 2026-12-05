/**
 * Runbooks tab (task 331, SPEC §17.34, DESIGN `Workshop` → `RunbookCard`): the project's saved procedures with Run now
 * (asks for the inputs when it has any, then opens the chat), Schedule… (a schedule that runs it, ask-first unless the
 * runbook is auto), the ask | auto policy, the newest run and the schedules that run it; add, edit and delete.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Project, Run, Runbook, RunbookInput, RunbookTrigger, Schedule } from '@vibem/shared';
import { CalendarClock, Pencil, Play, Plus, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { useEventListener } from '../../lib/events.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, EmptyState, Note, Pill } from '../../ui/kit.js';
import { RunbookScheduleDialog, cronInWords, schedulesKey } from '../automations/SchedulesSection.js';
import { Button, Dialog, Segmented } from '../controls.js';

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

/** Keeps runbook and schedule lists fresh on their events. */
export function useRunbookEvents(projectId: string) {
  const qc = useQueryClient();
  useEventListener((e) => {
    if (e.type.startsWith('runbook.')) void qc.invalidateQueries({ queryKey: runbooksKey(projectId) });
    if (e.type.startsWith('schedule.')) void qc.invalidateQueries({ queryKey: ['schedules'] });
  });
}

const INPUT = 'h-10 w-full rounded-md border border-bd bg-bg px-3 text-[13px] text-tx placeholder:text-tx3';
const AREA = 'w-full resize-y rounded-md border border-bd bg-bg px-3 py-2 text-[13px] text-tx placeholder:text-tx3';

/** The empty state's text by project kind (VM-429): a workshop saves runbooks from chats, a product via its controller. */
export function runbooksEmptyText(kind: Project['kind']): string {
  return kind === 'workshop'
    ? 'A runbook is a procedure you want to repeat — “debloat the TV again after an update”. Ask the agent in a chat to save what it did as a runbook, or add one here.'
    : 'A runbook is a procedure you want to repeat on demand or on a schedule — “rotate the staging certificates”. Ask the controller to save one, or add one here.';
}

export function RunbooksPage({ project }: { project: Project }) {
  const list = useRunbookList(project.id);
  const schedules = useProjectSchedules(project.id);
  useRunbookEvents(project.id);
  const [editing, setEditing] = useState<Runbook | 'new' | null>(null);
  const items = list.data ?? [];
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Runbooks">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-[15px] font-semibold">Runbooks</h2>
        <span className="text-[12px] text-tx3">{items.length}</span>
        <span className="ml-auto">
          <Button kind="primary" onClick={() => setEditing('new')} label="Add runbook">
            <Plus size={14} aria-hidden="true" />
            <span>Runbook</span>
          </Button>
        </span>
      </div>
      {list.error ? (
        <Note tone="red">{errorMessage(list.error)}</Note>
      ) : list.isPending ? (
        <Note>Loading…</Note>
      ) : items.length === 0 ? (
        <EmptyState title="No runbooks yet">{runbooksEmptyText(project.kind)}</EmptyState>
      ) : (
        // Cards size to their content (VM-429): a short on-demand runbook is not stretched to its neighbour's height.
        <div className="grid min-w-0 grid-cols-2 items-start gap-3 max-lg:grid-cols-1">
          {items.map((rb) => (
            <RunbookCard
              key={rb.id}
              project={project}
              runbook={rb}
              schedules={runbookSchedules(schedules.data, rb.id)}
              onEdit={() => setEditing(rb)}
            />
          ))}
        </div>
      )}
      {editing ? (
        <RunbookDialog
          project={project}
          runbook={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </section>
  );
}

/** "ip (required), packages = com.tcl.ads". */
export function inputsText(inputs: readonly RunbookInput[]): string {
  return inputs.map((i) => (i.default === undefined ? `${i.name} (required)` : `${i.name} = ${i.default}`)).join(', ');
}

function RunbookCard({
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
  const done = () => void qc.invalidateQueries({ queryKey: runbooksKey(project.id) });
  const remove = useMutation({
    mutationFn: () => api.ops.deleteRunbook({ params: { id: rb.id } }),
    onSuccess: done,
  });
  const needs = [...rb.requires.tools, ...rb.requires.devices];
  return (
    <Card className="min-w-0">
      <article className="flex min-w-0 flex-col gap-2 px-4 py-3 text-[13px]" aria-label={`Runbook ${rb.name}`}>
        <div className="flex min-w-0 items-start gap-2">
          <h3 className="min-w-0 flex-1 font-[650] break-words">{rb.name}</h3>
          <span className="flex shrink-0 gap-1">
            <Button square label={`Edit ${rb.name}`} onClick={onEdit}>
              <Pencil size={13} aria-hidden="true" />
            </Button>
            <Button square label={`Delete ${rb.name}`} onClick={() => setRemoving(true)}>
              <Trash2 size={13} aria-hidden="true" />
            </Button>
          </span>
        </div>
        <p className="line-clamp-3 text-[12px] whitespace-pre-line text-tx2" title={rb.prompt}>
          {rb.prompt}
        </p>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-[12px]">
          {rb.inputs.length ? (
            <>
              <dt className="text-tx3">Inputs</dt>
              <dd className="min-w-0 font-mono break-words text-tx2">{inputsText(rb.inputs)}</dd>
            </>
          ) : null}
          {needs.length ? (
            <>
              <dt className="text-tx3">Needs</dt>
              <dd className="min-w-0 break-words text-tx2">{needs.join(', ')}</dd>
            </>
          ) : null}
          {rb.expected_result ? (
            <>
              <dt className="text-tx3">Expect</dt>
              <dd className="min-w-0 break-words text-tx2">{rb.expected_result}</dd>
            </>
          ) : null}
          {rb.trigger ? (
            <>
              <dt className="text-tx3">Trigger</dt>
              <dd className="min-w-0 break-words text-tx2">{triggerText(rb.trigger)}</dd>
            </>
          ) : null}
          <dt className="text-tx3">Last run</dt>
          <dd className="min-w-0 text-tx2">
            <RunbookLastRun project={project} runbook={rb} />
          </dd>
          <dt className="text-tx3">Schedule</dt>
          <dd className="min-w-0 break-words text-tx2">
            {schedules.length
              ? schedules.map((s) => scheduleSummary(s, schedules)).join(' · ')
              : rb.trigger
                ? 'none'
                : 'on demand only'}
          </dd>
        </dl>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <RunbookRunNow project={project} runbook={rb} />
          <Button onClick={() => setScheduling(true)}>
            <CalendarClock size={13} aria-hidden="true" /> Schedule…
          </Button>
          {/* The policy only matters for scheduled or triggered runs (VM-429, VM-31): an on-demand runbook has no switch. */}
          {schedules.length || rb.trigger ? (
            <span className="ml-auto flex items-center gap-2 text-[12px] text-tx3 max-md:ml-0">
              {schedules.length && rb.trigger
                ? 'When scheduled or triggered'
                : schedules.length
                  ? 'When scheduled'
                  : 'When triggered'}
              <RunbookPolicy project={project} runbook={rb} />
            </span>
          ) : null}
        </div>
      </article>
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
          {remove.error ? <p className="mt-2 text-red">{errorMessage(remove.error)}</p> : null}
        </Dialog>
      ) : null}
    </Card>
  );
}

/** "ended 3 days ago" (a link to its chat), "running now" or "never". */
export function RunbookLastRun({ project, runbook: rb }: { project: Project; runbook: Runbook }) {
  if (!rb.last_run_id) return <>never</>;
  return (
    <Link
      to={`/projects/${encodeURIComponent(project.slug)}/chats/${rb.last_run_id}`}
      className="text-blue hover:underline"
    >
      {rb.last_run_at ? <span title={fullTime(rb.last_run_at)}>{`ended ${ago(rb.last_run_at)}`}</span> : 'running now'}
    </Link>
  );
}

/** Run now: asks for the inputs when the runbook has any, then opens the chat it started. */
export function RunbookRunNow({
  project,
  runbook: rb,
  small = false,
}: {
  project: Project;
  runbook: Runbook;
  /** The side column's compact button (VM-712). */
  small?: boolean;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [running, setRunning] = useState(false);
  const run = useMutation({
    mutationFn: async (inputs: Record<string, string>) =>
      (await api.ops.runRunbook({
        params: { id: rb.id },
        body: Object.keys(inputs).length ? { inputs } : {},
      })) as Run,
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: runbooksKey(project.id) });
      void qc.invalidateQueries({ queryKey: ['runs'] });
      void navigate(`/projects/${encodeURIComponent(project.slug)}/chats/${r.id}`);
    },
  });
  const start = () => (rb.inputs.length ? setRunning(true) : run.mutate({}));
  return (
    <>
      {small ? (
        <button
          type="button"
          disabled={run.isPending}
          onClick={start}
          aria-label={`Run ${rb.name} now`}
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-ac px-2 text-[11px] font-semibold text-ac-tx hover:bg-ac2 disabled:opacity-50 max-md:h-9 max-md:px-3 max-md:text-[12px]"
        >
          <Play size={11} aria-hidden="true" /> Run now
        </button>
      ) : (
        <Button kind="primary" disabled={run.isPending} onClick={start}>
          <Play size={13} aria-hidden="true" /> Run now
        </Button>
      )}
      {run.error && !running ? <p className="basis-full text-[12px] text-red">{errorMessage(run.error)}</p> : null}
      {running ? (
        <RunDialog
          runbook={rb}
          pending={run.isPending}
          error={run.error}
          onRun={(inputs) => run.mutate(inputs)}
          onClose={() => {
            run.reset();
            setRunning(false);
          }}
        />
      ) : null}
    </>
  );
}

/** ask first | auto: what a scheduled run does. */
export function RunbookPolicy({ project, runbook: rb }: { project: Project; runbook: Runbook }) {
  const qc = useQueryClient();
  const policy = useMutation({
    mutationFn: (p: 'ask' | 'auto') =>
      api.ops.patchRunbook({ params: { id: rb.id }, body: { policy: p } }, { ifVersion: rb.version }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: runbooksKey(project.id) }),
  });
  return (
    <>
      <Segmented
        label={`${rb.name}: when scheduled`}
        value={rb.policy}
        options={['ask', 'auto'] as const}
        labels={{ ask: 'ask first', auto: 'auto' }}
        disabled={policy.isPending}
        onChange={(p) => policy.mutate(p)}
      />
      {policy.error ? <span className="text-[12px] text-red">{errorMessage(policy.error)}</span> : null}
    </>
  );
}

function RunDialog({
  runbook: rb,
  pending,
  error,
  onRun,
  onClose,
}: {
  runbook: Runbook;
  pending: boolean;
  error: unknown;
  onRun: (inputs: Record<string, string>) => void;
  onClose: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const missing = rb.inputs.filter((i) => i.default === undefined && !values[i.name]?.trim()).map((i) => i.name);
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
          <Button kind="primary" disabled={pending || missing.length > 0} onClick={() => onRun(inputs)}>
            <Play size={13} aria-hidden="true" /> Run now
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-[12px] text-tx2">
        {rb.inputs.map((i) => (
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
        <p className="text-tx3">It opens a chat with the steps; you can follow and answer it there.</p>
        {missing.length ? (
          <p className="text-yellow">{`Fill ${missing.join(', ')}.`}</p>
        ) : error ? (
          <p className="text-red">{errorMessage(error)}</p>
        ) : null}
      </div>
    </Dialog>
  );
}

export type InputRow = { name: string; default: string; hasDefault: boolean; description: string };

const INPUT_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const PLACEHOLDER = /\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g;

/** Problems of the runbook form, the first one shown (mirrors the master's checks, task 460). */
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

export function runbookFormProblem(name: string, steps: string, rows: readonly InputRow[]): string | null {
  if (!name.trim()) return 'Give the runbook a name.';
  if (!steps.trim()) return 'Write the steps.';
  const names = rows.map((r) => r.name.trim());
  const bad = names.find((n) => !INPUT_NAME.test(n));
  if (bad !== undefined) return `Input “${bad}”: lower-case letters, digits and _, starting with a letter.`;
  if (new Set(names).size !== names.length) return 'Input names must be unique.';
  const undeclared = [...new Set([...steps.matchAll(PLACEHOLDER)].map((m) => m[1]!))].filter((n) => !names.includes(n));
  if (undeclared.length) return `The steps use ${undeclared.map((n) => `{{${n}}}`).join(', ')} — add it as an input.`;
  return null;
}

function RunbookDialog({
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
  const problem = runbookFormProblem(name, steps, rows) ?? runbookTriggerProblem(device, rows);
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
        },
        expected_result: expect.trim(),
        ...(device.trim()
          ? { trigger: { kind: 'device_online' as const, device: device.trim() } }
          : runbook?.trigger
            ? { trigger: null }
            : {}),
      };
      return runbook
        ? api.ops.patchRunbook({ params: { id: runbook.id }, body }, { ifVersion: runbook.version })
        : api.ops.createRunbook({ params: { id: project.id }, body });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: runbooksKey(project.id) });
      onClose();
    },
  });
  const setRow = (i: number, patch: Partial<InputRow>) =>
    setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <Dialog
      title={runbook ? `Edit “${runbook.name}”` : 'New runbook'}
      wide
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={save.isPending || problem !== null} onClick={() => save.mutate()}>
            {runbook ? 'Save' : 'Add runbook'}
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
          <input value={needs} onChange={(e) => setNeeds(e.target.value)} placeholder="adb" className={INPUT} />
        </label>
        <label className="flex flex-col gap-1">
          Expected result
          <input
            value={expect}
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
            maxLength={100}
            onChange={(e) => setDevice(e.target.value)}
            placeholder="TCL TV"
            className={INPUT}
          />
        </label>
        {runbook?.requires.devices.length ? (
          <p className="text-tx3">
            Devices: <Pill tone="teal">{runbook.requires.devices.join(', ')}</Pill>
          </p>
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
