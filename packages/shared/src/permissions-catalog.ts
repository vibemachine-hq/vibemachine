/**
 * Permissions per run type and controller (task VM-864, foundation VM-897): the capability catalog, the shipped
 * defaults (today's rights, asserted by packages/master/test/rights.e2e.test.ts, VM-878), presets, the
 * `permissions.<role>` override document and its resolver. A capability is `group.action` (`tasks.note`); a role's
 * document sets exact capabilities, a group wildcard (`tasks.*`) or everything (`*`) to allow / deny / ask. Layers:
 * shipped default → global → project; the highest layer that says anything about a capability wins, and inside a
 * layer the most specific key. Only the owner changes `permissions.*` (a strict owner key: no controller or run, not
 * even under a danger switch). Enforcement by the API is VM-898; `ask` approval cards VM-899. Zod-free
 * (`@vibem/shared/light`, the CLI); the schemas are in `permissions.ts`.
 */
/**
 * Who a permission applies to: every run type and both controllers (SPEC §12). Research and design tasks run as dev runs
 * (VM-1839/1840): they use the dev role, and runs recorded in those modes before do too (VM-1890).
 */
export const PERMISSION_ROLES = [
  'dev',
  'test',
  'parallel_test',
  'merge',
  'chat',
  'workshop_chat',
  'project_controller',
  'global_controller',
] as const;
export type PermissionRole = (typeof PERMISSION_ROLES)[number];

export const PERMISSION_VALUES = ['allow', 'deny', 'ask'] as const;
export type PermissionValue = (typeof PERMISSION_VALUES)[number];

export const ROLE_LABELS: Record<PermissionRole, string> = {
  dev: 'Dev runs',
  test: 'Test runs',
  parallel_test: 'Parallel test runs',
  merge: 'Merge runs',
  chat: 'Chats',
  workshop_chat: 'Workshop chats',
  project_controller: 'Project controller',
  global_controller: 'Controller',
};

const RUN_ROLES = PERMISSION_ROLES.filter((r) => !r.endsWith('_controller'));

export interface Capability {
  /** `group.action`. */
  id: string;
  group: string;
  action: string;
  label: string;
  /** Granting it lets an agent act as the owner would (VM-900: warning, audit, expiry). */
  danger: boolean;
  /**
   * Owner-only (VM-1928): no config layer and no preset changes its shipped value — the never-list of the danger
   * presets (sign-in, tokens, secrets, accounts, the owner's shells, browsers, devices and conversation, provisioning,
   * the danger switches). Absent = a layer's value decides.
   */
  ownerOnly?: true;
  /** Only reads: the `read-only` preset keeps it. */
  read: boolean;
  /** Shipped value per role. */
  defaults: Record<PermissionRole, PermissionValue>;
  /**
   * Why no API check decides it (task VM-917): the action has no operation of its own or happens outside the master.
   * The setting is kept (and shown) so the matrix stays complete; absent = enforced (route, service or inline check).
   */
  unenforced?: string;
}

type Spec = {
  label: string;
  danger?: boolean;
  read?: boolean;
  /** Value for every run type. */
  runs: PermissionValue;
  /** Value for both controllers (default: `runs`). */
  controllers?: PermissionValue;
  /** Per-role exceptions. */
  roles?: Partial<Record<PermissionRole, PermissionValue>>;
  /** See {@link Capability.unenforced}. */
  unenforced?: string;
  /** See {@link Capability.ownerOnly}. */
  ownerOnly?: true;
};

const A = 'allow' as const;
const D = 'deny' as const;
/** Allowed to everyone. */
const all = (label: string, extra: Partial<Spec> = {}): Spec => ({ label, runs: A, ...extra });
/** Controllers only. */
const ctl = (label: string, extra: Partial<Spec> = {}): Spec => ({ label, runs: D, controllers: A, ...extra });
/** The owner only: no role by default. */
const owner = (label: string, extra: Partial<Spec> = {}): Spec => ({ label, runs: D, danger: true, ...extra });
/** The global controller only. */
const gc = (label: string, extra: Partial<Spec> = {}): Spec => ({
  label,
  runs: D,
  roles: { global_controller: A },
  ...extra,
});
/** Owner-only for good (VM-1928): no role by default and no layer or preset opens it. */
const never = (label: string, extra: Partial<Spec> = {}): Spec => ({ ...owner(label, extra), ownerOnly: true });
/**
 * A narrow right of work runs (VM-3161): a small action on what the run itself made or needs, allowed to dev, test and
 * merge runs by default. Chats and controllers do without it: theirs is the wide capability next to it.
 */
