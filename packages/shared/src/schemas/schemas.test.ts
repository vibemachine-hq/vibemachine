import { describe, expect, it } from 'vitest';
import {
  effectiveNodeResources,
  NodeScriptRunMessage,
  ScriptRunResult,
  Account,
  ApiErrorBody,
  ApiToken,
  ApiTokenCreate,
  Device,
  EventEnvelope,
  InboxAnswerRequest,
  InboxCreate,
  InboxItem,
  Memory,
  MemoryCreate,
  Milestone,
  Node,
  Project,
  ProjectCreate,
  ProjectPatch,
  QueryFlag,
  Repo,
  RepoCreate,
  Run,
  Task,
  TaskBulkRequest,
  TaskCreate,
  TaskPatch,
  TASK_STATUSES,
  TEXT_LIMITS,
  Ulid,
  errorBody,
} from '../index.js';

const ID = '01JDQ8Z5X3V6M2N4P7R9S0T1W2';
const ID2 = '01JDQ8Z5X3V6M2N4P7R9S0T1W3';
const TS = '2026-11-24T10:00:00.000Z';

const project = {
  id: ID,
  version: 1,
  slug: 'sync-music',
  key_prefix: 'SM',
  name: 'SyncMusic',
  description: '',
  status: 'active',
  kind: 'product',
  dormant_since: null,
  priority: 10,
  created_at: TS,
  config_overrides: {},
  definition_of_done: '',
  git_provider: 'builtin',
  internal: false,
  created_by: { kind: 'owner', id: null },
  deleted_at: null,
  purge_at: null,
};

const repo = {
  id: ID,
  version: 1,
  project_id: ID2,
  name: 'internal',
  role: 'workspace',
  remote: 'gitea:owner/syncmusic-internal',
  path: '.',
  default_branch: 'main',
  readonly: false,
  push_allow: ['origin'],
  push_deny: [],
  agent_branch_pattern: 'vibem/run-{run}',
  merge_to: 'main',
  credential: null,
  mirrors: [],
  provider_access: true,
  integration: 'direct',
  issue_sync: false,
};

const task = {
  id: ID,
  version: 1,
  key: 'SM-123',
  project_id: ID2,
  title: 'Add login',
  description: 'desc',
  acceptance: ['login works'],
  type: 'feature',
  status: 'ready',
  source: 'project:01JDQ8Z5X3V6M2N4P7R9S0T1W3',
  untrusted: false,
  external_url: null,
  trust_approved_by: null,
  priority: 1,
  size: 'M',
  milestone_id: null,
  parent_id: null,
  for_task_id: null,
  allow_tasks: false,
  depends_on: [ID2],
  labels: ['ui'],
  mode: 'dev',
  requirements: { labels: { arch: 'arm64' }, devices: ['esp32'] },
  model_override: { test: 'claude-sonnet-5-5' },
  run_profile: { account: 'provider:claude', effort: 'high', allow_fallback: false },
  owner_review: false,
  attempts: 0,
  max_attempts: 3,
  handoff: null,
  assumptions: [],
  waiting_on: null,
  created_by: 'owner',
  created_at: TS,
  updated_at: TS,
  started_at: null,
  done_at: null,
};

const inbox = {
  id: ID,
  version: 1,
  project_id: null,
  type: 'question',
  title: 'Which DB?',
  context: '**context**',
  options: [
    { key: 'a', label: 'SQLite' },
    { key: 'b', label: 'Postgres', description: 'heavier' },
  ],
  default_option: 'a',
  urgency: 'normal',
  blocking: false,
  task_ids: [ID2],
  run_id: null,
  gate: null,
  status: 'answered',
  auto_resolve_after: null,
  auto_resolve_at: null,
  answer: { option: 'a', text: null, by: 'owner', at: TS },
  thread: [{ by: 'owner', text: 'ok', at: TS }],
  created_by: 'run:01JDQ8Z5X3V6M2N4P7R9S0T1W3',
  created_at: TS,
};

