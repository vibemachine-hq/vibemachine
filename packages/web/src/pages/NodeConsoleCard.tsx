/**
 * Machine console (VM-2841; node page › System, expert mode, owner only): look at a node's machine and repair it
 * without SSH. Inspect runs one reading command, Fix plan steps as root through the machine's probe, Run a command one
 * shell command as a job. Each shows the exact command and the target and waits for a confirmation; the master refuses
 * and audits as for the CLI. Phones get Inspect and the earlier commands only.
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type ActivityEntry,
  type DiagnosticsInspectResult,
  type FixPlanResult,
  type FixStepResult,
  type Job,
  type JobLogLine,
  type Node,
  type NodeUpdatePlanResult,
  type ProvisionDanger,
} from '@vibem/shared';
import { useState, type ReactNode } from 'react';
import { useMe } from '../auth/AuthGate.js';
import { api, errorMessage } from '../lib/api.js';
import { readJobLog } from '../lib/jobLog.js';
import { useCopied } from '../ui/clipboard.js';
import { INPUT, INPUT_FIT, MONO_AREA } from '../ui/fields.js';
import { actorLabel, ago, fullTime } from '../ui/format.js';
import { Card, CardHeader, ErrorLine, Note, QueryLoadError, QueryRefreshError, StatusPill } from '../ui/kit.js';
import { LoadOlder, nextCursor, pageItems, refreshOf, type ListPage } from '../ui/LoadOlder.js';
import { PHONE_QUERY, useMediaQuery } from '../ui/media.js';
import { useSimple } from '../ui/uiMode.js';
import { useFollowEnd } from '../ui/useFollowEnd.js';
import { Button, Dialog, Segmented } from './controls.js';
import {
  CONSOLE_EVENTS,
  dangerText,
  earlierCommand,
  EMPTY_PLAN,
  execText,
  fixBody,
  outcomeText,
  planGap,
  resultText,
  updatePlanBody,
  wholeIn,
  type EarlierCommand,
  type PlanDraft,
} from './nodeConsole.js';
import { nodeQueryEnabled } from './node-removal.js';

export const ONLY_OWNER_CONSOLE = 'Only the owner can use the machine console.';
export const NEEDS_WIDER = 'Fix plans and commands need a wider window.';
const ROOT_OFF = 'Root commands are off for this node: turn on “Allow root commands” in its Settings.';

const VIEWS = ['inspect', 'fix', 'run'] as const;
type View = (typeof VIEWS)[number];
const VIEW_LABELS: Record<View, string> = { inspect: 'Inspect', fix: 'Fix plan', run: 'Run a command' };

const ENDED = new Set(['succeeded', 'failed', 'cancelled']);

export function NodeConsoleCard({ node }: { node: Node }) {
  const simple = useSimple();
  const me = useMe().data;
  const phone = useMediaQuery(PHONE_QUERY);
  if (simple) return null;
  return <ConsoleView node={node} owner={me === undefined ? null : me.scope === 'owner'} phone={phone} />;
}

/** `owner`: null while it is not known yet. */
export function ConsoleView({ node, owner, phone }: { node: Node; owner: boolean | null; phone: boolean }) {
  const [picked, setPicked] = useState<View>('inspect');
  const view = phone ? 'inspect' : picked;
  return (
    <Card>
      <CardHeader title="Machine console" />
      {owner === false ? (
        <Note>{ONLY_OWNER_CONSOLE}</Note>
      ) : owner === null ? (
        <Note>Loading…</Note>
      ) : (
        <div className="flex min-w-0 flex-col divide-y divide-bd">
          <div className="flex min-w-0 flex-col gap-3 px-4 py-3 text-[13px]">
            {phone ? (
              <p className="text-[12px] text-tx3">{NEEDS_WIDER}</p>
            ) : (
              <Segmented
                label="Machine console"
                value={view}
                options={VIEWS}
                labels={VIEW_LABELS}
                onChange={setPicked}
              />
            )}
            {/* All stay mounted: a draft or a running command outlives a look at another view. */}
            <div hidden={view !== 'inspect'}>
              <InspectPanel node={node} />
            </div>
            <div hidden={view !== 'fix'}>
              <FixPanel node={node} />
            </div>
            <div hidden={view !== 'run'}>
              <RunPanel node={node} />
            </div>
          </div>
          <EarlierCommands node={node} />
        </div>
      )}
    </Card>
  );
}