const narrow = (label: string): Spec => ({
  label,
  runs: A,
  controllers: D,
  roles: { chat: D, workshop_chat: D },
});
const TEST_ROLES = { test: A, parallel_test: A } as const;

/**
 * The catalog with today's rights (SPEC §12 "Rights of run types and controllers", asserted by
 * packages/master/test/rights.e2e.test.ts) as shipped defaults. VM-879..888 change single rights; each lands here as a
 * new default and flips its rows in that test. Every capability the API checks is listed (VM-898 wires them).
 */
const CATALOG: Record<string, Record<string, Spec>> = {
  tasks: {
    read: all('Read tasks of the project', { read: true }),
    // VM-880: dev runs of research and design tasks file any type, as backlog unless one of their tasks has allow_tasks.
    create: all(
      'File tasks (runs on research or design tasks: other types as backlog unless the task allows ready ones)',
    ),
    // VM-880: runs too, create ops only (their update, delete and action ops are refused).
    create_bulk: all('File many tasks in one call (runs: create ops only)'),
    // Every role since VM-879: notes are append-only, signed and audited and destroy nothing (SPEC §12.1).
    note: all('Append a note to any task of the project'),
    // Runs: related tasks only (held or filed, their parent, subtasks and asking task), priority only on tasks they
    // filed, handoffs of others appended to (VM-886, SPEC §12.1; the scope is the service's, an explicit allow widens
    // it to the project).
    edit: all('Edit title, description, acceptance, type and labels (runs: related tasks)'),
    priority: all('Set the priority of tasks (runs: tasks they filed)'),
    depends_on: all('Change task dependencies (runs: related tasks)'),
    handoff: all("Write task handoffs (runs: replace their own, append to another's)"),
    revert_own: all('Undo its own last write on a task'),
    // Merge runs: merge tasks; dev runs on research/design tasks: tasks of that type (VM-885; its own tasks always).
    start: all('Start a ready task (merge runs: merge tasks; dev runs on research or design tasks: that type)', {
      roles: { test: D, parallel_test: D },
    }),
    // Every role since VM-885: a run gives back a task it holds (in progress → ready, note required).
    release: all('Give back an in-progress task it holds (back to ready, with a note)'),
    review: all('Send own tasks to review or block them', { roles: { test: D, parallel_test: D } }),
    verify: ctl('Verify, complete or reject tasks in review', { roles: TEST_ROLES }),
    // VM-885: any backlog/ready task not held by another run, whoever filed it; the owner gets a notice with reopen.
    cancel_duplicate: all('Cancel a backlog or ready task as a duplicate (the owner gets a notice)'),
    cancel: ctl('Cancel any task'),
    delete: ctl('Delete tasks'),
    wait_owner: all('Send a task to an owner check (wait-owner)'),
    set_status: ctl('Set any task status (reopen, unready, status)'),
    unblock: narrow('Move a backlog task that blocks the run’s own task to ready (not one put on hold)'),
    raise_red_gate: narrow('Raise the priority of a task that keeps the integration branch’s gate red'),
    allow_tasks: ctl('Let side runs on a task file ready follow-ups (allow_tasks)'),
    history_revert: ctl('Revert task history'),
    // VM-1928: owner-only calls the allow_all preset opens.
    lookup: owner('Preview tasks of every project by key (task-key links)'),
    gate_report: owner('Report the pre-merge gate result of a gate hold task', {
      runs: A,
      controllers: D,
      danger: false,
    }),
    quarantine: owner('Quarantine a flaky test of the project'),
  },
  memory: {
    read: all('Search and read project memory', { read: true }),
    write: all('Add memory entries'),
    edit: ctl('Change or delete memory entries'),
    edit_own: narrow('Change or delete memory entries the same run created'),
    state: ctl('Replace the project state'),
  },
  inbox: {
    read_own: all('Read own inbox items and those of its tasks', { read: true }),
    // VM-883: chat runs see the project inbox (secret answers stay owner-only); research/design runs did until they
    // became dev runs (VM-1890).
    read_project: ctl('Read every inbox item of the project', {
      read: true,
      roles: { chat: A, workshop_chat: A },
    }),
    create: all('Ask the owner (questions, notes)'),
    withdraw_own: narrow('Withdraw open inbox items the same run created (never answers them)'),
    owner_task: narrow('Create an owner task (something only a person can do)'),
    answer: ctl('Answer, discuss and resolve inbox items'),
    acknowledge: gc('Acknowledge inbox items'),
    acknowledge_many: gc('Acknowledge many health items at once'),
    approve: owner('Answer approval items of gated actions'),
    secret_answer: never('Read secret answers of inbox items'),
    triage: owner('Mute health checks and take owner checks'),
    needs_me: owner("Read the owner's 'Needs me' queue and the Controller's pending requests"),
  },
  controller: {
    request: all('Send requests to the controller'),
  },
  // VM-882: heads-ups and information that need no answer and no controller turn.
  notice: {
    create: all('Post non-blocking notices (heads-ups, information)'),
  },
  // VM-887: "do X when Y merges, is deployed or is answered" without asking anyone before.
  followup: {
    create: all('File deferred follow-ups (when merged, deployed or answered)'),
  },
  // VM-1022: failed runs and merge problems sent to the controller for a diagnosis.
  diagnosis: {
    read: ctl('Read failure diagnoses', { read: true }),
    report: ctl('Record the outcome of a failure diagnosis'),
    send: owner('Send a held failure diagnosis to its controller'),
  },
  runs: {
    read_own: all('Read its own run, log and transcript', { read: true }),
    // VM-883, VM-1773: every role reads every run of its project (dev, test and merge runs too); a deny closes it.
    read: all('List and read other runs of the project, their logs and transcripts, and its jobs', { read: true }),
    inspect: ctl('Run monitor, inputs, stats and scheduler state', { read: true }),
    start: ctl('Start runs of the project'),
    stop: ctl('Stop runs of the project'),
    steer: ctl('Steer running sessions'),
    chat_requests: owner("Answer, retry and log in for sessions' chat requests; read pending ones"),
  },
  activity: {
    // VM-883: every role, confined to its project (runs: inbox and run hits only where they may read them).
    search: all('Search the project (tasks, memory, runs)', { read: true }),
    read: all('Read the project activity feed', { read: true }),
    history: ctl('Read entity history, usage and memory stats', { read: true }),
  },
  lanes: {
    read: all('Read lanes', { read: true }),
    edit: ctl('Open, change and close lanes'),
  },
  milestones: {
    read: all('Read and check milestones', { read: true }),
    edit: ctl('Create, change and delete milestones'),
  },
  artifacts: {
    read: all('Read artifacts', { read: true }),
    create: all('Attach artifacts'),
    delete: ctl('Delete artifacts'),
  },
  // VM-3075: runs read the files at /vibem/files; publishing from a run is the owner's choice per run type.
  project_files: {
    read: all("List the project's files", { read: true }),
    write: ctl("Add and remove the project's files"),
  },
  git: {
    clone: all('Clone the project repos', { read: true }),
    fetch: all('Fetch and pull, also branches pushed later', { read: true }),
    commit: all('Commit on its own run branch', {
      unenforced: 'commits are local to the run’s checkout; what reaches the remote is decided by git.push_own',
    }),
    push_own: all('Push its own run branch'),
    push_other: owner('Push main, other branches or tags'),
    force: owner('Force-push or delete refs', {
      unenforced: 'the git proxy refuses force pushes and deletions from every run; granting this does not lift it yet',
    }),
  },
  repos: {
    read: ctl('Read the project repos, files, deploy key and git account through the API', { read: true }),
    edit: ctl('Add, change, sync and remove project repos'),
    admin: owner('Push credentials, deploy key, git account, webhooks and the git provider of the project'),
    known_hosts: owner('Read, accept and remove known SSH hosts; test git remotes'),
    // VM-2179: its own capability (not known_hosts, whose other routes name no project), so the allow_all preset can
    // give a project controller the test of its own repos.
    test_access: owner('Test a project repo’s remote and pin its SSH host key'),
  },
  nodes: {
    // VM-1942: the resource history (CPU, memory, heap, temperature) is node state: every role reads it.
    read: all('Read nodes, their state and resource history', { read: true }),
    inspect: gc('Read node logs, inventory, devices and tools', { read: true }),
    containers_own: all('Manage containers it started (Docker in runs)'),
    test_machines: all('Create and use throwaway test machines of its run', { controllers: D }),
    // VM-884: every role; the scope is the service's (runs: what their run or an ended run of the project built through
    // its Docker proxy, chats their own run's only; controllers: their project's managed objects). An explicit allow
    // widens a run's to the project's managed objects, a deny closes it.
    images_rm: all('Remove images on nodes (runs: those its run or an ended run of the project built)'),
    volumes_rm: all('Remove volumes on nodes (runs: those its run or an ended run of the project created)'),
    exec: gc('Run commands in node containers', { danger: true }),
    manage: gc('Cordon, drain, update and clean nodes; images and registry', { danger: true }),
    // VM-1928: the global controller's standing scope (the value goes to an owner-only inbox item); never anyone else.
    join: gc('Create node join and provisioning tokens (the value goes to the owner)', {
      danger: true,
      ownerOnly: true,
    }),
    host_exec: owner('Run commands on a node host'),
    update: owner('Change node runtime switches and update nodes'),
  },
  config: {
    read: all('Read the effective project config and prompts', { read: true }),
    read_global: gc('Read the global config', { read: true }),
    write: ctl('Change project config (non-security keys) and project settings'),
    write_global: gc('Change the global config and global prompts (owner keys stay the owner’s)', { danger: true }),
    write_security: gc('Change security config keys (gates and approval channels stay the owner’s)', {
      danger: true,
    }),
    prompts: ctl('Change prompts that agents may not edit'),
    write_workflow: owner('Change workflow settings (workflow.*: parallel runs, review, tests)'),
    transfer: owner('Export and import all settings'),
  },
  accounts: {
    read: gc('Read provider accounts', { read: true, ownerOnly: true }),
    use: all('Use provider accounts for its session', {
      unenforced: 'the node mounts the session’s account at start; there is no API call to refuse',
    }),
    edit: never('Add, change, log in or remove provider accounts and their credentials on nodes'),
  },
  integrations: {
    read: ctl('Read git providers and integrations', { read: true }),
    edit: gc('Change git providers and MCP servers (credentials stay the owner’s)', { danger: true }),
    create: owner('Add git providers and integrations (with their credentials)'),
    // Agent access (VM-821, SPEC §17.44.6): ops run on the master with the integration's credential, scoped to the
    // project's own resources; reads for everyone, writes (comments, …) for controllers until the owner opens them.
    ops_read: all('Call read ops of the project’s integrations (list PRs, show issues, CI status)', { read: true }),
    ops_write: ctl('Call write ops of the project’s integrations (comment on PRs and issues)'),
    // VM-3161: only workflows, branches and inputs of run_rights.ci_workflows (empty by default).
    ci_own_branch: narrow('Start allowlisted CI workflows on the run’s own branch'),
    ci_check: narrow('Start allowlisted check workflows on the integration branch'),
  },
  automations: {
    read: gc('Read automations', { read: true }),
    edit: gc('Create, change and delete automations'),
  },
  pipelines: {
    // SPEC §17.45.6 (VM-987): runs read and dry-run their project's pipelines; controllers write them (turning
    // approval off and runs_may_run on stay the owner's, checked by the service).
    read: all('Read and dry-run pipelines', { read: true }),
    edit: ctl('Create, change and delete pipelines'),
    // VM-988: runs start only manual runs of pipelines with runs_may_run (the service checks the switch).
    run: all('Start, cancel and rerun pipeline runs (runs: only pipelines with runs_may_run)'),
  },
  schedules: {
    read: ctl('Read schedules and runbooks', { read: true }),
    edit: ctl('Create, change, run and delete schedules and runbooks'),
  },
  skills: {
    read: ctl('Read the skill library', { read: true }),
    edit: ctl('Create, change and delete skills'),
  },
  tools: {
    request: all('Ask for tools and packages'),
    read: ctl('Read the project tool list and search packages', { read: true }),
    edit: ctl('Change the project tool list'),
    catalog: gc('Read and change the tool catalog and nixpkgs pins'),
  },
  secrets: {
    use: all('Use secrets by name (env, MCP, config)', {
      unenforced: 'project secrets become the session’s env and MCP config at start; there is no API call to refuse',
    }),
    read_value: never('Read secret values', { unenforced: 'no API returns a secret value, not even to the owner' }),
    write: never('Create, change, delete, export or import secrets'),
  },
  tokens: {
    manage: never('Create and revoke API tokens'),
  },
  safety: {
    danger_switches: never('Turn danger switches on'),
    gates_edit: owner('Change gates and gate hooks'),
    approval_channels: owner('Change where approvals are answered (notifications.approvals, the UI URL in links)'),
    // VM-1928: allow_all and allow_approvals together (task VM-290).
    skip_confirmations: owner('Make destructive calls without the owner’s confirmation'),
    gate_approve: owner('Approve gated actions (deploy, publish, spend)', {
      unenforced: 'gated actions are approved by answering their approval item, decided by inbox.approve',
    }),
  },
  projects: {
    read_other: gc('Read other projects', { read: true }),
    write_other: gc('Change other projects'),
    create: gc('Create projects'),
    manage: ctl('Pause, resume, complete, archive or prune the project; pause points'),
    // VM-1423: only a workshop (or an archived project) the caller created itself; the owner confirms each one.
    delete_own: gc('Move a workshop it created itself to the trash (the owner confirms)'),
    promote: gc('Promote a workshop to a product'),
    export: owner('Export the project or save it as a template'),
    trash: owner('Restore or purge the project from the trash'),
    admin: owner('Import projects; create, change and delete templates'),
  },
  system: {
    read: gc('Read the doctor, master history and preview settings', { read: true }),
    db_stats: ctl('Read database statistics: sizes, growth, unbounded tables (no SQL)', { read: true }),
    manage: gc('Run the doctor and its fixes, GC, updates and machine inspections', { danger: true }),
    backups: owner('Take, list, download and delete backups'),
    admin: owner('Master storage use, query stats reset, diagnoses and the tool list migration'),
  },
  // The owner's own session (VM-1928): owner-only for good, no layer or preset opens them.
  owner: {
    sessions: never('Sign-in sessions and the owner password'),
    terminals: never('Owner shells (terminals)'),
    browsers: never('Owner browser sessions'),
    devices: never("The owner's devices and notification channel tests"),
    preferences: never("The owner's preferences"),
    conversation: never('Speak as the owner: take over, steer or talk to sessions and controllers as the owner'),
    provisioning: never('Provision new machines (root on them, probes, how they join)'),
  },
};

