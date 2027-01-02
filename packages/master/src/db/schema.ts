/**
 * Drizzle schema of the master database (SPEC §4). Column names are the snake_case API field names, so rows map
 * almost 1:1 onto the shared zod types. Arrays and objects are JSON text columns; booleans are 0/1 integers;
 * timestamps are UTC ISO strings; ids are ULIDs.
 *
 * After changing this file run `pnpm --filter @vibem/master db:generate` and commit the new SQL migration in
 * `packages/master/drizzle/`.
 *
 * Only type imports from `@vibem/shared` here: drizzle-kit loads this file on its own and must not resolve the
 * workspace package at runtime.
 */
import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
  type AnySQLiteColumn,
} from 'drizzle-orm/sqlite-core';
import type {
  ControllerEventKind,
  ControllerEventMessage,
  ControllerEventState,
  BuildFacts,
  BuildTargetKind,
  BuildTestState,
  RunProfile,
  TaskMerge,
  TaskRunWait,
  TaskPreGate,
  MasterBuildRef,
  MasterUpdateSmoke,
  MasterUpdateTask,
  ControllerRequestCause,
  FollowupFor,
  FollowupKind,
  DiagnosisFacts,
  DiagnosisKind,
  DiagnosisOutcome,
  DiagnosisStatus,
  DiagnosisTarget,
  FollowupStatus,
  ConfirmationRequest,
  ConfirmationResult,
  ConfirmationState,
  AutomationAction,
  PausePointTrigger,
  PipelineBuildInput,
  PipelineRules,
  PipelineRunBuild,
  PipelineRunStatus,
  PipelineRunStep,
  PipelineRunTrigger,
  PipelineStep,
  PipelineTrigger,
  IntegrationAuth,
  IntegrationCapability,
  IntegrationHealth,
  IntegrationKind,
  IntegrationSource,
  IntegrationTestResult,
  AutomationWhen,
  AccountNodeState,
  RunControlState,
  RunResources,
  RunResourcesUsed,
  RunPipelineStep,
  RunPushedTip,
  GpuInfo,
  GpuShare,
  RunStamps,
  RunVerdict,
  AccountKind,
  ArtifactKind,
  McpInstall,
  AccountState,
  InboxOwnerCheck,
  TaskOwnerCheck,
  DeviceKind,
  DeviceMatch,
  DeviceOwnerUse,
  TestDeviceConnection,
  TestDeviceFacts,
  DeviceProtect,
  InboxAnswer,
  InboxMessage,
  InboxSuggestion,
  InboxSecretEntry,
  InboxOption,
  InboxStatus,
  InboxType,
  JsonObject,
  Runbook,
  RunbookInput,
  RunbookTrigger,
  ScheduleAction,
  McpTransport,
  MemoryKind,
  MemorySource,
  MilestoneStatus,
  ModelOverride,
  NodeCapacity,
  NodeEnvVar,
  NodeMount,
  NodeResourceSettings,
  NodeHeartbeat,
  NodeCordonReason,
  NodeStatus,
  ProjectCreator,
  ProjectKind,
  ProjectStatus,
  ProbeInventory,
  ProvisionPlan,
  ProvisionSmoke,
  PromptScope,
  Provider,
  GitLink,
  GitLinkKind,
  GitLinkIntake,
  GitLinkState,
  RepoIntegration,
  RepoMirror,
  RepoRole,
  RunCommit,
  RunLogState,
  RunLogStep,
  RunMode,
  RunStatus,
  TaskMode,
  TaskRequirements,
  TaskSize,
  TaskStatus,
  TaskType,
  Urgency,
  Usage,
  UsageWindow,
  ProviderLimits,
  WorkMode,
} from '@vibem/shared';

const json = <T>(name: string) => text(name, { mode: 'json' }).$type<T>();
const bool = (name: string) => integer(name, { mode: 'boolean' });
/** Optimistic-concurrency counter (SPEC §17.1): 1 on insert, +1 on every update (repositories bump it). */
const ver = () => integer('version').notNull().default(1);

/** SPEC §4.1. `key_prefix` + `task_counter` allocate per-project task keys (`PREFIX-N`). */
export const projects = sqliteTable('projects', {
  id: text('id').primaryKey(),
  version: ver(),
  slug: text('slug').notNull().unique(),
  key_prefix: text('key_prefix').notNull().unique(),
  task_counter: integer('task_counter').notNull().default(0),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  status: text('status').$type<ProjectStatus>().notNull().default('active'),
  /** `product` | `workshop` (SPEC §17.34, task 328). */
  kind: text('kind').$type<ProjectKind>().notNull().default('product'),
  /** Dormant workshop since (task 441); null = awake. */
  dormant_since: text('dormant_since'),
  priority: integer('priority').notNull().default(0),
  created_at: text('created_at').notNull(),
  config_overrides: json<JsonObject>('config_overrides').notNull(),
  definition_of_done: text('definition_of_done').notNull().default(''),
  /** Name of the git provider hosting the project (decision 59, task 411); recorded at creation. */
  git_provider: text('git_provider'),
  /**
   * Internal project of the master (task 77): holds the global controller's session and workspace; not listed with the
   * owner's projects. At most one.
   */
  internal: bool('internal').notNull().default(false),
  /** Who created it (task VM-1423); projects from before are backfilled from the activity log, else the owner. */
  created_by: json<ProjectCreator>('created_by').notNull().default({ kind: 'owner', id: null }),
  /** In the trash since (decision 65, task 452); null = not deleted. */
  deleted_at: text('deleted_at'),
  /** When the trashed project is purged. */
  purge_at: text('purge_at'),
  /** Internal: the deletion record (status before, plan, who); not part of the API shape. */
  deletion: json<ProjectDeletionRecord>('deletion'),
});

/** Stored with a trashed project (task 452). */
export interface ProjectDeletionRecord {
  previous_status: ProjectStatus;
  by: string;
  /** Ids of VibeMachine-created repos the owner keeps on the provider. */
  keep_repo_ids: string[];
}