function Labelled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex min-w-0 flex-col gap-1">
      <span className="text-[12px] text-tx2">{label}</span>
      {children}
    </label>
  );
}

/** The question before anything runs: the target and the exact commands. */
export function ConfirmRun({
  title,
  target,
  steps,
  action,
  danger = false,
  notes = [],
  onConfirm,
  onClose,
}: {
  title: string;
  target: string;
  steps: readonly { title?: string; command: string; dangers?: readonly ProvisionDanger[] }[];
  action: string;
  danger?: boolean;
  notes?: readonly string[];
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog
      title={title}
      size={steps.length > 1 ? 'form' : 'question'}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind={danger ? 'danger' : 'primary'} onClick={onConfirm}>
            {action}
          </Button>
        </>
      }
    >
      <div className="flex min-w-0 flex-col gap-3">
        <p className="[overflow-wrap:anywhere]">{target}</p>
        <ol className="flex min-w-0 flex-col gap-3" aria-label="Commands">
          {steps.map((s, i) => {
            const changes = dangerText(s.dangers ?? []);
            return (
              <li key={i} className="flex min-w-0 flex-col gap-1">
                {s.title ? (
                  <span className="font-semibold [overflow-wrap:anywhere]">{`${i + 1}. ${s.title}`}</span>
                ) : null}
                <Output text={s.command} />
                {changes ? <span className="text-[12px] text-red">{changes}</span> : null}
              </li>
            );
          })}
        </ol>
        {notes.map((n) => (
          <p key={n} className="text-[12px] text-tx2">
            {n}
          </p>
        ))}
      </div>
    </Dialog>
  );
}

function Output({ text, label }: { text: string; label?: string }) {
  const follow = useFollowEnd<HTMLPreElement>(text);
  return (
    <pre
      {...follow}
      aria-label={label}
      tabIndex={0}
      className="max-h-80 min-w-0 overflow-auto rounded-md border border-bd bg-bg p-2 font-mono text-[12px] leading-[1.45] whitespace-pre-wrap text-tx2 [overflow-wrap:anywhere]"
    >
      {text}
    </pre>
  );
}

function CopyOutput({ text }: { text: string }) {
  const [copied, copy] = useCopied();
  return (
    <Button disabled={!text} onClick={() => copy(text)}>
      {copied ? 'Copied' : 'Copy output'}
    </Button>
  );
}

/** One finished command: what ran, how it ended and its output. */
export function CommandOutput({
  command,
  how,
  outcome,
  ok,
  text,
}: {
  command: string;
  how: string;
  outcome: string;
  ok: boolean;
  text: string;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-1.5" aria-label="Command output">
      <code className="font-mono text-[12px] whitespace-pre-wrap [overflow-wrap:anywhere]">{command}</code>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-[12px]">
        <span className={`min-w-0 [overflow-wrap:anywhere] ${ok ? 'text-tx2' : 'text-red'}`}>{outcome}</span>
        <span className="text-tx3">{how}</span>
        <span className="ml-auto">
          <CopyOutput text={text} />
        </span>
      </div>
      {text ? <Output text={text} label="Output" /> : <p className="text-[12px] text-tx3">No output.</p>}
    </section>
  );
}

// ── Inspect ─────────────────────────────────────────────────────────────────

const VIA = ['node', 'probe'] as const;
type Via = (typeof VIA)[number];
const VIA_LABELS: Record<Via, string> = { node: 'Through the node', probe: 'As root through the probe' };
const VIA_HINT: Record<Via, string> = {
  node: 'Not root, no network. The files of the machine are under /host; systemctl and docker do not work here.',
  probe: 'Needs a connected probe on the machine. Reads everything, also systemctl and docker.',
};
const VIA_HOW: Record<Via, string> = { node: 'read only through the node', probe: 'as root through the probe' };

