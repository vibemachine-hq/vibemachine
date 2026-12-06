/**
 * Environments and deployments (SPEC §17.12, task 160): a project's deploy targets (`dev`, `staging`, `prod`, …) with a
 * deploy action, an optional health check and URL, and a gate. A deployment runs the action as a job — a shell
 * command in a fresh checkout of the project's repos on a node, like an automation script (task 356) — records the
 * commit of each repo, then checks health; an `approval` environment first waits for the owner's approval item.
 */
import { z } from 'zod';
import { Timestamp, Ulid, Version } from './common.js';
import { named } from './registry.js';

/** Environment names: lower-case, digits and dashes (`dev`, `staging`, `prod-eu`). */
export const EnvironmentName = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,39}$/, 'expected a lower-case name such as dev, staging or prod');

/** Name of a node deploy target (VM-230/231): the names a node's `deploy-targets.json` accepts. */
export const DeployTargetName = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,31}$/, 'expected a deploy target name: lower-case letters, digits and -');

/** How an environment is deployed. `script`: `sh -c <command>` in a fresh checkout on a node (compose/systemd too). */
export const DeployAction = named(
  'DeployAction',
  z.object({
    kind: z.literal('script'),
    command: z.string().trim().min(1).max(4000),
    /** Default 15. */
    timeout_minutes: z.int().min(1).max(120).optional(),
    /** Container memory limit, default 1024. */
    memory_mb: z.int().min(128).max(16_384).optional(),
    /**
     * A node deploy target (VM-231): the deployment runs on a node that declares this target in its
     * `deploy-targets.json` and its container gets that target's scoped Docker socket and env. Absent = any node, no
     * Docker.
     */
    target: DeployTargetName.optional(),
  }),
);
export type DeployAction = z.infer<typeof DeployAction>;

/**
 * A health check the deploying node runs beside the deploy (VM-258), after the deploy command succeeded: `http` = the
 * node GETs `url` (e.g. `http://127.0.0.1:3100/api/v1/health` — the node's own view, which the master may not reach)
 * until it answers `expect_status` (200); `command` = `sh -c <command>` in a container like the deploy's (same
 * checkout, env and deploy-target Docker socket), exit 0 passes. Each within `timeout_seconds` (default 60).
 */
export const NodeHealthCheck = named(
  'NodeHealthCheck',
  z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('http'),
      url: z.url({ protocol: /^https?$/ }).max(2000),
      expect_status: z.int().min(100).max(599).optional(),
      timeout_seconds: z.int().min(1).max(600).optional(),
    }),
    z.object({
      kind: z.literal('command'),
      command: z.string().trim().min(1).max(4000),
      timeout_seconds: z.int().min(1).max(600).optional(),
    }),
  ]),
);
export type NodeHealthCheck = z.infer<typeof NodeHealthCheck>;

/** The outcome of one health check of a deployment (VM-258): who ran it, what, pass/fail, why, how long. */
export const HealthCheckResult = named(
  'HealthCheckResult',
  z.object({
    /** `master` = the environment's `url` check; `node` = one of `checks`, run by the deploying node. */
    by: z.enum(['master', 'node']),
    kind: z.enum(['http', 'command']),
    /** The URL or the command. */
    target: z.string(),
    ok: z.boolean(),
    /** `HTTP 200`, `exit 0`, or why it failed (`HTTP 502 (expected 200)`, `no answer within 60 s`, `exit 3: …`). */
    detail: z.string(),
    duration_ms: z.int().min(0),
  }),
);
export type HealthCheckResult = z.infer<typeof HealthCheckResult>;

/**
 * After the deploy action: the master GETs `url` until it answers `expect_status` (default 200) within
 * `timeout_seconds` (60); `checks` (VM-258) run on the deploying node first. At least one of them.
 */
export const HealthCheck = named(
  'HealthCheck',
  z
    .object({
      url: z
        .url({ protocol: /^https?$/ })
        .max(2000)
        .optional(),
      expect_status: z.int().min(100).max(599).optional(),
      timeout_seconds: z.int().min(1).max(600).optional(),
      checks: z.array(NodeHealthCheck).max(10).optional(),
    })
    .refine((h) => h.url !== undefined || (h.checks?.length ?? 0) > 0, {
      message: 'a health check needs a url or node checks',
    }),
);
export type HealthCheck = z.infer<typeof HealthCheck>;

