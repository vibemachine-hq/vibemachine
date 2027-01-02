/**
 * Setting metadata (task 546): label, description, intent group, Basic/Advanced, effect, risk and control hint for
 * every config key (SPEC §5). The single source of truth the settings UI, search and CLI help read; `meta.test.ts`
 * enforces that every leaf of {@link ConfigSchema} is covered and that controls match the schema types.
 *
 * Keys are path patterns where `*` matches one segment (`modes.*.effort`); the most specific pattern wins (a literal
 * segment beats `*`, compared left to right). `{1}`, `{2}` … in a label, description or `control.providerPath` are
 * replaced with the segments the wildcards matched (`models.dev.claude.effort` → `{1}` = `dev`).
 */
import { z } from 'zod';
import {
  ATTACHMENT_FILE_MAX_MB,
  ATTACHMENT_IMAGE_TYPES,
  ATTACHMENT_INLINE_MAX_MB,
  ATTACHMENT_MAX_FILES,
  ATTACHMENT_TOTAL_MAX_MB,
} from '../schemas/attachment.js';
import { PROVIDERS, providerName } from '../schemas/common.js';
import { ROLE_LABELS, type PermissionRole } from '../permissions-catalog.js';
import { BACKUP_PARTS } from './enums.js';
import { MODE_DEFAULT_GROUPS, MODE_DEFAULT_KEY } from './mode-defaults.js';
import {
  ConfigSchema,
  DEFAULT_CONFIG,
  GLOBAL_CONTROLLER_CHATS,
  NETWORK_POLICIES,
  NOTIFICATION_CHANNELS,
  type NotifyEvent,
  ON_LIMIT_POLICIES,
  AUTO_DIAGNOSE_MODES,
  DEV_VERIFICATION,
  WORKFLOW_MODES,
  TEST_VERIFICATION,
  VERIFICATION_KEYS,
  VERIFICATION_LEVELS,
  WEEKDAYS,
  WEEKLY_REPORT_SUMMARY,
  PACKAGE_AGENT_POLICIES,
  PROMPT_FORBIDDABLE,
  RUN_AS,
  RUN_RUNTIMES,
  TOOL_POLICIES,
} from './schema.js';

/** Intent groups of the settings pages (Basic and Advanced both use them). */
export const SETTING_GROUP_IDS = [
  'agents',
  'cadence',
  'limits',
  'safety',
  'resources',
  'tools',
  'schedule',
  'notifications',
  'interface',
  'retention',
  'advanced',
] as const;
export type SettingGroup = (typeof SETTING_GROUP_IDS)[number];

export interface SettingGroupInfo {
  id: SettingGroup;
  title: string;
  description: string;
}

/** Groups in display order with a human title and a one-line description. */
export const SETTING_GROUPS: readonly SettingGroupInfo[] = [
  {
    id: 'agents',
    title: 'How agents work',
    description:
      'Providers, models and effort per mode, model rules, context limits and the rules of research and design tasks.',
  },
  {
    id: 'cadence',
    title: 'Work cycle',
    description:
      'How work flows: direct or parallel, how tasks are tested and verified, what dev runs check, how many runs go ' +
      'at once, run limits (how long runs, the dev phase and a busy project may take), and review and merge.',
  },
  {
    id: 'limits',
    title: 'Limits, accounts and budget',
    description:
      'What happens at a usage limit and how much may be spent. Which account a run gets is its priority (Accounts).',
  },
  {
    id: 'safety',
    title: 'Safety and isolation',
    description:
      'Run access (one ladder: container, Docker in runs, test machines, host, full access), network access, ' +
      'approvals, gates, runaway guards, and the secret and dependency scans of merged code.',
  },
  {
    id: 'resources',
    title: 'Resources and parallelism',
    description: 'CPU, memory and disk per run, node placement, and how many runs and lanes go at once.',
  },
  {
    id: 'tools',
    title: 'Tools, packages, MCP and skills',
    description: 'Provider CLI updates, Nix packages, MCP servers and skills available in each session mode.',
  },
  {
    id: 'schedule',
    title: 'Schedule',
    description:
      'Your timezone and every time of day in one place: when runs may start, quiet hours, the morning digest, and ' +
      'when unanswered inbox items resolve themselves. Every time is in your timezone.',
  },
  {
    id: 'notifications',
    title: 'Notifications',
    description: 'Channels (web push, Telegram, ntfy), which events notify where, and the morning digest.',
  },
  {
    id: 'interface',
    title: 'Interface',
    description: 'Preferences of the web UI.',
  },
  {
    id: 'retention',
    title: 'Storage and retention',
    description:
      'How long the activity log, history, transcripts, deleted projects and idle workshops are kept, and how the ' +
      'master is backed up — each with what it holds now.',
  },
  {
    id: 'advanced',
    title: 'Internal tuning',
    description:
      'What most installations never change: database health alerts, the self-test watch, memory-based ' +
      'placement, git proxy limits, prompt context budgets, vibem MCP tools per mode, permission expiry — and ' +
      'previews, git polling and integration checks. Integration roles and issue intake are edited on the ' +
      'Integrations page, the merge and dependency scans under Safety and isolation.',
  },
];

/**
 * The Schedule block's times (VM-1736): the owner timezone and the settings whose times are in it, in display order.
 * They are edited only there (the Notifications page leaves them out).
 */
export const SCHEDULE_TIME_KEYS = [
  'schedule.timezone',
  'schedule.work_windows',
  'schedule.quiet_hours',
  'notifications.urgent_bypass_quiet',
  'inbox.pause_in_quiet_hours',
  'notifications.digest',
  'notifications.weekly_report.day',
  'notifications.weekly_report.time',
] as const;

/**
 * The Storage and retention block's keys in display order (VM-1737): what grows on the master's disk and how long it
 * is kept. The settings page shows what each holds now (`GET /system/storage/use`).
 */
export const STORAGE_RETENTION_KEYS = [
  'activity.retention_days',
  'history.retention_days.task',
  'history.retention_days.project',
  'history.retention_days.milestone',
  'history.retention_days.config',
  'transcripts.keep_per_mode',
  'trash.retention_days',
  'workshop.sleep_after_days',
  'workshop.archive_after_days',
  'memory.fact_review_days',
  'memory.controller_summaries',
  'memory.retired_delete_days',
  'project_files.max_gb',
  'project_files.min_free_gb',
] as const;

/**
 * The Run limits block's keys in display order (VM-1739): run lengths per mode, the one "Finish and stop" limit (its
 * per-mode exceptions follow it), the direct mode's dev phase, the fair share slice and the stuck-in-review alert.
 */
export const RUN_LIMIT_KEYS = [
  'modes.dev.max_run_minutes',
  'modes.test.max_run_minutes',
  'modes.merge.max_run_minutes',
  'modes.default.finish_timeout_minutes',
  'modes.dev.finish_timeout_minutes',
  'modes.test.finish_timeout_minutes',
  'modes.merge.finish_timeout_minutes',
  'cycle.max_hours',
  'cluster.slice_hours',
  'review.stale_after_hours',
] as const;

/**
 * Subgroups of a group, in display order (VM-1646, proposal VM-1592 §7: the Work cycle section). A key names its
 * subgroup in {@link SettingMeta.subgroup}; keys of a group without subgroups render as one list.
 */
export const SETTING_SUBGROUPS: Partial<
  Record<SettingGroup, readonly { id: string; title: string; first?: readonly string[]; note?: string }[]>
> = {
  // VM-1841: the agents section in blocks; research and design are task types of dev runs with a block of their own.
  agents: [
    { id: 'models', title: 'Models and effort' },
    { id: 'policy', title: 'Model rules' },
    { id: 'context', title: 'Context limits' },
    {
      id: 'task_types',
      title: 'Task types',
      // By type: research's rules, then design's.
      first: [
        'task_types.research.write_paths',
        'task_types.research.max_tasks',
        'task_types.research.test_verification',
        'task_types.test.test_verification',
        'task_types.design.write_paths',
        'task_types.design.max_tasks',
        'task_types.design.approval',
        'task_types.design.variants',
      ],
      note:
        'Research and design tasks are dev work: a dev run takes them with the dev model (a model policy rule may ' +
        'pick another) and these rules on top. Their runaway guards are under Safety and isolation, parallel ' +
        'design variant runs under Work cycle.',
    },
  ],
  cadence: [
    // VM-1724: the direct/parallel switch and its two numbers lead the section, then the direct mode's dev phase.
    {
      id: 'cycle',
      title: 'Cycle',
      first: ['workflow.mode', 'workflow.max_dev_runs', 'workflow.max_merge_test_runs', 'workflow.max_review_tasks'],
    },
    // VM-1756: the verification level leads; the verification keys below it show only as its exceptions.
    {
      id: 'tests',
      title: 'Verification',
      first: ['verification.level', 'verification.paths', ...VERIFICATION_KEYS],
      note:
        'The level sets how strictly dev and test runs check work. The settings below it are exceptions a layer ' +
        'sets; they win over the level.',
    },
    {
      id: 'run_rights',
      title: 'Small actions of runs',
      note:
        'What a run may do itself instead of asking the controller, and how often. Which run types may is set in ' +
        'Permissions.',
    },
    { id: 'parallelism', title: 'Parallelism' },
    // VM-1739: every time limit of runs and the cycle in one block; the finish timeout is one value (modes.default).
    {
      id: 'run_limits',
      title: 'Run limits',
      first: RUN_LIMIT_KEYS,
      note:
        'How long runs, the dev phase and one busy project may take, and when a task waiting in review is ' +
        'flagged. The finish limit is one value; a mode listed with its own value is an exception.',
    },
    { id: 'review', title: 'Review and merge' },
    { id: 'housekeeping', title: 'Stalls and housekeeping' },
  ],
  // VM-1737: what is kept and for how long first (each row says what it holds now), then backups and updates.
  retention: [
    {
      id: 'retention',
      title: 'Retention',
      first: STORAGE_RETENTION_KEYS,
    },
    { id: 'backups', title: 'Backups' },
    { id: 'updates', title: 'Updates' },
  ],
  // VM-1736: the timezone and every time of day of the owner in one block, the timezone first.
  schedule: [
    { id: 'times', title: 'Times of day', first: SCHEDULE_TIME_KEYS },
    { id: 'inbox', title: 'Inbox' },
  ],
};

/** Control hint for a setting (the UI picks the widget; e.g. a select with ≤ 4 options may render segmented). */
export type SettingControl =
  | { kind: 'switch' }
  /** `labels`: human names of the values (VM-734: no raw enums in the UI); the value stays the enum. */
  | {
      kind: 'select';
      options: readonly string[];
      labels?: Readonly<Record<string, string>>;
      /** One line per option shown under the control (VM-1724: the work cycle switch explains each mode). */
      hints?: Readonly<Record<string, string>>;
    }
  | {
      kind: 'slider';
      min: number;
      max: number;
      step: number;
      /** Value staged when a nullable key is switched on (default `min`). */
      initial?: number;
    }
  | {
      kind: 'number';
      min?: number;
      max?: number;
      step?: number;
      /** Value staged when a nullable key is switched on. */ initial?: number;
    }
  | { kind: 'duration'; unit: 'minutes' | 'hours' | 'days' }
  /** `HH:MM`. */
  | { kind: 'time' }
  /** `HH:MM-HH:MM`; `multiple` = a list of ranges. */
  | { kind: 'time_range'; multiple?: boolean }
  /** ISO date-time. */
  | { kind: 'datetime' }
  | { kind: 'cron' }
  /**
   * A list of strings or numbers; `options` = a fixed set to pick from. `descriptions` (VM-870: gates) renders the
   * options as a checkbox list with a line per option, and keeps custom values addable.
   */
  | {
      kind: 'chips';
      options?: readonly string[];
      labels?: Readonly<Record<string, string>>;
      descriptions?: Readonly<Record<string, string>>;
    }
  /** A vault secret name. */
  | { kind: 'secret' }
  /** A model id; `providerPath` = the config key holding the provider it belongs to, or a provider name itself. */
  | { kind: 'model'; providerPath?: string }
  /** `model_policy.rules`: ordered rule cards, what a rule sets with provider/model/effort pickers (task VM-100). */
  | { kind: 'policy_rules' }
  /** `integrations.issue_intake.rules`: one sentence per rule, who files the issue and what happens (VM-2803). */
  | { kind: 'intake_rules' }
  /** A provider; `allowNone` adds `none`. */
  | { kind: 'provider'; allowNone?: boolean }
  | { kind: 'effort' }
  | { kind: 'node' }
  /** A configured git provider by name (VM-732); `gitea` = Gitea providers only. */
  | { kind: 'git_provider'; gitea?: boolean }
  | { kind: 'project'; /** A list of project slugs (VM-561: controllers.danger_repos). */ multiple?: boolean }
  /** An account name; `multiple` = an ordered list. */
  | { kind: 'account'; multiple?: boolean; /** What an empty list means (VM-503). */ empty?: string }
  | { kind: 'timezone' }
  /** Records and complex values. */
  | { kind: 'json' }
  | { kind: 'text'; multiline?: boolean }
  /** A context threshold (VM-1730): a number with its unit picked beside it, tokens or `%` of the context window. */
  | { kind: 'context' };

export type SettingControlKind = SettingControl['kind'];

export type SettingScope = 'project' | 'master';

export interface SettingMeta {
  label: string;
  description: string;
  group: SettingGroup;
  /** Subgroup within the group ({@link SETTING_SUBGROUPS}); keys edited in a section of their own show here too. */
  subgroup?: string;
  /** Shown on the Basic page (the handful most owners change). */
  basic: boolean;
  /**
   * Where the key works (VM-2840): `project` = globally and in a project's own settings; `master` = only the whole
   * master's value is read, so a project's settings refuse it ({@link settingScope}).
   */
  scope: SettingScope;
  /** Names the first `*` matches for which a `project` key is the whole master's all the same. */
  masterOnlyFor?: readonly string[];
  /** When a change takes effect. */
  effect: 'immediate' | 'next_run' | 'restart';
  /** `dangerous` weakens isolation or can cost money/data; `careful` has notable side effects. */
  risk: 'normal' | 'careful' | 'dangerous';
  control: SettingControl;
  unit?: string;
  example?: string;
  /** Other config paths (concrete or patterns) worth showing next to this one. */
  related?: string[];
  /** What `null` means for a nullable key (e.g. `never`, `off`, `UTC — not set`). */
  nullLabel?: string;
  /**
   * The key whose value a `null` here follows (task VM-406: a per-channel override follows the general switch), so the
   * UI can show the effective state of the default.
   */
  inherits?: string;
  /**
   * An optional feature (VM-1740): while its value is empty (null, `{}`, `[]`, off) the settings row shows one line
   * "Off · Turn on" instead of its form; turning it on expands the form.
   */
  feature?: boolean;
}

type Entry = Pick<SettingMeta, 'label' | 'description' | 'control' | 'scope'> & Partial<Omit<SettingMeta, 'group'>>;

function group(g: SettingGroup, entries: Record<string, Entry>): Record<string, SettingMeta> {
  return Object.fromEntries(
    Object.entries(entries).map(([path, e]) => [
      path,
      { basic: false, effect: 'next_run', risk: 'normal', ...e, group: g } satisfies SettingMeta,
    ]),
  );
}

/** The shipped gates (config `gates`) and what each holds back (VM-870: the settings checkboxes). */
export const GATE_INFO: Readonly<Record<string, { label: string; description: string }>> = {
  publish: {
    label: 'Publish',
    description: 'Publishing a release, package or image to a registry or store waits for your approval.',
  },
  push_public: {
    label: 'Push to public remotes',
    description:
      'Pushes to public remotes, e.g. auto pushes to repo mirrors after merges, wait for your approval ' +
      '(your own "Push now" does not).',
  },
  delete_data: {
    label: 'Delete data',
    description: 'Deleting data outside the run (databases, volumes, buckets, remote files) waits for your approval.',
  },
  hardware_write: {
    label: 'Write to hardware',
    description: 'Flashing firmware or changing settings on physical devices waits for your approval.',
  },
};

const sw = { kind: 'switch' } as const;
const sel = (options: readonly string[], labels?: Readonly<Record<string, string>>): SettingControl =>
  labels ? { kind: 'select', options, labels } : { kind: 'select', options };
