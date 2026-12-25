/** The Machine console's texts and requests (VM-2841), apart from its components for the unit tests. */
import type {
  ActivityEntry,
  FixPlanRequest,
  Job,
  JobLogLine,
  NodeUpdatePlanRequest,
  ProbeExecResult,
  ProvisionDanger,
  UiMode,
} from '@vibem/shared';
import { ApiError } from '../lib/api.js';
import { addNodeLabel } from '../ui/runRefusal.js';
import { plainErrorText, plainTerm } from '../ui/simple.js';

/** The audited commands on a machine: through its probe, read-only through the node, as jobs. */
export const CONSOLE_EVENTS = 'probe.exec,node.inspect,node.exec';

const DANGER_WORDS: Record<ProvisionDanger, string> = {
  network: 'remote access (network, SSH, firewall)',
  disk: 'disks',
  kernel: 'the kernel, drivers or bootloader',
};

/** `Changes disks and the kernel, drivers or bootloader`; null without a danger. */
export function dangerText(dangers: readonly ProvisionDanger[]): string | null {
  return dangers.length ? `Changes ${dangers.map((d) => DANGER_WORDS[d]).join(' and ')}` : null;
}

/**
 * Why the master refused a command or a plan, in the console's words: its own messages name the CLI's options and API
 * operations (VM-3039). Anything else reads as everywhere.
 */
export function refusalText(err: unknown, mode: UiMode = 'expert'): string {
  const d = err instanceof ApiError ? (err.details as RefusalDetails | null | undefined) : null;
  if (d?.reason === 'not_inspection') {
    return 'This command changes the machine; Inspect only runs commands that read. Put it in a Fix plan instead.';
  }
  if (d?.reason === 'no_probe') {
    const skipped = (d.skipped_probes ?? []).map((p) => `“${p.name}” (${p.why})`).join(', ');
    return (
      `No probe is connected on the machine${d.node ? ` of ${d.node}` : ''}. Run the line of ${mode === 'simple' ? 'Machines' : 'Nodes'} › ${addNodeLabel(mode)} there, ` +
      `named like this ${plainTerm('node', mode)}, and try again. To only read, use Inspect, “Through the node”.` +
      (skipped ? ` Not used, although the host name is the same: probe ${skipped}.` : '')
    );
  }
  if (d?.reason === 'danger_needs_own_plan' && d.step) {
    const changes = dangerText(d.dangers ?? [])?.replace(/^C/, 'c') ?? 'is dangerous';
    return `Step ${d.step} ${changes}: it needs a plan of its own, with only that step.`;
  }
  return plainErrorText(err, mode);
}

interface RefusalDetails {
  reason?: string;
  node?: string;
  skipped_probes?: { name: string; why: string }[];
  step?: number;
  dangers?: ProvisionDanger[];
}

/** How a command ended: `exit 0`, `timed out`, `killed (SIGKILL)` or why it did not run. */
export function outcomeText(r: Pick<ProbeExecResult, 'error' | 'timed_out' | 'exit_code' | 'signal'>): string {
  if (r.error) return r.error;
  if (r.timed_out) return 'timed out';
  return r.exit_code !== null ? `exit ${r.exit_code}` : `killed (${r.signal ?? 'unknown signal'})`;
}

/** The jobs of the console's commands and plans; their logs are the output. */
export const CONSOLE_JOBS = 'machine.inspect,machine.fix,machine.update,node.exec';

/**
 * The jobs whose output the console shows, newest first: every running one (also after a reload, or started
 * elsewhere) and the last one it has seen, so the output stays when the command ends.
 */
export function shownJobs(running: readonly Pick<Job, 'id'>[], last: string | null): string[] {
  const ids = new Set(running.map((j) => j.id));
  if (last) ids.add(last);
  return [...ids].sort().reverse();
}

/** The newest job by id (ULIDs sort by time). */
export const newestJob = (ids: readonly (string | null)[]): string | null =>
  ids.reduce((a, b) => (b && (!a || b > a) ? b : a), null);

/** What Cancel does to a job: a single command as the node runs it is stopped, the others end their command first. */
export function cancelNote(kind: string): string | null {
  if (kind === 'machine.inspect') return 'The command cannot be stopped: it ends by itself or at its time limit.';
  if (kind === 'machine.fix' || kind === 'machine.update') {
    return 'The running step ends first; no further step starts.';
  }
  return null;
}