/**
 * An environment's variables (VM-259): `{NAME: value}`, plain (not secret: secrets go to the vault with the environment
 * scope), given to the deploy container below the node deploy target's env. Names `VIBEM_*`, `GIT_*` and `DOCKER_*` are
 * the platform's.
 */
export const EnvironmentVars = z
  .record(
    z
      .string()
      .regex(/^[A-Z_][A-Z0-9_]{0,63}$/, 'expected an UPPER_CASE variable name')
      .refine((n) => !/^(VIBEM_|GIT_|DOCKER_)/.test(n), { message: 'VIBEM_*, GIT_* and DOCKER_* are reserved' }),
    z.string().max(4000),
  )
  .refine((v) => Object.keys(v).length <= 100, { message: 'at most 100 variables' });

export const Environment = named(
  'Environment',
  z.object({
    id: Ulid,
    version: Version,
    project_id: Ulid,
    name: EnvironmentName,
    /** Where the deployed app is reached (shown on the project page). */
    url: z.string().nullable(),
    /** `approval`: every deployment waits for the owner's approval inbox item. */
    gate: z.enum(['none', 'approval']),
    deploy: DeployAction,
    health: HealthCheck.nullable(),
    /** Variables of the deploy container (VM-259); versioned with the environment (entity history). */
    vars: z.record(z.string(), z.string()),
    /**
     * Runs of the project may deploy it themselves (`vibem deploy <env> --wait`, VM-260); null = the gate's default
     * (true for gate `none`, false for `approval`; {@link runsMayDeploy}). A gated environment still waits for approval.
     */
    runs_may_deploy: z.boolean().nullable(),
    created_at: Timestamp,
    updated_at: Timestamp,
  }),
);
export type Environment = z.infer<typeof Environment>;

export const EnvironmentCreate = named(
  'EnvironmentCreate',
  z.object({
    name: EnvironmentName,
    url: z
      .url({ protocol: /^https?$/ })
      .max(2000)
      .nullable()
      .optional(),
    gate: z.enum(['none', 'approval']).optional(),
    deploy: DeployAction,
    health: HealthCheck.nullable().optional(),
    vars: EnvironmentVars.optional(),
    /** VM-260; null or absent = the gate's default. */
    runs_may_deploy: z.boolean().nullable().optional(),
  }),
);
export type EnvironmentCreate = z.infer<typeof EnvironmentCreate>;

export const EnvironmentPatch = named(
  'EnvironmentPatch',
  z.object({
    /** Rename (task VM-103): deploy actions of the project's automations and schedules follow; 409 when taken. */
    name: EnvironmentName.optional(),
    url: z
      .url({ protocol: /^https?$/ })
      .max(2000)
      .nullable()
      .optional(),
    gate: z.enum(['none', 'approval']).optional(),
    deploy: DeployAction.optional(),
    health: HealthCheck.nullable().optional(),
    /** Replaces all variables. */
    vars: EnvironmentVars.optional(),
    /** VM-260; null = back to the gate's default. */
    runs_may_deploy: z.boolean().nullable().optional(),
  }),
);
export type EnvironmentPatch = z.infer<typeof EnvironmentPatch>;

/**
 * Whether runs of the project may deploy an environment (VM-260): its `runs_may_deploy`, else the gate's default — dev
 * environments (gate `none`) are automatic, gated ones are not.
 */
export function runsMayDeploy(env: Pick<Environment, 'gate' | 'runs_may_deploy'>): boolean {
  return env.runs_may_deploy ?? env.gate !== 'approval';
}

/** A git branch or tag name a deployment may name (no option-like, path-escaping or ref-syntax names). */
export const DeployRefName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/, 'expected a branch or tag name')
  .refine((s) => !s.includes('..') && !s.endsWith('.lock') && !s.endsWith('/') && !s.endsWith('.'), {
    message: 'expected a branch or tag name',
  });

/** A commit id: 7–64 hex digits (abbreviated ids work when the session's clone has the commit). */
export const CommitSha = z.string().regex(/^[0-9a-f]{7,64}$/, 'expected a commit id (7–64 hex digits)');

/**
 * What a deployment checks out (VM-255): a branch's head, a tag, given commits per repo, or exactly the commits a
 * previous deployment recorded. Branch and tag: every repo that has it checks it out, the others their merge branch
 * (none has it → the deployment fails); `commit` pins the named repos, the others stay at their merge branch head.
 * Absent = every repo's merge branch head (the default before VM-255).
 */