const minutes = { kind: 'duration', unit: 'minutes' } as const;
const hours = { kind: 'duration', unit: 'hours' } as const;
const days = { kind: 'duration', unit: 'days' } as const;
const num = (min?: number, max?: number): SettingControl => ({ kind: 'number', min, max });
const chips = (options?: readonly string[], labels?: Readonly<Record<string, string>>): SettingControl =>
  options ? { kind: 'chips', options, ...(labels ? { labels } : {}) } : { kind: 'chips' };
/** Human names of the notification channels (VM-734). */
const CHANNEL_LABELS = {
  webpush: 'Web push',
  telegram: 'Telegram',
  ntfy: 'ntfy',
  discord: 'Discord',
  slack: 'Slack',
  matrix: 'Matrix',
  smtp: 'Email',
  webhook: 'Webhook',
} as const;
const json = { kind: 'json' } as const;
const text = { kind: 'text' } as const;
const FORBID_HELP =
  'Pick from: system_packages, sudo, add_dependencies, ci_config, docs_spec, db_migrations, network, docker, ' +
  'hardware, real_provider_calls. network, sudo and system_packages also change the run itself (narrow egress to the ' +
  'allowlist, keep the run non-root); only you may remove those.';

const GUARD_KEYS = {
  api_calls: ['API calls', 'calls to the VibeMachine API (vibem CLI and MCP tools)'],
  tasks_created: ['Tasks created', 'tasks it creates'],
  inbox_items: ['Inbox items', 'inbox items it opens'],
  prompt_edits: ['Prompt edits', 'prompt edits it makes'],
  memory_entries: ['Memory entries', 'memory entries it writes'],
} as const;

function guardEntries(): Record<string, Entry> {
  const out: Record<string, Entry> = {};
  for (const [key, [label, what]] of Object.entries(GUARD_KEYS)) {
    out[`guards.run.*.${key}`] = {
      scope: 'project',
      label: `${label} per {1} run`,
      description:
        `Runaway guard: the most ${what} a single {1} run may make. Past it further such requests are refused, ` +
        'so a looping or prompt-injected agent cannot flood the project.' +
        (key === 'api_calls'
          ? ' The first call past it pauses the run until its Controller raises the limit once or ends it cleanly.'
          : ' The run itself goes on; the first refusal asks its Controller to raise the limit once.'),
      control: num(1),
    };
    out[`task_types.*.guards.${key}`] = {
      scope: 'project',
      label: `${label} per run ({1} tasks)`,
      description:
        `Runaway guard of a dev run working on {1} tasks: the most ${what} it may make, in place of the dev runs' ` +
        `limit (guards.run.dev.${key}).`,
      control: num(1),
      related: [`guards.run.dev.${key}`],
    };
    out[`guards.controller.${key}`] = {
      scope: 'project',
      label: `${label} per controller session`,
      description:
        `Runaway guard for controller and chat sessions: the most ${what} one session may make in 24 hours before ` +
        'further requests are refused. Higher than for work runs because controllers plan for the whole project.',
      control: num(1),
    };
  }
  return out;
}

/** The settings of one row of the model table (VM-1675): `models.<row>.<provider>.model|effort`. */
function modelRow(row: string, basic: boolean): Record<string, Entry> {
  const mode = row === '*' ? '{1}' : row;
  const p = row === '*' ? 2 : 1;
  const rowPath = row === '*' ? 'models.{1}' : `models.${row}`;
  const pattern = row === '*' ? 'models.*.*' : `models.${row}.*`;
  return {
    [`${pattern}.model`]: {
      subgroup: 'models',
      scope: 'project',
      label: `Model (${mode}, {p${p}})`,
      description:
        `The model ${mode} sessions on {p${p}} use (the model table), e.g. claude-opus-5-6 for hard work or ` +
        'claude-sonnet-5-6 to save limits. The run’s provider picks the column; the model policy and a task’s model ' +
        'override can change it for a single run.',
      control: { kind: 'model', providerPath: `{${p}}` },
      ...(basic ? { basic: true } : {}),
      example: 'claude-opus-5-6',
      related: [`${rowPath}.{${p}}.effort`, 'model_policy.rules'],
    },
    [`${pattern}.effort`]: {
      subgroup: 'models',
      scope: 'project',
      label: `Effort (${mode}, {p${p}})`,
      description:
        `How hard the model thinks in ${mode} sessions on {p${p}}. Higher effort is slower and uses more of your ` +
        'limits but handles harder tasks; each provider accepts its own subset (Claude low…max, Codex none…ultra).',
      control: { kind: 'effort' },
      ...(basic ? { basic: true } : {}),
      related: [`${rowPath}.{${p}}.model`],
    },
  };
}

/**
 * A dev task type's row of the model table (VM-1957): `models.research|design.<provider>.model|effort`, what a dev run
 * of such a task uses in place of the dev row.
 */
function typeModelRow(type: 'research' | 'design'): Record<string, Entry> {
  const row = modelRow(type, false);
  const why = `A dev run of a ${type} task uses this row instead of the dev row; only a model rule that names ${type} tasks changes its model.`;
  return {
    [`models.${type}.*.model`]: {
      ...row[`models.${type}.*.model`]!,
      label: `Model (${type} tasks, {p1})`,
      description: `The model ${type} tasks of dev runs on {p1} use (the model table). ${why}`,
    },
    [`models.${type}.*.effort`]: {
      ...row[`models.${type}.*.effort`]!,
      label: `Effort (${type} tasks, {p1})`,
      description: `How hard the model thinks on ${type} tasks of dev runs on {p1}. ${why}`,
    },
  };
}