function InspectPanel({ node }: { node: Node }) {
  const [command, setCommand] = useState('');
  const [via, setVia] = useState<Via>('node');
  const [asking, setAsking] = useState(false);
  const inspect = useMutation({
    mutationFn: (v: { command: string; via: Via }) =>
      api.ops.inspectMachine({
        body: { node: node.id, via: v.via, command: { script: v.command } },
      }) as Promise<DiagnosticsInspectResult>,
  });
  const result = inspect.data?.result;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <Labelled label="Command that only reads">
        <textarea
          className={MONO_AREA}
          rows={2}
          value={command}
          spellCheck={false}
          autoCapitalize="none"
          placeholder={via === 'node' ? 'cat /host/etc/os-release' : 'systemctl status docker'}
          onChange={(e) => setCommand(e.target.value)}
        />
      </Labelled>
      <div className="flex min-w-0 flex-col gap-1">
        <Segmented label="How to read" value={via} options={VIA} labels={VIA_LABELS} onChange={setVia} />
        <p className="text-[12px] text-tx3">{VIA_HINT[via]}</p>
      </div>
      <div>
        <Button kind="primary" disabled={!command.trim() || inspect.isPending} onClick={() => setAsking(true)}>
          {inspect.isPending ? 'Running…' : 'Inspect…'}
        </Button>
      </div>
      {inspect.error ? <ErrorLine className="[overflow-wrap:anywhere]">{errorMessage(inspect.error)}</ErrorLine> : null}
      {result ? (
        <CommandOutput
          command={inspect.variables!.command}
          how={VIA_HOW[inspect.data!.via]}
          outcome={outcomeText(result)}
          ok={result.ok}
          text={resultText(result)}
        />
      ) : null}
      {asking ? (
        <ConfirmRun
          title={`Inspect ${node.name}?`}
          target={`On ${node.name}, ${VIA_HOW[via]}:`}
          steps={[{ command }]}
          action="Run"
          onConfirm={() => {
            setAsking(false);
            inspect.mutate({ command, via });
          }}
          onClose={() => setAsking(false)}
        />
      ) : null}
    </div>
  );
}

// ── Fix plan ────────────────────────────────────────────────────────────────

type PlanResult = FixPlanResult | NodeUpdatePlanResult;