function defaultsOf(spec: Spec): Record<PermissionRole, PermissionValue> {
  const out = {} as Record<PermissionRole, PermissionValue>;
  for (const role of PERMISSION_ROLES) {
    out[role] = spec.roles?.[role] ?? (RUN_ROLES.includes(role) ? spec.runs : (spec.controllers ?? spec.runs));
  }
  return out;
}

export const CAPABILITIES: readonly Capability[] = Object.entries(CATALOG).flatMap(([group, actions]) =>
  Object.entries(actions).map(([action, spec]) => ({
    id: `${group}.${action}`,
    group,
    action,
    label: spec.label,
    danger: spec.danger ?? false,
    read: spec.read ?? false,
    defaults: defaultsOf(spec),
    ...(spec.unenforced ? { unenforced: spec.unenforced } : {}),
    ...(spec.ownerOnly ? { ownerOnly: true as const } : {}),
  })),
);
export const CAPABILITY_GROUPS: readonly string[] = Object.keys(CATALOG);
const BY_ID = new Map(CAPABILITIES.map((c) => [c.id, c]));

export function capability(id: string): Capability | undefined {
  return BY_ID.get(id);
}

/**
 * A role's override document: `{"*": v}` for everything, `{"<group>": {"*": v, "<action>": v}}`. JSON so a config
 * patch merges it key by key (`vibem config set permissions.dev.tasks.note allow`).
 */