const usage = { input: 1, output: 2, cache_read: 3, cache_write: 4, cost_usd: 0.5 };
const run = {
  id: ID,
  version: 1,
  project_id: ID2,
  mode: 'dev',
  node_id: ID2,
  account_id: null,
  provider: 'claude',
  model: 'claude-opus-5-5',
  effort: 'medium',
  created_at: TS,
  image_digest: null,
  status: 'running',
  reason: null,
  task_ids: [ID2],
  started_at: TS,
  ended_at: null,
  usage,
  branches: { code: 'vibem/run-1' },
  commits: [{ repo: 'code', sha: 'abc123' }],
  progress: true,
  transcript_ref: null,
  session_ref: null,
  context_tokens: 41_200,
  context_window: 1_000_000,
  takeover: false,
  lane_id: null,
  as_root: false,
  full_access: false,
  runtime: 'docker',
  stamps: {
    vibem_version: '0.0.0',
    node_version: '0.0.0',
    cli_version: '2.1.332',
    cli_source: 'image',
    image: 'vibemachine-run:dev',
    host_fingerprint: null,
    prompt_hash: '0123456789abcdef',
    prompt_blocks: [],
    options_hash: null,
    skills: [],
    mcp: [{ name: 'fetch', revision: 1, version: '2026.11.18', tools: [] }],
    config_hash: 'fedcba9876543210',
  },
  resources: {
    limits: { cpus: 2, memory_mb: 3072, pids: 1024, disk_gb: 20 },
    requests: { cpus: 1, memory_mb: 2048, pids: 1024, disk_gb: 20 },
  },
  control: { paused_at: null, max_run_minutes: 90, cpus: 1.5, memory_mb: 2048 },
  resources_used: { peak_memory_mb: 1830.5, limit_mb: 4096, oom: false },
};

const device = {
  id: ID,
  version: 1,
  node_id: ID2,
  kind: 'usb',
  match: { vendor: '10c4', product: 'ea60', serial: 'X1' },
  label: 'esp32',
  name: 'CP2102 USB to UART',
  dev_path: '/dev/ttyUSB0',
  last_seen_at: null,
  connected: true,
  expose: true,
  exclusive: true,
  protect: 'no-format',
  allowed_projects: [],
  all_projects: true,
  lock_run_id: null,
  share: 'exclusive',
  max_shared_runs: null,
  shared_run_ids: [],
};

const node = {
  id: ID2,
  version: 1,
  name: 'pi5',
  arch: 'arm64',
  status: 'ready',
  labels: { arch: 'arm64' },
  taints: [],
  capacity: { max_runs: 1, min_free_ram_mb: 1024, max_temp_c: 80 },
  work_windows: [],
  last_heartbeat: { cpu: 12.5, temperature: 55, docker_ok: true, extra_field: 'kept' },
  vibem_version: '0.0.0',
  resources: { allocatable: { cpus: 3 } },
  effective_resources: effectiveNodeResources({ allocatable: { cpus: 3 } }, null),
  devices: [device],
};

const window = { window_start: null, input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0, runs: 0 };
const account = {
  id: ID,
  version: 1,
  provider: 'codex',
  name: 'codex-main',
  kind: 'subscription',
  nodes: [ID2],
  priority: 1,
  color: 5,
  state: 'limited',
  enabled: true,
  limited_until: TS,
  usage_windows: { five_hour: window, weekly: window },
  provider_limits: {
    updated_at: TS,
    windows: [{ name: 'five_hour', utilization: 0.16, resets_at: TS, status: 'allowed', window_minutes: null }],
  },
  allowed_projects: [],
  secret: null,
  state_reason: null,
  node_states: {},
};