function FixPanel({ node }: { node: Node }) {
  const [draft, setDraft] = useState<PlanDraft>(EMPTY_PLAN);
  const patch = (p: Partial<PlanDraft>) => setDraft((d) => ({ ...d, ...p }));
  const patchStep = (at: number, p: Partial<PlanDraft['steps'][number]>) =>
    setDraft((d) => ({ ...d, steps: d.steps.map((s, i) => (i === at ? { ...s, ...p } : s)) }));
  // The master checks the plan before the question: its refusals, the probe and the dangers of each step.
  const check = useMutation({
    mutationFn: (d: PlanDraft) => api.ops.applyFix({ body: fixBody(node.id, d, true) }) as Promise<FixPlanResult>,
  });
  const run = useMutation({
    mutationFn: (d: PlanDraft): Promise<PlanResult> =>
      d.update
        ? (api.ops.updateNode({ params: { id: node.id }, body: updatePlanBody(d) }) as Promise<NodeUpdatePlanResult>)
        : (api.ops.applyFix({ body: fixBody(node.id, d, false) }) as Promise<FixPlanResult>),
  });
  const gap = planGap(draft);
  const checked = check.data ? check.variables : undefined;
  const busy = check.isPending || run.isPending;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <p className="text-[12px] text-tx3">
        Runs as root through the probe on the machine, in order, until a step fails. A step that changes the network,
        disks or the kernel needs a plan of its own. A machine without a probe gets one from the line of Nodes › Add
        node.
      </p>
      <Labelled label="Reason">
        <input
          className={INPUT}
          value={draft.reason}
          maxLength={4000}
          onChange={(e) => patch({ reason: e.target.value })}
        />
      </Labelled>
      <ol className="flex min-w-0 flex-col gap-3" aria-label="Steps">
        {draft.steps.map((s, i) => (
          <li key={i} className="flex min-w-0 flex-col gap-1.5">
            <div className="flex min-w-0 items-center gap-2">
              <input
                className={`${INPUT_FIT} flex-1`}
                aria-label={`Step ${i + 1} title`}
                placeholder={`Step ${i + 1}: what it does`}
                value={s.title}
                maxLength={200}
                onChange={(e) => patchStep(i, { title: e.target.value })}
              />
              {draft.steps.length > 1 ? (
                <Button
                  label={`Remove step ${i + 1}`}
                  onClick={() => patch({ steps: draft.steps.filter((_, at) => at !== i) })}
                >
                  Remove
                </Button>
              ) : null}
            </div>
            <textarea
              className={MONO_AREA}
              rows={2}
              aria-label={`Step ${i + 1} command`}
              placeholder="Command"
              spellCheck={false}
              value={s.command}
              onChange={(e) => patchStep(i, { command: e.target.value })}
            />
          </li>
        ))}
      </ol>
      <div>
        <Button
          disabled={draft.steps.length >= 20}
          onClick={() => patch({ steps: [...draft.steps, { title: '', command: '' }] })}
        >
          Add step
        </Button>
      </div>
      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={draft.update}
          onChange={(e) => patch({ update: e.target.checked })}
        />
        <span>
          Update of the machine
          <span className="block text-[12px] text-tx3">
            The node takes no new runs while the plan runs, and the probe is removed afterwards.
          </span>
        </span>
      </label>
      {draft.update ? (
        <div className="flex min-w-0 flex-wrap gap-3">
          <Labelled label="Expected downtime">
            <input
              className={INPUT_FIT}
              value={draft.downtime}
              maxLength={200}
              placeholder="about 3 min, reboot"
              onChange={(e) => patch({ downtime: e.target.value })}
            />
          </Labelled>
          <Labelled label="Wait for active runs (minutes)">
            <input
              className={INPUT_FIT}
              inputMode="numeric"
              value={draft.waitMin}
              onChange={(e) => patch({ waitMin: e.target.value })}
            />
          </Labelled>
        </div>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <Button kind="primary" disabled={gap !== null || busy} onClick={() => check.mutate(draft)}>
          {check.isPending ? 'Checking…' : run.isPending ? 'Running…' : 'Review plan…'}
        </Button>
        {gap ? <span className="text-[12px] text-tx3">{gap}</span> : null}
        {run.isPending ? (
          <span role="status" className="text-[12px] text-tx3">
            Finished steps show under Earlier commands; the output comes when the plan ends.
          </span>
        ) : null}
      </div>
      {check.error ? <ErrorLine className="[overflow-wrap:anywhere]">{errorMessage(check.error)}</ErrorLine> : null}
      {run.error ? <ErrorLine className="[overflow-wrap:anywhere]">{errorMessage(run.error)}</ErrorLine> : null}
      {run.data ? <PlanOutcome result={run.data} /> : null}
      {checked ? (
        <ConfirmRun
          title={`Run this plan on ${node.name}?`}
          target={`On ${node.name}, as root through the probe “${check.data!.probe_name}”:`}
          steps={checked.steps.map((s, i) => ({ ...s, dangers: check.data!.steps[i]?.dangers ?? [] }))}
          action="Run as root"
          danger
          notes={
            checked.update
              ? [
                  `The node takes no new runs meanwhile. Expected downtime: ${checked.downtime.trim()}.`,
                  'The probe is removed from the machine afterwards.',
                ]
              : ['The self-test runs again afterwards.']
          }
          onConfirm={() => {
            check.reset();
            run.mutate(checked);
          }}
          onClose={() => check.reset()}
        />
      ) : null}
    </div>
  );
}

const STEP_OUTCOME = (s: FixStepResult) =>
  s.result ? outcomeText(s.result) : s.status === 'skipped' ? 'not run: an earlier step failed' : s.status;

export function PlanOutcome({ result }: { result: PlanResult }) {
  const doctor = 'doctor' in result ? result.doctor : null;
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Plan result">
      <p role="status" className={result.ok ? 'text-green' : 'text-red'}>
        {result.ok ? 'All steps ran.' : 'A step failed; the steps after it did not run.'}
      </p>
      {result.steps.map((s, i) => (
        <CommandOutput
          key={i}
          command={`${i + 1}. ${s.title}`}
          how="as root through the probe"
          outcome={STEP_OUTCOME(s)}
          ok={s.status === 'ok'}
          text={s.result ? resultText(s.result) : ''}
        />
      ))}
      {doctor ? (
        <p className="text-[12px] text-tx2">
          {`Self-test afterwards: ${doctor.counts.fail} failing, ${doctor.counts.warn} warnings, ${doctor.counts.ok} ok.`}
        </p>
      ) : null}
      {'probe_removed' in result && !result.probe_removed ? (
        <p className="text-[12px] text-red">The probe could not be removed from the machine.</p>
      ) : null}
    </section>
  );
}