export type PermissionRoleDoc = Record<string, PermissionValue | Record<string, PermissionValue>>;

/** Problems of a role document's keys (unknown groups or capabilities, a group set to a bare value): `path` + message. */
/**
 * Groups that were removed (`environments`: VM-991, pipelines replace them): overrides stored for them stay valid and
 * are ignored, so an old config layer still loads.
 */
export const RETIRED_CAPABILITY_GROUPS: ReadonlySet<string> = new Set(['environments']);

export function permissionDocIssues(doc: Record<string, unknown>): { path: string[]; message: string }[] {
  const issues: { path: string[]; message: string }[] = [];
  for (const [group, v] of Object.entries(doc)) {
    if (RETIRED_CAPABILITY_GROUPS.has(group)) continue;
    if (group === '*') {
      if (typeof v !== 'string') issues.push({ path: [group], message: 'expected allow, deny or ask' });
      continue;
    }
    if (!CATALOG[group]) {
      issues.push({ path: [group], message: `unknown capability group (${CAPABILITY_GROUPS.join(', ')})` });
      continue;
    }
    if (typeof v === 'string') {
      issues.push({ path: [group], message: `expected an object, e.g. {"*": "${v}"}` });
      continue;
    }
    for (const action of Object.keys((v ?? {}) as object)) {
      if (action !== '*' && !CATALOG[group]![action]) {
        issues.push({
          path: [group, action],
          message: `unknown capability ${group}.${action} (${Object.keys(CATALOG[group]!).join(', ')}, *)`,
        });
      }
    }
  }
  return issues;
}