export const DeploySource = named(
  'DeploySource',
  z.union([
    z.strictObject({ branch: DeployRefName }),
    z.strictObject({ tag: DeployRefName }),
    z.strictObject({
      commit: z
        .record(z.string().min(1).max(200), CommitSha)
        .refine((r) => Object.keys(r).length >= 1 && Object.keys(r).length <= 50, {
          message: 'name 1–50 repos with their commits',
        }),
    }),
    z.strictObject({ deployment: Ulid }),
  ]),
);
export type DeploySource = z.infer<typeof DeploySource>;

/** A deployment run outside VibeMachine and recorded (VM-261): nothing was executed by VibeMachine. */
export const ExternalSource = z.strictObject({
  external: z.strictObject({
    /** What was deployed (an image tag, a release name). */
    artifact: z.string().max(500).optional(),
  }),
});

/** What a deployment deployed: a deploy source, or an external record (VM-261). */
export const DeploymentSource = named('DeploymentSource', z.union([DeploySource, ExternalSource]));
export type DeploymentSource = z.infer<typeof DeploymentSource>;

/**
 * Body of `POST /environments/:id/deployments/record` (VM-261): a deployment someone ran outside VibeMachine (the
 * owner's prod script, CI). Nothing is executed; the deployment is stored as it happened.
 */
export const DeploymentRecord = named(
  'DeploymentRecord',
  z.object({
    /** Commit per repo name (1–50). */
    commits: z
      .record(z.string().min(1).max(200), CommitSha)
      .refine((c) => Object.keys(c).length >= 1 && Object.keys(c).length <= 50, {
        message: 'name 1–50 repos with their commits',
      }),
    artifact: z.string().min(1).max(500).optional(),
    status: z.enum(['succeeded', 'failed']),
    started_at: Timestamp.optional(),
    /** Default: now. */
    ended_at: Timestamp.optional(),
    /** Why it failed. */
    error: z.string().max(2000).optional(),
  }),
);
export type DeploymentRecord = z.infer<typeof DeploymentRecord>;

/** Body of `POST /environments/:id/deploy` (optional; VM-255). */
export const DeployRequest = named(
  'DeployRequest',
  z.object({
    source: DeploySource.optional(),
  }),
);
export type DeployRequest = z.infer<typeof DeployRequest>;

/**
 * Body of `POST /environments/:id/rollback` (VM-256): `to` = a succeeded deployment of the environment; default the
 * newest succeeded one before the newest succeeded one (what runs now).
 */
export const RollbackRequest = named(
  'RollbackRequest',
  z.object({
    to: Ulid.optional(),
  }),
);
export type RollbackRequest = z.infer<typeof RollbackRequest>;

export const DEPLOYMENT_STATUSES = [
  'pending_approval',
  'queued',
  'running',
  'succeeded',
  'failed',
  'rejected',
] as const;
export const DeploymentStatus = named('DeploymentStatus', z.enum(DEPLOYMENT_STATUSES));
export type DeploymentStatus = z.infer<typeof DeploymentStatus>;

export const Deployment = named(
  'Deployment',
  z.object({
    id: Ulid,
    project_id: Ulid,
    environment_id: Ulid,
    /** The environment's name when it was deployed. */
    environment: z.string(),
    status: DeploymentStatus,
    /**
     * What was asked for (VM-255); null = the merge branch heads (also every deployment before VM-255); `{external}` =
     * recorded, run outside VibeMachine (VM-261).
     */
    source: DeploymentSource.nullable(),
    /** Commit deployed per repo (what the checkout started from: the source, else the `merge_to` head). */
    commits: z.record(z.string(), z.string()),
    /**
     * The environment version it ran with (VM-256; entity history §17.18): set when the job starts; a rollback runs
     * with its target's. Null before it ran (and for deployments older than VM-256).
     */
    environment_version: z.int().min(1).nullable(),
    /** A rollback (VM-256): the deployment whose commits and environment version it restores. */
    rollback_of: Ulid.nullable(),
    /** Results of its health checks, node checks first (VM-258); empty before they ran or without any. */
    health: z.array(HealthCheckResult),
    /** Who asked: `owner`, `controller:<project>`, `automation:<id>`, `run:<id>` (VM-260). */
    triggered_by: z.string(),
    job_id: Ulid.nullable(),
    /** The approval item of a gated environment. */
    inbox_item_id: Ulid.nullable(),
    /** Why it failed or was rejected. */
    error: z.string().nullable(),
    created_at: Timestamp,
    started_at: Timestamp.nullable(),
    ended_at: Timestamp.nullable(),
  }),
);
export type Deployment = z.infer<typeof Deployment>;