// ── Run a command ───────────────────────────────────────────────────────────

const AS = ['node', 'host'] as const;
type As = (typeof AS)[number];
const AS_LABELS: Record<As, string> = { node: 'Node user', host: 'Root on the machine' };
const AS_HOW: Record<As, string> = { node: 'as the node user', host: 'as root on the machine' };

function RunPanel({ node }: { node: Node }) {
  const [command, setCommand] = useState('');
  const [picked, setAs] = useState<As>('node');
  const [timeout, setTimeoutText] = useState('60');
  const [memory, setMemory] = useState('512');
  const [asking, setAsking] = useState(false);
  const rootOn = node.effective_settings?.['runtime.allow_host_exec'] === true;
  const as = rootOn ? picked : 'node';
  const timeout_s = wholeIn(timeout, 1, 600);
  const memory_mb = wholeIn(memory, 16, 4096);
  const gap =
    timeout_s === null ? 'Time limit: 1 to 600 seconds.' : memory_mb === null ? 'Memory limit: 16 to 4096 MB.' : null;
  const start = useMutation({
    mutationFn: (v: { command: string; as: As; timeout_s: number; memory_mb: number }) =>
      api.ops.execNode({ params: { id: node.id }, body: v }),
  });
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <Labelled label="Command">
        <textarea
          className={MONO_AREA}
          rows={2}
          value={command}
          spellCheck={false}
          placeholder="df -h"
          onChange={(e) => setCommand(e.target.value)}
        />
      </Labelled>
      <div className="flex min-w-0 flex-col gap-1">
        <Segmented
          label="Run as"
          value={as}
          options={AS}
          labels={AS_LABELS}
          onChange={setAs}
          {...(rootOn ? {} : { unavailable: { host: ROOT_OFF } })}
        />
        {rootOn ? null : <p className="text-[12px] text-tx3">{ROOT_OFF}</p>}
      </div>
      <div className="flex min-w-0 flex-wrap gap-3">
        <Labelled label="Time limit (seconds)">
          <input
            className={INPUT_FIT}
            inputMode="numeric"
            value={timeout}
            onChange={(e) => setTimeoutText(e.target.value)}
          />
        </Labelled>
        <Labelled label="Memory limit (MB)">
          <input className={INPUT_FIT} inputMode="numeric" value={memory} onChange={(e) => setMemory(e.target.value)} />
        </Labelled>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <Button
          kind="primary"
          disabled={!command.trim() || gap !== null || start.isPending}
          onClick={() => setAsking(true)}
        >
          Run…
        </Button>
        {gap ? <span className="text-[12px] text-tx3">{gap}</span> : null}
      </div>
      {start.error ? <ErrorLine className="[overflow-wrap:anywhere]">{errorMessage(start.error)}</ErrorLine> : null}
      {start.data ? <JobOutput key={start.data.job_id} jobId={start.data.job_id} /> : null}
      {asking && timeout_s !== null && memory_mb !== null ? (
        <ConfirmRun
          title={`Run this command on ${node.name}?`}
          target={`On ${node.name}, ${AS_HOW[as]}:`}
          steps={[{ command }]}
          action={as === 'host' ? 'Run as root' : 'Run'}
          danger={as === 'host'}
          notes={[`Stops after ${timeout_s} s or above ${memory_mb} MB of memory.`]}
          onConfirm={() => {
            setAsking(false);
            start.mutate({ command, as, timeout_s, memory_mb });
          }}
          onClose={() => setAsking(false)}
        />
      ) : null}
    </div>
  );
}