/** `permissions` in a config layer. */
export type PermissionsDoc = Partial<Record<PermissionRole, PermissionRoleDoc>>;

export type PermissionSource = 'default' | 'global' | 'project';

export interface PermissionEntry {
  role: PermissionRole;
  capability: string;
  value: PermissionValue;
  /** The layer that decided it. */
  source: PermissionSource;
  /** The key of that layer that matched (`tasks.note`, `tasks.*`, `*`); null for the shipped default. */
  key: string | null;
  /** The shipped default (for diffs). */
  default: PermissionValue;
  /** When the deciding key expires (`permissions_until`, VM-900); absent = no expiry. */
  until?: string;
}

/**
 * `permissions_until` in a config layer (task VM-900): per role, when a key of that layer's `permissions.<role>`
 * expires (`{"dev": {"nodes.host_exec": "2026-12-07T10:00:00Z", "*": "…"}}`). An expired key no longer counts; the
 * master's sweep then removes it and the expiry, audited.
 */
export type PermissionsUntilDoc = Partial<Record<PermissionRole, Record<string, string>>>;

export interface PermissionLayers {
  global?: PermissionsDoc | null | undefined;
  project?: PermissionsDoc | null | undefined;
  /** Expiries per layer (VM-900). */
  until?: { global?: PermissionsUntilDoc | null | undefined; project?: PermissionsUntilDoc | null | undefined };
  /** Now in ms for expiries (default `Date.now()`). */
  now?: number;
}