const memory = {
  id: ID,
  version: 1,
  project_id: ID2,
  kind: 'decision',
  title: 'Use SQLite',
  body: 'because',
  tags: ['db'],
  task_ids: [],
  source: 'controller',
  created_at: TS,
  superseded_by: null,
  superseded_at: null,
  stale_at: null,
  stale_reason: null,
  keep: false,
  until: null,
  until_task_id: null,
  reviewed_at: null,
  lane_id: null,
};

describe('entity schemas accept valid samples', () => {
  it.each([
    ['Project', Project, project],
    ['Repo', Repo, repo],
    ['Task', Task, task],
    ['InboxItem', InboxItem, inbox],
    ['Run', Run, run],
    ['Device', Device, device],
    ['Node', Node, node],
    ['Account', Account, account],
    ['Memory', Memory, memory],
    [
      'Milestone',
      Milestone,
      {
        id: ID,
        version: 1,
        project_id: ID2,
        key: 'M0',
        title: 'Foundation',
        acceptance: [],
        order: 0,
        status: 'open',
        checked: null,
        failed_check: null,
      },
    ],
    [
      'ApiToken',
      ApiToken,
      {
        id: ID,
        version: 1,
        name: 'ci',
        scope: 'controller:global',
        expires_at: null,
        created_at: TS,
        last_used_at: null,
      },
    ],
    ['EventEnvelope', EventEnvelope, { seq: 1, ts: TS, type: 'task.updated', project_id: ID, data: { id: ID } }],
  ] as const)('%s', (_name, schema, sample) => {
    expect(schema.safeParse(sample).error).toBeUndefined();
  });

  it('keeps unknown heartbeat fields', () => {
    expect(Node.parse(node).last_heartbeat).toMatchObject({ extra_field: 'kept' });
  });
});

describe('entity schemas reject invalid samples', () => {
  it.each([
    ['bad project status', Project, { ...project, status: 'removed' }],
    ['bad slug', Project, { ...project, slug: 'Sync Music' }],
    ['lower-case key prefix', Project, { ...project, key_prefix: 'sm' }],
    ['key prefix starting with a digit', Project, { ...project, key_prefix: '3D' }],
    ['missing key prefix', Project, { ...project, key_prefix: undefined }],
    ['missing run created_at', Run, { ...run, created_at: undefined }],
    ['missing project name', Project, { ...project, name: undefined }],
    ['bad repo role', Repo, { ...repo, role: 'mirror' }],
    ['bad task status', Task, { ...task, status: 'doing' }],
    ['bad task type', Task, { ...task, type: 'epic' }],
    ['task priority > 3', Task, { ...task, priority: 4 }],
    ['bad task key', Task, { ...task, key: 'sm-1' }],
    ['bad task source', Task, { ...task, source: 'robot' }],
    ['bad task mode', Task, { ...task, mode: 'merge' }],
    ['missing acceptance', Task, { ...task, acceptance: undefined }],
    ['bad ulid', Task, { ...task, id: 'not-a-ulid' }],
    ['bad timestamp', Task, { ...task, created_at: '24.11.2026' }],
    ['bad inbox type', InboxItem, { ...inbox, type: 'chat' }],
    ['bad urgency', InboxItem, { ...inbox, urgency: 'high' }],
    ['bad run status', Run, { ...run, status: 'done' }],
    ['bad run mode', Run, { ...run, mode: 'review' }],
    ['bad provider', Run, { ...run, provider: 'mistral' }],
    ['bad device protect', Device, { ...device, protect: 'wipe' }],
    ['bad node status', Node, { ...node, status: 'down' }],
    ['bad account state', Account, { ...account, state: 'blocked' }],
    ['account colour out of the palette', Account, { ...account, color: 64 }],
    ['bad memory kind', Memory, { ...memory, kind: 'todo' }],
    ['bad token scope', ApiTokenCreate, { scope: 'admin' }],
  ] as const)('%s', (_name, schema, sample) => {
    expect(schema.safeParse(sample).success).toBe(false);
  });
});

