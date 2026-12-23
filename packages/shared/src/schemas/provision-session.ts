/**
 * Provisioning sessions (SPEC §17.36, task 509): an agent session that turns a machine running the probe into a node —
 * inspect → plan → owner approval → execute → join. The master keeps the plan, the approvals and every step's state;
 * root commands go through the probe only for an open session, and the master's safety guard refuses commands that
 * can lock the owner out or touch disks/kernel unless they run inside a step the owner approved for that danger.
 */
import { z } from 'zod';
import { Timestamp, Ulid } from './common.js';
import { ProbeCommand, ProbeExecResult, ProbeInventory, PROBE_EXEC_MAX_S } from './probe.js';
import { named } from './registry.js';

/**
 * What a step may break, each needing the owner's explicit per-step approval (SPEC §17.36 safety rules):
 * `network` = firewall, network configuration, SSH/VPN (remote access); `disk` = formatting, partitions, fstab, mounts
 * of devices; `kernel` = kernel, bootloader, drivers, kernel modules/parameters.
 */
export const PROVISION_DANGERS = ['network', 'disk', 'kernel'] as const;
export const ProvisionDanger = z.enum(PROVISION_DANGERS);
export type ProvisionDanger = z.infer<typeof ProvisionDanger>;

export const PROVISION_STATUSES = [
  'inspecting',
  'awaiting_approval',
  'executing',
  'joining',
  'done',
  'failed',
  'cancelled',
] as const;
export const ProvisionStatus = z.enum(PROVISION_STATUSES);
export type ProvisionStatus = z.infer<typeof ProvisionStatus>;
export const PROVISION_ENDED: readonly ProvisionStatus[] = ['done', 'failed', 'cancelled'];

export const PROVISION_STEP_STATUSES = ['pending', 'approved', 'running', 'done', 'failed', 'skipped'] as const;
export const ProvisionStepStatus = z.enum(PROVISION_STEP_STATUSES);
export type ProvisionStepStatus = z.infer<typeof ProvisionStepStatus>;

const Text = (max: number) => z.string().trim().min(1).max(max);

/** A step as the agent proposes it. */
export const ProvisionStepInput = z.object({
  title: Text(200),
  /** Why the machine needs it (shown to the owner). */
  why: Text(2000),
  /** What changes on the machine (packages, files, services, users). */
  changes: Text(4000),
  /** Dangers the step's commands carry; each one needs the owner's approval of this step. */
  danger: z.array(ProvisionDanger).max(3).default([]),
  /** How to undo it if it goes wrong (required for `network` steps: never cut remote access). */
  rollback: z.string().trim().max(2000).nullable().default(null),
});
export type ProvisionStepInput = z.input<typeof ProvisionStepInput>;

export const ProvisionStep = named(
  'ProvisionStep',
  z.object({
    id: z.string(),
    title: z.string(),
    why: z.string(),
    changes: z.string(),
    danger: z.array(ProvisionDanger),
    rollback: z.string().nullable(),
    status: ProvisionStepStatus,
    /** When the owner approved this dangerous step (null for steps without danger: the plan approval covers them). */
    approved_at: Timestamp.nullable(),
    started_at: Timestamp.nullable(),
    finished_at: Timestamp.nullable(),
    /** The agent's note at the end (what happened, why it failed or was skipped). */
    note: z.string().nullable(),
    /** Number of commands run for the step. */
    commands: z.int().min(0),
    /**
     * The scripts the step ran successfully, in order (task 511: the node recipe re-applies them); the node service
     * script is kept as its first line only (it carries the single-use join token).
     */
    scripts: z.array(z.string()).optional(),
  }),
);
export type ProvisionStep = z.infer<typeof ProvisionStep>;

/** One check of the node smoke test after a provisioned machine joined (task 511). */
export const ProvisionSmokeCheck = z.object({
  name: z.string(),
  ok: z.boolean(),
  detail: z.string(),
});
export type ProvisionSmokeCheck = z.infer<typeof ProvisionSmokeCheck>;

/**
 * The smoke test the master runs when a session ends `done` with a joined node (task 511): the node is connected, a
 * throwaway container runs on its Docker, GPU and KVM work when the inventory has them.
 */
export const ProvisionSmoke = named(
  'ProvisionSmoke',
  z.object({
    status: z.enum(['running', 'passed', 'failed']),
    checks: z.array(ProvisionSmokeCheck),
    started_at: Timestamp,
    finished_at: Timestamp.nullable(),
  }),
);
export type ProvisionSmoke = z.infer<typeof ProvisionSmoke>;

export const ProvisionPlan = named(
  'ProvisionPlan',
  z.object({
    /** Counts the session's proposals; an approval names the one it was given for. Absent from older masters. */
    revision: z.int().min(1).optional(),
    summary: z.string(),
    steps: z.array(ProvisionStep),
    proposed_at: Timestamp,
    /** The owner approved the plan as a whole (dangerous steps still need their own approval). */
    approved_at: Timestamp.nullable(),
    approved_by: z.string().nullable(),
  }),
);
export type ProvisionPlan = z.infer<typeof ProvisionPlan>;