/** Whether `key` of a role document (`*`, `group.*`, `group.action`) exists in it. */
export function roleDocHas(doc: PermissionRoleDoc | null | undefined, key: string): boolean {
  if (!doc) return false;
  if (key === '*') return typeof doc['*'] === 'string';
  const [group, action] = key.split('.', 2) as [string, string | undefined];
  const g = doc[group];
  return !!action && typeof g === 'object' && g !== null && typeof g[action] === 'string';
}

/** The keys of `until` that have expired at `nowMs`. */
export function expiredKeys(until: Record<string, string> | null | undefined, nowMs: number): string[] {
  return Object.entries(until ?? {})
    .filter(([, at]) => Number.isFinite(Date.parse(at)) && Date.parse(at) <= nowMs)
    .map(([key]) => key);
}

/** A role document without its expired keys (VM-900); the same object when nothing expired. */
export function activeRoleDoc(
  doc: PermissionRoleDoc | null | undefined,
  until: Record<string, string> | null | undefined,
  nowMs: number,
): PermissionRoleDoc | undefined {
  if (!doc) return undefined;
  const gone = expiredKeys(until, nowMs);
  if (gone.length === 0) return doc;
  const out: PermissionRoleDoc = {};
  for (const [k, v] of Object.entries(doc)) out[k] = typeof v === 'object' ? { ...v } : v;
  for (const key of gone) {
    if (key === '*') {
      delete out['*'];
      continue;
    }
    const [group, action] = key.split('.', 2) as [string, string];
    const g = out[group];
    if (typeof g === 'object') {
      delete g[action];
      if (Object.keys(g).length === 0) delete out[group];
    }
  }
  return out;
}