/** SPEC §4.2 */
export const repos = sqliteTable(
  'repos',
  {
    id: text('id').primaryKey(),
    version: ver(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    role: text('role').$type<RepoRole>().notNull(),
    remote: text('remote').notNull().default(''),
    /** Name of the git provider hosting this repo when it is not the project's (VM-3117); null = the project's. */
    host: text('host'),
    path: text('path').notNull(),
    default_branch: text('default_branch').notNull(),
    readonly: bool('readonly').notNull().default(false),
    push_allow: json<string[]>('push_allow').notNull(),
    push_deny: json<string[]>('push_deny').notNull(),
    agent_branch_pattern: text('agent_branch_pattern').notNull(),
    merge_to: text('merge_to').notNull(),
    /** Vault secret with the remote's credential (generic remotes, SPEC §17.33, task 332); null = none. */
    credential: text('credential'),
    /** Push-only mirror remotes (task 335). */
    mirrors: json<RepoMirror[]>('mirrors').notNull().default([]),
    /**
     * The project may get git-provider access to this repo (run tokens, provider merges, branch protection, task 414):
     * set when the provider provisioned it for the project or the owner set its remote; never by controllers.
     */
    provider_access: bool('provider_access').notNull().default(false),
    /**
     * The owner stands behind the remote (VM-2270): the provider provisioned it or a trusted actor set it. Integration
     * calls and pipeline git steps act only on such repos.
     */
    remote_trusted: bool('remote_trusted').notNull().default(false),
    /** The owner set the name (VM-2272): settings that name repos across projects count only for such repos. */
    name_trusted: bool('name_trusted').notNull().default(false),
    /** `direct` or `pull_request` (SPEC §17.13, task VM-21). */
    integration: text('integration').$type<RepoIntegration>().notNull().default('direct'),
    /** Issues of the repo on the git provider become tasks (task VM-21). */
    issue_sync: bool('issue_sync').notNull().default(false),
  },
  (t) => [
    uniqueIndex('repos_project_name_uq').on(t.project_id, t.name),
    // Exactly one workspace repo per project (SPEC §4.2): at most one enforced here.
    uniqueIndex('repos_one_workspace_uq')
      .on(t.project_id)
      .where(sql`role = 'workspace'`),
  ],
);

/**
 * Pull requests VibeMachine opened and issues it synced (SPEC §17.13, task VM-21): one row per provider object; the
 * sync reads new comments after `seen` and moves the linked tasks when the object is merged or closed.
 */
export const gitLinks = sqliteTable(
  'git_links',
  {
    id: text('id').primaryKey(),
    version: ver(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    repo_id: text('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<GitLinkKind>().notNull(),
    number: integer('number').notNull(),
    url: text('url').notNull(),
    title: text('title').notNull(),
    state: text('state').$type<GitLinkState>().notNull(),
    run_id: text('run_id'),
    task_ids: json<string[]>('task_ids').notNull().default([]),
    head: text('head'),
    base: text('base'),
    /** Highest comment / review id already turned into task notes. */
    seen: json<GitLink['seen']>('seen').notNull().default({ comment: 0, review: 0 }),
    /** Issues: the author's login (task VM-1227: the intake's daily limit). */
    author: text('author'),
    /** Issues of a tracker: the author's account id (the daily limit counts by it; `author` is a display name). */
    author_id: text('author_id'),
    /** Issues: what the intake did (task VM-1227). */
    intake: text('intake').$type<GitLinkIntake>(),
    intake_reason: text('intake_reason'),
    /** Issues: the task status already reported on the issue (task VM-1227: `close_on_done` off reports once). */
    reported: text('reported'),
    /** Tracker issues: the mapped status the issue had when last compared with its task (VM-2426). */
    remote_status: text('remote_status'),
    created_at: text('created_at').notNull(),
    updated_at: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('git_links_repo_kind_number_uq').on(t.repo_id, t.kind, t.number),
    index('git_links_project_idx').on(t.project_id, t.state),
  ],
);

/** SPEC §4.4 */
export const milestones = sqliteTable(
  'milestones',
  {
    id: text('id').primaryKey(),
    version: ver(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    title: text('title').notNull(),
    acceptance: json<string[]>('acceptance').notNull(),
    order: integer('order').notNull().default(0),
    status: text('status').$type<MilestoneStatus>().notNull().default('open'),
    /** Last test-run check of the acceptance (SPEC §4.4); null = not checked (or the check failed). */
    checked: json<{ at: string; by: string; note: string | null }>('checked'),
    /** The last check when it failed (VM-2602); at most one of `checked` and `failed_check` is set. */
    failed_check: json<{ at: string; by: string; note: string | null }>('failed_check'),
  },
  (t) => [uniqueIndex('milestones_project_key_uq').on(t.project_id, t.key)],
);

/** SPEC §17.35: parallel lanes within a project (task 474). */
export const lanes = sqliteTable(
  'lanes',
  {
    id: text('id').primaryKey(),
    version: ver(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    name: text('name').notNull(),
    status: text('status').$type<'open' | 'closed'>().notNull().default('open'),
    task_ids: json<string[]>('task_ids').notNull(),
    /** VM-863: strict order (`task_ids` in order), the policy for a held first task, merge wait. */
    ordered: integer('ordered', { mode: 'boolean' }).notNull().default(false),
    order_policy: text('order_policy').$type<'stop' | 'skip'>().notNull().default('stop'),
    wait_for_merge: integer('wait_for_merge', { mode: 'boolean' }).notNull().default(false),
    filter: json<{ milestone_id?: string; labels?: string[] }>('filter'),
    owned_paths: json<string[]>('owned_paths').notNull(),
    model: text('model'),
    node: text('node'),
    /** Account, model and effort for the lane's tasks (VM-1910); null = none. */
    run_profile: json<RunProfile>('run_profile'),
    justification: text('justification').notNull(),
    decision_id: text('decision_id'),
    paused: json<{ reason: string; task_id: string | null; task_ids?: string[]; at: string }>('paused'),
    created_by: text('created_by').notNull(),
    created_at: text('created_at').notNull(),
    closed_at: text('closed_at'),
    closed_reason: text('closed_reason'),
  },
  (t) => [
    uniqueIndex('lanes_project_key_uq').on(t.project_id, t.key),
    index('lanes_project_status').on(t.project_id, t.status),
  ],
);

/** SPEC §4.3. `seq` is the number in the key (`PREFIX-<seq>`). */
export const tasks = sqliteTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    version: ver(),
    key: text('key').notNull().unique(),
    seq: integer('seq').notNull(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    acceptance: json<string[]>('acceptance').notNull(),
    type: text('type').$type<TaskType>().notNull(),
    status: text('status').$type<TaskStatus>().notNull(),
    source: text('source').notNull(),
    /** Untrusted external content (VM-844): quoted as data in prompts; ready only after the owner's approval. */
    untrusted: bool('untrusted').notNull().default(false),
    external_url: text('external_url'),
    trust_approved_by: text('trust_approved_by'),
    priority: integer('priority').notNull(),
    /** S/M/L (VM-1659): the model policy's `when.sizes`. */
    size: text('size').$type<TaskSize>().notNull().default('M'),
    milestone_id: text('milestone_id').references(() => milestones.id, { onDelete: 'set null' }),
    parent_id: text('parent_id').references((): AnySQLiteColumn => tasks.id, { onDelete: 'set null' }),
    /** The task a research task answers (VM-225): its findings flow back there when it goes to review. */
    for_task_id: text('for_task_id').references((): AnySQLiteColumn => tasks.id, { onDelete: 'set null' }),
    /** The task this cancelled one doubles (VM-2826); null unless cancelled as a duplicate. */
    duplicate_of: text('duplicate_of').references((): AnySQLiteColumn => tasks.id, { onDelete: 'set null' }),
    /** A side run working on this task may file ready follow-ups; without it they land in backlog (VM-225, VM-880). */
    allow_tasks: bool('allow_tasks').notNull().default(false),
    depends_on: json<string[]>('depends_on').notNull(),
    labels: json<string[]>('labels').notNull(),
    mode: text('mode').$type<TaskMode>().notNull(),
    requirements: json<TaskRequirements>('requirements').notNull(),
    model_override: json<ModelOverride>('model_override').notNull(),
    /** Account, model and effort for the task's dev runs (VM-1910); null = none (the lane's applies). */
    run_profile: json<RunProfile>('run_profile'),
    /** Why its run profile's account or provider keeps it from starting (VM-1911); null = nothing holds it. */
    run_wait: json<TaskRunWait>('run_wait'),
    owner_review: bool('owner_review').notNull().default(false),
    attempts: integer('attempts').notNull().default(0),
    max_attempts: integer('max_attempts').notNull(),
    handoff: text('handoff'),
    assumptions: json<string[]>('assumptions').notNull(),
    waiting_on: text('waiting_on'),
    created_by: text('created_by').notNull(),
    created_at: text('created_at').notNull(),
    updated_at: text('updated_at').notNull(),
    started_at: text('started_at'),
    done_at: text('done_at'),
    /** Repos merged per task on review (task VM-1603): repo name → {sha, at, run_id, base, paths}. */
    merged: json<Record<string, TaskMerge>>('merged'),
    /** The pre-merge gate holding the task's work, or its result (VM-1700); null = never held for it. */
    pre_gate: json<TaskPreGate>('pre_gate'),
    /** Extra checks on top of the standard verification (VM-1746): what runs must also do and report; null = none. */
    verification: text('verification'),
    /** A test run for document-only work (VM-2736): false = none, true = always; null = by the task's type. */
    test_verification: bool('test_verification'),
    /** The split owner check a test run works on first (task VM-3124); null = none. */
    owner_check: json<TaskOwnerCheck>('owner_check'),
    /** The work cycle the task belongs to (task VM-1607): `cycles.seq` of its project; null = in none. */
    cycle_seq: integer('cycle_seq'),
    /** Repo-relative globs the task will change (VM-1643, its footprint for automatic parallelism); [] = not given. */
    paths: json<string[]>('paths').notNull().default([]),
  },
  (t) => [
    uniqueIndex('tasks_project_seq_uq').on(t.project_id, t.seq),
    index('tasks_project_status_idx').on(t.project_id, t.status),
    index('tasks_milestone_idx').on(t.milestone_id),
    index('tasks_parent_idx').on(t.parent_id),
    // The scheduler's cycle counts (VM-3081).
    index('tasks_project_cycle_idx').on(t.project_id, t.cycle_seq, t.status),
    // The board (VM-3078): what changed since its last load, and the newest closed tasks.
    index('tasks_project_updated_idx').on(t.project_id, t.updated_at),
    index('tasks_project_closed_idx')
      .on(t.project_id, sql`coalesce("done_at", "updated_at")`)
      .where(sql`status IN ('done', 'cancelled')`),
  ],
);

/** Task notes (task VM-879): append-only, signed; they go with their task. */
export const taskNotes = sqliteTable(
  'task_notes',
  {
    id: text('id').primaryKey(),
    task_id: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    actor: text('actor').notNull(),
    run_id: text('run_id'),
    run_mode: text('run_mode'),
    text: text('text').notNull(),
    created_at: text('created_at').notNull(),
  },
  (t) => [index('task_notes_task_idx').on(t.task_id, t.created_at)],
);

/** Failure diagnoses (task VM-1022, SPEC §6.4 "Failure diagnosis"): failed runs and merge problems sent to the controller, per cause. */
export const diagnoses = sqliteTable(
  'diagnoses',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<DiagnosisKind>().notNull(),
    cause: text('cause').notNull(),
    title: text('title').notNull(),
    facts: text('facts', { mode: 'json' }).$type<DiagnosisFacts>().notNull(),
    target: text('target').$type<DiagnosisTarget>().notNull(),
    status: text('status').$type<DiagnosisStatus>().notNull(),
    count: integer('count').notNull(),
    run_ids: text('run_ids', { mode: 'json' }).$type<string[]>().notNull(),
    outcome: text('outcome').$type<DiagnosisOutcome>(),
    note: text('note'),
    ref: text('ref'),
    notice_id: text('notice_id'),
    created_at: text('created_at').notNull(),
    last_seen_at: text('last_seen_at').notNull(),
    done_at: text('done_at'),
  },
  (t) => [
    index('diagnoses_cause_idx').on(t.project_id, t.cause, t.last_seen_at),
    index('diagnoses_created_idx').on(t.project_id, t.created_at),
  ],
);

/** Deferred follow-ups (task VM-887, SPEC §4.3 "Follow-ups"): a backlog task waiting for a trigger. */
export const followups = sqliteTable(
  'followups',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    task_id: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<FollowupKind>().notNull(),
    ref_id: text('ref_id').notNull(),
    env: text('env'),
    /** The pipeline `env` named at creation (VM-2376); no foreign key: a deleted one must stay recognizable. */
    pipeline_id: text('pipeline_id'),
    for: text('for').$type<FollowupFor>().notNull(),
    status: text('status').$type<FollowupStatus>().notNull(),
    when: text('when').notNull(),
    created_by: text('created_by').notNull(),
    created_at: text('created_at').notNull(),
    fired_at: text('fired_at'),
  },
  (t) => [index('followups_status_idx').on(t.status, t.project_id), index('followups_task_idx').on(t.task_id)],
);

/** SPEC §4.7 */
export const nodes = sqliteTable('nodes', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(),
  arch: text('arch').notNull(),
  status: text('status').$type<NodeStatus>().notNull().default('ready'),
  /** Why it is cordoned (task VM-450); null when it is not. */
  cordon_reason: text('cordon_reason').$type<NodeCordonReason>(),
  labels: json<Record<string, string>>('labels').notNull(),
  taints: json<string[]>('taints').notNull(),
  capacity: json<NodeCapacity>('capacity').notNull(),
  work_windows: json<string[]>('work_windows').notNull(),
  last_heartbeat: json<NodeHeartbeat>('last_heartbeat'),
  vibem_version: text('vibem_version').notNull().default(''),
  /** Owner-set resource settings (SPEC §4.7.1, task 131). */
  resources: json<NodeResourceSettings>('resources')
    .notNull()
    .default(sql`'{}'`),
  /** Owner-set node settings (task VM-134): catalog key → value. */
  settings: json<Record<string, unknown>>('settings')
    .notNull()
    .default(sql`'{}'`),
  /** Automatic mounts and env vars of runs on this node (task VM-135). */
  mounts: json<NodeMount[]>('mounts')
    .notNull()
    .default(sql`'[]'`),
  env: json<NodeEnvVar[]>('env')
    .notNull()
    .default(sql`'[]'`),
  version: ver(),
});

/** SPEC §4.9 */
export const accounts = sqliteTable(
  'accounts',
  {
    id: text('id').primaryKey(),
    version: ver(),
    provider: text('provider').$type<Provider>().notNull(),
    name: text('name').notNull(),
    kind: text('kind').$type<AccountKind>().notNull(),
    nodes: json<string[]>('nodes').notNull(),
    priority: integer('priority').notNull().default(0),
    /** Palette index of the account's colour (task VM-348). */
    color: integer('color').notNull().default(0),
    state: text('state').$type<AccountState>().notNull().default('ok'),
    /** Switched on by the owner (VM-739); false = placement skips the account. */
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    limited_until: text('limited_until'),
    usage_windows: json<{ five_hour: UsageWindow; weekly: UsageWindow }>('usage_windows').notNull(),
    /** Provider-reported limit windows (task 528); null = unknown. */
    provider_limits: json<ProviderLimits | null>('provider_limits'),
    allowed_projects: json<string[]>('allowed_projects').notNull(),
    secret: text('secret'),
    state_reason: text('state_reason'),
    /** Node-login state per node (task 215). */
    node_states: json<Record<string, AccountNodeState>>('node_states')
      .notNull()
      .default(sql`'{}'`),
    /** Subscription plan (VM-970); null = unknown. */
    plan: text('plan'),
    /** `provider` (read from a node login) or `owner` (set by hand, wins). */
    plan_source: text('plan_source').$type<'provider' | 'owner'>(),
    /** Last time the provider accepted the credential (VM-2189: a key check, a session, a Test); null = never. */
    checked_at: text('checked_at'),
    /** When the owner last replaced the credential (VM-2249); null = never since the account was added. */
    credential_at: text('credential_at'),
  },
  (t) => [uniqueIndex('accounts_name_uq').on(t.name)],
);

/** SPEC §4.6 */
export const runs = sqliteTable(
  'runs',
  {
    id: text('id').primaryKey(),
    version: ver(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    mode: text('mode').$type<RunMode>().notNull(),
    node_id: text('node_id').references(() => nodes.id, { onDelete: 'set null' }),
    account_id: text('account_id').references(() => accounts.id, { onDelete: 'set null' }),
    provider: text('provider').$type<Provider>().notNull(),
    model: text('model').notNull(),
    effort: text('effort').notNull(),
    image_digest: text('image_digest'),
    status: text('status').$type<RunStatus>().notNull().default('queued'),
    reason: text('reason'),
    task_ids: json<string[]>('task_ids').notNull(),
    created_at: text('created_at').notNull(),
    started_at: text('started_at'),
    ended_at: text('ended_at'),
    usage: json<Usage>('usage').notNull(),
    branches: json<Record<string, string>>('branches').notNull(),
    commits: json<RunCommit[]>('commits').notNull(),
    progress: bool('progress').notNull().default(false),
    transcript_ref: text('transcript_ref'),
    session_ref: text('session_ref'),
    /** Current context and the model's window (task VM-78); null = not known. */
    context_tokens: integer('context_tokens'),
    context_window: integer('context_window'),
    takeover: bool('takeover').notNull().default(false),
    /** Parallel lane of a dev run (SPEC §17.35, task 475); null = the main stream. */
    lane_id: text('lane_id'),
    /** The run's container runs as root (config `run_as`, task 139). */
    as_root: bool('as_root').notNull().default(false),
    /** The project had full machine access when the run was created (decision 67, task VM-36). */
    full_access: bool('full_access').notNull().default(false),
    /** Parallel test sessions (task VM-657): `gate` runs the pass's full quality gate, `tasks` targeted checks only. */
    test_role: text('test_role', { enum: ['gate', 'tasks'] }),
    /** `docker` or `host` (task 467). */
    runtime: text('runtime', { enum: ['docker', 'host'] })
      .notNull()
      .default('docker'),
    /** Version stamps (SPEC §17.7, task 156); `{}` on runs from before = nothing known. */
    stamps: json<Partial<RunStamps>>('stamps')
      .notNull()
      .default(sql`'{}'`),
    /** Requests and limits (SPEC §4.7.1, task 212); null on runs from before. */
    resources: json<RunResources>('resources'),
    /** Manual control state (SPEC §17.29, task 184); null = never controlled. */
    control: json<RunControlState>('control'),
    /** Peak memory, limit and OOM from the node's `run.exit` (task VM-441); null while running and from older nodes. */
    resources_used: json<RunResourcesUsed>('resources_used'),
    /** repo name → the run branch tip its remote has (task VM-944); null = no push recorded. */
    pushed: json<Record<string, RunPushedTip>>('pushed'),
    /** The pipeline step of an `agent` step's run (task VM-1190); null for every other run. */
    pipeline_step: json<RunPipelineStep>('pipeline_step'),
    /** That run's verdict (`vibem verdict`); null until given. */
    verdict: json<RunVerdict>('verdict'),
    /**
     * The reason of a stop asked of the node whose exit has not come yet (VM-1456): survives a master restart, cleared
     * on idle and end. Internal: the runs repository keeps it out of the API shape.
     */
    stop_requested: text('stop_requested'),
    /**
     * The CPU limit the thermal policy gives back once the node cooled down (VM-2388): survives a master restart; null =
     * not lowered. Not in `control`, which every control call replaces with the node's answer. Internal, like
     * `stop_requested`.
     */
    thermal_cpus: real('thermal_cpus'),
    /**
     * The summary of a dev/test/merge/research/design run (`vibem summary` or the one VibeMachine generates after it,
     * VM-1925): kept on the run, not in memory. Internal: only `GET /runs/:id` carries it. Controller and chat
     * summaries stay memory `run_summary`.
     */
    summary: text('summary'),
    /**
     * The global controller's chat of a controller run (VM-2120): each chat is its own chain of controller sessions;
     * null = the main chat (and every project controller's run).
     */
    chat_id: text('chat_id'),
  },
  (t) => [
    index('runs_project_idx').on(t.project_id, t.created_at),
    // The active runs of a project, asked many times per scheduler pass (VM-3081).
    index('runs_project_status_idx').on(t.project_id, t.status, t.created_at),
    index('runs_status_idx').on(t.status),
    index('runs_node_idx').on(t.node_id),
    // The last context window of an account and model, asked for every entry of a session without one (VM-3081).
    index('runs_account_window_idx').on(t.account_id, t.model, t.created_at, t.context_window),
  ],
);

/** SPEC §4.8 */
export const devices = sqliteTable(
  'devices',
  {
    id: text('id').primaryKey(),
    version: ver(),
    node_id: text('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<DeviceKind>().notNull(),
    match: json<DeviceMatch>('match').notNull(),
    label: text('label').notNull().default(''),
    /** Discovery's name, current device node and last report (task 518). */
    name: text('name').notNull().default(''),
    dev_path: text('dev_path'),
    last_seen_at: text('last_seen_at'),
    connected: bool('connected').notNull().default(false),
    expose: bool('expose').notNull().default(false),
    exclusive: bool('exclusive').notNull().default(false),
    protect: text('protect').$type<DeviceProtect>().notNull().default('none'),
    /** Projects whose runs may get it (task 521): ids, or every project with `all_projects`; none by default. */
    allowed_projects: json<string[]>('allowed_projects').notNull().default([]),
    all_projects: bool('all_projects').notNull().default(false),
    lock_run_id: text('lock_run_id').references(() => runs.id, { onDelete: 'set null' }),
    /** GPU facts from discovery (task VM-189). */
    gpu: json<GpuInfo>('gpu'),
    /** GPUs (task VM-271): exclusive (lock_run_id) or shared by up to max_shared_runs runs (shared_run_ids). */
    share: text('share').$type<GpuShare>().notNull().default('exclusive'),
    max_shared_runs: integer('max_shared_runs'),
    shared_run_ids: json<string[]>('shared_run_ids').notNull().default([]),
  },
  (t) => [index('devices_node_idx').on(t.node_id)],
);

/** Test devices (SPEC §4.8, task VM-3120): whatever connects them, held by one run at a time. */
export const testDevices = sqliteTable('test_devices', {
  id: text('id').primaryKey(),
  version: ver(),
  name: text('name').notNull(),
  connection: json<TestDeviceConnection>('connection').notNull(),
  /** Vault secret name, never a value. */
  credential: text('credential'),
  labels: json<string[]>('labels').notNull().default([]),
  notes: text('notes').notNull().default(''),
  allowed_projects: json<string[]>('allowed_projects').notNull().default([]),
  all_projects: bool('all_projects').notNull().default(false),
  facts: json<TestDeviceFacts>('facts'),
  facts_at: text('facts_at'),
  /** null = not checked yet. */
  online: bool('online'),
  last_seen_at: text('last_seen_at'),
  lock_run_id: text('lock_run_id').references(() => runs.id, { onDelete: 'set null' }),
  /** "In use by me" of the owner. */
  owner_use: json<DeviceOwnerUse>('owner_use'),
});

/** SPEC §4.5. `project_id` null = global item. */
export const inboxItems = sqliteTable(
  'inbox_items',
  {
    id: text('id').primaryKey(),
    version: ver(),
    project_id: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    type: text('type').$type<InboxType>().notNull(),
    title: text('title').notNull(),
    context: text('context').notNull().default(''),
    options: json<InboxOption[]>('options').notNull(),
    default_option: text('default_option'),
    urgency: text('urgency').$type<Urgency>().notNull().default('normal'),
    blocking: bool('blocking').notNull().default(false),
    task_ids: json<string[]>('task_ids').notNull(),
    run_id: text('run_id').references(() => runs.id, { onDelete: 'set null' }),
    gate: text('gate'),
    /**
     * The account a "Re-login account X [on node Y]" item is about (task 555): the inbox offers Re-login. No foreign
     * key (SQLite cannot add one with ON DELETE to an existing table); a deleted account just loses the action.
     */
    account_id: text('account_id'),
    /** With `account_id`: the node whose login must be renewed (node logins only). */
    node_id: text('node_id'),
    /**
     * Health items (task VM-125): what the item is about (`doctor:node.runtime@<node>`, `placement:<project>`); one open
     * item per key — the episode — raised and resolved by code, never by an LLM.
     */
    dedup_key: text('dedup_key'),
    /** Health items (task VM-145): the owner muted the key's check until then (ISO); null = not muted. */
    muted_until: text('muted_until'),
    /**
     * Question groups (task VM-927): related one-question items of a run share this id (e.g. `VM-823-ai-setup`); the
     * inbox shows them together, each is answered and auto-resolved on its own. Null = no group.
     */
    group_key: text('group_key'),
    /** The option the asker recommends (task VM-927); null = none (the default is drawn as recommended). */
    recommended_option: text('recommended_option'),
    /**
     * Run requests (task VM-888): why the run needed the controller (`missing_right`, `platform`, `decision`, `config`,
     * `other`); null = not a run request (a request stored without one gets `other`).
     */
    cause: text('cause').$type<ControllerRequestCause>(),
    /**
     * Stale items (task VM-934): why nobody needs the open item any more (`VM-12 is done`, `the run that asked ended`,
     * `answered in <id>`) and since when; null = not stale. Set and cleared by the inbox sweep.
     */
    stale_reason: text('stale_reason'),
    stale_at: text('stale_at'),
    /** A controller's proposed answer (task VM-932); null = none. Cleared by Ignore and by any answer. */
    suggestion: json<InboxSuggestion>('suggestion'),
    /**
     * Owner checks the controller does (task VM-1761, `inbox.owner_checks: controller_first`): the controller actor
     * working on it (`controller` = the project's, `controller:global`); null = the owner's. While set the item pushes
     * nothing and is not in the owner's "Needs you"; handed back (needs the owner, no session, too long) it is cleared.
     */
    handled_by: text('handled_by'),
    /** When `handled_by` was set (the hand-back deadline counts from it). */
    handled_at: text('handled_at'),
    /** Split owner checks (task VM-3124): place, session, minutes, why a run could not do it; null = other items. */
    owner_check: json<InboxOwnerCheck>('owner_check'),
    /** The item has an owner-only value in `inbox_secrets` (task VM-437). */
    has_owner_value: bool('has_owner_value').notNull().default(false),
    status: text('status').$type<InboxStatus>().notNull().default('open'),
    auto_resolve_after: integer('auto_resolve_after'),
    auto_resolve_at: text('auto_resolve_at'),
    answer: json<InboxAnswer>('answer'),
    thread: json<InboxMessage[]>('thread').notNull(),
    created_by: text('created_by').notNull(),
    created_at: text('created_at').notNull(),
  },
  (t) => [
    index('inbox_status_idx').on(t.status, t.created_at),
    index('inbox_project_idx').on(t.project_id),
    index('inbox_auto_resolve_idx').on(t.status, t.auto_resolve_at),
    index('inbox_group_idx').on(t.group_key),
    index('inbox_cause_idx').on(t.cause, t.created_at),
  ],
);

/** SPEC §4.10 */
export const memories = sqliteTable(
  'memories',
  {
    id: text('id').primaryKey(),
    version: ver(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<MemoryKind>().notNull(),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    tags: json<string[]>('tags').notNull(),
    task_ids: json<string[]>('task_ids').notNull(),
    source: text('source').$type<MemorySource>().notNull(),
    created_at: text('created_at').notNull(),
    superseded_by: text('superseded_by').references((): AnySQLiteColumn => memories.id, {
      onDelete: 'set null',
    }),
    /** VM-2387: since when `superseded_by` is set (the retention of a superseded entry counts from here). */
    superseded_at: text('superseded_at'),
    /** VM-1595: stale (out of prompts, still searchable), why, never auto-stale, expiry and the lane it is about. */
    stale_at: text('stale_at'),
    stale_reason: text('stale_reason'),
    keep: integer('keep', { mode: 'boolean' }).notNull().default(false),
    until: text('until'),
    until_task_id: text('until_task_id'),
    lane_id: text('lane_id'),
    /** VM-1764: last confirmed still true; the review clock of facts starts here (or at `created_at`). */
    reviewed_at: text('reviewed_at'),
  },
  (t) => [index('memories_project_kind_idx').on(t.project_id, t.kind)],
);

/** SPEC §4.11 `prompts`: the current version lives on the row, every version in `prompt_versions`. */
export const prompts = sqliteTable(
  'prompts',
  {
    id: text('id').primaryKey(),
    scope: text('scope').$type<PromptScope>().notNull(),
    project_id: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    body: text('body').notNull(),
    version: integer('version').notNull(),
    agent_editable: bool('agent_editable').notNull().default(false),
    updated_at: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('prompts_global_name_uq')
      .on(t.name)
      .where(sql`project_id IS NULL`),
    uniqueIndex('prompts_project_name_uq')
      .on(t.project_id, t.name)
      .where(sql`project_id IS NOT NULL`),
    check('prompts_scope_ck', sql`(scope = 'global') = (project_id IS NULL)`),
  ],
);

export const promptVersions = sqliteTable(
  'prompt_versions',
  {
    prompt_id: text('prompt_id')
      .notNull()
      .references(() => prompts.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    body: text('body').notNull(),
    diff: text('diff').notNull(),
    author: text('author').notNull(),
    created_at: text('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.prompt_id, t.version] })],
);

/** SPEC §4.11 `config`: one global JSON document (single row, id = 1). */
export const config = sqliteTable(
  'config',
  {
    id: integer('id').primaryKey(),
    version: ver(),
    data: json<JsonObject>('data').notNull(),
    updated_at: text('updated_at').notNull(),
  },
  () => [check('config_single_row_ck', sql`id = 1`)],
);

/**
 * SPEC §17.39 owner preferences (task 539): one JSON document (single row, id = 1) synced across the owner's devices —
 * today the sidebar's pinned projects (`{pinned_projects: [project id…]}`).
 */
export const preferences = sqliteTable(
  'preferences',
  {
    id: integer('id').primaryKey(),
    version: ver(),
    data: json<JsonObject>('data').notNull(),
    updated_at: text('updated_at').notNull(),
  },
  () => [check('preferences_single_row_ck', sql`id = 1`)],
);

/**
 * SPEC §4.11 `secrets`. `value_enc` is opaque to the DB layer: the vault (task 16) encrypts before writing and
 * decrypts after reading. Values never leave through the metadata accessors.
 */
export const secrets = sqliteTable('secrets', {
  name: text('name').primaryKey(),
  version: ver(),
  value_enc: text('value_enc').notNull(),
  project_ids: json<string[]>('project_ids').notNull(),
  /** `<kind>:<id>` of the user whose pasted value created it (inline secrets, task VM-65); null = created by hand. */
  created_for: text('created_for'),
  created_at: text('created_at').notNull(),
  updated_at: text('updated_at').notNull(),
});

/** SPEC §4.11 `events`: activity / audit log. `seq` is the monotonic cursor (`since_seq`). */
export const events = sqliteTable(
  'events',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    id: text('id').notNull().unique(),
    ts: text('ts').notNull(),
    type: text('type').notNull(),
    // No FK: the audit log outlives deleted projects.
    project_id: text('project_id'),
    actor: text('actor').notNull(),
    summary: text('summary').notNull().default(''),
    data: json<JsonObject>('data').notNull(),
    /** Payload schema version of `type` (SPEC §17.22). */
    schema_version: integer('schema_version').notNull().default(1),
    // Correlation (SPEC §17.9): the request/trace that caused the event and the entities it concerns.
    request_id: text('request_id'),
    trace_id: text('trace_id'),
    task_id: text('task_id'),
    run_id: text('run_id'),
    node_id: text('node_id'),
  },
  (t) => [
    index('events_project_idx').on(t.project_id, t.seq),
    index('events_type_idx').on(t.type),
    // VM-1504: run and task activity (the run page, job events) filter by these, newest first.
    index('events_run_idx').on(t.run_id, t.seq),
    index('events_task_idx').on(t.task_id, t.seq),
  ],
);

export const pushSubscriptions = sqliteTable('push_subscriptions', {
  id: text('id').primaryKey(),
  endpoint: text('endpoint').notNull().unique(),
  keys: json<{ p256dh: string; auth: string }>('keys').notNull(),
  created_at: text('created_at').notNull(),
  // Task 86: what the owner sees in Settings › Notifications and the delivery state.
  label: text('label').notNull().default(''),
  user_agent: text('user_agent'),
  last_ok_at: text('last_ok_at'),
  last_error: text('last_error'),
  failures: integer('failures').notNull().default(0),
});

/** Notifications held during quiet hours (task 87), sent as one digest later. */
export const pushHeld = sqliteTable('push_held', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(),
  title: text('title').notNull(),
  url: text('url').notNull(),
  created_at: text('created_at').notNull(),
});

/** Telegram messages that carry an inbox item (task 88): a text reply to one answers the item. */
export const telegramMessages = sqliteTable(
  'telegram_messages',
  {
    chat_id: text('chat_id').notNull(),
    message_id: integer('message_id').notNull(),
    item_id: text('item_id').notNull(),
    created_at: text('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.chat_id, t.message_id] })],
);

/**
 * One-time provisioning tokens of the autonomous "Add node" (SPEC §17.36, task 420): the bootstrap line
 * `curl …/bootstrap/<token> | sudo sh` carries one; the probe it installs uses it up when it registers. Only the hash
 * of the secret is stored; short-lived (≤ 1 h).
 */
export const provisionTokens = sqliteTable('provision_tokens', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  hash: text('hash').notNull().unique(),
  expires_at: text('expires_at').notNull(),
  used_at: text('used_at'),
  created_by: text('created_by').notNull(),
  created_at: text('created_at').notNull(),
  /** Bound to a run's test machine (task VM-534/VM-535): the run drives its provisioning itself. */
  test_run_id: text('test_run_id'),
  test_machine_id: text('test_machine_id'),
});

/**
 * Owner-only values of inbox items (task VM-437): the join token or bootstrap line a global controller created. Kept
 * out of `inbox_items` so no item read, event or notification can carry them; read only by `GET /inbox/:id/secret`
 * (owner) and deleted when the item closes.
 */
export const inboxSecrets = sqliteTable('inbox_secrets', {
  inbox_id: text('inbox_id')
    .primaryKey()
    .references(() => inboxItems.id, { onDelete: 'cascade' }),
  entries: json<InboxSecretEntry[]>('entries').notNull(),
  created_at: text('created_at').notNull(),
});

/**
 * Provisioning probes (SPEC §17.36, task 503): machines that ran the bootstrap line. Only the hash of a probe's secret
 * is stored; `inventory` is the last report.
 */
export const probes = sqliteTable('probes', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  hostname: text('hostname').notNull(),
  arch: text('arch').$type<'arm64' | 'amd64'>().notNull(),
  os: text('os').notNull(),
  version: text('version').notNull(),
  hash: text('hash').notNull().unique(),
  provision_token_id: text('provision_token_id').notNull(),
  inventory: json<ProbeInventory>('inventory'),
  created_at: text('created_at').notNull(),
  last_seen_at: text('last_seen_at'),
  /** From its provisioning token: the run's test machine it runs in (task VM-535); null = an ordinary machine. */
  test_run_id: text('test_run_id'),
  test_machine_id: text('test_machine_id'),
});

/**
 * Provisioning sessions (SPEC §17.36, task 509): one machine (probe) becoming a node; the plan with its steps,
 * approvals and progress is one JSON document.
 */
export const provisionSessions = sqliteTable('provision_sessions', {
  id: text('id').primaryKey(),
  probe_id: text('probe_id').notNull(),
  status: text('status').notNull(),
  run_id: text('run_id'),
  plan: json<ProvisionPlan>('plan'),
  rejection: text('rejection'),
  node_id: text('node_id'),
  report: text('report'),
  error: text('error'),
  /** The open inbox item asking the owner to approve the plan (task 510). */
  inbox_id: text('inbox_id'),
  /** The node join token issued to the session and the name the node joins with (task 510). */
  join_token_id: text('join_token_id'),
  node_name: text('node_name'),
  /** After the join (task 511): the smoke test, the node recipe runbook and when the probe was removed. */
  smoke: json<ProvisionSmoke>('smoke'),
  recipe_runbook_id: text('recipe_runbook_id'),
  probe_removed_at: text('probe_removed_at'),
  /** The run's test machine the session provisions (task VM-535): the run approves itself, no owner items. */
  test_machine_id: text('test_machine_id'),
  created_by: text('created_by').notNull(),
  created_at: text('created_at').notNull(),
  updated_at: text('updated_at').notNull(),
  ended_at: text('ended_at'),
});

/** SPEC §4.11 `api_tokens`: only the hash of the secret is stored. */
export const apiTokens = sqliteTable('api_tokens', {
  id: text('id').primaryKey(),
  version: ver(),
  name: text('name').notNull().default(''),
  hash: text('hash').notNull().unique(),
  scope: text('scope').notNull(),
  expires_at: text('expires_at'),
  created_at: text('created_at').notNull(),
  last_used_at: text('last_used_at'),
});

export const schedules = sqliteTable('schedules', {
  id: text('id').primaryKey(),
  version: ver(),
  project_id: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  cron: text('cron').notNull(),
  action: json<ScheduleAction>('action').notNull(),
  enabled: bool('enabled').notNull().default(true),
  last_run_at: text('last_run_at'),
  next_run_at: text('next_run_at'),
  // Task 104: outcome of the last fire and who created it.
  last_status: text('last_status').$type<'succeeded' | 'failed' | 'skipped'>(),
  last_error: text('last_error'),
  created_by: text('created_by').notNull().default('owner'),
  created_at: text('created_at').notNull().default(''),
});

/** Work cycles of a project (task VM-1607, proposal VM-1592 §4.5): filling → full → testing → done. */
export const cycles = sqliteTable(
  'cycles',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    state: text('state', { enum: ['filling', 'full', 'testing', 'done'] }).notNull(),
    size: integer('size').notNull(),
    opened_at: text('opened_at').notNull(),
    full_at: text('full_at'),
    test_started_at: text('test_started_at'),
    done_at: text('done_at'),
    closed_by: text('closed_by'),
  },
  (t) => [
    uniqueIndex('cycles_project_seq_uq').on(t.project_id, t.seq),
    index('cycles_state_idx').on(t.project_id, t.state),
  ],
);

/** The flaky-test registry (task VM-1669, proposal VM-1597 §3.9): one row per test (project, file, name). */
export const flakyTests = sqliteTable(
  'flaky_tests',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    file: text('file').notNull(),
    name: text('name').notNull(),
    occurrences: integer('occurrences').notNull().default(0),
    first_seen_at: text('first_seen_at').notNull(),
    last_seen_at: text('last_seen_at').notNull(),
    /** Runs that reported it, newest last (at most `FLAKY_RUNS_KEPT`). */
    runs: json<string[]>('runs').notNull(),
    /** When it was reported, oldest first (at most `FLAKY_SEEN_KEPT`; VM-1671: the trend per day). */
    seen: json<string[]>('seen').notNull().default([]),
    last_error: text('last_error'),
    /** The one task of this test; a closed one is replaced by a fresh task at the next occurrence. */
    task_id: text('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    quarantined: bool('quarantined').notNull().default(false),
    quarantined_by: text('quarantined_by'),
    quarantined_at: text('quarantined_at'),
    quarantine_reason: text('quarantine_reason'),
  },
  (t) => [
    uniqueIndex('flaky_tests_test_uq').on(t.project_id, t.file, t.name),
    index('flaky_tests_seen_idx').on(t.project_id, t.last_seen_at),
  ],
);

/** Pause points of a project (task VM-95): opt-in, one-shot unless recurring. */
export const pausePoints = sqliteTable(
  'pause_points',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    trigger: json<PausePointTrigger>('trigger').notNull(),
    label: text('label').notNull(),
    focus: bool('focus').notNull().default(false),
    allow: json<string[]>('allow').notNull(),
    recurring: bool('recurring').notNull().default(false),
    created_by: text('created_by').notNull(),
    created_at: text('created_at').notNull(),
    fired_at: text('fired_at'),
  },
  (t) => [index('pause_points_project_idx').on(t.project_id)],
);

/** Messages held for a controller at its usage limit (task VM-645), delivered in order after the reset. */
export const controllerPending = sqliteTable(
  'controller_pending',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    text: text('text').notNull(),
    actor: text('actor').notNull(),
    inbox_item_id: text('inbox_item_id'),
    reason: text('reason').notNull(),
    limited_until: text('limited_until'),
    redelivery: bool('redelivery').notNull().default(false),
    owner_noted: bool('owner_noted').notNull().default(false),
    created_at: text('created_at').notNull(),
    /** The global controller chat the message goes to (VM-2120); null = the main chat. */
    chat_id: text('chat_id'),
    /** The channel it came through (`telegram`), as in its `run.input` event (VM-2339); null = VibeMachine itself. */
    via: text('via'),
  },
  (t) => [index('controller_pending_project_idx').on(t.project_id)],
);

/**
 * What a controller session's turn got and has not finished yet (VM-2354): kept until the turn ends well, so a turn that
 * fails on the usage limit gives its messages back to `controller_pending`, after a master restart too.
 */
export const controllerTurnInputs = sqliteTable(
  'controller_turn_inputs',
  {
    id: text('id').primaryKey(),
    run_id: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    /** The `run.input` it went in as; messages delivered as one text share it. */
    input_id: text('input_id'),
    text: text('text').notNull(),
    actor: text('actor').notNull(),
    inbox_item_id: text('inbox_item_id'),
    via: text('via'),
    created_at: text('created_at').notNull(),
  },
  (t) => [index('controller_turn_inputs_run_idx').on(t.run_id)],
);

/**
 * The global controller's extra chats (VM-2120): up to `sessions.global_controller_chats` open chats with the main chat (which has
 * no row: its runs have `chat_id` null). Each is its own chain of controller sessions; closing one ends its session.
 */
export const controllerChats = sqliteTable(
  'controller_chats',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    created_by: text('created_by').notNull(),
    created_at: text('created_at').notNull(),
    closed_at: text('closed_at'),
    /**
     * The main chat's own row (VM-2117): only its title (the main chat's sessions are the runs without a chat); at most
     * one per project, never listed among the other chats and never closed.
     */
    main: bool('main').notNull().default(false),
  },
  (t) => [index('controller_chats_project_idx').on(t.project_id)],
);

/** `in_turn`: the running turn was started with it; it waits again if that turn fails (VM-3171). Not in the API. */
export type StoredEventMessage = ControllerEventMessage & { in_turn?: true };

/**
 * Requests from runs to a controller (task VM-3159): cards of its chat, and their queue. Only the main chat gets them.
 */
export const controllerEvents = sqliteTable(
  'controller_events',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<ControllerEventKind>().notNull(),
    source: text('source').notNull(),
    source_run_id: text('source_run_id'),
    title: text('title').notNull(),
    text: text('text').notNull(),
    urgent: bool('urgent').notNull().default(false),
    state: text('state').$type<ControllerEventState>().notNull(),
    note: text('note'),
    tell_owner: bool('tell_owner').notNull().default(false),
    inbox_item_id: text('inbox_item_id'),
    diagnosis_id: text('diagnosis_id'),
    thread: json<StoredEventMessage[]>('thread').notNull(),
    run_ids: json<string[]>('run_ids').notNull(),
    created_at: text('created_at').notNull(),
    started_at: text('started_at'),
    settled_at: text('settled_at'),
    needs_owner_at: text('needs_owner_at'),
    /** Something of it (itself, or the owner's messages) has to go to the controller. */
    queued: bool('queued').notNull(),
    /** The session in whose running turn it is being worked on. */
    turn_run: text('turn_run'),
    /** The state it goes back to when a turn ends without a new one; null = by its kind. */
    back_to: text('back_to').$type<ControllerEventState>(),
    /** Turns that failed on it. */
    failures: integer('failures').notNull().default(0),
  },
  (t) => [
    index('controller_events_project_idx').on(t.project_id, t.created_at),
    index('controller_events_item_idx').on(t.inbox_item_id),
  ],
);

