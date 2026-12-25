/** SPEC §17.37 self-test (`vibem doctor`): checks of the master and every node, each ok/warn/fail with a fix hint. */
import { z } from 'zod';
import { Timestamp, Ulid } from './common.js';
import { ProbeCommand, ProbeExecResult } from './probe.js';
import { ProvisionDanger } from './provision-session.js';
import { NodeOsUpdates } from './node.js';
import { named } from './registry.js';

export const DOCTOR_STATUSES = ['ok', 'warn', 'fail'] as const;
export const DoctorStatus = named('DoctorStatus', z.enum(DOCTOR_STATUSES));
export type DoctorStatus = z.infer<typeof DoctorStatus>;

/** `first`: the scheduled run of an instance that has no stored report yet (a fresh install, VM-415). */
export const DOCTOR_TRIGGERS = ['manual', 'daily', 'upgrade', 'fix', 'first'] as const;
export const DoctorTrigger = named('DoctorTrigger', z.enum(DOCTOR_TRIGGERS));
export type DoctorTrigger = z.infer<typeof DoctorTrigger>;

/** Pages an `open` action leads to (the web UI maps each to its address). */
export const DOCTOR_PAGES = [
  'git',
  'automations',
  'preview_dns',
  'jobs_queued',
  'jobs_running',
  'node_tools',
  'node_update',
] as const;

/**
 * The fix of a self-test result as something a client can do (task VM-2820), so the web UI needs no parsing of the fix
 * text: `kind` names the action, `params` what it acts on. Rights and confirmations are those of the routes it calls.
 */
const doctorAction = <K extends string, P extends z.ZodRawShape>(kind: K, params: P) =>
  z.object({
    kind: z.literal(kind),
    params: z.object(params),
    /** The fix in words, without the command: shown beside the button (null: the check's `fix` says it). */
    text: z.string().nullable(),
    /** The same as a `vibem` command line (`<…>` = to fill in), null when there is none. */
    command: z.string().nullable(),
  });

export const DoctorAction = named(
  'DoctorAction',
  z.discriminatedUnion('kind', [
    /** `POST /nodes/:id/uncordon`. */
    doctorAction('uncordon', { node_id: z.string() }),
    /** `DELETE /nodes/:id`, after its confirmation. */
    doctorAction('remove_node', { node_id: z.string() }),
    /** `POST /nodes/:id/gc` on a node the owner picks: a preview, then the removal. */
    doctorAction('free_disk', {}),
    /** `POST /backup`. */
    doctorAction('backup', {}),
    /** A join token for a node (Add node). */
    doctorAction('add_node', {}),
    /** `POST /accounts/:id/check-login`. */
    doctorAction('check_login', { account_id: z.string() }),
    /** `POST /accounts/:id/login` on `node_id`; null: the owner picks the node. */
    doctorAction('login', { account_id: z.string(), node_id: z.string().nullable() }),
    /** A new value for the account's vault credential. */
    doctorAction('replace_credential', { account_id: z.string() }),
    /** Only a link to the page where it is fixed. */
    doctorAction('open', { page: z.enum(DOCTOR_PAGES), node_id: z.string().nullable() }),
  ]),
  'What a client can do about a self-test result',
);
export type DoctorAction = z.infer<typeof DoctorAction>;

export const DoctorCheck = named(
  'DoctorCheck',
  z.object({
    /** Stable id of the check (`disk`, `node.clock`, …); with `node_id` it names one result across reports. */
    id: z.string(),
    title: z.string(),
    scope: z.enum(['master', 'node']),
    node_id: z.string().nullable(),
    node_name: z.string().nullable(),
    status: DoctorStatus,
    detail: z.string(),
    /** What the owner can do about a warn/fail (null when ok). */
    fix: z.string().nullable(),
    /** The fix as an action (task VM-2820); absent when only the owner at the machine can do it. */
    action: DoctorAction.optional(),
    /**
     * Set when this result is newer than the report it sits in (task VM-605): read by the health watch's last tick or
     * from the node's live status after the full self-test ran. Absent: the result is the report's own.
     */
    checked_at: Timestamp.optional(),
  }),
  'One self-test result (SPEC §17.37)',
);
export type DoctorCheck = z.infer<typeof DoctorCheck>;

export const DoctorReport = named(
  'DoctorReport',
  z.object({
    trigger: DoctorTrigger,
    /** Master version that ran the checks (a new version triggers an `upgrade` run). */
    vibem_version: z.string(),
    started_at: Timestamp,
    finished_at: Timestamp,
    /** The worst status of all checks. */
    status: DoctorStatus,
    counts: z.object({ ok: z.int(), warn: z.int(), fail: z.int() }),
    checks: z.array(DoctorCheck),
  }),
  'A self-test run (SPEC §17.37)',
);
export type DoctorReport = z.infer<typeof DoctorReport>;