/** What one layer's document says about a capability: exact key, then group wildcard, then `*`. */
function inLayer(doc: PermissionRoleDoc | undefined, cap: Capability): { value: PermissionValue; key: string } | null {
  if (!doc) return null;
  const group = doc[cap.group];
  if (group && typeof group === 'object') {
    const exact = group[cap.action];
    if (exact) return { value: exact, key: cap.id };
    const any = group['*'];
    if (any) return { value: any, key: `${cap.group}.*` };
  }
  const star = doc['*'];
  if (typeof star === 'string') return { value: star, key: '*' };
  return null;
}

/** The effective value of one capability for a role, with the layer that decided it. */
export function resolvePermission(layers: PermissionLayers, role: PermissionRole, id: string): PermissionEntry {
  const cap = BY_ID.get(id);
  if (!cap) throw new Error(`unknown capability ${id}`);
  const now = layers.now ?? Date.now();
  // Owner-only capabilities (VM-1928): the shipped value is final, whatever a layer says.
  for (const source of cap.ownerOnly ? [] : (['project', 'global'] as const)) {
    const until = layers.until?.[source]?.[role];
    const hit = inLayer(activeRoleDoc(layers[source]?.[role], until, now), cap);
    if (hit) {
      const at = until?.[hit.key];
      return {
        role,
        capability: id,
        value: hit.value,
        source,
        key: hit.key,
        default: cap.defaults[role],
        ...(at ? { until: at } : {}),
      };
    }
  }
  const d = cap.defaults[role];
  return { role, capability: id, value: d, source: 'default', key: null, default: d };
}

/** Every capability of a role (catalog order). */
export function effectivePermissions(layers: PermissionLayers, role: PermissionRole): PermissionEntry[] {
  return CAPABILITIES.map((c) => resolvePermission(layers, role, c.id));
}

/** A capability a change newly allows to a role although it is dangerous (VM-900: warning, audit). */
export interface DangerousGrant {
  role: PermissionRole;
  capability: string;
  label: string;
  /** The value before the change. */
  from: PermissionValue;
}

/** Dangerous capabilities that are `allow` after a change and were not before, per role (catalog order). */
export function dangerousGrants(before: PermissionLayers, after: PermissionLayers): DangerousGrant[] {
  const out: DangerousGrant[] = [];
  for (const role of PERMISSION_ROLES) {
    for (const cap of CAPABILITIES) {
      if (!cap.danger) continue;
      const was = resolvePermission(before, role, cap.id).value;
      if (was !== 'allow' && resolvePermission(after, role, cap.id).value === 'allow') {
        out.push({ role, capability: cap.id, label: cap.label, from: was });
      }
    }
  }
  return out;
}