/** The registry: path pattern → metadata. */
export const SETTINGS_META: Readonly<Record<string, SettingMeta>> = {
  ...group('agents', {
    // The model table (VM-1675): one model and effort per session mode and provider; the dev and controller rows are
    // Basic (the page the owner starts from), the rest stays in the full list.
    ...modelRow('*', false),
    ...modelRow('dev', true),
    ...typeModelRow('research'),
    ...typeModelRow('design'),
    ...modelRow('controller', true),
    'task_types.*.max_tasks': {
      scope: 'project',
      subgroup: 'task_types',
      label: 'Tasks per run ({1})',
      description:
        'How many {1} tasks one dev run may take before it finishes; the next run takes the rest. A dev run that ' +
        'starts with a {1} task takes only {1} tasks.',
      control: num(1, 50),
    },
    'task_types.*.write_paths': {
      scope: 'project',
      subgroup: 'task_types',
      label: 'Paths a run may change for {1} tasks',
      description:
        'Path globs (repo-relative, ** for any depth) a dev run working on {1} tasks may write. A run that changed ' +
        'anything else is refused when it ends: its branch is not merged and the run fails with the paths it touched.',
      control: chips(),
      example: 'docs/proposals/**',
    },
    'task_types.research.test_verification': {
      scope: 'project',
      subgroup: 'task_types',
      label: 'Test run for document-only research',
      description:
        'Off = a research task whose runs changed only the research paths is done at review, without a test run. On = ' +
        'it gets a test run like any other task. A change outside those paths, or extra checks on the task, always ' +
        'gets one. A task can choose for itself (Test run in its form).',
      control: sw,
      related: ['task_types.research.write_paths', 'require_test_verification'],
    },
    'task_types.test.test_verification': {
      scope: 'project',
      subgroup: 'task_types',
      label: 'Test run for document-only test tasks',
      description:
        'Off = a task of type test (a measurement, a check on a device) whose runs changed only the research paths is ' +
        'done at review: no test run measures the same again. On = it gets a test run like any other task. A change ' +
        'outside those paths, or extra checks on the task, always gets one. A task can choose for itself (Test run ' +
        'in its form).',
      control: sw,
      related: ['task_types.research.write_paths', 'require_test_verification'],
    },
    'task_types.design.approval': {
      scope: 'project',
      subgroup: 'task_types',
      label: 'Design approval',
      description:
        'Who approves a finished design before its implementation starts. owner = you, from the inbox item with the ' +
        'screenshots (Approve / Request changes); controller = the project controller reviews it against DESIGN.md ' +
        'and may leave it to you; none = the design is done at once (the inbox item is only a record).',
      control: sel(['owner', 'controller', 'none']),
      related: ['task_types.design.variants'],
    },
    'task_types.design.variants': {
      scope: 'project',
      subgroup: 'task_types',
      label: 'Design variants',
      description:
        'Draw each design several times — e.g. once by Claude and once by Codex — and pick the best one from a single ' +
        'inbox item that shows them side by side. A list of profiles {name?, provider, model?, effort?, accounts?}; ' +
        'empty or one profile = one design run. A design task with the label variants:<n> uses the first n profiles.',
      control: json,
      effect: 'next_run',
      example: '[{"provider":"claude"},{"provider":"codex"}]',
      related: ['task_types.design.approval', 'task_types.design.concurrency'],
    },
    'context_limits.*.warn': {
      scope: 'project',
      masterOnlyFor: ['global_controller'],
      subgroup: 'context',
      label: 'Context warning ({1})',
      description:
        'When a {1} session\'s context is getting long: in tokens, or in % of the model\'s context window ("40%"). ' +
        'A work run past it finishes its step, commits, pushes, hands over and ends (succeeded, "context limit"; a ' +
        'fresh run continues from the handoff) and takes no new task; a controller is refreshed with a summary once ' +
        'idle. Tokens are capped at 80 % of a known window.',
      control: { kind: 'context' },
      example: '300000 or "40%"',
      related: ['context_limits.*.critical'],
    },
    'context_limits.*.critical': {
      scope: 'project',
      masterOnlyFor: ['global_controller'],
      subgroup: 'context',
      label: 'Context critical ({1})',
      description:
        'Past this a {1} session is wrapped up now: a work run gets a soft stop (a few minutes to hand over, not a ' +
        'failure), a controller is refreshed right after its current turn. Tokens or % of the window as above, ' +
        'tokens capped at 95 % of a known window; empty = no critical threshold.',
      control: { kind: 'context' },
      example: '600000 or "80%"',
      nullLabel: 'none',
      related: ['context_limits.*.warn'],
    },
    'model_policy.rules': {
      scope: 'project',
      subgroup: 'policy',
      label: 'Model rules',
      description:
        'Ordered rules that adjust provider, model or effort for one run; the first rule whose conditions all hold ' +
        'wins (modes, providers, task types, labels, sizes, attempts, share of the daily budget spent). Defaults raise ' +
        'effort for retries, architecture work and size L, pick a stronger model for research and design tasks and a ' +
        'cheaper one for size S.',
      control: { kind: 'policy_rules' },
      effect: 'next_run',
      related: ['models.*.*.model', 'budget.daily_usd'],
    },
    'prompt_builder.*.forbid': {
      scope: 'project',
      label: 'Forbidden actions ({1} runs)',
      description: `Actions the prompt tells {1} runs not to take. ${FORBID_HELP}`,
      control: chips(PROMPT_FORBIDDABLE),
      risk: 'careful',
    },
  }),

  ...group('cadence', {
    'cycle.max_hours': {
      scope: 'project',
      label: 'Longest dev phase',
      description:
        'workflow.mode direct: the dev phase ends after this many hours (or when no dev task is left); dev runs then ' +
        'take no new task, and the merge and test phases follow. Parallel mode does not use it.',
      control: hours,
      unit: 'h',
      subgroup: 'run_limits',
    },
    'verification.level': {
      scope: 'project',
      label: 'Verification level',
      description:
        'How strictly work is checked. quick = dev runs check only what the task touched (typecheck, lint, the ' +
        'tests it added), no browser checks in dev runs, a test pass verifies its queue only and writes no tests; ' +
        'standard = dev runs also run the tests covering what they touched and check changed pages in a browser, a ' +
        'test pass also runs the full suites; thorough = dev runs also run the full quality gate including e2e ' +
        'before each task goes to review. Settings shows only the level and the verification settings a layer sets ' +
        'as exceptions, which win over the level (Show all verification settings lists every one). The path map and ' +
        "a task's own verification checks add to it.",
      control: {
        kind: 'select',
        options: VERIFICATION_LEVELS,
        labels: { quick: 'Quick', standard: 'Standard', thorough: 'Thorough' },
        hints: {
          quick: 'Only what the task touched; test passes verify their queue.',
          standard: 'Also the covering tests and browser checks; test passes run the full suites.',
          thorough: 'Also the full quality gate with e2e before each review.',
        },
      },
      basic: true,
      risk: 'careful',
      effect: 'next_run',
      related: ['prompt_builder.dev.verification', 'prompt_builder.test.verification', 'require_test_verification'],
      subgroup: 'tests',
    },
    'verification.paths': {
      scope: 'project',
      label: 'Checks by touched path',
      description:
        'Which checks a change needs by the paths it touches, on top of the level: a list of ' +
        '{paths: [globs], commands: [unit commands], e2e: [specs]}. Paths are files, directories ending in / or ' +
        'globs (* within a folder, ** across folders). Dev runs see the map and run the commands of what they ' +
        'touched before review; the review answer names the commands the run log does not show; test runs get ' +
        'the commands and e2e specs of the tasks they verify. Empty = no extra checks.',
      control: json,
      example:
        '[{"paths": ["packages/shared/src/config/**"], "commands": ["pnpm vitest run packages/shared/src/config"], ' +
        '"e2e": ["e2e/screens-settings.spec.ts"]}]',
      effect: 'next_run',
      related: ['verification.level'],
      subgroup: 'tests',
    },
    'run_rights.ci_workflows': {
      scope: 'project',
      label: 'CI workflows runs may start',
      description:
        'The workflows a run may start itself: a list of {workflow, on, repo, inputs, unchanged}. workflow is the ' +
        'file name, on says where: own_branch (the run’s branch) and/or integration (the merge branch). inputs names ' +
        'each input a run may set with the values allowed; others are refused. unchanged lists files the workflow ' +
        'runs that must be as on the merge branch. List only workflows that publish and deploy nothing there. ' +
        'Empty = runs start none.',
      control: json,
      example:
        '[{"workflow": "nightly.yml", "on": ["integration"]}, ' +
        '{"workflow": "images.yml", "on": ["own_branch"], "unchanged": ["scripts/image-release.mjs"]}]',
      risk: 'careful',
      subgroup: 'run_rights',
    },
    'run_rights.limits.memory_edits': {
      scope: 'project',
      label: 'Own memory entries changed per run',
      description: 'How many of its own memory entries one run may change or delete. 0 = none.',
      control: num(0),
      subgroup: 'run_rights',
    },
    'run_rights.limits.inbox_withdrawals': {
      scope: 'project',
      label: 'Own inbox items withdrawn per run',
      description: 'How many of its own open inbox items one run may withdraw. 0 = none.',
      control: num(0),
      subgroup: 'run_rights',
    },
    'run_rights.limits.ci_starts': {
      scope: 'project',
      label: 'CI workflows started per run',
      description:
        'How many CI workflows one run may start, on its own branch and the integration branch together. 0 = none.',
      control: num(0),
      subgroup: 'run_rights',
    },
    'run_rights.limits.unblocks': {
      scope: 'project',
      label: 'Blocking tasks made ready per run',
      description: 'How many backlog tasks that block its own task one run may move to ready. 0 = none.',
      control: num(0),
      subgroup: 'run_rights',
    },
    'run_rights.limits.raises': {
      scope: 'project',
      label: 'Priorities raised for a red gate per run',
      description: 'How many tasks one run may raise because they keep the integration branch red. 0 = none.',
      control: num(0),
      subgroup: 'run_rights',
    },
    'run_rights.limits.owner_tasks': {
      scope: 'project',
      label: 'Owner tasks created per run',
      description: 'How many tasks for a person one run may create. 0 = none.',
      control: num(0),
      subgroup: 'run_rights',
    },
    require_test_verification: {
      scope: 'project',
      label: 'Tasks need a test run to be done',
      description:
        'On = a dev run moves a finished task to review and only a passing test run marks it done. Off = dev runs ' +
        'mark tasks done themselves (faster, less verified).',
      control: sw,
      risk: 'careful',
      subgroup: 'tests',
    },
    'prompt_builder.test.verification': {
      scope: 'project',
      label: 'Test verification',
      description:
        'What one test pass runs. queue = per task in review its acceptance, the tests covering its changes, the e2e ' +
        'specs its handoff names plus the affected ones and browser checks of the pages it changed; full = also the ' +
        'full suites and quality gate once per pass, browser checks of the app and exploration of the focus areas. ' +
        'Projects without a web UI skip the browser checks.',
      control: sel(TEST_VERIFICATION),
      related: ['prompt_builder.dev.verification', 'prompt_builder.test.focus'],
      subgroup: 'tests',
    },
    'prompt_builder.test.may_write_tests': {
      scope: 'project',
      label: 'Test runs may write tests',
      description:
        'Test runs may add or fix tests (never product code). Off = they only run and report, and fixes go to dev ' +
        'runs as tasks.',
      control: sw,
      subgroup: 'tests',
    },
    'prompt_builder.test.focus': {
      scope: 'project',
      label: 'Exploratory testing focus',
      description:
        'Areas test runs should explore beyond the review queue, e.g. "checkout flow" or "mobile layout". Empty = ' +
        'the agent chooses.',
      control: chips(),
      example: 'checkout flow',
      subgroup: 'tests',
    },
    'prompt_builder.dev.verification': {
      scope: 'project',
      label: 'Dev verification',
      description:
        'What a dev run checks before each task goes to review. minimal = typecheck/build of the touched packages, ' +
        'lint of the changed files and only the tests the task added or changed; targeted = also the tests covering ' +
        'the touched files and packages, one test command at a time; full = also the project’s full quality gate ' +
        'including e2e (skipped for docs-only changes). Below full the run container refuses e2e tests: test runs ' +
        'run them, including the specs the dev handoffs name.',
      control: sel(DEV_VERIFICATION),
      related: ['prompt_builder.test.verification', 'prompt_builder.dev.ui_checks'],
      subgroup: 'tests',
    },
    'prompt_builder.dev.ui_checks': {
      scope: 'project',
      label: 'Browser checks in dev runs',
      description:
        'changed_pages = dev runs open the pages they changed in a real browser and check them; off = no browser ' +
        'checks in dev runs (test runs may still do them).',
      control: sel(['changed_pages', 'off']),
      subgroup: 'tests',
    },
    'prompt_builder.dev.subagents': {
      scope: 'project',
      label: 'Subagents in dev runs',
      description:
        'How many parallel subagents a dev run may use; 0 forbids them. Empty = the prompt does not mention ' +
        'subagents and the agent decides.',
      control: { kind: 'slider', min: 0, max: 8, step: 1 },
      nullLabel: 'not mentioned',
      subgroup: 'tests',
    },
    'workflow.mode': {
      scope: 'project',
      label: 'Work cycle',
      description:
        'direct = dev, merge and test take turns: one dev run (or one per open lane) until no ready task is left, ' +
        'then the merge runs, then the test runs, then dev again; phases never overlap. parallel = everything at ' +
        'once: dev runs up to the maximum, with merge and test runs beside them as soon as work is ready for them. ' +
        'Parallel goes faster but causes more merge work and spends limits faster.',
      control: {
        kind: 'select',
        options: WORKFLOW_MODES,
        labels: { direct: 'Direct', parallel: 'Parallel' },
        hints: {
          direct: 'Dev, merge and test take turns: one dev run (or one per lane), then merge, then test.',
          parallel: 'Everything at once: dev runs up to the maximum, merge and test runs beside them.',
        },
      },
      basic: true,
      risk: 'careful',
      effect: 'immediate',
      related: [
        'workflow.max_dev_runs',
        'workflow.max_merge_test_runs',
        'workflow.max_review_tasks',
        'cycle.max_hours',
      ],
      subgroup: 'cycle',
    },
    'workflow.max_dev_runs': {
      scope: 'project',
      label: 'Max dev runs',
      description:
        'How many dev runs of one project may work at once in parallel mode, lanes included (each on its own ' +
        'branch, merged back per task). In direct mode it only caps the open lanes.',
      control: { kind: 'slider', min: 1, max: 8, step: 1 },
      risk: 'careful',
      effect: 'immediate',
      subgroup: 'cycle',
    },
    'workflow.max_merge_test_runs': {
      scope: 'project',
      label: 'Max merge and test runs',
      description:
        'How many merge runs and how many test runs of one project may work at once (each). More test runs split ' +
        'the review tasks between them; each takes a run slot, node resources and an account.',
      control: { kind: 'slider', min: 1, max: 8, step: 1 },
      risk: 'careful',
      effect: 'immediate',
      subgroup: 'cycle',
    },
    'workflow.max_review_tasks': {
      scope: 'project',
      label: 'Review queue limit',
      description:
        'When this many tasks wait in review, dev pauses: dev runs take no new task (they finish the current one, ' +
        'hand it over and end), no dev run starts and test runs start at once, up to the max merge and test runs. ' +
        'Dev resumes when the queue drops below it. Both modes; 0 = no limit.',
      control: num(0, 500),
      unit: 'tasks',
      risk: 'careful',
      effect: 'immediate',
      subgroup: 'cycle',
    },
    'task_types.design.concurrency': {
      scope: 'project',
      label: 'Parallel design variant runs',
      description: 'How many design variant runs of one project may work at the same time, beside the other runs.',
      control: num(1, 8),
      subgroup: 'parallelism',
    },
    'modes.*.max_run_minutes': {
      scope: 'project',
      label: 'Run length ({1} runs)',
      description:
        'Longest a {1} run may take. When it is reached the agent is interrupted gracefully (then stopped after two ' +
        'minutes) and the run counts as completed; the next run picks up where it left off. Controller and chat ' +
        'sessions have no time limit: they go idle and resume instead. Derived from it: in its last ' +
        'min(30, a quarter) minutes the run takes no new task and hands over the ones it has; min(15, a quarter) ' +
        'minutes before the end the agent is told how much time is left (120 → 30/15, 60 → 15/15, 30 → 7/7).',
      control: minutes,
      unit: 'min',
      subgroup: 'run_limits',
    },
    'modes.*.finish_timeout_minutes': {
      scope: 'project',
      label: 'Finish and stop limit ({1} runs)',
      description:
        'How long {1} runs asked to "Finish and stop" may take to finish their current task. After it a run gets ' +
        'two minutes to commit and hand off, then it is stopped.',
      control: minutes,
      unit: 'min',
      subgroup: 'run_limits',
    },
    'cluster.slice_hours': {
      scope: 'project',
      label: 'Fair share slice',
      description:
        'A project that has run back to back for this long while other projects wait yields after its current ' +
        'run, so one busy project cannot starve the rest.',
      control: hours,
      effect: 'immediate',
      unit: 'h',
      subgroup: 'run_limits',
    },
    'review.complete_parent_on': {
      scope: 'project',
      label: 'Complete a parent task when its subtasks are',
      description:
        'A task split into subtasks is a container: runs work on the subtasks and skip it. done = it completes once ' +
        'every subtask is done (or goes to review when it has acceptance criteria of its own); review = it goes to ' +
        'review as soon as every subtask waits in review, so one test run verifies them together.',
      control: sel(['done', 'review']),
      subgroup: 'review',
    },
    'review.stale_after_hours': {
      scope: 'project',
      label: 'Tell me when a task is stuck in review',
      description:
        'A task that waits in review longer than this, or that two test runs looked at without verifying or ' +
        'rejecting it, raises one low-urgency inbox item "Stuck in review" with its last handoff. Empty = off.',
      control: hours,
      unit: 'h',
      nullLabel: 'off',
      subgroup: 'run_limits',
    },
    'prompt_builder.merge.max_tasks': {
      scope: 'project',
      label: 'Merge tasks per merge run',
      description:
        'Most merge tasks one merge run takes: it reviews their branches together, plans the order and the conflict ' +
        'strategy, and merges them in one pass. The rest wait for the next merge run.',
      control: { kind: 'slider', min: 1, max: 100, step: 1 },
      subgroup: 'review',
    },
    'prompt_builder.merge.ask_owner': {
      scope: 'project',
      label: 'Ask you about merge conflicts',
      description:
        'When a merge run hands a conflict to you: product_decisions = only when the right result is a product ' +
        'choice, always = every non-trivial conflict, never = the agent always resolves it itself.',
      control: sel(['product_decisions', 'always', 'never']),
      subgroup: 'review',
    },
    'merge.pre_gate.commands': {
      scope: 'project',
      label: 'Pre-merge gate commands',
      description:
        'Commands a branch must pass, merged with the current merge target, before it merges when it touches a ' +
        'shared area, too many packages or too many tasks (below): e.g. the full unit suite and the smoke e2e tier. ' +
        'Empty (the default) = no pre-merge gate; branches merge after their own targeted tests. Such a ' +
        'branch is held until the next test run has run them; an inbox card lets you merge or decline it yourself.',
      control: chips(),
      risk: 'careful',
      related: ['merge.pre_gate.shared_paths', 'merge.pre_gate.max_packages', 'merge.pre_gate.max_tasks'],
      subgroup: 'tests',
    },
    'merge.pre_gate.shared_paths': {
      scope: 'project',
      label: 'Shared areas',
      description:
        'Paths whose change needs the pre-merge gate: a file, a directory ending in / (everything below it) or a ' +
        'glob (* within a folder, ** across folders), e.g. packages/shared/src/config/ or e2e/*.ts.',
      control: chips(),
      subgroup: 'tests',
    },
    'merge.pre_gate.max_packages': {
      scope: 'project',
      label: 'Gate a branch that changes more than',
      description:
        'A branch changing more packages than this (packages/<name>, apps/<name>, libs/<name>, services/<name>) ' +
        'needs the pre-merge gate too. Empty = no limit.',
      control: { kind: 'number', min: 1, max: 100, initial: 3 },
      unit: 'packages',
      nullLabel: 'no limit',
      subgroup: 'tests',
    },
    'merge.pre_gate.max_tasks': {
      scope: 'project',
      label: 'Gate a merge that carries more than',
      description:
        'A branch, or a batch of branches merged together, with more tasks than this needs the pre-merge gate too. ' +
        'Empty = no limit.',
      control: { kind: 'number', min: 1, max: 100, initial: 5 },
      unit: 'tasks',
      nullLabel: 'no limit',
      subgroup: 'tests',
    },
    'retrospective.every_tasks': {
      scope: 'project',
      label: 'Retrospective every N done tasks',
      description:
        'After this many tasks reached done since the previous retrospective, a research task looks at the ' +
        "period's rejected tasks, retries and failed runs, finds recurring causes and files proposals (tasks " +
        'labelled retro-proposal, rule and prompt changes as controller requests). Each retrospective is one ' +
        'research task for a dev run. Empty (the default) = off.',
      control: { kind: 'number', min: 5, max: 1000, initial: 25 },
      feature: true,
      nullLabel: 'off',
      unit: 'tasks',
      subgroup: 'housekeeping',
    },
    'duplicates.enabled': {
      scope: 'project',
      label: 'Catch duplicate tasks',
      description:
        'On = every task created through the API, CLI or MCP is compared with the open tasks of its project (same ' +
        'title, or similar title and description; plain text comparison, no AI). A run gets "duplicate of <key>" ' +
        'and no new task; you and controllers get the candidates and confirm with --allow-duplicate.',
      control: sw,
      related: ['duplicates.threshold'],
      subgroup: 'housekeeping',
    },
    'duplicates.threshold': {
      scope: 'project',
      label: 'Similarity that counts as a duplicate',
      description:
        'How alike a new task must be to an open one (0.5–1; 1 = practically the same text). Lower catches more ' +
        'rephrased duplicates and warns more often. Empty = only exactly the same title (ignoring case and ' +
        'punctuation).',
      control: { kind: 'slider', min: 0.5, max: 1, step: 0.05 },
      nullLabel: 'exact title only',
      related: ['duplicates.enabled'],
      subgroup: 'housekeeping',
    },
    'stall.limit': {
      scope: 'project',
      label: 'Stall after runs without progress',
      description:
        'After this many runs in a row without progress (no commits, task changes or memory), the project pauses ' +
        'and a blocked inbox item explains why, so it stops burning limits.',
      control: { kind: 'slider', min: 1, max: 10, step: 1 },
      unit: 'runs',
      subgroup: 'housekeeping',
    },
    'stall.cooldown_minutes': {
      scope: 'project',
      label: 'Stall cooldown',
      description:
        'How long a stalled project waits before the scheduler tries again, unless you answer the blocked item ' +
        'first. 0 = retry right away.',
      control: minutes,
      unit: 'min',
      subgroup: 'housekeeping',
    },
    'failures.auto_diagnose': {
      scope: 'project',
      label: 'Diagnose failures',
      description:
        'A failed run (not one you stopped) or a merge problem: act = the controller gets the facts, classifies it ' +
        '(retry a flaky one once, file a bug, reopen the task, propose a config fix) and you get one line per cause; ' +
        'notify = you get the facts as a notice, no controller turn; off = nothing (the morning digest still counts ' +
        'them). Repeats of the same cause within a day are grouped.',
      control: sel(AUTO_DIAGNOSE_MODES),
      effect: 'immediate',
      subgroup: 'housekeeping',
    },
  }),

  ...group('limits', {
    'limits.on_limit': {
      scope: 'project',
      label: 'When a usage limit is hit',
      description:
        'What a run does when its account hits a usage limit: wait = retry when the limit resets; fallback = use ' +
        'the next account or the other provider (its cell of the model table); ask = open an inbox item and let you ' +
        'decide.',
      control: sel(ON_LIMIT_POLICIES),
      basic: true,
      effect: 'immediate',
      related: ['models.*.*.model', 'limits.wait.max_hours'],
    },
    'limits.wait.max_hours': {
      scope: 'project',
      label: 'Longest wait for a reset',
      description:
        'Under the wait policy: if the earliest reset of the provider’s accounts is further away than this, the ' +
        'follow-up below applies instead of waiting.',
      control: hours,
      unit: 'h',
    },
    'limits.wait.then': {
      scope: 'project',
      label: 'After the longest wait',
      description:
        'What happens when a reset is too far away: ask = an inbox item lets you choose; fallback = runs use the ' +
        'fallback provider until the reset.',
      control: sel(['ask', 'fallback']),
    },
    'limits.pacing': {
      scope: 'project',
      label: 'Pace runs near a limit',
      description:
        'When every account dev runs may use is forecast to run out before its usage window resets: one dev run at ' +
        'a time, large (L) tasks wait until the reset, and small (S) tasks, merge and test runs use the cheapest ' +
        'model of the provider’s model table. Off = runs start as usual until the limit is hit.',
      control: sw,
      effect: 'immediate',
      related: ['limits.on_limit', 'models.*.*.model'],
    },
    'budget.daily_usd': {
      scope: 'project',
      label: 'Daily budget',
      description:
        'Most the project may spend in the last 24 hours (pay-as-you-go accounts); runs stop starting once it is ' +
        'reached and the model policy switches to cheaper models from 80 %. Empty = no budget, spending is unlimited.',
      // positive(): the switch stages a valid start value (task 558).
      control: { kind: 'number', min: 0.01, step: 0.01, initial: 10 },
      feature: true,
      basic: true,
      risk: 'dangerous',
      effect: 'immediate',
      unit: 'USD',
      nullLabel: 'no limit',
    },
    'budget.per_run_usd': {
      scope: 'project',
      label: 'Budget per run',
      description:
        'Most a single run may spend before it is stopped. Empty = no per-run cap, a long run can spend freely.',
      control: { kind: 'number', min: 0.01, step: 0.01, initial: 2 },
      feature: true,
      risk: 'dangerous',
      unit: 'USD',
      nullLabel: 'no limit',
    },
    'budget.task_cost_outlier': {
      scope: 'project',
      label: 'Costly task alert',
      description:
        'A task that costs more than this many times the project’s median for finished tasks of its size (S/M/L) ' +
        'is marked on the board and you get one notice for it. The median needs at least 5 finished tasks of that ' +
        'size with a cost. Empty = no alert.',
      control: { kind: 'number', min: 1, step: 0.5, initial: 3 },
      effect: 'immediate',
      unit: '× median',
      nullLabel: 'no alert',
    },
  }),

  ...group('safety', {
    'network.*.policy': {
      scope: 'project',
      label: 'Network ({1} runs)',
      description:
        'Internet access of {1} runs: full = open internet; allowlist = only the hosts listed below plus the ' +
        'endpoints VibeMachine itself needs; none = only those required endpoints. full is convenient but lets a ' +
        'misbehaving agent reach anything.',
      control: sel(NETWORK_POLICIES),
      risk: 'dangerous',
      related: ['network.{1}.allow'],
    },
    'network.*.allow': {
      scope: 'project',
      label: 'Allowed hosts ({1} runs)',
      description:
        'Hosts {1} runs may reach when the network policy is allowlist: host names, *.domain, IPv4 addresses or ' +
        'CIDRs (lower case). Under full or none the list is kept but does nothing. Defaults cover npm, PyPI, GitHub ' +
        'and Debian.',
      control: chips(),
      risk: 'careful',
      example: '*.example.com',
    },
    'run_as.*': {
      scope: 'project',
      label: 'Container user ({1} runs)',
      description:
        'Who {1} runs are inside their container: user = your node user’s uid, never root; root = container root ' +
        'with the few capabilities package managers need. root lets the agent change the whole container.',
      control: sel(RUN_AS),
      risk: 'dangerous',
    },
    'runtime.*': {
      scope: 'project',
      basic: true,
      label: 'Runtime ({1} runs)',
      description:
        'Where {1} runs execute: docker = an isolated container per run (default); host = a systemd unit directly ' +
        'on the node, with weaker isolation and no egress allowlist. Only nodes offering the runtime are picked.',
      control: sel(RUN_RUNTIMES),
      risk: 'dangerous',
    },
    host_setup: {
      scope: 'project',
      label: 'Host setup script',
      description:
        'Shell script the node runs once (per node and script version) before this project’s first host-runtime run, ' +
        'as the run user (root only for root runs): install what the agent needs on the host. HOME is a fresh tmpfs ' +
        'per run, so put user-level installs in the project cache (/vibem/cache). A failure fails the run with the ' +
        'script’s last lines; a changed script runs again. Docker runs ignore it.',
      control: { kind: 'text', multiline: true },
      risk: 'dangerous',
      example: 'set -e\ncommand -v jq || apt-get install -y jq',
    },
    host_root_setup: {
      scope: 'project',
      label: 'Host root setup script',
      description:
        'System steps (apt, system users, …) the node runs as root once (per node and script version) before a ' +
        'host-runtime run of this project, whatever user the run itself uses. Only the owner can change it — never ' +
        'a controller or an agent, so a non-root project gets its system packages without root runs. It runs ' +
        'without the run’s repos and secrets; every run of it is audited. Docker runs ignore it.',
      control: { kind: 'text', multiline: true },
      risk: 'dangerous',
      example: 'set -e\napt-get install -y --no-install-recommends jq',
    },
    full_access: {
      scope: 'project',
      basic: true,
      label: 'Full machine access',
      description:
        'Gives every run of this project the whole machine: host-runtime runs get passwordless sudo (or run as root ' +
        'with run_as root), Docker runs are container root with Docker’s default capabilities (apt works, but changes ' +
        'vanish with each container unless you move them into the Dockerfile). Network full, every action allowed. ' +
        'Runs only go to nodes where you allowed it (node setting Allow full machine access). Only the owner can ' +
        'change it; every change and every such run is audited.',
      control: sw,
      risk: 'dangerous',
    },
    'test_machines.enabled': {
      scope: 'project',
      basic: true,
      label: 'Test machines',
      description:
        'Runs of this project may ask a node for a throwaway privileged test machine — a container with systemd and ' +
        'its own Docker — to check machine installs and joins (e.g. a fresh node joining). Only on nodes where you ' +
        'allowed it (node setting Allow test machines); one per run, removed at run end. Only the owner can change it.',
      control: sw,
      risk: 'dangerous',
    },
    'docker_in_run.enabled': {
      scope: 'project',
      basic: true,
      label: 'Docker inside runs',
      description:
        'Lets runs start sibling containers through a filtered Docker socket proxy, e.g. for integration tests with ' +
        'a database. Containers started this way share the node’s Docker, so isolation is weaker.',
      control: sw,
      risk: 'dangerous',
      related: ['docker_in_run.mem_limit_mb'],
    },
    'docker_in_run.mem_limit_mb': {
      scope: 'project',
      label: 'Memory limit of run-started containers',
      description:
        'Memory cap applied to each container a run starts through Docker inside runs, so a test stack cannot ' +
        'exhaust the node.',
      control: { kind: 'slider', min: 256, max: 16_384, step: 256 },
      unit: 'MB',
      risk: 'careful',
    },
    gates: {
      scope: 'project',
      label: 'Gated actions',
      description:
        'Actions agents must get your approval for before doing them, e.g. publish, push_public, ' +
        'delete_data, hardware_write (pipelines ask for approval per pipeline instead). Removing one lets agents do it without asking.',
      control: {
        kind: 'chips',
        options: Object.keys(GATE_INFO),
        labels: Object.fromEntries(Object.entries(GATE_INFO).map(([k, g]) => [k, g.label])),
        descriptions: Object.fromEntries(Object.entries(GATE_INFO).map(([k, g]) => [k, g.description])),
      },
      risk: 'dangerous',
      effect: 'immediate',
    },
    gate_hooks: {
      scope: 'project',
      label: 'Gate webhooks',
      description:
        'Per gate, a webhook the master POSTs when you approve that action (signed with a vault secret, optional ' +
        'timeout), e.g. to trigger a CI deploy. Gates without a hook only unblock the waiting agent.',
      control: json,
      feature: true,
      risk: 'careful',
      effect: 'immediate',
    },
    'terminal.network': {
      scope: 'project',
      label: 'Network of your terminals',
      description:
        'Internet access of your own workspace terminals: full = open internet regardless of the project’s policy ' +
        '(default); project = the project’s dev network policy, like its runs.',
      control: sel(['full', 'project']),
      risk: 'dangerous',
    },
    'permissions_presets.allow_approvals': {
      scope: 'project',
      label: 'Preset: controllers may approve gated actions',
      description:
        'Danger preset, on until this time: controllers may answer approvals of gated actions (deploys, publishing, ' +
        'deleting data) without you, as permissions that expire with it (Permissions shows them). Only turned on ' +
        'with your password (Danger zone, vibem config danger on), at most 7 days; use it only for a short, ' +
        'supervised session.',
      control: { kind: 'datetime' },
      risk: 'dangerous',
      effect: 'immediate',
      nullLabel: 'off',
    },
    'permissions_presets.allow_security_changes': {
      scope: 'project',
      label: 'Preset: controllers may change security settings',
      description:
        'Danger preset, on until this time: controllers may change security keys (network, container user, runtime, ' +
        'gates, notifications, Docker in runs), as permissions that expire with it. Only turned on with your ' +
        'password, at most 7 days.',
      control: { kind: 'datetime' },
      risk: 'dangerous',
      effect: 'immediate',
      nullLabel: 'off',
    },
    'permissions_presets.allow_all': {
      scope: 'project',
      label: 'Preset: controllers may do everything',
      description:
        'Danger preset, on until this time: controllers may change every owner-only setting and make owner-only ' +
        'calls — workflow and the security keys included — as permissions that expire with it; never the danger ' +
        'switches, the host root setup, tokens, secrets, accounts or your own session. Only turned on with your ' +
        'password, at most 7 days.',
      control: { kind: 'datetime' },
      risk: 'dangerous',
      effect: 'immediate',
      nullLabel: 'off',
    },
    'controllers.danger_mode': {
      scope: 'master',
      label: 'Danger mode',
      description:
        'Danger switch: the Controller acts as you on a host — owner-equivalent rights, its session on the ' +
        'host runtime with full machine access. Only turned on with your password (vibem danger on), for at most ' +
        '24 hours; for that window it turns on the "do everything" preset for the Controller (not project controllers).',
      control: sw,
      risk: 'dangerous',
      effect: 'immediate',
    },
    'controllers.danger_mode_until': {
      scope: 'master',
      label: 'Danger mode until',
      description: 'When danger mode turns itself off again (always set: at most 24 hours after it was turned on).',
      control: { kind: 'datetime' },
      risk: 'careful',
      effect: 'immediate',
      nullLabel: 'off',
    },
    'controllers.danger_mode_node': {
      scope: 'master',
      label: 'Danger mode host node',
      description: "The node whose host the danger-mode session runs on. Empty = the master's own host.",
      control: { kind: 'text' },
      risk: 'careful',
      effect: 'immediate',
      nullLabel: "the master's host",
    },
    'controllers.danger_repos': {
      scope: 'master',
      label: 'Danger mode repos',
      description:
        'Projects whose repos the danger-mode session gets as read-write checkouts (under danger/<project>/ in its ' +
        'workspace). Their run branch is pushed like any run branch, never merged by itself.',
      control: { kind: 'project', multiple: true },
      risk: 'careful',
      effect: 'next_run',
    },
    'controllers.danger_companion_remote': {
      scope: 'master',
      label: 'Danger mode companion repo',
      description:
        'A private companion repo the danger-mode session gets as a read-write checkout (under danger/companion/), ' +
        'e.g. the host rules of this installation. An http(s) remote without credentials.',
      control: text,
      risk: 'careful',
      effect: 'next_run',
      nullLabel: 'none',
    },
    'controllers.danger_companion_credential': {
      scope: 'master',
      label: 'Companion repo credential',
      description:
        "Vault secret with the companion remote's credential (user:password or a token). Only the node uses it, " +
        'never the session itself.',
      control: { kind: 'secret' },
      risk: 'careful',
      effect: 'next_run',
      nullLabel: 'anonymous',
    },
    'controllers.danger_companion_branch': {
      scope: 'master',
      label: 'Companion repo branch',
      description: 'The companion repo branch the session starts from and its run branch is based on.',
      control: text,
      effect: 'next_run',
    },
    'controllers.danger_host_rules': {
      scope: 'master',
      label: 'Danger mode host rules',
      description:
        'The host rules file the danger-mode session reads before it touches services, ports, containers or files ' +
        'outside its workspace: a path on the host or in its workspace. Empty = HOST-RULES.md of the companion repo.',
      control: text,
      risk: 'careful',
      effect: 'next_run',
      nullLabel: "the companion's HOST-RULES.md",
    },
    'controllers.danger_changelog_path': {
      scope: 'master',
      label: 'Danger mode change log',
      description:
        'The file on the host the danger-mode session appends every system change to (what, why, how to undo it).',
      control: text,
      effect: 'next_run',
    },
    'guards.level': {
      scope: 'project',
      label: 'Guard level',
      description:
        'How tight the runaway guards of work runs are. Normal = the built-in limits; strict = about half the API ' +
        'calls, tasks, inbox items, prompt edits and memory entries per run, and no run may raise its own task ' +
        'limit; loose = twice the built-in limits, for projects you trust. A limit set for one kind of session is an ' +
        'exception and wins over the level (Advanced lists them under the level).',
      control: sel(['normal', 'strict', 'loose']),
      basic: true,
      risk: 'careful',
      effect: 'next_run',
    },
    ...guardEntries(),
    'guards.run.*.self_raise_max': {
      scope: 'project',
      label: 'Own task-limit raise ({1} runs)',
      description:
        'A {1} run that knows it has more findings than its task limit may raise its own limit once, up to this ' +
        'number, and then file exactly that many tasks (it says why; you get an info item). Empty = it cannot.',
      control: num(1),
      nullLabel: 'off',
      related: ['guards.run.{1}.tasks_created'],
    },
    'task_types.*.guards.self_raise_max': {
      scope: 'project',
      label: 'Own task-limit raise ({1} tasks)',
      description:
        'A dev run working on {1} tasks that knows it has more findings than its task limit may raise its own limit ' +
        'once, up to this number, and then file exactly that many tasks (it says why; you get an info item). Empty = ' +
        'it cannot.',
      control: num(1),
      nullLabel: 'off',
      related: ['task_types.{1}.guards.tasks_created'],
    },
    'guards.stop_after_refusals': {
      scope: 'project',
      label: 'Stop a run after refused calls',
      description:
        'A run whose creating calls (tasks, inbox items, prompt edits, memory entries) are refused by its guards this ' +
        'many times in a row is stopped as a runaway loop (you get a health item). Empty = never: a refused call ' +
        'is only refused and the run goes on.',
      control: num(1, 1000),
      nullLabel: 'never',
      related: ['guards.run.dev.tasks_created', 'task_types.research.guards.tasks_created'],
    },
    'guards.rate.*.per_minute': {
      scope: 'project',
      masterOnlyFor: ['owner', 'controller'],
      label: 'Request rate ({1})',
      description:
        'Requests per minute a {1} credential may make to the API (token bucket). Protects the master against ' +
        'floods; raise it only if legitimate work gets throttled.',
      control: num(1),
      unit: 'req/min',
    },
    'guards.rate.*.burst': {
      scope: 'project',
      masterOnlyFor: ['owner', 'controller'],
      label: 'Request burst ({1})',
      description:
        'How many requests a {1} credential may make at once above the steady rate before throttling starts.',
      control: num(1),
      unit: 'requests',
    },
  }),

  ...group('resources', {
    'resources.limits.cpus': {
      scope: 'project',
      label: 'CPU limit per run',
      description:
        'Most CPU cores one run may use; Docker enforces it. Empty (the default) = the node’s per-run max, all its ' +
        'cores: CPU limits only throttle, and runs have a lower CPU weight than the host, master and node. A number ' +
        'caps the run; one above the node’s max is capped at the max.',
      control: { kind: 'slider', min: 0.5, max: 32, step: 0.5, initial: 2 },
      unit: 'cores',
      nullLabel: 'node max (auto)',
    },
    'resources.limits.memory_mb': {
      scope: 'project',
      label: 'Memory limit per run',
      description:
        'Most memory one run may use; past it processes in the run are killed. Empty (the default) = the node’s ' +
        'per-run max, whatever other runs hold (only the reserved memory counts for placement). A number ' +
        'caps the run; one above the node’s max is capped at the max. Under host memory pressure run processes are ' +
        'reclaimed and killed first.',
      control: { kind: 'slider', min: 256, max: 65_536, step: 256, initial: 4096 },
      unit: 'MB',
      nullLabel: 'node max (auto)',
    },
    'resources.limits.pids': {
      scope: 'project',
      label: 'Process limit per run',
      description:
        'Most processes and threads one run may have at once; stops fork bombs and runaway test workers. Threads ' +
        'count: at the limit Node and browsers abort (exit 134), and the run’s end reason says so. A full test gate ' +
        'with 8 workers needs about 1000.',
      control: num(1),
      unit: 'processes',
    },
    'resources.limits.disk_gb': {
      scope: 'project',
      label: 'Disk limit per run',
      description: 'Most disk space one run’s workspace may use (checkout, dependencies, build output).',
      control: num(1),
      unit: 'GB',
    },
    'resources.limits.gpu': {
      scope: 'project',
      label: 'GPUs per run',
      description:
        'GPUs each run gets, e.g. {"count": 1, "vendor": "nvidia", "min_vram_mb": 8192}. Runs go only to nodes with ' +
        'that many exposed GPUs allowed for the project and free (an exclusive GPU takes one run, a shared one up to ' +
        'its max). A task’s own GPU requirement wins. Empty (the default) = no GPU.',
      control: json,
      nullLabel: 'no GPU',
    },
    'resources.requests.cpus': {
      scope: 'project',
      label: 'CPU reserved per run',
      description:
        'CPU cores placement reserves on a node for each run, which decides how many runs fit on it. Empty = the ' +
        'limit (1 core under an automatic limit); a request above the limit is capped at it.',
      control: { kind: 'slider', min: 0.5, max: 32, step: 0.5 },
      unit: 'cores',
      nullLabel: 'same as the limit',
    },
    'resources.requests.memory_mb': {
      scope: 'project',
      label: 'Memory reserved per run',
      description:
        'Memory placement reserves on a node for each run, which decides how many runs fit on it. Empty = the limit ' +
        '(2048 MB under an automatic limit).',
      control: { kind: 'slider', min: 64, max: 65_536, step: 64 },
      unit: 'MB',
      nullLabel: 'same as the limit',
    },
    'resources.requests.pids': {
      scope: 'project',
      label: 'Processes reserved per run',
      description:
        'Processes placement reserves on a node for each run, which decides how many runs fit on it. Empty = the limit.',
      control: num(1),
      unit: 'processes',
      nullLabel: 'same as the limit',
    },
    'resources.requests.disk_gb': {
      scope: 'project',
      label: 'Disk reserved per run',
      description: 'Disk space placement reserves on a node for each run. Empty = the limit.',
      control: num(1),
      unit: 'GB',
      nullLabel: 'same as the limit',
    },
    'resources.oom_retry': {
      scope: 'project',
      label: 'Retry runs killed for memory',
      description:
        'A dev, test or merge run killed for its memory limit starts again once with 1.5× the limit (at most the ' +
        'node’s per-run max) when a node has room; the task keeps its attempts. The project setting is not changed: ' +
        'raise the memory limit when it keeps happening.',
      control: sel(['on', 'off']),
    },
    'gpu.enforce_vram': {
      scope: 'project',
      label: 'Runs above their VRAM limit',
      description:
        'Most GPUs cannot cap the VRAM a run uses, so the node measures it (nvidia-smi / rocm-smi, per process). A run ' +
        'using more than its GPU request’s vram_mb gets a warning in its log and the inbox (warn) or is stopped ' +
        '(stop). Runs without a vram_mb are never checked.',
      control: sel(['warn', 'stop']),
      related: ['resources.limits.gpu'],
    },
    'placement.*.require': {
      scope: 'project',
      label: 'Required node labels ({1} runs)',
      description:
        'Node labels a node must have to take {1} runs, e.g. {"arch": "amd64"} or {"gpu": "nvidia"}. Empty = any ' +
        'node.',
      control: json,
      feature: true,
      related: ['placement.{1}.prefer'],
    },
    'placement.*.prefer': {
      scope: 'project',
      label: 'Preferred node labels ({1} runs)',
      description:
        'Node labels that make a node preferred for {1} runs when several fit; other nodes are still used when ' +
        'preferred ones are busy.',
      control: json,
      feature: true,
    },
    'cluster.max_parallel_runs': {
      scope: 'master',
      label: 'Parallel runs',
      description:
        'Most runs going at once across all projects and nodes. Each run uses an account’s limits and node ' +
        'resources, so more runs finish work faster but spend limits faster.',
      control: { kind: 'slider', min: 1, max: 16, step: 1 },
      effect: 'immediate',
      unit: 'runs',
    },
    'pipelines.max_parallel': {
      scope: 'master',
      label: 'Parallel pipeline runs',
      description:
        'Most pipeline runs going at once on the master, across all pipelines (one run per pipeline at a time). ' +
        'They have a queue of their own, so they never wait behind other master jobs.',
      control: { kind: 'slider', min: 1, max: 8, step: 1 },
      effect: 'immediate',
      unit: 'runs',
    },
    'pipelines.agent.max_token_cap': {
      scope: 'project',
      label: 'Agent step token cap limit',
      description:
        'The highest token cap a pipeline agent step may set. A step without a cap, above this, or whose account ' +
        'has less headroom than the cap costs is skipped with a note; a run that passes its cap is stopped.',
      control: { kind: 'number', min: 1000, max: 10_000_000, step: 1000 },
      effect: 'immediate',
      unit: 'tokens',
    },
    'cluster.scheduler': {
      scope: 'master',
      label: 'Start runs automatically',
      description:
        'on = the scheduler starts runs by itself whenever there is work, accounts and node capacity; off = runs ' +
        'start only when you start them.',
      control: sel(['on', 'off']),
      effect: 'immediate',
    },
    'cluster.placement_wait_minutes': {
      scope: 'project',
      label: 'Stuck placement alert',
      description:
        'Ready work that no node takes for this long (allowed modes, resources reserved, cordoned nodes, accounts) ' +
        "raises a health item per mode or lane that names each node's reason and offers fixes.",
      control: minutes,
      effect: 'immediate',
      unit: 'min',
    },
    'sessions.auto_sleep_minutes.controller': {
      scope: 'project',
      label: 'Controller sleeps after',
      description:
        'Minutes after the last answered message before a controller session sleeps: its container goes and frees the ' +
        "node, the session is kept and the next message wakes it with its context. The provider's prompt cache is cold " +
        'after a long sleep, so the first turn costs more. 0 = never; at least 5.',
      control: minutes,
      unit: 'min',
      effect: 'next_run',
    },
    'sessions.auto_sleep_minutes.chat': {
      scope: 'project',
      label: 'Chat sleeps after',
      description:
        'Minutes after the last answered message before a chat session sleeps: its container goes and frees the ' +
        "node, the session is kept and the next message wakes it with its context. The provider's prompt cache is cold " +
        'after a long sleep, so the first turn costs more. 0 = never; at least 5.',
      control: minutes,
      unit: 'min',
      effect: 'next_run',
    },
    'sessions.global_controller_chats': {
      scope: 'master',
      label: 'Controller chats at once',
      description:
        'Most chats with the Controller open at the same time, the main chat included. Lowering it closes none: new ' +
        'chats are refused until fewer are open. It counts chats, not running sessions: when a node has no room for ' +
        'another session, a chat sleeps or its message waits.',
      control: num(GLOBAL_CONTROLLER_CHATS.min, GLOBAL_CONTROLLER_CHATS.max),
      effect: 'immediate',
      unit: 'chats',
    },
  }),

  ...group('safety', {
    'permissions.*': {
      scope: 'project',
      label: 'Permissions of {1}',
      description:
        'What this run type or controller may do, over the shipped defaults: allow, deny or ask (your approval) per ' +
        'capability, a whole group ({"git": {"*": "deny"}}) or everything ({"*": "allow"}). Only you can change it; ' +
        'Settings → Permissions and vibem permissions show the effective rights.',
      control: json,
      effect: 'next_run',
      risk: 'dangerous',
      example: '{"tasks": {"note": "allow"}, "git": {"push_own": "deny"}}',
    },
    // VM-1757: the merge secret scan and the dependency scan are safety choices, no longer under Advanced.
    'security.secret_scan': {
      scope: 'project',
      label: 'Secret scan before merges',
      description:
        'Before a run branch is merged into its merge branch, gitleaks scans its new commits. warn merges and ' +
        'opens an inbox item with the findings; block leaves the branch unmerged until you allow the findings or ' +
        'mark them false positives; off skips the scan.',
      control: sel(['off', 'warn', 'block']),
      effect: 'immediate',
      risk: 'dangerous',
    },
    'security.secret_scan_allow': {
      scope: 'project',
      label: 'Accepted secret scan findings',
      description:
        'Findings of the merge secret scan you marked as false positives (the inbox item\'s "Mark false positive" ' +
        'adds them): <commit>:<file>:<rule>[:<line>], the commit may be * for any commit. A .gitleaksignore in the ' +
        'repo works too.',
      control: chips(),
      effect: 'immediate',
      risk: 'dangerous',
    },
    'security.vuln_scan': {
      scope: 'project',
      label: 'Dependency vulnerability scan',
      description:
        "How often trivy scans the lockfiles of every repo's merge branch for known vulnerabilities: off, weekly or " +
        'daily. Its vulnerability database takes about 1.8 GB in the data dir after the first scan.',
      control: sel(['off', 'weekly', 'daily']),
      effect: 'immediate',
      risk: 'careful',
    },
    'security.vuln_severity': {
      scope: 'project',
      label: 'Vulnerability scan: lowest severity reported',
      description: 'Vulnerabilities of this severity and above are reported; lower ones are left out.',
      control: sel(['low', 'medium', 'high', 'critical']),
      effect: 'immediate',
    },
    'security.vuln_report': {
      scope: 'project',
      label: 'Vulnerability report',
      description:
        'inbox = one notice per scan listing the vulnerable packages; tasks = one bug task per vulnerable package ' +
        '(critical = priority 0, high = 1), not filed again while one is open.',
      control: sel(['inbox', 'tasks']),
      effect: 'immediate',
    },
  }),

  ...group('tools', {
    'tools.policy': {
      scope: 'master',
      label: 'Tool update policy',
      description:
        'Per tool (claude, codex, …) how new versions reach nodes: auto = installed automatically; notify = an ' +
        'inbox item asks you; manual = only when you run vibem tool update.',
      control: json,
      effect: 'immediate',
      example: '{"claude": "auto", "codex": "notify"}',
    },
    'tools.policy.*': {
      scope: 'master',
      label: 'Updates of {p1}',
      description:
        'How new versions reach nodes: auto = installed automatically; notify = an inbox item asks you; manual = ' +
        'only when you run vibem tool update.',
      control: sel(TOOL_POLICIES),
      effect: 'immediate',
    },
    'tools.check_interval_hours': {
      scope: 'master',
      label: 'Check for tool updates every',
      description: 'How often nodes check for new versions of provider CLIs and other tools.',
      control: hours,
      effect: 'immediate',
      unit: 'h',
    },
    'tools.pins': {
      scope: 'project',
      label: 'Pinned tools and packages',
      description:
        'One pin list for tools and Nix packages. A tool name with an exact version: the project’s runs use it ' +
        'instead of the node’s current one, e.g. {"claude": "2.1.325"}, installed when missing and kept while ' +
        'pinned. A nixpkgs attribute with a 40-hex commit: the package is kept at that nixpkgs commit instead of the ' +
        'cluster’s revision, e.g. an older postgresql. Use it when a new version breaks something.',
      control: json,
      example: '{"claude": "2.1.325"}',
    },
    'tools.require': {
      scope: 'project',
      label: 'Required tools',
      description:
        'Tools every run of the project needs besides its provider CLI, e.g. playwright for its own browser tests; ' +
        'a node installs a missing one before the run starts. Alias of Project tools: vibem tool migrate moves it there.',
      control: chips(),
      example: 'playwright',
    },
    'tools.preinstall': {
      scope: 'master',
      label: 'Preinstalled tools',
      description:
        'Tools every node installs when it joins and whenever this list changes, so runs do not wait for installs.',
      control: chips(),
      effect: 'immediate',
    },
    'tools.project': {
      scope: 'project',
      label: 'Project tools',
      description:
        'Tools this project’s runs have besides the global list: catalog names or nix:<attribute> for any nixpkgs ' +
        'package; Nix packages go into the project’s profile on every node, npm tools and MCP servers are ' +
        'installed on the node before a run starts.',
      control: chips(),
      example: 'ffmpeg',
    },
    'tools.agent_policy': {
      scope: 'project',
      label: 'Agents adding tools',
      description:
        'Which tools and Nix packages agents may add during runs without asking: catalog = only catalog tools and ' +
        'the package allowlist; ask = every addition needs your approval; allow = any package. The one agent policy ' +
        '(it replaced “Agents adding packages”).',
      control: sel(PACKAGE_AGENT_POLICIES),
      risk: 'dangerous',
      effect: 'immediate',
      related: ['packages.catalog'],
    },
    'tools.conformance': {
      scope: 'master',
      label: 'Format check after updates',
      description:
        'on = after a claude/codex update a node makes one cheap real call to check the CLI output format still ' +
        'matches; drift opens an inbox item. off = never spends that call.',
      control: sel(['on', 'off']),
      effect: 'immediate',
    },
    'tools.custom': {
      scope: 'master',
      label: 'Custom catalog tools',
      description:
        'Your own catalog entries: a nixpkgs package under a tool name with category and description, selectable ' +
        'for preinstall like the built-in entries.',
      control: json,
      effect: 'immediate',
    },
    'tools.skip': {
      scope: 'master',
      label: 'Skipped tool versions',
      description:
        'Held updates you skipped, per tool: {"codex": "0.142.1"} stops offering codex up to that version; a newer ' +
        'one is offered again. Set by Skip on the Tools tab.',
      control: json,
      effect: 'immediate',
    },
    'tools.exclude': {
      scope: 'master',
      label: 'Per-node tool exclusions',
      description:
        'Tools a given node skips from the preinstall list, by node name, e.g. {"pi": ["playwright"]} for a small ' +
        'board.',
      control: json,
      effect: 'immediate',
    },
    'packages.nixpkgs': {
      scope: 'master',
      label: 'nixpkgs revision',
      description:
        'The nixpkgs commit all Nix packages come from, so every node installs the same versions. Change it with ' +
        'vibem pkg update-nixpkgs rather than by hand.',
      control: text,
      risk: 'careful',
      effect: 'immediate',
    },
    'packages.channel': {
      scope: 'master',
      label: 'nixpkgs channel',
      description: 'The channel the nixpkgs revision follows for updates and package search, e.g. nixos-26.05.',
      control: text,
      effect: 'immediate',
      example: 'nixos-26.05',
    },
    'packages.shared': {
      scope: 'master',
      label: 'Packages on every node',
      description:
        'Nix packages installed into every node’s shared profile and available to all runs, e.g. ripgrep or jq.',
      control: chips(),
      effect: 'immediate',
    },
    'packages.project': {
      scope: 'project',
      label: 'Project packages',
      description: 'Nix packages installed into this project’s profile and available to its runs only.',
      control: chips(),
    },
    'packages.catalog': {
      scope: 'master',
      label: 'Package catalog',
      description: 'Packages agents may add during runs without approval while “Agents adding tools” is catalog.',
      control: chips(),
      risk: 'careful',
      effect: 'immediate',
    },
    'mcp.*': {
      scope: 'project',
      label: 'MCP servers ({1})',
      description:
        'MCP servers from the catalog that {1} sessions get, e.g. context7, gitea or playwright; vibem is the ' +
        'built-in VibeMachine server. Fewer servers keep prompts smaller. While a list is the default one, its gitea ' +
        'server follows the repo host: kept for a Gitea host, left out otherwise.',
      control: chips(),
    },
    'skills.*': {
      scope: 'project',
      label: 'Skills ({1})',
      description:
        'Built-in or custom skills {1} sessions get; a custom skill with a built-in’s name replaces it. Unknown ' +
        'names are skipped.',
      control: chips(),
    },
  }),

  ...group('schedule', {
    'schedule.timezone': {
      scope: 'project',
      label: 'Your timezone',
      description:
        'Timezone of every time in this block (work windows, quiet hours, the digest), e.g. Europe/Lisbon. ' +
        'Empty = UTC; saving a time here while it is empty fills in your browser’s zone.',
      control: { kind: 'timezone' },
      basic: true,
      effect: 'immediate',
      nullLabel: 'UTC — not set',
      subgroup: 'times',
    },
    'schedule.work_windows': {
      scope: 'project',
      label: 'Work windows',
      description:
        'Times of day runs may start, e.g. 09:00-18:00 (several allowed). Empty = any time. Running runs are not ' +
        'cut off at the end of a window.',
      control: { kind: 'time_range', multiple: true },
      effect: 'immediate',
      example: '22:00-07:00',
      subgroup: 'times',
    },
    'schedule.quiet_hours': {
      scope: 'project',
      label: 'Quiet hours',
      description: 'No notifications in this time range (urgent ones may still come through). Empty = no quiet hours.',
      control: { kind: 'time_range' },
      basic: true,
      effect: 'immediate',
      nullLabel: 'off',
      related: ['notifications.urgent_bypass_quiet', 'inbox.pause_in_quiet_hours'],
      subgroup: 'times',
    },
    'notifications.urgent_bypass_quiet': {
      scope: 'master',
      label: 'Urgent items bypass quiet hours',
      description:
        'On = urgent inbox items, urgent system health items, invalid logins and offline nodes notify you even during ' +
        'quiet hours.',
      control: sw,
      effect: 'immediate',
      risk: 'careful',
      subgroup: 'times',
    },
    'inbox.pause_in_quiet_hours': {
      scope: 'project',
      label: 'Pause auto-resolve during quiet hours',
      description: 'On = auto-resolve countdowns stop during quiet hours, so nothing resolves itself while you sleep.',
      control: sw,
      effect: 'immediate',
      subgroup: 'times',
    },
    'notifications.digest': {
      scope: 'master',
      label: 'Morning digest',
      description:
        'Time of the daily summary of what happened since the previous one: an inbox item, and one notification ' +
        'with everything held during quiet hours. Empty = when the quiet hours end.',
      control: { kind: 'time' },
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'when quiet hours end',
      subgroup: 'times',
    },
    'notifications.weekly_report.day': {
      scope: 'master',
      label: 'Weekly report day',
      description:
        'The day each active project gets its weekly report: what got done by milestone, what is next, what is ' +
        'stuck, spend against the week before and the decisions taken.',
      control: sel(WEEKDAYS, {
        mon: 'Monday',
        tue: 'Tuesday',
        wed: 'Wednesday',
        thu: 'Thursday',
        fri: 'Friday',
        sat: 'Saturday',
        sun: 'Sunday',
      }),
      effect: 'immediate',
      risk: 'careful',
      related: ['notifications.weekly_report.enabled', 'notifications.weekly_report.time'],
      subgroup: 'times',
    },
    'notifications.weekly_report.time': {
      scope: 'master',
      label: 'Weekly report time',
      description:
        'Time of the weekly report on its day. Inside the quiet hours it waits until they end; a master that was ' +
        'down then sends it later the same day.',
      control: { kind: 'time' },
      effect: 'immediate',
      risk: 'careful',
      related: ['notifications.weekly_report.enabled', 'notifications.weekly_report.day'],
      subgroup: 'times',
    },
    'inbox.auto_resolve_minutes.*.*': {
      scope: 'project',
      label: 'Auto-resolve {1} ({2})',
      description:
        'How long an unanswered {1} item of {2} urgency waits before its default option applies, so agents are not ' +
        'blocked forever. Empty = never; approvals never auto-resolve.',
      control: minutes,
      effect: 'immediate',
      unit: 'min',
      nullLabel: 'never',
      subgroup: 'inbox',
    },
    'inbox.auto_resolve_minutes.assumption': {
      scope: 'project',
      label: 'Auto-confirm agent decisions',
      description:
        "How long an agent's own decision (vibem assume) waits in the inbox before it counts as confirmed; you can " +
        'still change it afterwards from the archive. Empty = never.',
      control: minutes,
      effect: 'immediate',
      unit: 'min',
      nullLabel: 'never',
      subgroup: 'inbox',
    },
    'inbox.assumption_cards': {
      scope: 'project',
      label: 'Agent decisions as inbox cards',
      description:
        "Which of an agent's own decisions (vibem assume) get an inbox card. Only risky = those where a " +
        'wrong guess risks data loss, publishing, money, security or your devices; the others are recorded as ' +
        'confirmed: on the task, in the daily digest and in the Archive, where you can still change them. All = a card for each one; Off = none.',
      control: sel(['risky_only', 'all', 'off'], { risky_only: 'Only risky', all: 'All', off: 'Off' }),
      effect: 'immediate',
      related: ['inbox.auto_resolve_minutes.assumption'],
      subgroup: 'inbox',
    },
    'inbox.owner_checks': {
      scope: 'project',
      label: 'Owner checks',
      description:
        'Who does an acceptance check a run cannot do itself. Controller first = a test run does the steps a run can ' +
        'do, and you get only those that need a person. Steps no run can do go to the Controller, unless they need ' +
        'your device, a browser login, your credentials or real hardware; it answers Done or Failed with evidence, ' +
        'and you get a notice. Always me = every step is yours and the Controller takes none. Off = every step is ' +
        'yours (you can still hand one over with Take this check in danger mode).',
      control: sel(['controller_first', 'owner', 'off'], {
        controller_first: 'Controller first',
        owner: 'Always me',
        off: 'Off',
      }),
      effect: 'immediate',
      subgroup: 'inbox',
    },
    'inbox.confirmation_minutes': {
      scope: 'project',
      label: 'Confirmations expire after',
      description:
        'How long a call of a controller or chat session waits for your approval (e.g. a command as root on a node). ' +
        'After that it is not executed: its card in the chat says so and offers Ask again. A shorter time means you ' +
        'never approve something the session asked for long ago.',
      control: minutes,
      risk: 'careful',
      effect: 'immediate',
      subgroup: 'inbox',
    },
    'inbox.stale': {
      scope: 'project',
      label: 'Stale items',
      description:
        'Items nobody needs any more — their tasks are done or cancelled, the run that asked ended, or the same ' +
        'question was answered elsewhere. Resolve them = they close themselves with a note after the delay below; ' +
        'Only mark = they stay, marked stale, until you clear them.',
      control: sel(['auto', 'mark'], { auto: 'Resolve them', mark: 'Only mark' }),
      effect: 'immediate',
      related: ['inbox.stale_resolve_minutes'],
      subgroup: 'inbox',
    },
    'inbox.stale_resolve_minutes': {
      scope: 'project',
      label: 'Resolve stale items after',
      description: 'How long a stale item stays in the inbox, marked, before it resolves itself. 0 = right away.',
      control: minutes,
      effect: 'immediate',
      unit: 'min',
      related: ['inbox.stale'],
      subgroup: 'inbox',
    },
  }),

  ...group('notifications', {
    'notifications.approvals.*': {
      scope: 'master',
      label: 'Approve from {1}',
      description:
        'Approval items get Approve/Reject buttons in {1} notifications. Convenient, but anyone who can read the ' +
        'channel (a hijacked Telegram account, a guessable ntfy topic) could approve deploys or package installs. ' +
        'An added notify integration follows the flag of its provider.',
      control: sw,
      effect: 'immediate',
      risk: 'dangerous',
    },
    'notifications.digest_inbox': {
      scope: 'master',
      label: 'Morning digest in the inbox',
      description:
        'On = the morning digest is also an inbox item: tasks done and merged, failed runs, merges, milestones, what ' +
        'waits for you, account limits, nodes and spend since the previous digest. Built without any provider usage; ' +
        'none when nothing happened. Off = only the notification.',
      control: sw,
      effect: 'immediate',
      risk: 'careful',
      related: ['notifications.digest', 'schedule.quiet_hours'],
    },
    'notifications.weekly_report.enabled': {
      scope: 'project',
      label: 'Weekly report',
      description:
        'On = once a week every active project gets one inbox item and a notification (the morning digest route) ' +
        'with what got done by milestone and its screenshots, what is next, what is stuck and why, spend against ' +
        'the week before and the decisions taken. Built from tasks, usage and memory without any provider usage. ' +
        "Off in a project's settings = no report for that project.",
      control: sw,
      effect: 'immediate',
      risk: 'careful',
      related: ['notifications.weekly_report.day', 'notifications.weekly_report.time'],
    },
    'notifications.weekly_report.summary': {
      scope: 'project',
      label: 'Weekly report summary',
      description:
        "Controller = the weekly report also goes into the project controller's chat, and the controller adds two " +
        'or three plain sentences to it: one controller turn per project and week, which uses your provider limits ' +
        '(skipped while the controller is at its usage limit). Off = the report is built by code only.',
      control: sel(WEEKLY_REPORT_SUMMARY, { off: 'Off', controller: 'Controller' }),
      effect: 'immediate',
      risk: 'careful',
      related: ['notifications.weekly_report.enabled'],
    },
    'notifications.ui_url': {
      scope: 'master',
      label: 'VibeMachine address',
      description:
        'Where you open VibeMachine, e.g. http://192.0.2.10:3100: used for Open links in Telegram and ntfy and ' +
        'for ntfy answer buttons. Empty = no links or buttons.',
      control: text,
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'no links',
    },
    'notifications.watchdog.enabled': {
      scope: 'master',
      label: 'Alert from nodes when the master is down',
      description:
        'Nodes keep the enabled channels (ntfy, Telegram, web push) and notify you themselves when they cannot reach ' +
        'the master; the outage becomes a system health item once it is back. Credentials only go to nodes ' +
        'connected over TLS or on the same machine.',
      control: sw,
      effect: 'immediate',
      risk: 'careful',
    },
    'notifications.watchdog.after_minutes': {
      scope: 'master',
      label: 'Master down alert after',
      description: 'How long a node must fail to reach the master before it alerts you.',
      control: num(1),
      effect: 'immediate',
      risk: 'careful',
      unit: 'min',
    },
    'notifications.routes.*': {
      scope: 'master',
      basic: true,
      label: 'Channels for {1}',
      description:
        'One row of the notification table: which channels (or added notify integrations, by name) notify you of ' +
        '{1} events. A channel is on where the table ticks it; empty = this event only shows in the UI.',
      control: chips(NOTIFICATION_CHANNELS, CHANNEL_LABELS),
      effect: 'immediate',
      risk: 'careful',
    },
  }),

  ...group('interface', {
    'ui.send_with': {
      scope: 'master',
      label: 'Send messages with',
      description:
        'In every chat, controller and inbox answer: enter = Enter sends and Ctrl/Shift+Enter adds a line; ' +
        'ctrl_enter = Ctrl+Enter sends and Enter adds a line.',
      control: sel(['enter', 'ctrl_enter'], { enter: 'Enter', ctrl_enter: 'Ctrl+Enter' }),
      effect: 'immediate',
    },
    'attachments.max_files': {
      scope: 'project',
      label: 'Attachments per message',
      description:
        'How many images and files one chat, controller or steer message may carry (paste, drag & drop or the file ' +
        'picker). Extra attachments are refused before sending.',
      control: { kind: 'slider', min: 1, max: ATTACHMENT_MAX_FILES, step: 1 },
      unit: 'files',
      effect: 'immediate',
      related: ['attachments.total_max_mb'],
    },
    'attachments.image_types': {
      scope: 'project',
      label: 'Image types sent as images',
      description:
        'Pasted or attached images of these types go to the agent as image input (Claude image blocks, Codex ' +
        '--image); other images are saved into the workspace like any file.',
      control: chips(ATTACHMENT_IMAGE_TYPES),
      effect: 'immediate',
    },
    'attachments.image_max_px': {
      scope: 'project',
      label: 'Image size limit (longest side)',
      description:
        'The browser scales larger images down to this many pixels on the longest side before sending, so they ' +
        'stay within what the providers accept and cost fewer tokens.',
      control: { kind: 'slider', min: 256, max: 8000, step: 64 },
      unit: 'px',
      effect: 'immediate',
      related: ['attachments.image_max_mb'],
    },
    'attachments.image_max_mb': {
      scope: 'project',
      label: 'Largest image',
      description:
        'Largest image after downscaling; the browser re-encodes images until they fit, the master refuses bigger ' +
        'ones (413).',
      control: { kind: 'number', min: 0.1, max: ATTACHMENT_INLINE_MAX_MB },
      unit: 'MB',
      effect: 'immediate',
    },
    'attachments.file_max_mb': {
      scope: 'project',
      label: 'Largest file',
      description:
        'Largest non-image attachment (logs, PDFs, archives). Files are saved into the session workspace under ' +
        'attachments/<date>/ and named in the message. Large files are uploaded with progress and streamed to the ' +
        'node, never held whole in memory.',
      control: { kind: 'number', min: 0.1, max: ATTACHMENT_FILE_MAX_MB },
      unit: 'MB',
      effect: 'immediate',
    },
    'attachments.total_max_mb': {
      scope: 'project',
      label: 'All attachments of a message',
      description:
        'Upper limit for the attachments of one message together; a message above it is refused before anything is ' +
        'stored.',
      control: { kind: 'number', min: 0.1, max: ATTACHMENT_TOTAL_MAX_MB },
      unit: 'MB',
      effect: 'immediate',
    },
    'attachments.file_types': {
      scope: 'project',
      label: 'Accepted file types',
      description:
        'Mime patterns of files you may attach, e.g. text/*, application/pdf, application/zip; */* accepts any ' +
        'file. Text files are redacted with the log redaction rules before they are saved or sent.',
      control: chips(),
      effect: 'immediate',
    },
  }),

  ...group('retention', {
    'project_files.max_gb': {
      scope: 'project',
      label: 'Project files: largest total',
      description:
        "How much a project's files (Settings › Files) may take on the master's disk; equal files count once. An " +
        'upload that would pass it is refused before anything is sent.',
      control: { kind: 'number', min: 0.1, max: 100_000 },
      unit: 'GB',
      effect: 'immediate',
      related: ['project_files.min_free_gb'],
    },
    'project_files.min_free_gb': {
      scope: 'master',
      label: 'Project files: keep free',
      description:
        "Free disk space that uploads of project files leave on the master, and a run's transfer of them on its " +
        'node. A transfer that would go below it is refused.',
      control: { kind: 'number', min: 0, max: 10_000 },
      unit: 'GB',
      effect: 'immediate',
      related: ['project_files.max_gb'],
    },
    'history.retention_days.*': {
      scope: 'master',
      subgroup: 'retention',
      label: 'Keep {1} history',
      description:
        'Days to keep old versions of {1} records; the cleanup job deletes older ones. Empty = keep all history.',
      control: days,
      effect: 'immediate',
      unit: 'days',
      nullLabel: 'keep all',
      risk: 'careful',
    },
    'activity.retention_days': {
      scope: 'master',
      subgroup: 'retention',
      label: 'Keep activity log',
      description:
        'Days to keep activity log entries (the events behind Activity, run and task timelines and the audit log); ' +
        'the cleanup job deletes older ones, except the messages of a conversation whose transcript is kept. ' +
        'Empty = keep the whole log.',
      control: days,
      effect: 'immediate',
      unit: 'days',
      nullLabel: 'keep all',
      risk: 'careful',
    },
    'memory.fact_review_days': {
      scope: 'project',
      subgroup: 'retention',
      label: 'Review facts after',
      description:
        'Days after which a memory fact nobody confirmed goes stale (out of run prompts, still searchable); a run, ' +
        'controller or you confirm it to keep it current. Facts with an expiry or marked keep are exempt. The ' +
        'project gets a weekly notice of the facts due. Empty = facts never age.',
      control: days,
      effect: 'immediate',
      unit: 'days',
      nullLabel: 'never',
      risk: 'careful',
    },
    'memory.controller_summaries': {
      scope: 'project',
      subgroup: 'retention',
      label: 'Controller summaries kept',
      description:
        'How many controller session summaries of a project stay current in memory, newest first; older ones go ' +
        'stale (out of prompts, still searchable) and are deleted with the other retired entries.',
      control: num(1, 1000),
      effect: 'immediate',
      unit: 'summaries',
      risk: 'careful',
    },
    'memory.retired_delete_days': {
      scope: 'project',
      subgroup: 'retention',
      label: 'Delete retired memory after',
      description:
        'Days after which superseded and stale memory entries are deleted for good (counted from when they were ' +
        'retired; each cleanup is logged in the activity log). Current entries are never deleted. Empty = keep them.',
      control: days,
      effect: 'immediate',
      unit: 'days',
      nullLabel: 'keep all',
      risk: 'careful',
    },
    'trash.retention_days': {
      scope: 'master',
      subgroup: 'retention',
      label: 'Keep deleted projects',
      description: 'Days a deleted project stays restorable before it is purged for good.',
      control: days,
      effect: 'immediate',
      unit: 'days',
      risk: 'careful',
    },
    'transcripts.keep_per_mode': {
      scope: 'master',
      subgroup: 'retention',
      label: 'Keep transcripts per mode',
      description:
        'Finished runs whose transcripts are kept per mode in each project (the newest ones); the cleanup job ' +
        'deletes older transcripts and their provider session files. Runs linked to an open task and live ' +
        'sessions are always kept. Empty = keep all.',
      control: num(1, 10000),
      effect: 'immediate',
      nullLabel: 'keep all',
      risk: 'careful',
    },
    'backups.interval_hours': {
      scope: 'master',
      subgroup: 'backups',
      label: 'Back up every',
      description:
        'Hours between scheduled backups of the master (database, vault key, internal TLS, built-in git repos, ' +
        'artifacts, transcripts). Empty = no scheduled backups; `vibem backup` still takes one.',
      control: hours,
      effect: 'immediate',
      unit: 'h',
      nullLabel: 'never',
      risk: 'careful',
    },
    'backups.keep': {
      scope: 'master',
      subgroup: 'backups',
      label: 'Backups kept',
      description:
        'The newest backups that are kept; older ones are deleted after each successful backup. Backups of chosen ' +
        'parts are counted apart, as many again, so they never push out the scheduled ones.',
      control: num(1, 365),
      effect: 'immediate',
      risk: 'careful',
    },
    'backups.path': {
      scope: 'master',
      subgroup: 'backups',
      label: 'Backup directory',
      description:
        'Absolute directory, as the master sees it, where backups are written — mount another disk there for a ' +
        'copy that survives the data volume. Empty = <data dir>/backups.',
      control: text,
      effect: 'immediate',
      nullLabel: '<data dir>/backups',
      risk: 'careful',
    },
    'backups.transcripts': {
      scope: 'master',
      subgroup: 'backups',
      label: 'Back up transcripts',
      description: 'Include run transcripts in backups (they can be large on busy masters).',
      control: sw,
      effect: 'immediate',
    },
    'backups.registry': {
      scope: 'master',
      subgroup: 'backups',
      label: 'Back up registry images',
      description:
        "Include the built-in container registry's images. They are large and can be rebuilt, so this is off.",
      control: sw,
      effect: 'immediate',
    },
    'backups.project_files': {
      scope: 'master',
      subgroup: 'backups',
      label: 'Back up project files',
      description:
        "Include the projects' files (large files outside git). Every backup kept holds its own copy, so this is off: " +
        'after a restore without them they must be added again.',
      control: sw,
      effect: 'immediate',
    },
    'backups.parts': {
      scope: 'master',
      subgroup: 'backups',
      label: 'Parts of scheduled backups',
      description:
        'What scheduled backups (and Back up now without a choice) hold. Empty = everything, transcripts, the ' +
        'registry and project files by their switches. A backup with the vault key opens every secret in it.',
      control: chips(BACKUP_PARTS, {
        database: 'Database',
        vault_key: 'Vault key',
        tls: 'Internal TLS',
        git: 'Built-in git repos',
        artifacts: 'Artifacts',
        transcripts: 'Transcripts',
        registry: 'Registry images',
        node: 'Node settings',
        project_files: 'Project files',
      }),
      effect: 'immediate',
      nullLabel: 'everything',
    },
    'whats_new.smoke_check': {
      scope: 'master',
      subgroup: 'updates',
      label: 'Smoke check after an update',
      description:
        'After each master update, load the key pages (/, Inbox, Projects, Settings and their scripts) and the API ' +
        "health and version once. The result shows under What's new and in the update's inbox item; a failure " +
        'opens a health item. Master-wide: only the global value counts.',
      control: sw,
      effect: 'immediate',
    },
    'updates.check': {
      scope: 'master',
      subgroup: 'updates',
      label: 'Check for VibeMachine updates',
      description:
        'Look for a newer VibeMachine release on GHCR (ghcr.io/vibemachine-hq/vibemachine) and read its release notes ' +
        'from GitHub, without a token. A new one shows here and in the Updates inbox item; nothing is installed by ' +
        'itself. Master-wide: only the global value counts.',
      control: sw,
      effect: 'immediate',
    },
    'updates.channel': {
      scope: 'master',
      subgroup: 'updates',
      label: 'Update channel',
      description:
        'stable: only releases (vX.Y.Z). prerelease: also release candidates (vX.Y.Z-rc.N) and the nightly ' +
        'pre-release (develop once its nightly full test run passed and it reached main); never older than the ' +
        'newest release. main is the old name of prerelease.',
      // Short names: the switcher keeps one 32 px line (VM-249); the description says what each channel offers.
      control: sel(['stable', 'prerelease'], { stable: 'Stable', prerelease: 'Pre-release' }),
      effect: 'immediate',
      risk: 'careful',
    },
    'updates.interval_hours': {
      scope: 'master',
      subgroup: 'updates',
      label: 'Check every',
      description: 'Hours between update checks (1–168). "Check now" in Settings › Updates & backups checks at once.',
      control: hours,
      effect: 'immediate',
      unit: 'h',
    },
    'updates.command': {
      scope: 'master',
      subgroup: 'updates',
      label: 'Update command',
      description:
        'The command the update notice shows to install a new release (Settings › Updates & backups, the Updates ' +
        'inbox item); {tag} stands for its image tag, e.g. deploy.sh --tag {tag}. Empty: the install.sh --update ' +
        'line on an install.sh install. The master never installs a release by itself.',
      control: text,
      effect: 'immediate',
      nullLabel: 'install.sh line',
    },
    'updates.skipped_version': {
      scope: 'master',
      subgroup: 'updates',
      label: 'Skipped version',
      description:
        'A VibeMachine release you skipped (Skip this version on the update notice or the Updates inbox item): it ' +
        'shows no notice and no inbox item; a newer release does again. Updating to it clears it. Empty: none skipped.',
      control: text,
      effect: 'immediate',
      nullLabel: 'none',
    },
    'workshop.sleep_after_days': {
      scope: 'project',
      subgroup: 'retention',
      label: 'Workshop sleeps after',
      description: 'Days without a run or message before a workshop goes dormant and its sessions end. Empty = never.',
      control: days,
      effect: 'immediate',
      unit: 'days',
      nullLabel: 'never',
    },
    'workshop.archive_after_days': {
      scope: 'project',
      subgroup: 'retention',
      label: 'Archive dormant workshops after',
      description: 'Days a workshop stays dormant before it is archived. Empty = never archive.',
      control: days,
      effect: 'immediate',
      unit: 'days',
      nullLabel: 'never',
    },
  }),

  ...group('advanced', {
    'placement.memory_mode': {
      scope: 'project',
      label: 'Memory counting for placement',
      description:
        'How placement counts the memory of a node’s active runs. reserved = their memory requests (a node takes as ' +
        'many runs as their requests fit). used = their recent peak use plus headroom, so more runs fit while they ' +
        'use less than they reserve; runs not measured yet count their request, every run keeps its memory limit, ' +
        'and a node with a recent OOM kill counts reserved again for a while. A node can override it (node setting ' +
        'placement.memory_mode).',
      control: sel(['reserved', 'used']),
      related: [
        'placement.memory_headroom_pct',
        'placement.memory_floor_mb',
        'placement.memory_window_min',
        'placement.memory_oom_fallback_min',
        'placement.memory_swap_max_pct',
        'placement.memory_psi_max',
      ],
    },
    'placement.memory_headroom_pct': {
      scope: 'project',
      label: 'Headroom on used memory',
      description: 'In used mode a run counts its peak use over the window plus this share.',
      control: num(0, 500),
      unit: '%',
    },
    'placement.memory_floor_mb': {
      scope: 'project',
      label: 'Least memory counted per run',
      description: 'In used mode a measured run counts at least this much, however little it uses.',
      control: num(64, 65536),
      unit: 'MB',
    },
    'placement.memory_window_min': {
      scope: 'project',
      label: 'Peak window',
      description:
        'In used mode a run counts its highest use over this many minutes, not its last sample, so a run between two ' +
        'builds is not counted as small.',
      control: num(1, 120),
      unit: 'minutes',
    },
    'placement.memory_oom_fallback_min': {
      scope: 'project',
      label: 'Reserved after an OOM kill',
      description:
        'After a run on a node was killed for memory (or lost a process to the OOM killer), the node counts reserved ' +
        'memory for this many minutes even in used mode. 0 = no fallback.',
      control: num(0, 1440),
      unit: 'minutes',
    },
    'placement.memory_swap_max_pct': {
      scope: 'project',
      label: 'Swap pressure limit',
      description:
        'In used mode a node whose swap is more than this share used takes no new run (it is under memory pressure).',
      control: num(1, 100),
      unit: '%',
    },
    'placement.memory_psi_max': {
      scope: 'project',
      label: 'Memory PSI limit',
      description:
        'In used mode a node whose kernel reports memory pressure above this share takes no new run: the time all ' +
        'its busy processes stalled waiting for memory over the last 10 s (PSI full avg10). Nodes without PSI are ' +
        'not checked.',
      control: num(1, 100),
      unit: '%',
    },
    'permissions_until.*': {
      scope: 'project',
      label: 'Permission expiry of {1}',
      description:
        'When keys of this role’s permissions in the same layer expire: the key stops counting at that time and is ' +
        'removed, audited. Set it with vibem permissions set … --for 2h or --until <time>. Only you can change it.',
      control: json,
      effect: 'immediate',
      risk: 'dangerous',
      example: '{"nodes.host_exec": "2026-12-07T10:00:00Z"}',
    },
    'vibem_mcp.tools.*': {
      scope: 'project',
      masterOnlyFor: ['global_controller'],
      label: 'VibeMachine tools ({1})',
      description:
        'Tool groups (tasks, inbox, memory, …) or single tool names the built-in vibem MCP server offers in {1} ' +
        'sessions. Empty = every tool the session is allowed to call.',
      control: chips(),
    },
    'doctor.interval_hours': {
      scope: 'master',
      label: 'Self-test every',
      description:
        'Hours between scheduled self-tests of the master and every node (Settings → Diagnostics); it also runs ' +
        'once after each upgrade. Failing checks create an inbox item.',
      control: hours,
      effect: 'immediate',
      unit: 'h',
    },
    'db_health.growth_mb_per_day': {
      scope: 'master',
      label: 'Database growth alert (MiB per day)',
      description:
        "An inbox item opens when the master's database file grows faster than this over the last 24 hours (Settings " +
        '→ Diagnostics → Database statistics shows what grows). Master-wide. Empty = off.',
      control: num(1),
      effect: 'immediate',
      unit: 'MiB/day',
      nullLabel: 'off',
    },
    'db_health.wal_mb': {
      scope: 'master',
      label: 'Database WAL alert (MiB)',
      description:
        "An inbox item opens when the database's write-ahead log stays larger than this — a long reader keeps it " +
        'from being checkpointed. Master-wide. Empty = off.',
      control: num(1),
      effect: 'immediate',
      unit: 'MiB',
      nullLabel: 'off',
    },
    'db_health.write_p95_ms': {
      scope: 'master',
      label: 'Slow database writes alert (ms)',
      description:
        'An inbox item opens when the 95th percentile of write transactions in a minute stays above this. ' +
        'Master-wide. Empty = off.',
      control: num(1),
      effect: 'immediate',
      unit: 'ms',
      nullLabel: 'off',
    },
    'db_health.lock_failures': {
      scope: 'master',
      label: 'Database lock failures alert (per minute)',
      description:
        'An inbox item opens when more writes than this fail on a busy (locked) database in a minute; 0 = any ' +
        'failure. Master-wide. Empty = off.',
      control: num(0),
      effect: 'immediate',
      nullLabel: 'off',
    },
    'db_health.samples': {
      scope: 'master',
      label: 'Database alerts after samples in a row',
      description:
        'How many one-minute samples in a row must be over a database threshold before its item opens, and under ' +
        'it before the item resolves — higher ignores short spikes.',
      control: num(1, 120),
      effect: 'immediate',
    },
    'doctor.watch.tick_minutes': {
      scope: 'master',
      label: 'Health watch every',
      description:
        'Minutes between the quick health checks (disks, backups, nodes, accounts, git providers, outbox, ' +
        'automations) that open and resolve "system health" inbox items by themselves. 0 = off; the full self-test ' +
        'still runs on its schedule.',
      control: num(0),
      effect: 'immediate',
      unit: 'min',
    },
    'doctor.watch.fail_after': {
      scope: 'master',
      label: 'Health item after bad checks in a row',
      description:
        'How many quick checks in a row must fail or warn before an inbox item opens — higher ignores short blips.',
      control: num(1),
      effect: 'immediate',
    },
    'doctor.watch.recover_after': {
      scope: 'master',
      label: 'Resolve after good checks in a row',
      description:
        'How many quick checks in a row must pass before an open health item resolves itself — higher avoids ' +
        'items that flap open and closed.',
      control: num(1),
      effect: 'immediate',
    },
    'context.dynamic_budget_tokens': {
      scope: 'project',
      label: 'Dynamic context budget',
      description:
        'Tokens of project context (tasks, memory, handoffs) added to each run’s prompt. More context helps the ' +
        'agent orient but costs on every run.',
      control: { kind: 'slider', min: 1000, max: 50_000, step: 500 },
      unit: 'tokens',
    },
    'context.repo_map_tokens': {
      scope: 'project',
      label: 'Repo map budget',
      description:
        'Tokens of repository map (file tree and top-level symbols) the node adds to the prompt after checkout. ' +
        '0 = off.',
      control: { kind: 'slider', min: 0, max: 50_000, step: 500 },
      unit: 'tokens',
    },
    'context.code_search_tokens': {
      scope: 'project',
      label: 'Code search budget',
      description: 'Tokens of git grep hits for the task’s terms the node adds to the prompt after checkout. 0 = off.',
      control: { kind: 'slider', min: 0, max: 50_000, step: 500 },
      unit: 'tokens',
    },
    'preview.ports': {
      scope: 'project',
      label: 'Preview ports',
      description:
        'Ports inside a run you may open through the preview tunnel, e.g. a dev server on 5173. Other ports stay ' +
        'closed.',
      control: chips(),
      feature: true,
      example: '5173',
    },
    'preview.host': {
      scope: 'master',
      label: 'Preview host',
      description:
        'Domain for per-run preview origins (<run>-<port>.<host>) pointing at the master via a wildcard DNS record; ' +
        'off = path-based previews only. Empty = VIBEM_PREVIEW_HOST or <master ip>.sslip.io.',
      control: text,
      effect: 'immediate',
      nullLabel: 'automatic',
    },
    'git.poll_minutes': {
      scope: 'master',
      label: 'Poll remotes every',
      description:
        'Minutes between checks of generic git remotes for pushes made outside VibeMachine, and between syncs of pull ' +
        'requests, issues and CI checks of merge branches with the git provider (repos with pull-request integration ' +
        'or issue sync; CI checks on GitHub only). 0 = never poll.',
      control: minutes,
      effect: 'immediate',
      unit: 'min',
    },
    'integrations.health_minutes': {
      scope: 'master',
      label: 'Check integrations every',
      description:
        'Minutes between health checks of enabled integrations (the cheapest authenticated call of each). One failure ' +
        'marks it degraded, two in a row failing with an inbox item; the next success clears it. 0 = never check.',
      control: minutes,
      effect: 'immediate',
      unit: 'min',
    },
    'integrations.poll_seconds': {
      scope: 'master',
      label: 'Poll git integrations every',
      description:
        'Seconds between polls of git integrations whose webhooks do not reach this master (events auto or poll). ' +
        'Polls use conditional requests and stay inside the API rate limit; an integration can set its own ' +
        'poll_seconds. 0 = never poll.',
      control: num(0, 86400),
      effect: 'immediate',
      unit: 's',
    },
    'integrations.secret_cache_seconds': {
      scope: 'master',
      label: 'Cache external secrets for',
      description:
        'Seconds a secret read from a secrets integration (HashiCorp Vault) is kept in memory. A value rotated in ' +
        'Vault is picked up within this time; when Vault is down, uses fail with a clear error after it. 0 = read on every use.',
      control: num(0, 3600),
      effect: 'immediate',
      unit: 's',
    },
    'integrations.roles.repo_host': {
      scope: 'project',
      label: 'Repo host',
      description:
        'The git integration that hosts new repos of the project (kind git). An existing project moves with vibem project move-git once its repos are on the new host. Only enabled integrations of that kind allowed for the project. Only you can change it.',
      control: text,
      effect: 'immediate',
      nullLabel: 'not set',
    },
    'integrations.roles.registry': {
      scope: 'project',
      label: 'Container registry',
      description:
        'The registry integration for images projects build (run and deploy images; kind registry): builtin = the ' +
        "master's own registry (the default), a Gitea provider's Packages, or any OCI registry row (GHCR, Docker Hub, " +
        'Harbor, GitLab, …); its URL, namespace and credentials live on the row. Empty = none: each node keeps the ' +
        'images it builds. Only enabled integrations of that kind allowed for the project. Settings › Registry has a ' +
        'Test. Only you can change it.',
      control: text,
      effect: 'next_run',
      risk: 'careful',
      nullLabel: 'none (each node keeps its images)',
    },
    'integrations.roles.issue_sources': {
      scope: 'project',
      label: 'Issue sources',
      description:
        'Tracker integrations whose issues become tasks (kind tracker); each repo still opts in. Only enabled integrations of that kind allowed for the project. Only you can change it.',
      control: chips(),
      effect: 'immediate',
    },
    'integrations.roles.notify': {
      scope: 'project',
      label: 'Notification channels (integrations)',
      description:
        'Notification integrations the owner is notified through (kind notify): setting it sets Notification channels to them (an added integration also joins every event already routed somewhere); per-event routing stays in Notifications. Only enabled integrations of that kind allowed for the project. Only you can change it.',
      control: chips(),
      effect: 'immediate',
    },
    'integrations.roles.deploy': {
      scope: 'project',
      label: 'Deploy target',
      description:
        'Default deploy integration (kind deploy) offered to new pipeline steps. Empty = none. Only enabled integrations of that kind allowed for the project. Only you can change it.',
      control: text,
      effect: 'immediate',
      nullLabel: 'not set',
    },
    'integrations.issue_intake.rules': {
      scope: 'project',
      label: 'Issue intake rules',
      description:
        'Which new issues of synced repos become tasks. The rules are tried from the top: the first that matches ' +
        'decides, and an issue no rule matches is ignored. A rule says who filed the issue and what happens: a task ' +
        'at once, an inbox card that asks you first (create it, merge it into a task or decline), or nothing. As JSON a ' +
        'rule can also be limited to labels, repos and a number of merged pull requests (min_merged_prs). Default: ' +
        'issues of you and collaborators get a backlog task, all others a card. Only you can change it.',
      control: { kind: 'intake_rules' },
      effect: 'immediate',
    },
    'integrations.issue_intake.rate_limit_per_day': {
      scope: 'project',
      label: 'Issues per author a day',
      description:
        'Issues one author may file a day before intake gets stricter: an auto rule asks first, a confirm rule ' +
        'ignores the issue. 0 = no limit. Only you can change it.',
      control: num(0, 1000),
      effect: 'immediate',
    },
    'integrations.issue_intake.comment_task_key': {
      scope: 'project',
      label: 'Comment the task key on issues',
      description: 'When an issue becomes a task, comment its key on the issue. Only you can change it.',
      control: sw,
      effect: 'immediate',
    },
    'integrations.issue_intake.close_on_done': {
      scope: 'project',
      label: 'Close issues when their task is done',
      description:
        'Close a synced issue with a comment when its task is done or cancelled. Off = only the comment. Only you can change it.',
      control: sw,
      effect: 'immediate',
    },
    'git.push_max_blob_mb': {
      scope: 'project',
      label: 'Agent push blob limit',
      description:
        'Largest file (MiB) a commit an agent pushes to its run branch through the git proxy may add. Bigger files ' +
        '(core dumps, archives) are refused with the file name; the push of the whole branch is refused.',
      control: num(1, 10240),
      unit: 'MiB',
      effect: 'immediate',
      risk: 'careful',
    },
    'git.push_max_mb': {
      scope: 'project',
      label: 'Agent push size limit',
      description:
        'Largest push (MiB, everything sent at once) the git proxy takes from an agent pushing its run branch. The ' +
        'master holds a push in memory while it checks it.',
      control: num(1, 10240),
      unit: 'MiB',
      effect: 'immediate',
      risk: 'careful',
    },
    'git.proxy_max_active': {
      scope: 'master',
      label: 'Git proxy: operations at once',
      description:
        "Clones, fetches and pushes of runs (pack transfers) the master's git proxy serves at the same time. More " +
        'wait in order. Master-wide: only the global value counts. Packs are streamed, so each costs little master ' +
        'memory, but a push is held in memory while it is checked (up to the push size limit).',
      control: num(1, 256),
      effect: 'immediate',
      risk: 'careful',
      related: ['git.proxy_max_queued', 'git.proxy_queue_wait_s', 'git.proxy_op_timeout_min'],
    },
    'git.proxy_max_queued': {
      scope: 'master',
      label: 'Git proxy: operations waiting',
      description:
        'Git operations that may wait for a free slot. Beyond that the proxy refuses at once and git shows "VibeMachine ' +
        'git proxy is busy". Master-wide.',
      control: num(0, 10000),
      effect: 'immediate',
      risk: 'careful',
    },
    'git.proxy_queue_wait_s': {
      scope: 'master',
      label: 'Git proxy: longest wait',
      description:
        'Seconds a git operation may wait for a free slot before it is refused with the busy message. Master-wide.',
      control: num(1, 86400),
      unit: 's',
      effect: 'immediate',
      risk: 'careful',
    },
    'git.proxy_op_timeout_min': {
      scope: 'master',
      label: 'Git proxy: longest operation',
      description:
        'Minutes one clone, fetch or push through the git proxy may take; then the proxy ends it and frees its slot. ' +
        'Master-wide.',
      control: num(1, 1440),
      unit: 'min',
      effect: 'immediate',
      risk: 'careful',
    },
    'git.identity.name': {
      scope: 'project',
      label: 'Commit author name',
      description:
        'Name VibeMachine commits with, as author and committer: run commits, workshop auto-commits, platform merges, ' +
        'config sync, memory export and folder import. A project setting overrides it. Runs and merges started ' +
        'before a change keep the old name.',
      control: text,
      example: 'VibeMachine agent',
      related: ['git.identity.email'],
    },
    'git.identity.email': {
      scope: 'project',
      label: 'Commit author e-mail',
      description:
        'E-mail address VibeMachine commits with, next to the author name. Use an address your git host links to an ' +
        'account to show the commits under it; the .invalid default links to none.',
      control: text,
      example: 'agent@example.com',
      related: ['git.identity.name'],
    },
    'mirrors.max_blob_mb': {
      scope: 'project',
      label: 'Mirror push blob limit',
      description:
        'Largest file (MiB) a commit pushed to a public mirror may add. Every mirror push first scans the commits the ' +
        'mirror does not have yet (gitleaks, this limit, the denied paths); a finding blocks the push and opens an ' +
        'inbox item. Git LFS files may be larger: up to this size their contents are scanned for secrets, larger ones ' +
        'are not.',
      control: num(1, 10240),
      unit: 'MiB',
      effect: 'immediate',
      risk: 'careful',
    },
    'mirrors.denied_paths': {
      scope: 'project',
      label: 'Paths never pushed to mirrors',
      description:
        'Glob patterns of files a commit pushed to a public mirror may not add, e.g. core.[0-9]* (core dumps), *.pem, ' +
        '.env. A pattern without / matches the file name anywhere; * stays within one directory, ** crosses them.',
      control: chips(),
      example: '*.key',
      effect: 'immediate',
      risk: 'careful',
    },
    'mirrors.scan_allow': {
      scope: 'project',
      label: 'Accepted mirror scan findings',
      description:
        'Findings of the mirror push scan you marked as false positives (the inbox item\'s "Mark false positive" ' +
        'adds them): <commit>:<file>:<rule>[:<line>], the commit may be * for any commit. A .gitleaksignore in the ' +
        'repo works too.',
      control: chips(),
      effect: 'immediate',
      risk: 'dangerous',
    },
    'config_sync.enabled': {
      scope: 'project',
      label: 'Config as code',
      description:
        'Two-way sync of this project’s settings and automations with .vibemachine/project.yaml in ' +
        'the workspace repo: edits pushed to the file are applied as new versions, changes made here are committed ' +
        'by VibeMachine; edits on both sides at once become an inbox item. Secrets are never written to the file; ' +
        'security settings change only here.',
      control: sw,
      effect: 'immediate',
      related: ['config_sync.milestones'],
    },
    'config_sync.milestones': {
      scope: 'project',
      label: 'Sync milestones too',
      description: 'Also keep the project’s milestones (key, title, acceptance, order) in .vibemachine/project.yaml.',
      control: sw,
      effect: 'immediate',
    },
    'terminal.merge': {
      scope: 'project',
      label: 'Terminal branch on close',
      description:
        'What happens to a workspace terminal’s branch when it closes: auto = leftovers are committed and the ' +
        'branch is merged (conflicts become merge tasks); manual = it is only pushed for you to merge.',
      control: sel(['auto', 'manual']),
      effect: 'immediate',
    },
  }),
};