export const PROVISION_AGENT_STATES = ['starting', 'working', 'waiting', 'idle', 'ended'] as const;
export type ProvisionAgentState = (typeof PROVISION_AGENT_STATES)[number];

export const ProvisionSession = named(
  'ProvisionSession',
  z.object({
    id: Ulid,
    probe_id: Ulid,
    /** The probe's name and connection (for lists). */
    probe_name: z.string(),
    probe_connected: z.boolean(),
    status: ProvisionStatus,
    /** The agent run working on it (task 510); null until it starts. */
    run_id: Ulid.nullable(),
    /**
     * What the agent is doing (task VM-185): `starting` (queued/starting), `working` (in a turn), `waiting` (running,
     * its turn ended — it waits for an answer), `idle` (let go after its idle time; a message wakes it), `ended`
     * (its run ended: start it again). null without an agent run; absent from older masters.
     */
    agent: z
      .object({ state: z.enum(PROVISION_AGENT_STATES), run_status: z.string() })
      .nullable()
      .optional(),
    plan: ProvisionPlan.nullable(),
    /** The owner's note with the last rejected plan (the agent revises it). */
    rejection: z.string().nullable(),
    /** The node it became (after join), and the name it joins with (from the join token, task 510). */
    node_id: Ulid.nullable(),
    node_name: z.string().nullable(),
    /** The inbox item asking the owner to approve the plan (open while the plan waits). */
    inbox_id: Ulid.nullable(),
    report: z.string().nullable(),
    error: z.string().nullable(),
    /** The node smoke test after the join (task 511); null before it ran. */
    smoke: ProvisionSmoke.nullable(),
    /** The node recipe saved from the executed plan: a runbook of the global controller's project (task 511). */
    recipe_runbook_id: Ulid.nullable(),
    /** When the probe was removed from the machine and the master (its one-time credentials deleted; task 511). */
    probe_removed_at: Timestamp.nullable(),
    created_by: z.string(),
    created_at: Timestamp,
    updated_at: Timestamp,
    ended_at: Timestamp.nullable(),
  }),
);
export type ProvisionSession = z.infer<typeof ProvisionSession>;

/** `GET /provisions/:id`: the session with the probe's latest inventory (the agent plans from it). */
export const ProvisionSessionDetail = named(
  'ProvisionSessionDetail',
  ProvisionSession.extend({ inventory: ProbeInventory.nullable() }),
);
export type ProvisionSessionDetail = z.infer<typeof ProvisionSessionDetail>;

export const ProvisionSessionCreate = named(
  'ProvisionSessionCreate',
  z.object({
    probe_id: Ulid,
    /** Start the provisioning agent (a chat of the global controller's internal project, task 510); default true. */
    agent: z.boolean().default(true),
    /** Node the agent session runs on (default: placement). */
    node: z.string().max(100).optional(),
  }),
);
export type ProvisionSessionCreate = z.input<typeof ProvisionSessionCreate>;

export const ProvisionPlanPropose = named(
  'ProvisionPlanPropose',
  z.object({ summary: Text(4000), steps: z.array(ProvisionStepInput).min(1).max(50) }),
);
export type ProvisionPlanPropose = z.input<typeof ProvisionPlanPropose>;

/**
 * The owner's approval: the plan as a whole, plus the dangerous steps they approve by id. A dangerous step that is not
 * listed stays `pending` and cannot run; it can be approved later with another call. `plan_revision` is the `revision`
 * of the plan the approval is for: required (400 `revision_required`), except from a run for its own test machine; 409
 * `plan_changed` when the plan was revised since.
 */
export const ProvisionApprove = named(
  'ProvisionApprove',
  z.object({
    steps: z.array(z.string().max(20)).max(50).default([]),
    plan_revision: z.int().min(1).optional(),
  }),
);
export type ProvisionApprove = z.input<typeof ProvisionApprove>;

export const ProvisionReject = named('ProvisionReject', z.object({ note: Text(4000) }));
export type ProvisionReject = z.infer<typeof ProvisionReject>;

export const ProvisionStepUpdate = named(
  'ProvisionStepUpdate',
  z.object({
    status: z.enum(['running', 'done', 'failed', 'skipped']),
    note: z.string().trim().max(4000).optional(),
  }),
);
export type ProvisionStepUpdate = z.infer<typeof ProvisionStepUpdate>;

/**
 * A root command on the machine. Without `step` only during inspection (before the plan is approved). `report`
 * (VM-867, needs `step`): the master also marks the step running before and done (exit 0) or failed after, with the
 * output tail as the step's note (`note` overrides it) — one call per plan step.
 */