export const DoctorState = named(
  'DoctorState',
  z.object({
    /** The last finished run (null before the first). */
    report: DoctorReport.nullable(),
    running: z.boolean(),
    /** When the health watch last ran its cheap checks (task VM-605; null before its first tick since the start). */
    watched_at: Timestamp.nullable().optional(),
  }),
  'The last self-test report and whether one is running',
);
export type DoctorState = z.infer<typeof DoctorState>;

export const DoctorRunBody = named('DoctorRunBody', z.object({}).strict(), 'Run the self-test now (no options yet)');
export type DoctorRunBody = z.infer<typeof DoctorRunBody>;

// ── Diagnose with controller (SPEC §17.37, task VM-30) ─────────────────────

export const DIAGNOSE_KINDS = ['check', 'node', 'run', 'job'] as const;

/** `POST /diagnose`: what the global controller should look at. */
export const DiagnoseRequest = named(
  'DiagnoseRequest',
  z
    .object({
      kind: z.enum(DIAGNOSE_KINDS),
      /** Check id (`node.runtime`), node id or name, run id or job id. */
      id: z.string().min(1).max(200),
      /** The node a node-scoped check result belongs to. */
      node_id: z.string().max(100).nullable().optional(),
      /** What the owner noticed (optional). */
      note: z.string().max(4000).optional(),
    })
    .strict(),
  'Start a diagnostic session of the global controller about a failing check, a node, a run or a job',
);
export type DiagnoseRequest = z.infer<typeof DiagnoseRequest>;

export const DiagnoseResult = named(
  'DiagnoseResult',
  z.object({
    /** The global controller session that got the brief. */
    run_id: Ulid,
    /** The brief sent to it (subject, self-test results, node state, recent events, log tail). */
    brief: z.string(),
  }),
);
export type DiagnoseResult = z.infer<typeof DiagnoseResult>;

/** Where diagnostic commands run: a node (its machine's connected probe) or a probe directly. */
const DiagnosticsTarget = {
  /** Node id or name; the master uses the connected probe on that machine. */
  node: z.string().min(1).max(100).optional(),
  /** Probe id (a machine without a node, or to pick the probe explicitly). */
  probe: z.string().min(1).max(100).optional(),
};

const targetGiven = (v: { node?: string | undefined; probe?: string | undefined }) => Boolean(v.node ?? v.probe);

/**
 * How an inspection reaches a node's machine (task VM-136): `probe` = as root through its provisioning probe; `node` =
 * read-only through the node itself (a throwaway container, host `/` read-only at `/host`, non-root, no network);
 * `auto` (default) = the probe when the machine has a connected one, else the node.
 */
export const DIAGNOSTICS_VIA = ['auto', 'probe', 'node'] as const;

/**
 * `POST /diagnostics/inspect`: one read-only command on the machine (no approval; audited) — as root through its
 * probe, or without one read-only through the node (files under `/host`).
 */
export const DiagnosticsInspectRequest = named(
  'DiagnosticsInspectRequest',
  z
    .object({
      ...DiagnosticsTarget,
      command: ProbeCommand,
      timeout_s: z.int().min(1).max(300).default(60),
      via: z.enum(DIAGNOSTICS_VIA).default('auto'),
      /** false (VM-3036): checks the call, then answers with a job that runs it; its log is the output, live. */
      wait: z.boolean().optional(),
    })
    .strict()
    .refine(targetGiven, { message: 'node or probe is required' }),
);
export type DiagnosticsInspectRequest = z.input<typeof DiagnosticsInspectRequest>;

export const DiagnosticsInspectResult = named(
  'DiagnosticsInspectResult',
  z.object({
    /** Which way it ran: `probe` (root) or `node` (read-only, the host's `/` at `/host`; task VM-136). */
    via: z.enum(['probe', 'node']),
    /** The probe it ran through; null via the node. */
    probe_id: Ulid.nullable(),
    probe_name: z.string().nullable(),
    /** The node it ran through; null via a probe. */
    node_id: Ulid.nullable(),
    node_name: z.string().nullable(),
    result: ProbeExecResult,
  }),
);
export type DiagnosticsInspectResult = z.infer<typeof DiagnosticsInspectResult>;

/** Kinds of the jobs that run an inspection, a fix plan and an update plan called with `wait: false` (VM-3036). */
export const MACHINE_INSPECT_JOB = 'machine.inspect';
export const MACHINE_FIX_JOB = 'machine.fix';
export const MACHINE_UPDATE_JOB = 'machine.update';

/** Most steps in one fix plan. */
export const FIX_PLAN_MAX_STEPS = 20;