// ---------------------------------------------------------------------------------------------------------------
// Lookup

function matchPattern(pattern: string[], path: string[]): string[] | null {
  if (pattern.length !== path.length) return null;
  const captured: string[] = [];
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '*') captured.push(path[i] as string);
    else if (pattern[i] !== path[i]) return null;
  }
  return captured;
}

/** Wildcard segments matched by `pattern` in `path`, or null when it does not match. */
export function matchSettingPattern(pattern: string, path: string): string[] | null {
  return matchPattern(pattern.split('.'), path.split('.'));
}

/** `a` is more specific than `b`: the first segment where they differ is literal in `a`. */
function moreSpecific(a: string[], b: string[]): boolean {
  for (let i = 0; i < a.length; i++) {
    const wa = a[i] === '*';
    const wb = b[i] === '*';
    if (wa !== wb) return !wa;
  }
  return false;
}

/** `<group>.default[.<key>]` of a per-mode group (VM-1664). */
function isModeDefaultPath(path: string): boolean {
  return MODE_DEFAULT_GROUPS.some(
    (g) =>
      path.startsWith(`${g.path}.${MODE_DEFAULT_KEY}`) &&
      (path.length === g.path.length + MODE_DEFAULT_KEY.length + 1 ||
        path[g.path.length + MODE_DEFAULT_KEY.length + 1] === '.'),
  );
}