describe('enums match SPEC §4', () => {
  it('task statuses', () => {
    expect(TASK_STATUSES).toEqual([
      'backlog',
      'ready',
      'in_progress',
      'review',
      'verified',
      'done',
      'blocked',
      'waiting',
      'cancelled',
    ]);
  });

  it('accepts lowercase ULIDs and rejects ambiguous letters', () => {
    expect(Ulid.safeParse(ID.toLowerCase()).success).toBe(true);
    expect(Ulid.safeParse('01JDQ8Z5X3V6M2N4P7R9S0T1WU').success).toBe(false);
  });
});

describe('request schemas', () => {
  it('creates a project by name only', () => {
    expect(ProjectCreate.parse({ name: 'SyncMusic' })).toEqual({ name: 'SyncMusic' });
    expect(ProjectCreate.safeParse({}).success).toBe(false);
    expect(ProjectCreate.safeParse({ name: '  ' }).success).toBe(false);
    expect(ProjectCreate.parse({ name: 'SyncMusic', key_prefix: 'SYM' }).key_prefix).toBe('SYM');
    expect(ProjectCreate.safeParse({ name: 'SyncMusic', key_prefix: 'sym' }).success).toBe(false);
  });

  it('limits free-text lengths (task 124)', () => {
    const long = (n: number) => 'x'.repeat(n);
    expect(ApiTokenCreate.safeParse({ scope: 'owner', name: long(TEXT_LIMITS.name) }).success).toBe(true);
    expect(ApiTokenCreate.safeParse({ scope: 'owner', name: long(TEXT_LIMITS.name + 1) }).success).toBe(false);
    expect(ApiTokenCreate.safeParse({ scope: 'owner', name: long(100_000) }).success).toBe(false);
    expect(ProjectCreate.safeParse({ name: long(TEXT_LIMITS.name + 1) }).success).toBe(false);
    expect(ProjectPatch.safeParse({ description: long(TEXT_LIMITS.body + 1) }).success).toBe(false);
    expect(TaskCreate.safeParse({ title: long(TEXT_LIMITS.title) }).success).toBe(true);
    expect(TaskCreate.safeParse({ title: long(TEXT_LIMITS.title + 1) }).success).toBe(false);
    expect(TaskPatch.safeParse({ description: long(TEXT_LIMITS.body + 1) }).success).toBe(false);
  });

  it('project patch cannot change the slug', () => {
    expect(ProjectPatch.parse({ slug: 'x', name: 'New' })).toEqual({ name: 'New' });
  });

  it('repo create defaults the role to code', () => {
    expect(RepoCreate.parse({ name: 'repo' }).role).toBe('code');
  });

  it('task create needs a title; status only backlog|ready', () => {
    expect(TaskCreate.safeParse({ title: 'x', depends_on: ['SM-1', ID] }).success).toBe(true);
    expect(TaskCreate.safeParse({}).success).toBe(false);
    expect(TaskCreate.safeParse({ title: 'x', status: 'done' }).success).toBe(false);
  });

  it('task patch carries status with a reason, source and attempts (VM-344)', () => {
    expect(TaskPatch.parse({ status: 'done', reason: 'owner asked for it', title: 'y' })).toEqual({
      status: 'done',
      reason: 'owner asked for it',
      title: 'y',
    });
    expect(TaskPatch.safeParse({ status: 'nope' }).success).toBe(false);
    expect(TaskPatch.parse({ source: 'owner', attempts: 0 })).toEqual({ source: 'owner', attempts: 0 });
    expect(TaskPatch.safeParse({ source: 'someone' }).success).toBe(false);
    expect(TaskPatch.safeParse({ attempts: -1 }).success).toBe(false);
  });

  it('bulk ops are discriminated by op', () => {
    const ok = TaskBulkRequest.safeParse({
      ops: [
        { op: 'create', project_id: ID, task: { title: 'a' } },
        { op: 'update', id: 'SM-1', patch: { priority: 0 } },
        { op: 'delete', id: ID },
        { op: 'action', id: 'SM-2', action: 'done', note: 'verified' },
      ],
    });
    expect(ok.error).toBeUndefined();
    expect(TaskBulkRequest.safeParse({ ops: [] }).success).toBe(false);
    expect(TaskBulkRequest.safeParse({ ops: [{ op: 'action', id: ID, action: 'finish' }] }).success).toBe(false);
    expect(TaskBulkRequest.safeParse({ ops: [{ op: 'create', task: { title: 'a' } }] }).success).toBe(false);
  });

  it('inbox create checks default option and approval gate', () => {
    const opts = [{ key: 'a', label: 'A' }];
    expect(InboxCreate.safeParse({ type: 'question', title: 'q', options: opts, default: 'a' }).success).toBe(true);
    expect(InboxCreate.safeParse({ type: 'question', title: 'q', options: opts, default: 'z' }).success).toBe(false);
    expect(InboxCreate.safeParse({ type: 'approval', title: 'publish' }).success).toBe(false);
    expect(InboxCreate.safeParse({ type: 'approval', title: 'publish', gate: 'publish' }).success).toBe(true);
  });

  it('inbox answer needs an option or text', () => {
    expect(InboxAnswerRequest.safeParse({ option: 'a' }).success).toBe(true);
    expect(InboxAnswerRequest.safeParse({ text: 'use b' }).success).toBe(true);
    expect(InboxAnswerRequest.safeParse({}).success).toBe(false);
    expect(InboxAnswerRequest.safeParse({ text: ' ' }).success).toBe(false);
  });

  it('memory create needs kind and title', () => {
    expect(MemoryCreate.safeParse({ kind: 'fact', title: 't' }).success).toBe(true);
    expect(MemoryCreate.safeParse({ title: 't' }).success).toBe(false);
  });

  it('query flags parse 1/0/true/false', () => {
    expect(QueryFlag.parse('1')).toBe(true);
    expect(QueryFlag.parse('false')).toBe(false);
    expect(QueryFlag.parse(true)).toBe(true);
    expect(QueryFlag.safeParse('yes').success).toBe(false);
  });
});