/** Chat requests (task VM-994): structured requests a session sends into its chat, answered by the owner inline. */
export const chatRequests = sqliteTable(
  'chat_requests',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    run_id: text('run_id').notNull(),
    kind: text('kind').notNull(),
    spec: json<Record<string, unknown>>('spec').notNull(),
    state: text('state').notNull(),
    answer: json<Record<string, unknown>>('answer'),
    summary: text('summary'),
    resolved_by: text('resolved_by'),
    delivered_to: text('delivered_to'),
    created_by: text('created_by').notNull(),
    created_at: text('created_at').notNull(),
    resolved_at: text('resolved_at'),
    expires_at: text('expires_at').notNull(),
    /** Where the owner's answer is on its way to the session (VM-3158): `waiting` | `delivered` | `read`; null = none. */
    delivery: text('delivery'),
    /** The id (a UUID) of the message that carries the answer; a new one only after a try that is known to have failed. */
    message_id: text('message_id'),
    delivered_at: text('delivered_at'),
    read_at: text('read_at'),
  },
  (t) => [index('chat_requests_run_idx').on(t.run_id), index('chat_requests_state_idx').on(t.state)],
);

export const mcpCatalog = sqliteTable('mcp_catalog', {
  name: text('name').primaryKey(),
  version: ver(),
  transport: text('transport').$type<McpTransport>().notNull(),
  command: text('command'),
  args: json<string[]>('args').notNull(),
  url: text('url'),
  needs_secret: text('needs_secret'),
  default_modes: json<WorkMode[]>('default_modes').notNull(),
  /** Task 40: what it is for (shown in the UI with its context cost). */
  description: text('description').notNull().default(''),
  /** Providers it is rendered for (`fetch` is Codex-only). */
  providers: json<Provider[]>('providers')
    .notNull()
    .default(sql`'["claude","codex"]'`),
  /** Env of the server process: literals or `${VAR}` references to the run env (never secret values). */
  env: json<Record<string, string>>('env')
    .notNull()
    .default(sql`'{}'`),
  /** Preinstalled in `vibemachine-run` and seeded by the master. */
  builtin: integer('builtin', { mode: 'boolean' }).notNull().default(false),
  /** Task 136: `global` or `project` (then `project_id`). */
  scope: text('scope').$type<'global' | 'project'>().notNull().default('global'),
  project_id: text('project_id'),
  install: json<McpInstall | null>('install'),
  headers: json<Record<string, string>>('headers')
    .notNull()
    .default(sql`'{}'`),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  tool_allowlist: json<string[]>('tool_allowlist')
    .notNull()
    .default(sql`'[]'`),
  resources: json<{ memory_mb?: number }>('resources')
    .notNull()
    .default(sql`'{}'`),
  notes: text('notes').notNull().default(''),
});