const fill = (s: string, captured: string[]) =>
  s
    .replace(/\{p(\d+)\}/g, (m, n) => {
      const v = captured[Number(n) - 1];
      return v === undefined ? m : providerName(v);
    })
    .replace(/\{(\d+)\}/g, (m, n) => captured[Number(n) - 1] ?? m);

/** The registry pattern that applies to a concrete path (most specific match), or undefined. */
export function settingPattern(path: string): string | undefined {
  const segs = path.split('.');
  let best: string[] | undefined;
  let bestKey: string | undefined;
  for (const key of Object.keys(SETTINGS_META)) {
    const p = key.split('.');
    if (!matchPattern(p, segs)) continue;
    if (!best || moreSpecific(p, best)) {
      best = p;
      bestKey = key;
    }
  }
  return bestKey;
}

const CONTEXT_KIND_WORDS: Readonly<Record<string, string>> = {
  controller: 'project controller',
  global_controller: 'Controller',
};

/** A permission role inside a label (VM-2771): `workshop_chat` → "workshop chats", `global_controller` → "the Controller". */
function roleWords(role: string): string {
  if (role === 'global_controller') return 'the Controller';
  if (role === 'project_controller') return 'the project controller';
  return ROLE_LABELS[role as PermissionRole]?.toLowerCase() ?? role;
}