describe('error format', () => {
  it('matches API.md', () => {
    expect(errorBody('not_found', 'no such task')).toEqual({ error: { code: 'not_found', message: 'no such task' } });
    expect(ApiErrorBody.safeParse(errorBody('validation_failed', 'bad', [{ path: ['x'] }])).success).toBe(true);
    expect(ApiErrorBody.safeParse({ code: 'x', message: 'y' }).success).toBe(false);
  });
});

describe('script.run without the deploy-era fields (VM-1590)', () => {
  const ID = '01J0000000000000000000000A';
  it("an older master's health_checks and env are dropped, not refused; an older node's health is dropped", () => {
    const msg = NodeScriptRunMessage.parse({
      type: 'script.run',
      request_id: 'r1',
      script: {
        id: ID,
        project_id: ID,
        project_slug: 'p',
        command: 'make deploy',
        branch: `vibem/script-${ID}`,
        timeout_s: 60,
        resources: { mem_limit_mb: 256, cpus: 1, pids: 64 },
        repos: [],
        health_checks: [{ kind: 'command', command: 'true' }],
        env: { APP_MODE: 'staging' },
      },
    });
    expect(msg.script).not.toHaveProperty('health_checks');
    expect(msg.script).not.toHaveProperty('env');
    const res = ScriptRunResult.parse({
      exit_code: 0,
      output: '',
      truncated: false,
      timed_out: false,
      oom: false,
      duration_ms: 1,
      health: [{ by: 'node', kind: 'http', target: 'http://x', ok: true, detail: 'HTTP 200', duration_ms: 1 }],
    });
    expect(res).not.toHaveProperty('health');
  });
});