/** SPEC §12 owner credentials: one row (id = 1) holding the argon2id hash of the owner password. */
export const owner = sqliteTable(
  'owner',
  {
    id: integer('id').primaryKey(),
    password_hash: text('password_hash').notNull(),
    created_at: text('created_at').notNull(),
    updated_at: text('updated_at').notNull(),
    /** The install's first succeeded run (VM-1657): recorded once, local only (no telemetry). */
    first_run_id: text('first_run_id'),
    first_run_at: text('first_run_at'),
  },
  () => [check('owner_single_row_ck', sql`id = 1`)],
);

/** SPEC §12 owner login sessions (cookie). Only the SHA-256 of the session secret is stored. */
export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    hash: text('hash').notNull().unique(),
    created_at: text('created_at').notNull(),
    expires_at: text('expires_at').notNull(),
    last_seen_at: text('last_seen_at').notNull(),
    ip: text('ip'),
    user_agent: text('user_agent'),
  },
  (t) => [index('sessions_expires_idx').on(t.expires_at)],
);

/**
 * SPEC §17.2 idempotency keys: one stored response per (principal, key) for 24 h. `fingerprint` = hash of method,
 * route and request body; a reused key with another fingerprint is rejected. Only 2xx responses are stored.
 */
export const idempotencyKeys = sqliteTable(
  'idempotency_keys',
  {
    principal: text('principal').notNull(),
    key: text('key').notNull(),
    fingerprint: text('fingerprint').notNull(),
    status: integer('status').notNull(),
    response: json<unknown>('response'),
    created_at: text('created_at').notNull(),
    expires_at: text('expires_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.principal, t.key] }), index('idempotency_expires_idx').on(t.expires_at)],
);

/**
 * Owner confirmations of destructive controller calls (SPEC §10, task 147): one row per approval inbox item the master
 * raised; `fingerprint` = hash of the operation and its params, query and body, so an approval covers exactly that
 * call by that controller (`actor`). `consumed_at` is set when the confirmed call succeeded (one use).
 */
export const confirmations = sqliteTable(
  'confirmations',
  {
    inbox_item_id: text('inbox_item_id')
      .primaryKey()
      .references(() => inboxItems.id, { onDelete: 'cascade' }),
    actor: text('actor').notNull(),
    operation_id: text('operation_id').notNull(),
    fingerprint: text('fingerprint').notNull(),
    created_at: text('created_at').notNull(),
    consumed_at: text('consumed_at'),
    /**
     * The pending request itself (task VM-1035), executed by the master as the caller when the owner approves:
     * `request` = JSON `{method, url, params, query, body, token_id}`; null on rows from before (the controller repeats
     * the call then). `state`: pending → running → done | failed, or rejected | expired | invalid (not executed).
     */
    request: json<ConfirmationRequest>('request'),
    state: text('state').$type<ConfirmationState>().notNull().default('pending'),
    /** The executed call's answer `{status, body}`; `reason` why it did not run (expired, changed, declined). */
    result: json<ConfirmationResult>('result'),
    reason: text('reason'),
    /** A job the call started (node exec): its exit code and output tail are added to the card when it ends. */
    job_id: text('job_id'),
    finished_at: text('finished_at'),
    /** The caller saw the outcome (its waiting CLI call, or context with the next owner message). */
    delivered_at: text('delivered_at'),
    /** The session that made the call (task VM-3111): its chat shows the card and it is told the outcome. */
    run_id: text('run_id'),
    /** The owner had the session asked for an expired call again (once per card). */
    asked_again_at: text('asked_again_at'),
  },
  (t) => [
    index('confirmations_actor_idx').on(t.actor, t.fingerprint),
    index('confirmations_job_idx').on(t.job_id),
    index('confirmations_run_idx').on(t.run_id),
  ],
);

/**
 * Project purges a node still owes (task 454): a purge that could not reach a node (offline, older protocol, failed)
 * is kept here and `project.purge` is sent again when the node next says hello. The project row is gone by then, so
 * the id and slug are stored; a deleted node drops its entries.
 */
export const nodePurges = sqliteTable(
  'node_purges',
  {
    node_id: text('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    project_id: text('project_id').notNull(),
    slug: text('slug').notNull(),
    created_at: text('created_at').notNull(),
    attempts: integer('attempts').notNull().default(0),
    last_error: text('last_error'),
  },
  (t) => [primaryKey({ columns: [t.node_id, t.project_id] })],
);

/**
 * Node resource history (task VM-310): heartbeats folded into `1m` / `15m` buckets — sums and counts per value (a
 * heartbeat without the value does not count), highest CPU / memory / temperature, totals as last reported. The `gc`
 * job removes buckets past their resolution's retention; a deleted node drops its history.
 */
export const nodeSamples = sqliteTable(
  'node_samples',
  {
    node_id: text('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    by: text('by').$type<'1m' | '15m'>().notNull(),
    /** Bucket start, ISO. */
    at: text('at').notNull(),
    heartbeats: integer('heartbeats').notNull().default(0),
    cpu_sum: real('cpu_sum').notNull().default(0),
    cpu_n: integer('cpu_n').notNull().default(0),
    cpu_max: real('cpu_max'),
    load_sum: real('load_sum').notNull().default(0),
    load_n: integer('load_n').notNull().default(0),
    mem_used_sum: real('mem_used_sum').notNull().default(0),
    mem_n: integer('mem_n').notNull().default(0),
    mem_used_max: real('mem_used_max'),
    mem_total_mb: real('mem_total_mb'),
    disk_used_sum: real('disk_used_sum').notNull().default(0),
    disk_n: integer('disk_n').notNull().default(0),
    disk_total_mb: real('disk_total_mb'),
    temp_max: real('temp_max'),
    // The agent's own memory (task VM-687): RSS, V8 heap, cgroup working set and file cache, limits as last reported.
    agent_rss_sum: real('agent_rss_sum').notNull().default(0),
    agent_rss_n: integer('agent_rss_n').notNull().default(0),
    agent_rss_max: real('agent_rss_max'),
    agent_heap_sum: real('agent_heap_sum').notNull().default(0),
    agent_heap_n: integer('agent_heap_n').notNull().default(0),
    agent_heap_max: real('agent_heap_max'),
    agent_heap_limit_mb: real('agent_heap_limit_mb'),
    // The live heap after the last major GC (task VM-726).
    agent_heap_live_sum: real('agent_heap_live_sum').notNull().default(0),
    agent_heap_live_n: integer('agent_heap_live_n').notNull().default(0),
    agent_used_sum: real('agent_used_sum').notNull().default(0),
    agent_used_n: integer('agent_used_n').notNull().default(0),
    agent_used_max: real('agent_used_max'),
    agent_file_sum: real('agent_file_sum').notNull().default(0),
    agent_file_n: integer('agent_file_n').notNull().default(0),
    agent_limit_mb: real('agent_limit_mb'),
    agent_with_master: integer('agent_with_master', { mode: 'boolean' }).notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.node_id, t.by, t.at] }), index('node_samples_by_at_idx').on(t.by, t.at)],
);

/**
 * The master's own memory history (task VM-723): the master samples its process (RSS, V8 heap, live heap, cgroup
 * working set and file cache, limits) every 15 s into `1m` and `15m` buckets like `node_samples` — also when no node
 * runs in-process. Same retention (the `gc` job).
 */
export const masterSamples = sqliteTable(
  'master_samples',
  {
    by: text('by').$type<'1m' | '15m'>().notNull(),
    /** Bucket start, ISO. */
    at: text('at').notNull(),
    samples: integer('samples').notNull().default(0),
    rss_sum: real('rss_sum').notNull().default(0),
    rss_n: integer('rss_n').notNull().default(0),
    rss_max: real('rss_max'),
    heap_sum: real('heap_sum').notNull().default(0),
    heap_n: integer('heap_n').notNull().default(0),
    heap_max: real('heap_max'),
    heap_limit_mb: real('heap_limit_mb'),
    heap_live_sum: real('heap_live_sum').notNull().default(0),
    heap_live_n: integer('heap_live_n').notNull().default(0),
    used_sum: real('used_sum').notNull().default(0),
    used_n: integer('used_n').notNull().default(0),
    used_max: real('used_max'),
    file_sum: real('file_sum').notNull().default(0),
    file_n: integer('file_n').notNull().default(0),
    limit_mb: real('limit_mb'),
    with_node: integer('with_node', { mode: 'boolean' }).notNull().default(false),
    /** Event-loop delay of the sample's window, ms (VM-892): p50 averaged, p99 averaged and highest. */
    loop_p50_sum: real('loop_p50_sum').notNull().default(0),
    loop_p99_sum: real('loop_p99_sum').notNull().default(0),
    loop_n: integer('loop_n').notNull().default(0),
    loop_p99_max: real('loop_p99_max'),
    /** Active handles and requests of the process (VM-892): averaged and highest. */
    handles_sum: real('handles_sum').notNull().default(0),
    handles_n: integer('handles_n').notNull().default(0),
    handles_max: integer('handles_max'),
  },
  (t) => [primaryKey({ columns: [t.by, t.at] })],
);

/**
 * Database statistics history (task VM-1135): one row per resolution and bucket, the last values sampled in it (every
 * minute) and the highest WAL size; `tables` (JSON `{name: [rows, bytes|null]}`) when the table sizes were measured
 * in the bucket (every 15 minutes). Same `1m`/`15m` retention as the master history (the `gc` job).
 */
export const dbSamples = sqliteTable(
  'db_samples',
  {
    by: text('by').$type<'1m' | '15m'>().notNull(),
    /** Bucket start, ISO. */
    at: text('at').notNull(),
    samples: integer('samples').notNull().default(0),
    file_bytes: integer('file_bytes').notNull().default(0),
    wal_bytes: integer('wal_bytes').notNull().default(0),
    wal_max: integer('wal_max').notNull().default(0),
    page_count: integer('page_count').notNull().default(0),
    freelist_pages: integer('freelist_pages').notNull().default(0),
    tables: text('tables'),
    // Query timing of the bucket (task VM-1136); null = not timed (VIBEM_DB_TIMING=0, or before it existed).
    write_count: integer('write_count'),
    write_p50: real('write_p50'),
    write_p95: real('write_p95'),
    write_max: real('write_max'),
    read_count: integer('read_count'),
    read_p95: real('read_p95'),
    lock_failures: integer('lock_failures'),
  },
  (t) => [primaryKey({ columns: [t.by, t.at] })],
);

/**
 * Account limit history (task VM-1008): every 15-minute bucket per account the highest provider-reported use of its
 * 5 h and weekly windows (0–1; null = not known in that bucket) and the minutes it was at its limit. Filled by the
 * account sampler every 5 minutes; kept 30 days (gc).
 */
export const accountSamples = sqliteTable(
  'account_samples',
  {
    account_id: text('account_id').notNull(),
    /** Bucket start, ISO. */
    at: text('at').notNull(),
    five_hour: real('five_hour'),
    weekly: real('weekly'),
    limited_min: integer('limited_min').notNull().default(0),
    samples: integer('samples').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.account_id, t.at] }), index('account_samples_at').on(t.at)],
);