/** The names of the notification events, as the table in Settings › Notifications shows them (VM-3019). */
export const NOTIFY_EVENT_LABELS: Readonly<Record<NotifyEvent, string>> = {
  inbox_blocking: 'Inbox · blocking or urgent',
  inbox_approval: 'Inbox · approval',
  inbox_question: 'Inbox · question (non-blocking)',
  inbox_assumption: 'Inbox · agent decision',
  run_failed: 'Run failed',
  milestone_done: 'Milestone done',
  account_limit: 'Account login invalid',
  node_offline: 'Node offline',
  health: 'System health',
  digest: 'Morning digest',
};

/** Metadata of a concrete config path with `{n}` placeholders filled in; undefined when no pattern matches. */
export function settingMeta(path: string): SettingMeta | undefined {
  const key = settingPattern(path);
  if (!key) return undefined;
  const meta = SETTINGS_META[key] as SettingMeta;
  const captured = matchSettingPattern(key, path) ?? [];
  // The kinds of session in words (VM-2780): the raw key `global_controller` is the Controller.
  const words = /^(context_limits|vibem_mcp)\./.test(key)
    ? captured.map((c) => CONTEXT_KIND_WORDS[c] ?? c)
    : /^permissions(_until)?\./.test(key)
      ? captured.map(roleWords)
      : key === 'notifications.routes.*'
        ? captured.map((c) => NOTIFY_EVENT_LABELS[c as NotifyEvent] ?? c)
        : captured;
  const control =
    meta.control.kind === 'model' && meta.control.providerPath
      ? { ...meta.control, providerPath: fill(meta.control.providerPath, captured) }
      : meta.control;
  // A per-mode group's default (VM-1664/VM-1682): the mode's entry, worded for every mode.
  if (isModeDefaultPath(path)) {
    return {
      ...meta,
      label: fill(
        meta.label.replace(' per {1} run', ' per run').replace('({1} runs)', '(default)').replace(/\{1\}/g, 'default'),
        captured,
      ),
      description:
        fill(
          meta.description
            .replace(/\{1\} runs?/g, 'runs')
            .replace(/ \{1\}/g, '')
            .replace(/\{1\}/g, 'every'),
          captured,
        ) + ' The default for every mode or kind; one listed with its own value is an exception.',
      control,
      ...(meta.related ? { related: meta.related.map((r) => fill(r, captured)) } : {}),
    };
  }
  return {
    ...meta,
    label: fill(meta.label, words),
    description: fill(meta.description, words),
    control,
    ...(meta.related ? { related: meta.related.map((r) => fill(r, captured)) } : {}),
  };
}