export const ProvisionExec = named(
  'ProvisionExec',
  z
    .object({
      step: z.string().max(20).optional(),
      command: ProbeCommand,
      timeout_s: z.int().min(1).max(PROBE_EXEC_MAX_S).default(300),
      report: z.boolean().optional(),
      note: z.string().trim().max(4000).optional(),
    })
    .refine((b) => !b.report || b.step !== undefined, { message: 'report needs step', path: ['report'] })
    .refine((b) => b.note === undefined || b.report === true, { message: 'note needs report', path: ['note'] }),
);
export type ProvisionExec = z.input<typeof ProvisionExec>;

/**
 * The probe's result of the command; with `report` (VM-867) also the step's status and note after it. A node-service
 * step whose node has not connected yet stays `running` (the master refuses `done` before, VM-294).
 */
export const ProvisionExecResult = named(
  'ProvisionExecResult',
  ProbeExecResult.extend({
    step_status: ProvisionStepStatus.optional(),
    step_note: z.string().nullable().optional(),
  }),
);
export type ProvisionExecResult = z.infer<typeof ProvisionExecResult>;

/**
 * `POST /provisions/:id/join` (VM-867): the master mints the node join token and runs the node-service script on the
 * machine inside `step` itself, so neither the token nor the script passes through the agent's shell. The step is
 * marked running, then failed when the script fails, done once the node connected (waiting up to `wait_s`), else it
 * stays running.
 */
export const ProvisionJoin = named(
  'ProvisionJoin',
  z.object({
    step: z.string().max(20),
    /** Node name (default: the probe's name as a slug). */
    name: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
      .optional(),
    /** Time limit of the script (pulls the node image: default 3600 s). */
    timeout_s: z.int().min(1).max(PROBE_EXEC_MAX_S).default(PROBE_EXEC_MAX_S),
    /** How long to wait for the node to connect after the script (default 180 s; 0 = do not wait). */
    wait_s: z.int().min(0).max(900).default(180),
  }),
);
export type ProvisionJoin = z.input<typeof ProvisionJoin>;

export const ProvisionJoinResult = named(
  'ProvisionJoinResult',
  z.object({
    node_name: z.string(),
    /** The node, once it registered with the token. */
    node_id: Ulid.nullable(),
    connected: z.boolean(),
    step_status: ProvisionStepStatus,
    step_note: z.string().nullable(),
    /** The script's result, the token scrubbed from its output. */
    result: ProbeExecResult,
  }),
);
export type ProvisionJoinResult = z.infer<typeof ProvisionJoinResult>;

/** Agent: the machine is joining as a node now (`joining`), or the session ends with a report. */
export const ProvisionFinish = named(
  'ProvisionFinish',
  z.object({
    status: z.enum(['joining', 'done', 'failed']),
    report: z.string().trim().max(20_000).optional(),
    node_id: Ulid.optional(),
  }),
);
export type ProvisionFinish = z.infer<typeof ProvisionFinish>;

/**
 * `POST /provisions/:id/join-token` (task 510): a single-use node join token for the machine, with a ready script that
 * starts the node service from the node image (run it as one `exec` inside the approved node-service step; it reads
 * the master URL from the probe's `/etc/vibemachine/probe.env`). The token is a secret: it is in `script` only.
 */
export const ProvisionJoinToken = named(
  'ProvisionJoinToken',
  z.object({
    node_name: z.string(),
    expires_at: Timestamp,
    ca_fingerprint: z.string().nullable(),
    image: z.string(),
    script: z.string(),
  }),
);
export type ProvisionJoinToken = z.infer<typeof ProvisionJoinToken>;

export const ProvisionJoinTokenRequest = named(
  'ProvisionJoinTokenRequest',
  z.object({
    /** Node name (default: the probe's name as a slug). */
    name: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
      .optional(),
  }),
);
export type ProvisionJoinTokenRequest = z.infer<typeof ProvisionJoinTokenRequest>;

export const ProvisionAgentStart = named(
  'ProvisionAgentStart',
  z.object({
    node: z.string().max(100).optional(),
    /** Start it even when the node's allocatable resources are taken (overcommit, task VM-177). */
    force: z.boolean().optional(),
  }),
);
export type ProvisionAgentStart = z.infer<typeof ProvisionAgentStart>;

/** `DELETE /probes/:id` (task VM-182): what removing a machine did. */
export const ProbeRemoved = named(
  'ProbeRemoved',
  z.object({
    ok: z.literal(true),
    /** Provisioning session records deleted (active ones were cancelled first). */
    sessions_deleted: z.int(),
    /** `undo`: the rollback of every executed step that has one, newest first. */
    rollback: z.array(
      z.object({
        session_id: z.string(),
        step_id: z.string(),
        title: z.string(),
        ok: z.boolean(),
        error: z.string().nullable(),
      }),
    ),
    /** `undo`: the probe service, its binary, env and state were removed from the machine. */
    uninstalled: z.boolean(),
  }),
);
export type ProbeRemoved = z.infer<typeof ProbeRemoved>;

/** `POST /provisions/clear` (task VM-182): ended sessions deleted. */
export const ProvisionsCleared = named('ProvisionsCleared', z.object({ deleted: z.int() }));
export type ProvisionsCleared = z.infer<typeof ProvisionsCleared>;