/**
 * The node agents' own logs (task VM-470): the last lines each node shipped (on hello and with heartbeats), redacted;
 * the service keeps at most 500 lines / 24 h per node. `(node_id, boot, seq)` is stored once; a deleted node drops
 * its lines.
 */
export const nodeLogLines = sqliteTable(
  'node_log_lines',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    node_id: text('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    boot: text('boot').notNull(),
    seq: integer('seq').notNull(),
    at: text('at').notNull(),
    level: text('level').$type<'error' | 'warn' | 'info'>().notNull(),
    text: text('text').notNull(),
    received_at: text('received_at').notNull(),
  },
  (t) => [index('node_log_lines_node_idx').on(t.node_id, t.id)],
);

/**
 * Pinned SSH host keys of git remotes (SPEC §17.33, task 323), one row per known_hosts host pattern (`host` or
 * `[host]:port`). `keys` = `type base64` lines pinned at the first connect; a different key the remote offers later is
 * kept in `pending_keys` until the owner accepts it (pushes fail meanwhile).
 */
export const knownHosts = sqliteTable('known_hosts', {
  host: text('host').primaryKey(),
  keys: json<string[]>('keys').notNull(),
  pending_keys: json<string[]>('pending_keys'),
  pinned_at: text('pinned_at').notNull(),
  changed_at: text('changed_at'),
});