export const PERMISSION_PRESETS = ['default', 'full', 'read-only', 'no-git-push'] as const;
export type PermissionPreset = (typeof PERMISSION_PRESETS)[number];

export const PRESET_LABELS: Record<PermissionPreset, string> = {
  default: 'Shipped defaults (removes the overrides of this layer)',
  full: 'Everything (all capabilities, the dangerous ones too)',
  'read-only': 'Read only (reads it has by default, nothing else)',
  'no-git-push': 'No git push (defaults without any push)',
};

/**
 * A preset as the role's document of a layer (it replaces the layer's document); null = no document (shipped
 * defaults show through, or the global layer's for a project).
 */
export function presetDoc(preset: PermissionPreset, role: PermissionRole): PermissionRoleDoc | null {
  switch (preset) {
    case 'default':
      return null;
    case 'full':
      return { '*': 'allow' };
    case 'read-only': {
      const doc: Record<string, PermissionValue | Record<string, PermissionValue>> = { '*': 'deny' };
      for (const c of CAPABILITIES) {
        if (!c.read || c.defaults[role] !== 'allow') continue;
        const g = (doc[c.group] ??= {}) as Record<string, PermissionValue>;
        g[c.action] = 'allow';
      }
      return doc;
    }
    case 'no-git-push':
      return { git: { push_own: 'deny', push_other: 'deny', force: 'deny' } };
  }
}

/**
 * What a new chat may do, said where it starts (VM-893): a chat holds a run token of the `chat` role in its project —
 * also in the global controller's own project, where it does not get the global controller's rights (owner decision
 * pending; `permissions.chat` changes the role's capabilities, not the project scope).
 */
export function chatRightsNote(internal: boolean): string {
  return internal
    ? "Chat rights in the Controller's project only, not the Controller's: no other projects, node " +
        'images or inspection, and no global config. Ask the Controller itself for those.'
    : 'Chat rights in this project only (Settings › Permissions › Chats).';
}

/** Run mode / principal → role (chats in a workshop are `workshop_chat`; parallel test sessions `parallel_test`). */
export function permissionRoleOf(input: {
  kind: 'run' | 'controller';
  mode?: string | null;
  global?: boolean;
  workshop?: boolean;
  parallelTest?: boolean;
}): PermissionRole | null {
  if (input.kind === 'controller') return input.global ? 'global_controller' : 'project_controller';
  switch (input.mode) {
    case 'dev':
    case 'merge':
      return input.mode;
    // Runs recorded in these modes before VM-1839: research and design are dev work (VM-1890).
    case 'research':
    case 'design':
      return 'dev';
    case 'test':
      return input.parallelTest ? 'parallel_test' : 'test';
    case 'chat':
      return input.workshop ? 'workshop_chat' : 'chat';
    default:
      return null;
  }
}

/**
 * The merge patch that makes a layer's document for `role` equal to `next` (null = no document): keys of `current`
 * that `next` lacks become null. Sent with the layer's version (If-Match) it replaces the document atomically — how
 * presets are applied (CLI and Settings).
 */
export function replaceRoleDocPatch(
  current: PermissionRoleDoc | null | undefined,
  role: PermissionRole,
  next: PermissionRoleDoc | null,
): { permissions: Record<string, unknown> } {
  if (next === null || Object.keys(next).length === 0) return { permissions: { [role]: null } };
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(current ?? {})) if (!(key in next)) patch[key] = null;
  for (const [key, value] of Object.entries(next)) {
    const was = current?.[key];
    if (typeof value === 'object' && typeof was === 'object') {
      const inner: Record<string, unknown> = {};
      for (const k of Object.keys(was)) if (!(k in value)) inner[k] = null;
      Object.assign(inner, value);
      patch[key] = inner;
    } else {
      // A new key, a value, or a string replaced by an object (a merge patch replaces it as a whole).
      patch[key] = value;
    }
  }
  return { permissions: { [role]: patch } };
}