/** A command job's log as text: without the stream marks of the output lines. */
export function execText(lines: readonly Pick<JobLogLine, 'line'>[]): string {
  return lines.map((l) => l.line.replace(/^(?:out|err)\| ?/, '')).join('\n');
}

export interface PlanStepDraft {
  title: string;
  command: string;
}

export interface PlanDraft {
  reason: string;
  steps: PlanStepDraft[];
  /** An update plan: the node takes no new runs meanwhile and the probe is removed afterwards. */
  update: boolean;
  downtime: string;
  waitMin: string;
}

export const EMPTY_PLAN: PlanDraft = {
  reason: '',
  steps: [{ title: '', command: '' }],
  update: false,
  downtime: '',
  waitMin: '0',
};

/** What is missing before the plan can be checked; null = nothing. */
export function planGap(d: PlanDraft): string | null {
  if (!d.reason.trim()) return 'Say what the plan is for.';
  const at = d.steps.findIndex((s) => !s.title.trim() || !s.command.trim());
  if (at >= 0) return `Step ${at + 1} needs a title and a command.`;
  if (d.update && !d.downtime.trim()) return 'Say how long the machine will be down.';
  if (d.update && !/^(?:[0-9]|[12][0-9]|30)$/.test(d.waitMin.trim())) return 'Wait for runs: 0 to 30 minutes.';
  return null;
}

const planSteps = (d: PlanDraft) => d.steps.map((s) => ({ title: s.title.trim(), command: { script: s.command } }));

export function fixBody(node: string, d: PlanDraft, dryRun: boolean): FixPlanRequest {
  return { node, reason: d.reason.trim(), steps: planSteps(d), ...(dryRun ? { dry_run: true } : { wait: false }) };
}

export function updatePlanBody(d: PlanDraft): NodeUpdatePlanRequest {
  return {
    reason: d.reason.trim(),
    downtime: d.downtime.trim(),
    steps: planSteps(d),
    drain_wait_s: Number(d.waitMin) * 60,
    wait: false,
  };
}

/** A whole number within the limits, or null. */
export function wholeIn(text: string, min: number, max: number): number | null {
  const n = /^\d+$/.test(text.trim()) ? Number(text) : NaN;
  return n >= min && n <= max ? n : null;
}

export interface EarlierCommand {
  id: string;
  command: string;
  /** Where it ran: `as root through the probe`, `read only through the node`, … */
  how: string;
  outcome: string;
  ok: boolean;
  actor: string;
  at: string;
  /** Its job, which keeps the output. */
  jobId: string | null;
}

/** The audit writes a script as `sh -c "<first line>" (+N bytes)`: the line itself reads better. */
export function plainCommand(shown: string): string {
  const m = /^sh -c ("(?:[^"\\]|\\.)*")( \(\+\d+ bytes\))?$/s.exec(shown);
  if (!m) return shown;
  try {
    return `${JSON.parse(m[1]!) as string}${m[2] ? ' …' : ''}`;
  } catch {
    return shown;
  }
}

/** An audited command as a row of the console's list. */
export function earlierCommand(e: Pick<ActivityEntry, 'id' | 'type' | 'actor' | 'ts' | 'data'>): EarlierCommand {
  const d = e.data as Partial<Record<'command' | 'error' | 'as' | 'job_id' | 'signal', string | null>> & {
    exit_code?: number | null;
    timed_out?: boolean;
  };
  const how =
    e.type === 'probe.exec'
      ? 'as root through the probe'
      : e.type === 'node.inspect'
        ? 'read only through the node'
        : d.as === 'host'
          ? 'as root on the machine'
          : 'as the node user';
  const exit = d.exit_code ?? null;
  return {
    id: e.id,
    command: plainCommand(d.command ?? ''),
    how,
    outcome: outcomeText({
      error: d.error ?? null,
      timed_out: d.timed_out ?? false,
      exit_code: exit,
      signal: d.signal ?? null,
    }),
    ok: exit === 0 && !d.error,
    actor: e.actor,
    at: e.ts,
    jobId: d.job_id ?? null,
  };
}