/** Runbooks (SPEC §17.34, task 456): repeatable procedures of a project, run as a chat with their prompt. */
export const runbooks = sqliteTable(
  'runbooks',
  {
    id: text('id').primaryKey(),
    version: ver(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    prompt: text('prompt').notNull(),
    inputs: json<RunbookInput[]>('inputs').notNull(),
    requires: json<Runbook['requires']>('requires').notNull(),
    expected_result: text('expected_result').notNull().default(''),
    policy: text('policy').$type<'ask' | 'auto'>().notNull().default('ask'),
    /** Task VM-31: `{kind: 'device_online', device}` or null. */
    trigger: json<RunbookTrigger>('trigger'),
    created_by: text('created_by').notNull(),
    created_at: text('created_at').notNull(),
    updated_at: text('updated_at').notNull(),
    last_run_id: text('last_run_id'),
    last_run_at: text('last_run_at'),
  },
  (t) => [uniqueIndex('runbooks_project_name_idx').on(t.project_id, t.name)],
);

/**
 * Project files (SPEC §17.46, task VM-3075): the entries every run of the project sees at `/vibem/files`. Content lies
 * in `<data>/project_files/<project>/blobs` by its sha256; parent folders need no row of their own.
 */
export const projectFiles = sqliteTable(
  'project_files',
  {
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    type: text('type').$type<'file' | 'dir' | 'symlink'>().notNull(),
    size: integer('size').notNull().default(0),
    sha256: text('sha256'),
    executable: integer('executable', { mode: 'boolean' }).notNull().default(false),
    target: text('target'),
    /** Names the file it came from (`source` of the upload), so a browser that adds it again sends nothing. */
    source: text('source'),
    added_at: text('added_at').notNull(),
    added_by: text('added_by').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.project_id, t.path] }),
    index('project_files_content_idx').on(t.project_id, t.sha256),
  ],
);

/** Announced files whose content is not complete yet; the bytes lie in `<data>/project_files/<project>/uploads/<id>`. */
export const projectFileUploads = sqliteTable(
  'project_file_uploads',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    size: integer('size').notNull(),
    /** What the client says the content is (checked); null = not known to it. */
    sha256: text('sha256'),
    /** null = told from the content. */
    executable: integer('executable', { mode: 'boolean' }),
    source: text('source'),
    /** Bytes at the end of the last piece (the file on disk is the truth). */
    received: integer('received').notNull().default(0),
    created_by: text('created_by').notNull(),
    updated_at: text('updated_at').notNull(),
  },
  (t) => [uniqueIndex('project_file_uploads_path_idx').on(t.project_id, t.path)],
);