/**
 * Whether a config path works in a project's settings (`project`) or only for the whole master (`master`, VM-2840). A
 * path inside a record (`tools.policy.claude`) follows the record; undefined for a path no setting covers. The web, the
 * API (and with it the CLI) and `docs/CONFIG.md` all read this.
 */
export function settingScope(path: string): SettingScope | undefined {
  const parts = path.split('.');
  for (let i = parts.length; i > 0; i--) {
    const at = parts.slice(0, i).join('.');
    const key = settingPattern(at);
    if (!key) continue;
    const meta = SETTINGS_META[key]!;
    const name = matchSettingPattern(key, at)?.[0];
    return name !== undefined && meta.masterOnlyFor?.includes(name) ? 'master' : meta.scope;
  }
  return undefined;
}

/** Why a project's settings refuse a whole-master key (VM-2840): the API's answer and the note on the project page. */
export const MASTER_ONLY_REASON =
  'works only for the whole master, so a value in a project has no effect; set it in the platform settings';

/** A project layer without its whole-master keys, and the paths left out (VM-2840: templates). */
export function withoutMasterOnly(
  layer: Record<string, unknown>,
  path = '',
): { layer: Record<string, unknown>; dropped: string[] } {
  const out: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [k, v] of Object.entries(layer)) {
    const p = path ? `${path}.${k}` : k;
    if (settingScope(p) === 'master') dropped.push(p);
    else if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      const inner = withoutMasterOnly(v as Record<string, unknown>, p);
      dropped.push(...inner.dropped);
      if (inner.dropped.length === 0 || Object.keys(inner.layer).length > 0) out[k] = inner.layer;
    } else out[k] = v;
  }
  return { layer: out, dropped };
}