export const FixStep = z.object({
  title: z.string().min(1).max(200),
  command: ProbeCommand,
  timeout_s: z.int().min(1).max(1800).default(300),
});
export type FixStep = z.input<typeof FixStep>;

/**
 * `POST /diagnostics/fix`: a fix plan applied as root through the machine's probe. Destructive for controllers: the
 * owner approves the exact plan (409 `confirmation_required`). A step that changes remote access, disks or the
 * kernel/bootloader must be the plan's only step, so the owner approves each such step on its own.
 */
export const FixPlanRequest = named(
  'FixPlanRequest',
  z
    .object({
      ...DiagnosticsTarget,
      /** The cause found and why these steps fix it (shown to the owner in the approval). */
      reason: z.string().min(1).max(4000),
      steps: z.array(FixStep).min(1).max(FIX_PLAN_MAX_STEPS),
      /** Re-run the self-test afterwards (default true). */
      rerun_doctor: z.boolean().default(true),
      /** Check only (VM-2841): the probe it would run through and each step's dangers; nothing runs, no approval. */
      dry_run: z.boolean().default(false),
      /** false (VM-3036): checks the call, then answers with a job that runs it; its log is the output, live. */
      wait: z.boolean().optional(),
    })
    .strict()
    .refine(targetGiven, { message: 'node or probe is required' }),
);
export type FixPlanRequest = z.input<typeof FixPlanRequest>;

export const FixStepResult = z.object({
  title: z.string(),
  command: z.string(),
  dangers: z.array(ProvisionDanger),
  /** `skipped`: an earlier step failed; `planned`: a dry run, nothing ran. */
  status: z.enum(['ok', 'failed', 'skipped', 'planned']),
  result: ProbeExecResult.nullable(),
});
export type FixStepResult = z.infer<typeof FixStepResult>;

export const FixPlanResult = named(
  'FixPlanResult',
  z.object({
    probe_id: Ulid,
    probe_name: z.string(),
    ok: z.boolean(),
    steps: z.array(FixStepResult),
    /** The self-test after the fix (null when not re-run). */
    doctor: DoctorReport.nullable(),
  }),
);
export type FixPlanResult = z.infer<typeof FixPlanResult>;

/** Longest wait for a node's active runs to end before an update plan (`drain_wait_s`). */
export const NODE_UPDATE_MAX_DRAIN_S = 1800;

/**
 * `POST /nodes/:id/update` (task VM-196): an update plan for a node's machine — exact commands, why, the expected
 * downtime — run as root through a probe on the machine, inside a session of its own; the probe is removed afterwards,
 * so no root access from the master stays on the machine. Destructive for controllers: the owner approves exactly this
 * plan (409 `confirmation_required`; the inbox card shows the body). The same step rule as a fix plan: a step that
 * changes remote access, disks or the kernel/bootloader must be the plan's only step.
 */
export const NodeUpdatePlanRequest = named(
  'NodeUpdatePlanRequest',
  z
    .object({
      /** What is updated and why (from the node's update report). */
      reason: z.string().min(1).max(4000),
      /** Expected downtime as the owner should read it (`none`, `~2 min, Docker restarts`, `reboot, ~3 min`). */
      downtime: z.string().min(1).max(200),
      steps: z.array(FixStep).min(1).max(FIX_PLAN_MAX_STEPS),
      /**
       * With runs active on the node: cordon it and wait up to this long for them to end (0 = refuse at once with
       * 409 `runs_active`). The node is cordoned while the plan runs and gets its status back afterwards.
       */
      drain_wait_s: z.int().min(0).max(NODE_UPDATE_MAX_DRAIN_S).default(0),
      /** false (VM-3036): checks the call, then answers with a job that runs it; its log is the output, live. */
      wait: z.boolean().optional(),
    })
    .strict(),
);
export type NodeUpdatePlanRequest = z.input<typeof NodeUpdatePlanRequest>;

export const NodeUpdatePlanResult = named(
  'NodeUpdatePlanResult',
  z.object({
    node_id: Ulid,
    node_name: z.string(),
    probe_id: Ulid,
    probe_name: z.string(),
    ok: z.boolean(),
    steps: z.array(FixStepResult),
    /** Whether the node was cordoned for the plan (it had runs or was ready; its status is back now). */
    cordoned: z.boolean(),
    /** The probe was removed after the plan: nothing on the machine accepts root commands from the master. */
    probe_removed: z.boolean(),
    /** Pending OS updates read through the probe after the plan (null when the read failed). */
    updates_after: NodeOsUpdates.nullable(),
  }),
);
export type NodeUpdatePlanResult = z.infer<typeof NodeUpdatePlanResult>;