/** The nodes' copies of a project's files, as they reported them. */
export const projectFileCopies = sqliteTable(
  'project_file_copies',
  {
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    node_id: text('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    state: text('state').$type<'fetching' | 'ready' | 'partial' | 'failed'>().notNull(),
    rev: text('rev'),
    bytes: integer('bytes').notNull().default(0),
    bytes_done: integer('bytes_done').notNull().default(0),
    bytes_total: integer('bytes_total').notNull().default(0),
    error: text('error'),
    updated_at: text('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.project_id, t.node_id] }), index('project_file_copies_node_idx').on(t.node_id)],
);

/** SPEC §17.11 automation rules (task 159): `when` events `if` conditions `then` one action; null project = global. */
export const automations = sqliteTable(
  'automations',
  {
    id: text('id').primaryKey(),
    version: ver(),
    project_id: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    when: json<AutomationWhen>('when').notNull(),
    then: json<AutomationAction>('then').notNull(),
    max_per_hour: integer('max_per_hour').notNull().default(20),
    created_at: text('created_at').notNull(),
    updated_at: text('updated_at').notNull(),
  },
  (t) => [index('automations_project_idx').on(t.project_id)],
);

/** One execution per rule and triggering event (`event_seq` unique per rule: at-least-once delivery runs it once). */
export const automationExecutions = sqliteTable(
  'automation_executions',
  {
    id: text('id').primaryKey(),
    automation_id: text('automation_id')
      .notNull()
      .references(() => automations.id, { onDelete: 'cascade' }),
    event_seq: integer('event_seq').notNull(),
    event_type: text('event_type').notNull(),
    project_id: text('project_id'),
    status: text('status').$type<'running' | 'succeeded' | 'failed' | 'skipped'>().notNull(),
    result: json<Record<string, unknown> | null>('result'),
    error: text('error'),
    started_at: text('started_at').notNull(),
    ended_at: text('ended_at'),
  },
  (t) => [
    uniqueIndex('automation_executions_event_uq').on(t.automation_id, t.event_seq),
    index('automation_executions_started_idx').on(t.automation_id, t.started_at),
  ],
);

/** Pipelines (SPEC §17.45, task VM-987): triggers, rules and ordered steps; project or global (project_id null). */
export const pipelines = sqliteTable(
  'pipelines',
  {
    id: text('id').primaryKey(),
    version: ver(),
    project_id: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    enabled: bool('enabled').notNull().default(true),
    triggers: json<PipelineTrigger[]>('triggers').notNull(),
    rules: json<PipelineRules>('rules').notNull(),
    vars: json<Record<string, string>>('vars').notNull(),
    secrets: json<{ env: string; secret: string }[]>('secrets').notNull(),
    /** Recommended builds the runs take as input (VM-3142). */
    builds: json<PipelineBuildInput[]>('builds').notNull().default([]),
    steps: json<PipelineStep[]>('steps').notNull(),
    rollback_steps: json<PipelineStep[]>('rollback_steps').notNull(),
    approval: bool('approval').notNull().default(false),
    runs_may_run: bool('runs_may_run').notNull().default(false),
    created_by: text('created_by').notNull(),
    created_at: text('created_at').notNull(),
    updated_at: text('updated_at').notNull(),
  },
  (t) => [uniqueIndex('pipelines_project_name_uq').on(t.project_id, t.name)],
);

/**
 * Runs of a pipeline (SPEC §17.45.5, task VM-988): trigger, status and steps; the work is a `pipeline_run` job.
 * `pipeline_id` has no foreign key (VM-2100): the runs and their logs outlive a deleted pipeline (the deploy record);
 * they go with their project.
 */
export const pipelineRuns = sqliteTable(
  'pipeline_runs',
  {
    id: text('id').primaryKey(),
    version: ver(),
    pipeline_id: text('pipeline_id').notNull(),
    pipeline_name: text('pipeline_name').notNull(),
    pipeline_version: integer('pipeline_version').notNull(),
    project_id: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    trigger: json<PipelineRunTrigger>('trigger').notNull(),
    vars: json<Record<string, string>>('vars').notNull(),
    /** Commits by repo the node steps check out (VM-2476); null in runs from before it. */
    commits: json<Record<string, string>>('commits'),
    /** The input builds, fixed when the run was created (VM-3142); null in runs from before it. */
    builds: json<PipelineRunBuild[]>('builds'),
    status: text('status').$type<PipelineRunStatus>().notNull(),
    steps: json<PipelineRunStep[]>('steps').notNull(),
    rerun_of: text('rerun_of'),
    from_step: text('from_step'),
    job_id: text('job_id'),
    error: text('error'),
    created_by: text('created_by').notNull(),
    created_at: text('created_at').notNull(),
    started_at: text('started_at'),
    ended_at: text('ended_at'),
  },
  (t) => [
    index('pipeline_runs_pipeline_idx').on(t.pipeline_id, t.created_at),
    index('pipeline_runs_status_idx').on(t.status),
  ],
);

/**
 * Trigger fires of pipelines (SPEC §17.45.3, task VM-989): one row per pipeline and dedupe key (`event:<seq>:<trigger>`,
 * `schedule:<trigger>:<slot>`, `webhook:<delivery>`), so a trigger fires once per event; `outcome` says what came of it.
 */
export const pipelineFires = sqliteTable(
  'pipeline_fires',
  {
    pipeline_id: text('pipeline_id')
      .notNull()
      .references(() => pipelines.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    /**
     * `run` (a run was created), `conditions` (they did not hold), `throttled` (max_per_hour),
     * `project_closed` (the project was archived, done or in the trash).
     */
    outcome: text('outcome').notNull(),
    run_id: text('run_id'),
    at: text('at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.pipeline_id, t.key] }), index('pipeline_fires_at_idx').on(t.pipeline_id, t.at)],
);

/** `asked` → `approved` → `pushed`. */
export type PublishState = 'asked' | 'approved' | 'pushed';

/** A pipeline run step's log (the redacted tail, §17.45.5): one row per step. */
export const pipelineRunLogs = sqliteTable(
  'pipeline_run_logs',
  {
    run_id: text('run_id')
      .notNull()
      .references(() => pipelineRuns.id, { onDelete: 'cascade' }),
    step: text('step').notNull(),
    text: text('text').notNull(),
  },
  (t) => [primaryKey({ columns: [t.run_id, t.step] })],
);

/**
 * What a pipeline run's deploy steps replaced, for its rollback steps (VM-2264, §17.45.2): per target (`scope`) the first
 * version of each object; `value` is sealed with the vault's key. A row with an empty name marks the scope as recorded.
 */
export const pipelineRunReplaced = sqliteTable(
  'pipeline_run_replaced',
  {
    run_id: text('run_id')
      .notNull()
      .references(() => pipelineRuns.id, { onDelete: 'cascade' }),
    scope: text('scope').notNull(),
    name: text('name').notNull(),
    value: text('value').notNull(),
  },
  (t) => [primaryKey({ columns: [t.run_id, t.scope, t.name] })],
);

/**
 * What `publish` steps prepared and pushed (VM-3119, §17.45.12): per run and step the commit the owner was asked about.
 * `commit_sha` of approved and pushed rows are the destination commits VibeMachine made, so they outlive the run.
 */
export const pipelinePublishes = sqliteTable(
  'pipeline_publishes',
  {
    run_id: text('run_id').notNull(),
    step: text('step').notNull(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** The destination repo. */
    repo_id: text('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    remote: text('remote').notNull(),
    branch: text('branch').notNull(),
    /** The destination's head the owner saw; null = the branch did not exist. */
    base: text('base'),
    /** The prepared commit; null while the question is whether to go on above foreign commits. */
    commit_sha: text('commit_sha'),
    tag: text('tag'),
    state: text('state').$type<PublishState>().notNull(),
    at: text('at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.run_id, t.step] }), index('pipeline_publishes_repo_idx').on(t.repo_id, t.branch)],
);

/** SPEC §17.3 outbox consumers: the last event `seq` each durable consumer has handled (survives restarts). */
export const outboxCursors = sqliteTable('outbox_cursors', {
  consumer: text('consumer').primaryKey(),
  seq: integer('seq').notNull(),
  updated_at: text('updated_at').notNull(),
});

/**
 * SPEC §17.18 entity history: every version of tasks, projects, milestones and the global config, written by the
 * repositories in the same transaction as the change. `data` is the full entity after the change (before it, for
 * `delete`); `actor` comes from the request's correlation context.
 */
export const entityHistory = sqliteTable(
  'entity_history',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    entity: text('entity').notNull(),
    entity_id: text('entity_id').notNull(),
    // No FK: history outlives deleted entities.
    project_id: text('project_id'),
    version: integer('version').notNull(),
    op: text('op').$type<'create' | 'update' | 'delete'>().notNull(),
    data: json<JsonObject>('data').notNull(),
    actor: text('actor').notNull(),
    reason: text('reason'),
    event_seq: integer('event_seq'),
    at: text('at').notNull(),
  },
  (t) => [
    index('history_entity_idx').on(t.entity, t.entity_id, t.seq),
    index('history_actor_idx').on(t.actor, t.at),
    index('history_at_idx').on(t.at),
  ],
);

/**
 * SPEC §17.20 jobs: long-running operations with progress, retries and logs. `scope` + `project_id`/`node_id` say
 * what the job is about (no FKs: a job outlives a deleted project as an audit record); `key` dedupes creates.
 */
export const jobs = sqliteTable(
  'jobs',
  {
    id: text('id').primaryKey(),
    version: ver(),
    kind: text('kind').notNull(),
    scope: text('scope').$type<'global' | 'project' | 'node'>().notNull(),
    project_id: text('project_id'),
    node_id: text('node_id'),
    runs_on: text('runs_on').$type<'master' | 'node'>().notNull().default('master'),
    status: text('status').$type<'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'>().notNull(),
    progress: json<{ percent: number; message: string }>('progress').notNull(),
    params: json<JsonObject>('params').notNull(),
    result: json<JsonObject>('result'),
    error: text('error'),
    attempts: integer('attempts').notNull().default(0),
    max_attempts: integer('max_attempts').notNull().default(3),
    next_attempt_at: text('next_attempt_at'),
    key: text('key'),
    cancel_requested: bool('cancel_requested').notNull().default(false),
    created_by: text('created_by').notNull(),
    created_at: text('created_at').notNull(),
    updated_at: text('updated_at').notNull(),
    started_at: text('started_at'),
    ended_at: text('ended_at'),
  },
  (t) => [
    index('jobs_status_idx').on(t.status, t.next_attempt_at),
    index('jobs_project_idx').on(t.project_id, t.created_at),
    index('jobs_key_idx').on(t.kind, t.key),
  ],
);

/** Log lines of a job (append-only, capped per job by the service). */
export const jobLogs = sqliteTable(
  'job_logs',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    job_id: text('job_id')
      .notNull()
      .references(() => jobs.id, { onDelete: 'cascade' }),
    attempt: integer('attempt').notNull(),
    at: text('at').notNull(),
    line: text('line').notNull(),
  },
  (t) => [index('job_logs_job_idx').on(t.job_id, t.seq)],
);

/**
 * SPEC §17.8 usage time series (task 157): normalised usage summed per minute, project, account, provider and model.
 * `account_id` is '' when the run had no registered account (no FK: buckets outlive deleted accounts).
 */
export const usageBuckets = sqliteTable(
  'usage_buckets',
  {
    /** Start of the minute, `YYYY-MM-DDTHH:MM:00.000Z`. */
    minute: text('minute').notNull(),
    project_id: text('project_id').notNull(),
    account_id: text('account_id').notNull().default(''),
    provider: text('provider').$type<Provider>().notNull(),
    model: text('model').notNull(),
    input: integer('input').notNull().default(0),
    output: integer('output').notNull().default(0),
    cache_read: integer('cache_read').notNull().default(0),
    cache_write: integer('cache_write').notNull().default(0),
    reasoning: integer('reasoning').notNull().default(0),
    requests: integer('requests').notNull().default(0),
    cost_usd: real('cost_usd').notNull().default(0),
    /** Usage records without a known cost (no provider cost, no price): `cost_usd` excludes them (task 223). */
    unpriced: integer('unpriced').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.minute, t.project_id, t.account_id, t.provider, t.model] }),
    index('usage_buckets_minute_ix').on(t.minute),
  ],
);

/**
 * Usage per run, model and hour (task VM-1007): the same records as `usage_buckets`, keyed by run, so usage can be
 * grouped by anything a run has (mode, lane, task, milestone). Rows from before it are backfilled from the runs'
 * totals at the hour they started.
 */
export const runUsage = sqliteTable(
  'run_usage',
  {
    /** Start of the hour, `YYYY-MM-DDTHH:00:00.000Z`. */
    hour: text('hour').notNull(),
    run_id: text('run_id').notNull(),
    model: text('model').notNull(),
    input: integer('input').notNull().default(0),
    output: integer('output').notNull().default(0),
    cache_read: integer('cache_read').notNull().default(0),
    cache_write: integer('cache_write').notNull().default(0),
    reasoning: integer('reasoning').notNull().default(0),
    requests: integer('requests').notNull().default(0),
    cost_usd: real('cost_usd').notNull().default(0),
    unpriced: integer('unpriced').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.hour, t.run_id, t.model] }), index('run_usage_hour_ix').on(t.hour)],
);

/** SPEC §17.5 (task 155): run outputs; the content lives in the `ArtifactStore` under `store_ref`. */
export const artifacts = sqliteTable(
  'artifacts',
  {
    id: text('id').primaryKey(),
    version: ver(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    run_id: text('run_id'),
    task_ids: json<string[]>('task_ids').notNull(),
    kind: text('kind').$type<ArtifactKind>().notNull(),
    name: text('name').notNull(),
    mime: text('mime').notNull(),
    size: integer('size').notNull(),
    sha256: text('sha256').notNull(),
    store_ref: text('store_ref').notNull(),
    created_at: text('created_at').notNull(),
    created_by: text('created_by').notNull(),
    expires_at: text('expires_at').notNull(),
  },
  (t) => [
    index('artifacts_project_idx').on(t.project_id, t.created_at),
    index('artifacts_run_idx').on(t.run_id),
    index('artifacts_expires_idx').on(t.expires_at),
  ],
);

/** Builds of a project's packages (SPEC §17.47, task VM-3139): a file artifact or a registry image. */
export const builds = sqliteTable(
  'builds',
  {
    id: text('id').primaryKey(),
    version: ver(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    package: text('package').notNull(),
    /** Counts up per project and package. */
    number: integer('number').notNull(),
    build_version: text('build_version'),
    repo: text('repo'),
    /** As the recorder said it, not checked against the repo. */
    commit: text('commit'),
    run_id: text('run_id'),
    /** The pipeline run that recorded it (VM-3142). */
    pipeline_run_id: text('pipeline_run_id'),
    artifact_id: text('artifact_id').references(() => artifacts.id, { onDelete: 'set null' }),
    /** Stays when the artifact is removed. */
    file: json<{ name: string; size: number; sha256: string }>('file'),
    image: json<{ ref: string; digest: string | null }>('image'),
    /** What the file says about itself (VM-3141). */
    facts: json<BuildFacts>('facts'),
    task_ids: json<string[]>('task_ids').notNull(),
    tests: text('tests').$type<BuildTestState>().notNull().default('unknown'),
    channel: text('channel').notNull(),
    recommended: bool('recommended').notNull().default(false),
    notes: text('notes').notNull().default(''),
    created_at: text('created_at').notNull(),
    created_by: text('created_by').notNull(),
  },
  (t) => [
    uniqueIndex('builds_number_ux').on(t.project_id, t.package, t.number),
    uniqueIndex('builds_recommended_ux')
      .on(t.project_id, t.package, t.channel)
      .where(sql`recommended = 1`),
    index('builds_artifact_idx').on(t.artifact_id),
  ],
);

/** Where builds were installed; the newest row of a target says what it holds now. */
export const buildInstalls = sqliteTable(
  'build_installs',
  {
    id: text('id').primaryKey(),
    build_id: text('build_id')
      .notNull()
      .references(() => builds.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<BuildTargetKind>().notNull(),
    target: text('target').notNull(),
    note: text('note').notNull().default(''),
    at: text('at').notNull(),
    by: text('by').notNull(),
    /** The pipeline run that recorded it (VM-3142). */
    pipeline_run_id: text('pipeline_run_id'),
  },
  (t) => [index('build_installs_build_idx').on(t.build_id)],
);

/** Latest MCP check per server and node (task 137, SPEC §13 "Check"). */
export const mcpChecks = sqliteTable(
  'mcp_checks',
  {
    name: text('name')
      .notNull()
      .references(() => mcpCatalog.name, { onDelete: 'cascade' }),
    node_id: text('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    ok: bool('ok').notNull(),
    /** False = not checkable on this node (VM-3083): not ok, but no failure either. */
    checkable: bool('checkable').notNull().default(true),
    tools: json<string[]>('tools').notNull(),
    schema_tokens: integer('schema_tokens').notNull(),
    ms: integer('ms').notNull(),
    error: text('error'),
    /** Env entries left out of the check (`${VAR}` run-env references, secrets not sent over an insecure channel). */
    skipped_env: json<string[]>('skipped_env').notNull(),
    checked_at: text('checked_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.name, t.node_id] })],
);

/**
 * SPEC §13.2 custom skills (task 145): global (null project) or per project; built-ins live in code. One name per
 * scope (the global uniqueness is enforced by the service: SQLite treats NULLs as distinct).
 */
export const skills = sqliteTable(
  'skills',
  {
    id: text('id').primaryKey(),
    version: ver(),
    project_id: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull(),
    content: text('content').notNull(),
    files: json<Record<string, string>>('files').notNull(),
    created_at: text('created_at').notNull(),
    updated_at: text('updated_at').notNull(),
  },
  (t) => [uniqueIndex('skills_project_name_uq').on(t.project_id, t.name)],
);

/**
 * Configured git providers (decision 59, task 411). `builtin`/`none` and the env-configured Gitea (`env`) are seeded at
 * start; owners add Gitea, GitHub and GitLab instances (VM-16). Exactly one row is the default for new projects.
 */
export const gitProviders = sqliteTable('git_providers', {
  name: text('name').primaryKey(),
  version: ver(),
  kind: text('kind').$type<'builtin' | 'gitea' | 'github' | 'gitlab' | 'none' | 'plugin'>().notNull(),
  url: text('url'),
  owner: text('owner'),
  token_secret: text('token_secret'),
  is_default: integer('is_default', { mode: 'boolean' }).notNull().default(false),
  env: integer('env', { mode: 'boolean' }).notNull().default(false),
  created_at: text('created_at').notNull(),
  updated_at: text('updated_at').notNull(),
});

/**
 * Integrations (SPEC §17.44.1, task VM-817): one row per external service. `name_key` = the lower-cased name (names
 * are unique ignoring case). `auth` holds secret refs only, never values.
 */
export const integrations = sqliteTable(
  'integrations',
  {
    id: text('id').primaryKey(),
    version: ver(),
    name: text('name').notNull(),
    name_key: text('name_key').notNull(),
    provider: text('provider').notNull(),
    kinds: json<IntegrationKind[]>('kinds').notNull(),
    url: text('url'),
    auth: json<IntegrationAuth>('auth').notNull(),
    settings: json<Record<string, unknown>>('settings').notNull(),
    capabilities: json<IntegrationCapability[]>('capabilities').notNull(),
    detected_at: text('detected_at'),
    last_test: json<IntegrationTestResult | null>('last_test'),
    allowed_projects: json<string[]>('allowed_projects').notNull(),
    enabled: bool('enabled').notNull().default(true),
    mcp: json<{ enabled: boolean } & Record<string, unknown>>('mcp').notNull(),
    /** ai integrations (VM-903): the run modes it may serve; null = the provider's default (`aiRunModes`). */
    run_modes: json<RunMode[]>('run_modes'),
    health: json<IntegrationHealth>('health').notNull(),
    source: text('source').$type<IntegrationSource>().notNull(),
    migrated_table: text('migrated_table'),
    migrated_key: text('migrated_key'),
    created_at: text('created_at').notNull(),
    updated_at: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('integrations_name_key_uq').on(t.name_key),
    uniqueIndex('integrations_migrated_uq').on(t.migrated_table, t.migrated_key),
  ],
);

/**
 * Per-run tokens minted from an integration for an MCP server that runs inside the run container (task VM-1205, SPEC
 * §17.44.6 "Exception"): what the provider needs to revoke it (`token_ref`, never the token), revoked at run end. No
 * foreign keys: a row outlives its run and its integration until the token is revoked or expired.
 */
export const integrationRunTokens = sqliteTable(
  'integration_run_tokens',
  {
    id: text('id').primaryKey(),
    integration_id: text('integration_id').notNull(),
    run_id: text('run_id').notNull(),
    token_ref: text('token_ref').notNull(),
    expires_at: text('expires_at'),
    created_at: text('created_at').notNull(),
    revoked_at: text('revoked_at'),
    /** The last failed revoke (scrubbed), retried by the sweep until the token expired. */
    revoke_error: text('revoke_error'),
  },
  (t) => [
    index('integration_run_tokens_run_idx').on(t.run_id),
    index('integration_run_tokens_open_idx').on(t.revoked_at),
  ],
);

/**
 * Data migrations in code (task VM-858): one row per migration that ran (`applied`, with the backup taken before an
 * infrastructure migration) or was rolled back (`rolled_back`: held, not re-applied until the owner retries it).
 */
export const dataMigrations = sqliteTable('data_migrations', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  infrastructure: bool('infrastructure').notNull().default(false),
  status: text('status').$type<'applied' | 'rolled_back'>().notNull(),
  backup: text('backup'),
  applied_at: text('applied_at').notNull(),
  rolled_back_at: text('rolled_back_at'),
});

/**
 * Legacy mirror state of the integrations migration (task VM-819, SPEC §17.44.8): per legacy record (`row:<table>:<key>`)
 * and per project role it pins (`role:<scope>:<role>`) the fingerprint of the legacy value last mirrored. The mirror
 * re-applies a legacy value only when it changed, so edits made through the integrations API stay; a row the owner
 * deleted is not recreated while its legacy record stays the same.
 */
export const integrationLegacyState = sqliteTable('integration_legacy_state', {
  key: text('key').primaryKey(),
  hash: text('hash').notNull(),
  updated_at: text('updated_at').notNull(),
});

/**
 * The run's system log (task VM-54): lifecycle steps of the master and the node, kept with the run (deleted with it).
 * `output` is redacted before it is stored.
 */
export const runLog = sqliteTable(
  'run_log',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    run_id: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    step: text('step').$type<RunLogStep>().notNull(),
    state: text('state').$type<RunLogState>().notNull(),
    at: text('at').notNull(),
    duration_ms: integer('duration_ms'),
    source: text('source').$type<'master' | 'node'>().notNull(),
    detail: text('detail'),
    output: text('output'),
    hint: text('hint'),
  },
  (t) => [index('run_log_run_idx').on(t.run_id, t.seq)],
);

/**
 * Config as code (SPEC §17.25, task VM-24): per project, the last document both sides agreed on (`base`, canonical
 * JSON of `.vibemachine/project.yaml`) — the three-way base that tells a git edit from a DB edit — and the sync status.
 */
export const configSync = sqliteTable('config_sync', {
  project_id: text('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  /** Canonical JSON of the last synced document; null = never synced (the first sync takes the DB side). */
  base: text('base'),
  /** Blob sha / commit of the file as last read or written. */
  git_sha: text('git_sha'),
  /** `ok` | `conflict` (both sides changed) | `approval` (owner-only git edit) | `invalid` (file refused) | `error`. */
  status: text('status').$type<'ok' | 'conflict' | 'approval' | 'invalid' | 'error'>().notNull().default('ok'),
  /** What went wrong (`invalid`/`error`), or null. */
  error: text('error'),
  /** The open conflict/refusal inbox item, or null. */
  item_id: text('item_id'),
  /** Canonical JSON of the git side the open item is about (one item per git content). */
  item_git: text('item_git'),
  synced_at: text('synced_at'),
  updated_at: text('updated_at').notNull(),
});

/** Custom project templates (SPEC §17.14, task VM-777); built-ins live in code. `bundle` = `ProjectTemplateBundle`. */
export const projectTemplates = sqliteTable('project_templates', {
  name: text('name').primaryKey(),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  bundle: json<Record<string, unknown>>('bundle').notNull(),
  version: ver(),
  created_by: text('created_by').notNull(),
  created_at: text('created_at').notNull(),
  updated_at: text('updated_at').notNull(),
});

/**
 * Builds the master started on (task VM-1024): one row per update (and one for the first recorded start), with the
 * "What's new" list computed at that start. The newest row is the build the master last ran.
 */
export const masterUpdates = sqliteTable(
  'master_updates',
  {
    id: text('id').primaryKey(),
    at: text('at').notNull(),
    /** `MasterBuildRef` of the build before; null = the first recorded start. */
    from_build: json<MasterBuildRef>('from_build'),
    to_build: json<MasterBuildRef>('to_build').notNull(),
    source: text('source').$type<'merges' | 'time' | 'none'>().notNull(),
    project_id: text('project_id'),
    repo: text('repo'),
    merges: integer('merges').notNull().default(0),
    /** `MasterUpdateTask[]` as of the update. */
    tasks: json<MasterUpdateTask[]>('tasks').notNull(),
    inbox_id: text('inbox_id'),
    /** `MasterUpdateSmoke` of the smoke check after the update (task VM-1132); null = not run. */
    smoke: json<MasterUpdateSmoke>('smoke'),
  },
  (t) => [index('master_updates_at_ix').on(t.at)],
);

// VM-2013. Node grants also cover non-run sessions and survive the run for salvage.
export const gitProxyGrants = sqliteTable(
  'git_proxy_grants',
  {
    hash: text('hash').primaryKey(),
    session_id: text('session_id').notNull(),
    node: bool('node').notNull(),
    scope: text('scope', { enum: ['project', 'all'] }).notNull(),
    project_id: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    branch: text('branch'),
    expires_at: integer('expires_at'),
  },
  (t) => [uniqueIndex('git_proxy_grants_session').on(t.session_id, t.node)],
);

export const runGitEnv = sqliteTable('run_git_env', {
  run_id: text('run_id')
    .primaryKey()
    .references(() => runs.id, { onDelete: 'cascade' }),
  value_enc: text('value_enc').notNull(),
});