// ---------------------------------------------------------------------------------------------------------------
// Leaf walker and index

export interface ConfigLeaf {
  path: string;
  schema: z.ZodType;
}

/** Every leaf of a zod object schema as dotted paths (objects recurse; records, arrays and scalars are leaves). */
export function configLeaves(schema: z.ZodType = ConfigSchema, prefix = ''): ConfigLeaf[] {
  if (schema instanceof z.ZodObject) {
    return Object.entries(schema.shape as Record<string, z.ZodType>).flatMap(([k, v]) =>
      configLeaves(v, prefix ? `${prefix}.${k}` : k),
    );
  }
  return [{ path: prefix, schema }];
}

/** Value at a dotted path of a nested object (undefined when absent). */
export function valueAtPath(doc: unknown, path: string): unknown {
  let cur: unknown = doc;
  for (const k of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

export interface SettingIndexEntry {
  path: string;
  meta: SettingMeta;
  default: unknown;
}

const FALLBACK_META: Omit<SettingMeta, 'label'> = {
  description: '',
  group: 'advanced',
  basic: false,
  scope: 'project',
  effect: 'next_run',
  risk: 'normal',
  control: json,
};

let indexCache: SettingIndexEntry[] | undefined;

/**
 * Every leaf config path with its metadata and default, in schema order. A path without metadata (the test forbids
 * that) gets a bare Advanced entry labelled with the path.
 */
export function settingsIndex(): readonly SettingIndexEntry[] {
  indexCache ??= configLeaves().map(({ path }) => ({
    path,
    meta: settingMeta(path) ?? { ...FALLBACK_META, label: path },
    default: valueAtPath(DEFAULT_CONFIG, path),
  }));
  return indexCache;
}

/** Providers selectable in a `provider` control (`none` added when `allowNone`). */
export function providerOptions(control: Extract<SettingControl, { kind: 'provider' }>): readonly string[] {
  return control.allowNone ? [...PROVIDERS, 'none'] : PROVIDERS;
}