/** A command's job: its log while it runs and afterwards, with Cancel. */
export function JobOutput({ jobId }: { jobId: string }) {
  const qc = useQueryClient();
  const queryKey = ['jobs', 'node-console', jobId];
  const q = useQuery({
    queryKey,
    queryFn: async () => {
      // The job first: once it has ended nothing polls again, and its log must hold the last lines (VM-2536).
      const job = (await api.ops.getJob({ params: { id: jobId } })) as Job;
      const known = qc.getQueryData<{ lines: JobLogLine[] }>(queryKey)?.lines;
      return { job, lines: await readJobLog(jobId, known) };
    },
    refetchInterval: (r) => (r.state.data && ENDED.has(r.state.data.job.status) ? false : 1000),
  });
  const cancel = useMutation({
    mutationFn: () => api.ops.cancelJob({ params: { id: jobId } }),
    onSettled: () => qc.invalidateQueries({ queryKey }),
  });
  if (!q.data) {
    return q.error ? (
      <ErrorLine className="text-[12px]">{`Could not load the output: ${errorMessage(q.error)}`}</ErrorLine>
    ) : (
      <p className="text-[12px] text-tx3">Loading…</p>
    );
  }
  const { job, lines } = q.data;
  const text = execText(lines);
  return (
    <section className="flex min-w-0 flex-col gap-1.5" aria-label="Command output">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <StatusPill status={job.status} />
        <span className="ml-auto flex gap-2">
          {ENDED.has(job.status) ? null : (
            <Button kind="danger" disabled={cancel.isPending || job.cancel_requested} onClick={() => cancel.mutate()}>
              {job.cancel_requested ? 'Cancelling…' : 'Cancel'}
            </Button>
          )}
          <CopyOutput text={text} />
        </span>
      </div>
      <QueryRefreshError what="the output" q={q} />
      {cancel.error ? <ErrorLine className="text-[12px]">{errorMessage(cancel.error)}</ErrorLine> : null}
      {job.status === 'failed' && job.error ? (
        <ErrorLine className="text-[12px] [overflow-wrap:anywhere]">{job.error}</ErrorLine>
      ) : null}
      {text ? <Output text={text} label="Output" /> : null}
    </section>
  );
}

// ── Earlier commands ────────────────────────────────────────────────────────

/** Under `activity`, so every new event refreshes it. */
export const nodeCommandsKey = (id: string) => ['activity', 'node-commands', id] as const;

function EarlierCommands({ node }: { node: Node }) {
  const q = useInfiniteQuery({
    queryKey: nodeCommandsKey(node.id),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      (await api.ops.listActivity({
        query: { type: CONSOLE_EVENTS, node: node.id, limit: 20, ...(pageParam ? { cursor: pageParam } : {}) },
      })) as ListPage<ActivityEntry>,
    getNextPageParam: nextCursor,
    enabled: nodeQueryEnabled(node.id),
  });
  const rows = pageItems(q.data).map(earlierCommand);
  return (
    <section className="min-w-0 py-1" aria-label="Earlier commands">
      <h3 className="px-4 pt-2 text-[12px] font-semibold text-tx2">Earlier commands</h3>
      <QueryRefreshError what="the earlier commands" q={refreshOf(q)} />
      {!q.data ? (
        q.error ? (
          <QueryLoadError what="the earlier commands" q={q} />
        ) : (
          <Note>Loading…</Note>
        )
      ) : (
        <EarlierList rows={rows} />
      )}
      <LoadOlder q={q} shown={rows.length} what="commands" className="py-2" />
    </section>
  );
}

export function EarlierList({ rows }: { rows: readonly EarlierCommand[] }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!rows.length) return <Note>No command ran on this machine yet.</Note>;
  return (
    <ul className="divide-y divide-bd">
      {rows.map((r) => (
        <li key={r.id} className="flex min-w-0 flex-col gap-1.5 px-4 py-2.5">
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <code className="font-mono text-[12px] whitespace-pre-wrap [overflow-wrap:anywhere]">{r.command}</code>
              <span className="flex min-w-0 flex-wrap gap-x-3 text-[12px] text-tx3">
                <span className={`min-w-0 [overflow-wrap:anywhere] ${r.ok ? 'text-tx2' : 'text-red'}`}>
                  {r.outcome}
                </span>
                <span>{r.how}</span>
                <span title={r.actor}>{`by ${actorLabel(r.actor)}`}</span>
                <span title={fullTime(r.at)}>{ago(r.at)}</span>
              </span>
            </div>
            {r.jobId ? (
              <Button
                label={`${open === r.id ? 'Hide' : 'Show'} output of ${r.command}`}
                onClick={() => setOpen(open === r.id ? null : r.id)}
              >
                {open === r.id ? 'Hide output' : 'Show output'}
              </Button>
            ) : null}
          </div>
          {open === r.id && r.jobId ? <JobOutput jobId={r.jobId} /> : null}
        </li>
      ))}
    </ul>
  );
}
