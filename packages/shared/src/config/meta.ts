/**
 * Setting metadata (task 546): label, description, intent group, Basic/Advanced, effect, risk and control hint for
 * every config key (SPEC §5). The single source of truth the settings UI, search and CLI help read; `meta.test.ts`
 * enforces that every leaf of {@link ConfigSchema} is covered and that controls match the schema types.
 *
 * Keys are path patterns where `*` matches one segment (`modes.*.effort`); the most specific pattern wins (a literal
 * segment beats `*`, compared left to right). `{1}`, `{2}` … in a label, description or `control.providerPath` are
 * replaced with the segments the wildcards matched (`modes.dev.effort` → `{1}` = `dev`).
 */
import { z } from 'zod';
import { ATTACHMENT_IMAGE_TYPES, ATTACHMENT_MAX_FILES, ATTACHMENT_TOTAL_MAX_MB } from '../schemas/attachment.js';
import { PROVIDERS } from '../schemas/common.js';
import { BACKUP_PARTS } from './enums.js';
import {
  ConfigSchema,
  DEFAULT_CONFIG,
  NETWORK_POLICIES,
  NOTIFICATION_CHANNELS,
  ON_LIMIT_POLICIES,
  AUTO_DIAGNOSE_MODES,
  DEV_VERIFICATION,
  ACCOUNT_STRATEGIES,
  PACKAGE_AGENT_POLICIES,
  PROMPT_FORBIDDABLE,
  RUN_AS,
  RUN_RUNTIMES,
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
    description: 'Providers, models and effort per mode, run length, model policy and what the prompts ask for.',
  },
  {
    id: 'cadence',
    title: 'Testing and merging cadence',
    description: 'When test runs happen, whether tasks need a test run to be done, and how stalls are handled.',
  },
  {
    id: 'limits',
    title: 'Limits, accounts and budget',
    description: 'What happens at a usage limit, which accounts are used first, and how much may be spent.',
  },
  {
    id: 'safety',
    title: 'Safety and isolation',
    description: 'Network access, container user and runtime, Docker in runs, approvals, gates and runaway guards.',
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
    description: 'Your timezone, when runs may start, quiet hours and when unanswered inbox items resolve themselves.',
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
    title: 'History and cleanup',
    description: 'How long history, deleted projects and idle workshops are kept, and how the master is backed up.',
  },
  {
    id: 'advanced',
    title: 'Advanced',
    description: 'Prompt context budgets, previews, git polling and other rarely changed internals.',
  },
];

/** Control hint for a setting (the UI picks the widget; e.g. a select with ≤ 4 options may render segmented). */
export type SettingControl =
  | { kind: 'switch' }
  /** `labels`: human names of the values (VM-734: no raw enums in the UI); the value stays the enum. */
  | { kind: 'select'; options: readonly string[]; labels?: Readonly<Record<string, string>> }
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
  /** A provider; `allowNone` adds `none`. */
  | { kind: 'provider'; allowNone?: boolean }
  | { kind: 'effort' }
  | { kind: 'node' }
  /** A configured git provider by name (VM-732: `registry.provider`); `gitea` = Gitea providers only. */
  | { kind: 'git_provider'; gitea?: boolean }
  | { kind: 'project'; /** A list of project slugs (VM-561: controllers.danger_repos). */ multiple?: boolean }
  /** An account name; `multiple` = an ordered list. */
  | { kind: 'account'; multiple?: boolean; /** What an empty list means (VM-503). */ empty?: string }
  | { kind: 'timezone' }
  /** Records and complex values. */
  | { kind: 'json' }
  | { kind: 'text'; multiline?: boolean };

export type SettingControlKind = SettingControl['kind'];

export interface SettingMeta {
  label: string;
  description: string;
  group: SettingGroup;
  /** Shown on the Basic page (the handful most owners change). */
  basic: boolean;
  /** When a change takes effect. */
  effect: 'immediate' | 'next_run' | 'restart';
  /** `dangerous` weakens isolation or can cost money/data; `careful` has notable side effects. */
  risk: 'normal' | 'careful' | 'dangerous';
  control: SettingControl;
  unit?: string;
  example?: string;
  /** Other config paths (concrete or patterns) worth showing next to this one. */
  related?: string[];
  /** What `null` means for a nullable key (e.g. `never`, `off`, `the master host's zone`). */
  nullLabel?: string;
  /**
   * The key whose value a `null` here follows (task VM-406: a per-channel override follows the general switch), so the
   * UI can show the effective state of the default.
   */
  inherits?: string;
}

type Entry = Pick<SettingMeta, 'label' | 'description' | 'control'> & Partial<Omit<SettingMeta, 'group'>>;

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
      label: `${label} per {1} run`,
      description:
        `Runaway guard: the most ${what} a single {1} run may make. Past it further such requests are refused, ` +
        'so a looping or prompt-injected agent cannot flood the project.' +
        (key === 'api_calls'
          ? ' The first call past it stops the run.'
          : ' The run itself goes on (you get a low-urgency notice).'),
      control: num(1),
    };
    out[`guards.controller.${key}`] = {
      label: `${label} per controller session`,
      description:
        `Runaway guard for controller and chat sessions: the most ${what} one session may make before further ` +
        'requests are refused. Higher than for work runs because controllers plan for the whole project.',
      control: num(1),
    };
  }
  return out;
}

/** The registry: path pattern → metadata. */
export const SETTINGS_META: Readonly<Record<string, SettingMeta>> = {
  ...group('agents', {
    'modes.*.provider': {
      label: 'Provider ({1} runs)',
      description:
        'Which agent CLI does {1} runs: claude (Claude Code) or codex (Codex). The model below must belong to this ' +
        'provider; a usage limit may still switch a run to the fallback provider.',
      control: { kind: 'provider' },
      related: ['modes.{1}.model', 'limits.fallback.{1}'],
    },
    'modes.*.model': {
      label: 'Model ({1} runs)',
      description:
        'The model {1} runs use, e.g. claude-opus-5-5 for hard work or claude-sonnet-5-5 to save limits. The model ' +
        'policy and a task’s model override can change it for a single run.',
      control: { kind: 'model', providerPath: 'modes.{1}.provider' },
      basic: true,
      example: 'claude-opus-5-5',
      related: ['modes.{1}.effort', 'model_policy.rules'],
    },
    'modes.*.effort': {
      label: 'Effort ({1} runs)',
      description:
        'How hard the model thinks in {1} runs. Higher effort is slower and uses more of your limits but handles ' +
        'harder tasks; each provider accepts its own subset (Claude low…max, Codex none…ultra).',
      control: { kind: 'effort' },
      basic: true,
      related: ['modes.{1}.model'],
    },
    'modes.*.max_run_minutes': {
      label: 'Run length ({1} runs)',
      description:
        'Longest a {1} run may take. When it is reached the agent is interrupted gracefully (then stopped after two ' +
        'minutes) and the run counts as completed; the next run picks up where it left off. Controller and chat ' +
        'sessions have no time limit: they go idle and resume instead.',
      control: minutes,
      unit: 'min',
    },
    'modes.*.min_minutes_for_new_task': {
      label: 'No new task in the last … ({1} runs)',
      description:
        'A {1} run with fewer minutes than this left before its run length takes no new task: it finishes and hands ' +
        'over the ones it has, so a time-out never cuts off a task without its handoff. At most a quarter of the run ' +
        'length applies; 0 = no such rule.',
      control: minutes,
      unit: 'min',
      related: ['modes.{1}.max_run_minutes'],
    },
    'modes.*.warn_before_minutes': {
      label: 'Time-left warning ({1} runs)',
      description:
        'This many minutes before a {1} run reaches its run length, the agent gets "N minutes left: update the ' +
        'handoffs, start no long steps, finish or hand over" in its live session (Claude; a Codex session cannot take ' +
        'live input, the transcript notes it). At most a quarter of the run length applies; 0 = no warning.',
      control: minutes,
      unit: 'min',
      related: ['modes.{1}.max_run_minutes', 'modes.{1}.min_minutes_for_new_task'],
    },
    'modes.*.enabled': {
      label: 'Run {1} beside the work',
      description:
        'Whether {1} runs start on their own beside the dev/test/merge run when {1} tasks are ready. They take no work ' +
        'slot and never start without such tasks. Off = dev runs take those tasks as before.',
      control: sw,
      related: ['modes.{1}.concurrency', 'modes.{1}.task_types'],
    },
    'modes.*.concurrency': {
      label: 'Parallel {1} runs',
      description: 'How many {1} runs of one project may work at the same time.',
      control: num(1, 8),
    },
    'modes.*.max_tasks': {
      label: 'Tasks per {1} run',
      description: 'How many tasks one {1} run may take before it finishes; the next run takes the rest.',
      control: num(1, 50),
    },
    'modes.*.task_types': {
      label: 'Task types for {1} runs',
      description:
        'Tasks of these types go only to {1} runs while it is on; dev and test runs never take them (a test run may ' +
        'still verify one in review).',
      control: chips(),
    },
    'modes.*.write_paths': {
      label: 'Paths {1} runs may change',
      description:
        'Path globs (repo-relative, ** for any depth) a {1} run may write. A run that changed anything else is ' +
        'refused when it ends: its branch is not merged and the run fails with the paths it touched.',
      control: chips(),
      example: 'docs/proposals/**',
    },
    'modes.design.approval': {
      label: 'Design approval',
      description:
        'Who approves a finished design before its implementation starts. owner = you, from the inbox item with the ' +
        'screenshots (Approve / Request changes); controller = the project controller reviews it against DESIGN.md ' +
        'and may leave it to you; none = the design is done at once (the inbox item is only a record).',
      control: sel(['owner', 'controller', 'none']),
      related: ['modes.design.enabled'],
    },
    'modes.design.variants': {
      label: 'Design variants',
      description:
        'Draw each design several times — e.g. once by Claude and once by Codex — and pick the best one from a single ' +
        'inbox item that shows them side by side. A list of profiles {name?, provider, model?, effort?, accounts?}; ' +
        'empty or one profile = one design run. A design task with the label variants:<n> uses the first n profiles.',
      control: json,
      effect: 'next_run',
      example: '[{"provider":"claude"},{"provider":"codex"}]',
      related: ['modes.design.enabled', 'modes.design.approval', 'limits.accounts.*'],
    },
    'controller.provider': {
      label: 'Controller provider',
      description:
        'Which agent CLI runs the project controller (the planning session you chat with that manages tasks and ' +
        'milestones): claude or codex.',
      control: { kind: 'provider' },
    },
    'controller.model': {
      label: 'Controller model',
      description:
        'The model of the project controller. It plans the roadmap, triages the inbox and answers you, so a strong ' +
        'model pays off; applies from the next controller session.',
      control: { kind: 'model', providerPath: 'controller.provider' },
      basic: true,
      example: 'claude-opus-5-5',
    },
    'controller.effort': {
      label: 'Controller effort',
      description:
        'How hard the controller model thinks. Higher effort gives more careful plans but slower answers and more ' +
        'usage; applies from the next controller session.',
      control: { kind: 'effort' },
      basic: true,
    },
    'controller.refresh_after': {
      label: 'Controller refresh after',
      description:
        'When the controller session is refreshed (it writes a summary and a fresh session continues from it): a ' +
        "share of the model's context window (0.8 = at 80 %, the default), or a number of tokens above 1. Lower " +
        'keeps answers sharp and cheaper, higher keeps more conversation in context. Without a known window 150k.',
      control: { kind: 'slider', min: 0.3, max: 0.95, step: 0.05 },
      unit: 'share',
      related: ['controller.refresh_after_tokens'],
    },
    'controller.refresh_after_tokens': {
      label: 'Controller refresh after (tokens, legacy)',
      description:
        'A fixed context size for the refresh, from before the share setting. Empty (the default) = use the share ' +
        'above; when set it wins.',
      control: num(20_000),
      nullLabel: 'use the share',
      unit: 'tokens',
    },
    'model_policy.rules': {
      label: 'Model policy rules',
      description:
        'Ordered rules that adjust provider, model or effort for one run; the first rule whose conditions all hold ' +
        'wins (modes, providers, task types, labels, attempts, share of the daily budget spent). Defaults raise effort ' +
        'for retries and architecture work and pick a cheaper model for chores and small tasks.',
      control: { kind: 'policy_rules' },
      effect: 'next_run',
      related: ['model_policy.providers', 'budget.daily_usd'],
    },
    'model_policy.providers': {
      label: 'Provider profiles',
      description:
        'Model and effort used when a run switches to another provider, through a fallback or a policy rule that ' +
        'names only a provider, e.g. codex → gpt-6-luna at medium effort.',
      control: json,
      related: ['limits.fallback.*'],
    },
    // The settings list shows the record per key (task VM-100: the model with the provider's searchable picker).
    'model_policy.providers.*.model': {
      label: 'Model when switching to {p1}',
      description:
        'The model a run uses when the policy or a usage-limit fallback switches it to {p1} without naming a model.',
      control: { kind: 'model', providerPath: '{1}' },
      related: ['limits.fallback.*', 'model_policy.rules'],
    },
    'model_policy.providers.*.effort': {
      label: 'Effort when switching to {p1}',
      description: 'The effort of a run switched to {p1} by the policy or a usage-limit fallback.',
      control: { kind: 'effort' },
    },
    'prompt_builder.extra': {
      label: 'Additional instructions (all modes)',
      description:
        'Free text added to the prompt of every run, e.g. project conventions the agents keep missing. Leave empty ' +
        'for none; keep it short, it is sent with every run.',
      control: { kind: 'text', multiline: true },
      nullLabel: 'none',
    },
    'prompt_builder.*.extra': {
      label: 'Additional instructions ({1} runs)',
      description:
        'Free text added only to the prompt of {1} runs, after the instructions for all modes. Leave empty for none.',
      control: { kind: 'text', multiline: true },
      nullLabel: 'none',
    },
    'prompt_builder.*.forbid': {
      label: 'Forbidden actions ({1} runs)',
      description: `Actions the prompt tells {1} runs not to take. ${FORBID_HELP}`,
      control: chips(PROMPT_FORBIDDABLE),
      risk: 'careful',
    },
    'prompt_builder.dev.targeted_tests': {
      label: 'Run targeted tests before commits',
      description:
        'Dev runs run the tests covering their change before each commit. Turning it off makes runs faster but ' +
        'leaves more breakage for test runs to find.',
      control: sw,
    },
    'prompt_builder.dev.verification': {
      label: 'What dev runs verify',
      description:
        'targeted = typecheck, the tests of the files and packages the run touched and lint of the changed files, ' +
        'one test command at a time; full = also the full unit suite once before finishing. Dev runs never run ' +
        'e2e tests: test runs do, including the specs the dev handoffs name.',
      control: sel(DEV_VERIFICATION),
      related: ['prompt_builder.dev.allow_e2e', 'prompt_builder.dev.full_gate'],
    },
    'prompt_builder.dev.allow_e2e': {
      label: 'Allow e2e tests in dev runs',
      description:
        'Off: a dev run container refuses playwright test and cypress run with a message (e2e is the test runs’ ' +
        'job, and several dev runs running it at once starve a small node). On: dev runs may run them.',
      control: sw,
      risk: 'careful',
    },
    'prompt_builder.dev.full_gate': {
      label: 'Full quality gate in dev runs',
      description:
        'When a dev run runs the project’s full quality gate before finishing: always, if_code_changed (skipped ' +
        'for docs-only work) or never (default: left to test runs).',
      control: sel(['always', 'if_code_changed', 'never']),
    },
    'prompt_builder.dev.ui_checks': {
      label: 'Browser checks in dev runs',
      description:
        'changed_pages = dev runs open the pages they changed in a real browser and check them; off = no browser ' +
        'checks in dev runs (test runs may still do them).',
      control: sel(['changed_pages', 'off']),
    },
    'prompt_builder.dev.max_tasks': {
      label: 'Tasks per dev run',
      description:
        'Most tasks a dev run works through before it ends; fewer, fuller runs save start-up overhead. Empty = keep ' +
        'going while there is work and time.',
      control: { kind: 'slider', min: 1, max: 100, step: 1 },
      nullLabel: 'while there is work',
    },
    'prompt_builder.dev.subagents': {
      label: 'Subagents in dev runs',
      description:
        'How many parallel subagents a dev run may use; 0 forbids them. Empty = the prompt does not mention ' +
        'subagents and the agent decides.',
      control: { kind: 'slider', min: 0, max: 8, step: 1 },
      nullLabel: 'not mentioned',
    },
    'prompt_builder.test.max_tasks': {
      label: 'Tasks per test run',
      description: 'Most review tasks one test run verifies, oldest first. The rest wait for the next test run.',
      control: { kind: 'slider', min: 1, max: 100, step: 1 },
    },
    'prompt_builder.merge.max_tasks': {
      label: 'Merge tasks per merge run',
      description:
        'Most merge tasks one merge run takes: it reviews their branches together, plans the order and the conflict ' +
        'strategy, and merges them in one pass. The rest wait for the next merge run.',
      control: { kind: 'slider', min: 1, max: 100, step: 1 },
    },
    'prompt_builder.test.full_suite': {
      label: 'Full test suite',
      description:
        'every_session = each test run runs the full suites; when_review = only when tasks wait in review, ' +
        'otherwise the run explores.',
      control: sel(['every_session', 'when_review']),
    },
    'prompt_builder.test.browser_checks': {
      label: 'Browser checks in test runs',
      description: 'always = test runs check the UI in a real browser; never = they skip browser checks.',
      control: sel(['always', 'never']),
    },
    'prompt_builder.test.may_write_tests': {
      label: 'Test runs may write tests',
      description:
        'Test runs may add or fix tests (never product code). Off = they only run and report, and fixes go to dev ' +
        'runs as tasks.',
      control: sw,
    },
    'prompt_builder.test.focus': {
      label: 'Exploratory testing focus',
      description:
        'Areas test runs should explore beyond the review queue, e.g. "checkout flow" or "mobile layout". Empty = ' +
        'the agent chooses.',
      control: chips(),
      example: 'checkout flow',
    },
    'prompt_builder.merge.ask_owner': {
      label: 'Ask you about merge conflicts',
      description:
        'When a merge run hands a conflict to you: product_decisions = only when the right result is a product ' +
        'choice, always = every non-trivial conflict, never = the agent always resolves it itself.',
      control: sel(['product_decisions', 'always', 'never']),
    },
  }),

  ...group('cadence', {
    'alternation.test_every_runs': {
      label: 'Test run every N dev runs',
      description:
        'Count trigger: start a test run after this many dev runs even while dev work waits. Empty (the default) = ' +
        'off; test runs then follow the review queue size and the time limit below.',
      control: num(1),
      nullLabel: 'off',
      related: ['alternation.test_review_threshold', 'alternation.test_max_hours'],
    },
    'alternation.test_max_hours': {
      label: 'Test at least every',
      description:
        'Start a test run when this many hours have passed since the last one and there was dev work since, so ' +
        'changes do not stay unverified for long.',
      control: hours,
      unit: 'h',
    },
    'alternation.test_review_threshold': {
      label: 'Test when this many tasks wait in review',
      description:
        'Start a test run as soon as this many tasks wait in review. Lower = faster feedback with more, smaller ' +
        'test runs; higher = fewer, fuller test runs. A test run also starts when no dev work is left.',
      control: { kind: 'slider', min: 1, max: 50, step: 1 },
      basic: true,
      unit: 'tasks',
      related: ['alternation.review_gate'],
    },
    'alternation.review_gate': {
      label: 'Stop dev runs at a full review queue',
      description:
        'On = once that many tasks wait in review, a dev run finishes its current task and ends instead of taking ' +
        'the next one, so the test run comes sooner. Off = dev runs (main stream and lanes) keep taking tasks; the ' +
        'threshold still makes the next work run a test run.',
      control: sw,
      basic: true,
      related: ['alternation.test_review_threshold'],
    },
    'retrospective.every_tasks': {
      label: 'Retrospective every N done tasks',
      description:
        'After this many tasks reached done since the previous retrospective, a research task looks at the ' +
        "period's rejected tasks, retries and failed runs, finds recurring causes and files proposals (tasks " +
        'labelled retro-proposal, rule and prompt changes as controller requests). Each retrospective is one ' +
        'research run. Empty (the default) = off.',
      control: { kind: 'number', min: 5, max: 1000, initial: 25 },
      nullLabel: 'off',
      unit: 'tasks',
    },
    require_test_verification: {
      label: 'Tasks need a test run to be done',
      description:
        'On = a dev run moves a finished task to review and only a passing test run marks it done. Off = dev runs ' +
        'mark tasks done themselves (faster, less verified).',
      control: sw,
      risk: 'careful',
    },
    'review.stale_after_hours': {
      label: 'Tell me when a task is stuck in review',
      description:
        'A task that waits in review longer than this, or that two test runs looked at without verifying or ' +
        'rejecting it, raises one low-urgency inbox item "Stuck in review" with its last handoff. Empty = off.',
      control: hours,
      unit: 'h',
      nullLabel: 'off',
    },
    'duplicates.enabled': {
      label: 'Catch duplicate tasks',
      description:
        'On = every task created through the API, CLI or MCP is compared with the open tasks of its project (same ' +
        'title, or similar title and description; plain text comparison, no AI). A run gets "duplicate of <key>" ' +
        'and no new task; you and controllers get the candidates and confirm with --allow-duplicate.',
      control: sw,
      related: ['duplicates.threshold', 'duplicates.window_minutes'],
    },
    'duplicates.threshold': {
      label: 'Similarity that counts as a duplicate',
      description:
        'How alike a new task must be to an open one (0.5–1; 1 = practically the same text). Lower catches more ' +
        'rephrased duplicates and warns more often. Empty = only exactly the same title (ignoring case and ' +
        'punctuation).',
      control: { kind: 'slider', min: 0.5, max: 1, step: 0.05 },
      nullLabel: 'exact title only',
      related: ['duplicates.enabled'],
    },
    'duplicates.window_minutes': {
      label: 'Repeated creates from one run return the first task within',
      description:
        'A run creating a task with the same title again within this time (e.g. a retried command) gets the task it ' +
        'already created instead of an error. 0 = off.',
      control: minutes,
      unit: 'min',
      related: ['duplicates.enabled'],
    },
    'review.complete_parent_on': {
      label: 'Complete a parent task when its subtasks are',
      description:
        'A task split into subtasks is a container: runs work on the subtasks and skip it. done = it completes once ' +
        'every subtask is done (or goes to review when it has acceptance criteria of its own); review = it goes to ' +
        'review as soon as every subtask waits in review, so one test run verifies them together.',
      control: sel(['done', 'review']),
    },
    'runs.leftover_grace_minutes': {
      label: 'Stop leftover background commands after',
      description:
        'A work run whose agent finished (its final result, nothing left to wait for) but whose session does not exit ' +
        'because background commands it started still run (a polling loop, a server) is stopped this long after its ' +
        'final result: the leftovers are killed, the kill is noted in the run log and the run ends normally (push, ' +
        'merge).',
      control: minutes,
      unit: 'min',
      effect: 'next_run',
    },
    'runs.background_hold_minutes': {
      label: 'Wait for background jobs',
      description:
        'When a work run ends its turn while a background job it started (a gate in the background, Monitor) is still ' +
        'running, the session stays open at most this long for the job to finish and the agent to look at it. A job ' +
        'that already finished, or a run that wrote its summary, ends the run at once. 0 = never wait.',
      control: minutes,
      unit: 'min',
      effect: 'next_run',
    },
    'sessions.auto_sleep_minutes.controller': {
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
      label: 'Chat sleeps after',
      description:
        'Minutes after the last answered message before a chat session sleeps: its container goes and frees the ' +
        "node, the session is kept and the next message wakes it with its context. The provider's prompt cache is cold " +
        'after a long sleep, so the first turn costs more. 0 = never; at least 5.',
      control: minutes,
      unit: 'min',
      effect: 'next_run',
    },
    'stall.limit': {
      label: 'Stall after runs without progress',
      description:
        'After this many runs in a row without progress (no commits, task changes or memory), the project pauses ' +
        'and a blocked inbox item explains why, so it stops burning limits.',
      control: { kind: 'slider', min: 1, max: 10, step: 1 },
      unit: 'runs',
    },
    'stall.cooldown_minutes': {
      label: 'Stall cooldown',
      description:
        'How long a stalled project waits before the scheduler tries again, unless you answer the blocked item ' +
        'first. 0 = retry right away.',
      control: minutes,
      unit: 'min',
    },
    'failures.auto_diagnose': {
      label: 'Diagnose failures',
      description:
        'A failed run (not one you stopped) or a merge problem: act = the controller gets the facts, classifies it ' +
        '(retry a flaky one once, file a bug, reopen the task, propose a config fix) and you get one line per cause; ' +
        'notify = you get the facts as a notice, no controller turn; off = nothing (the morning digest still counts ' +
        'them). Repeats of the same cause within a day are grouped.',
      control: sel(AUTO_DIAGNOSE_MODES),
      effect: 'immediate',
    },
    'failures.diagnoses_per_hour': {
      label: 'Diagnoses per hour',
      description:
        'At most this many new failure causes per project go to the controller in an hour; further ones reach you ' +
        'as notices only, so a broken setup does not flood the controller.',
      control: { kind: 'slider', min: 1, max: 30, step: 1 },
      unit: 'per hour',
      effect: 'immediate',
    },
  }),

  ...group('limits', {
    'limits.on_limit': {
      label: 'When a usage limit is hit',
      description:
        'What a run does when its account hits a usage limit: wait = retry when the limit resets; fallback = use ' +
        'the next account or the fallback provider of the mode; ask = open an inbox item and let you decide.',
      control: sel(ON_LIMIT_POLICIES),
      basic: true,
      effect: 'immediate',
      related: ['limits.fallback.*', 'limits.wait.max_hours'],
    },
    'limits.fallback.*': {
      label: 'Fallback provider ({1} runs)',
      description:
        'Provider {1} runs switch to when their provider is limited and the policy allows a fallback; none = no ' +
        'fallback, the run waits or asks. Its model comes from the provider profiles.',
      control: { kind: 'provider', allowNone: true },
      related: ['model_policy.providers'],
    },
    'limits.wait.max_hours': {
      label: 'Longest wait for a reset',
      description:
        'Under the wait policy: if the earliest reset of the provider’s accounts is further away than this, the ' +
        'follow-up below applies instead of waiting.',
      control: hours,
      unit: 'h',
    },
    'limits.wait.then': {
      label: 'After the longest wait',
      description:
        'What happens when a reset is too far away: ask = an inbox item lets you choose; fallback = runs use the ' +
        'fallback provider until the reset.',
      control: sel(['ask', 'fallback']),
    },
    'limits.account_order': {
      label: 'Account order',
      description:
        'Accounts tried first, by name, in this order; accounts not listed follow by priority and name. Put the ' +
        'account whose limits you want spent first at the top.',
      control: { kind: 'account', multiple: true },
      effect: 'immediate',
      related: ['limits.accounts.*', 'limits.reserved_accounts'],
    },
    'limits.account_strategy': {
      label: 'Account choice',
      description:
        'How a run picks among the accounts it may use. balanced = the account with the most headroom: the lowest ' +
        '5-hour and weekly use (as the provider reports it) after the run, so a bigger plan takes proportionally more ' +
        'work; pace = the account furthest below its weekly pace, an account above 80 % of its 5-hour window last; ' +
        'order = the first usable account in the account order (spend one account before the next). Ties and API-key ' +
        'accounts keep the order.',
      control: sel(ACCOUNT_STRATEGIES),
      basic: true,
      effect: 'immediate',
      related: ['limits.account_order', 'limits.accounts.*'],
    },
    'limits.accounts.*': {
      label: 'Accounts ({1} runs)',
      description:
        'The accounts {1} runs use, in this order. When it names accounts of the run’s provider, {1} runs use only ' +
        'those — e.g. a separate account for design, or a Codex account for one role (set the mode’s provider too). ' +
        'Empty = the common account order, without reserved accounts.',
      control: { kind: 'account', multiple: true, empty: 'the common account order' },
      effect: 'immediate',
      related: ['limits.account_order', 'limits.reserved_accounts'],
    },
    'limits.accounts.global_controller': {
      label: 'Accounts (global controller)',
      description:
        'The accounts the global controller’s sessions use, in this order (accounts of controller.provider). Empty = ' +
        'the common account order, without reserved accounts.',
      control: { kind: 'account', multiple: true, empty: 'the common account order' },
      effect: 'immediate',
      related: ['limits.accounts.controller', 'limits.reserved_accounts'],
    },
    'limits.reserved_accounts': {
      label: 'Reserved accounts',
      description:
        'Accounts kept for the roles that list them under Accounts (mode runs): no other mode uses them, so e.g. ' +
        'dev runs never spend the limit of the account the controller and merge runs rely on.',
      control: { kind: 'account', multiple: true, empty: 'none reserved' },
      effect: 'immediate',
      related: ['limits.accounts.*'],
    },
    'budget.daily_usd': {
      label: 'Daily budget',
      description:
        'Most the project may spend in the last 24 hours (pay-as-you-go accounts); runs stop starting once it is ' +
        'reached and the model policy switches to cheaper models from 80 %. Empty = no budget, spending is unlimited.',
      // positive(): the switch stages a valid start value (task 558).
      control: { kind: 'number', min: 0.01, step: 0.01, initial: 10 },
      basic: true,
      risk: 'dangerous',
      effect: 'immediate',
      unit: 'USD',
      nullLabel: 'no limit',
    },
    'budget.per_run_usd': {
      label: 'Budget per run',
      description:
        'Most a single run may spend before it is stopped. Empty = no per-run cap, a long run can spend freely.',
      control: { kind: 'number', min: 0.01, step: 0.01, initial: 2 },
      risk: 'dangerous',
      unit: 'USD',
      nullLabel: 'no limit',
    },
  }),

  ...group('safety', {
    'network.*.policy': {
      label: 'Network ({1} runs)',
      description:
        'Internet access of {1} runs: full = open internet; allowlist = only the hosts listed below plus the ' +
        'endpoints VibeMachine itself needs; none = only those required endpoints. full is convenient but lets a ' +
        'misbehaving agent reach anything.',
      control: sel(NETWORK_POLICIES),
      basic: true,
      risk: 'dangerous',
      related: ['network.{1}.allow'],
    },
    'network.*.allow': {
      label: 'Allowed hosts ({1} runs)',
      description:
        'Hosts {1} runs may reach when the network policy is allowlist: host names, *.domain, IPv4 addresses or ' +
        'CIDRs (lower case). Defaults cover npm, PyPI, GitHub and Debian.',
      control: chips(),
      risk: 'careful',
      example: '*.example.com',
    },
    'run_as.*': {
      label: 'Container user ({1} runs)',
      description:
        'Who {1} runs are inside their container: user = your node user’s uid, never root; root = container root ' +
        'with the few capabilities package managers need. root lets the agent change the whole container.',
      control: sel(RUN_AS),
      risk: 'dangerous',
    },
    'runtime.*': {
      label: 'Runtime ({1} runs)',
      description:
        'Where {1} runs execute: docker = an isolated container per run (default); host = a systemd unit directly ' +
        'on the node, with weaker isolation and no egress allowlist. Only nodes offering the runtime are picked.',
      control: sel(RUN_RUNTIMES),
      risk: 'dangerous',
    },
    host_setup: {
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
      label: 'Test machines',
      description:
        'Runs of this project may ask a node for a throwaway privileged test machine — a container with systemd and ' +
        'its own Docker — to check machine installs and joins (e.g. a fresh node joining). Only on nodes where you ' +
        'allowed it (node setting Allow test machines); one per run, removed at run end. Only the owner can change it.',
      control: sw,
      risk: 'dangerous',
    },
    'docker_in_run.enabled': {
      label: 'Docker inside runs',
      description:
        'Lets runs start sibling containers through a filtered Docker socket proxy, e.g. for integration tests with ' +
        'a database. Containers started this way share the node’s Docker, so isolation is weaker.',
      control: sw,
      risk: 'dangerous',
      related: ['docker_in_run.mem_limit_mb'],
    },
    'docker_in_run.mem_limit_mb': {
      label: 'Memory limit of run-started containers',
      description:
        'Memory cap applied to each container a run starts through Docker inside runs, so a test stack cannot ' +
        'exhaust the node.',
      control: { kind: 'slider', min: 256, max: 16_384, step: 256 },
      unit: 'MB',
      risk: 'careful',
    },
    gates: {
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
      label: 'Gate webhooks',
      description:
        'Per gate, a webhook the master POSTs when you approve that action (signed with a vault secret, optional ' +
        'timeout), e.g. to trigger a CI deploy. Gates without a hook only unblock the waiting agent.',
      control: json,
      risk: 'careful',
      effect: 'immediate',
    },
    'packages.agent_policy': {
      label: 'Agents adding packages',
      description:
        'Which Nix packages agents may add during runs without asking: catalog = only catalog packages; ask = ' +
        'every addition needs your approval; allow = any package.',
      control: sel(PACKAGE_AGENT_POLICIES),
      risk: 'dangerous',
      effect: 'immediate',
      related: ['packages.catalog'],
    },
    'terminal.network': {
      label: 'Network of your terminals',
      description:
        'Internet access of your own workspace terminals: full = open internet regardless of the project’s policy ' +
        '(default); project = the project’s dev network policy, like its runs.',
      control: sel(['full', 'project']),
      risk: 'dangerous',
    },
    'controllers.allow_approvals': {
      label: 'Controllers may approve gated actions',
      description:
        'Danger switch: lets controllers answer approvals of gated actions (deploys, publishing, deleting data) ' +
        'without you. Only turned on with your password and auto-reverts; use it only for a short, supervised session.',
      control: sw,
      risk: 'dangerous',
      effect: 'immediate',
    },
    'controllers.allow_approvals_until': {
      label: 'Controller approvals until',
      description:
        'When the controller-approvals danger switch turns itself off again. Empty = it stays on until you turn it ' +
        'off.',
      control: { kind: 'datetime' },
      risk: 'careful',
      effect: 'immediate',
      nullLabel: 'until turned off',
    },
    'controllers.allow_security_changes': {
      label: 'Controllers may change security settings',
      description:
        'Danger switch: lets controllers change security keys (network, container user, runtime, gates, ' +
        'notifications, Docker in runs). Only turned on with your password and auto-reverts.',
      control: sw,
      risk: 'dangerous',
      effect: 'immediate',
    },
    'controllers.allow_security_changes_until': {
      label: 'Controller security changes until',
      description:
        'When the security-changes danger switch turns itself off again. Empty = it stays on until you turn it off.',
      control: { kind: 'datetime' },
      risk: 'careful',
      effect: 'immediate',
      nullLabel: 'until turned off',
    },
    'controllers.allow_all': {
      label: 'Controllers may do everything',
      description:
        'Danger switch: lets controllers change every owner-only setting — parallel lanes and the security keys ' +
        'included — except the danger switches themselves and the host root setup. Only turned on with your ' +
        'password and auto-reverts.',
      control: sw,
      risk: 'dangerous',
      effect: 'immediate',
    },
    'controllers.allow_all_until': {
      label: 'Controllers may do everything until',
      description:
        'When the allow-everything danger switch turns itself off again. Empty = it stays on until you turn it off.',
      control: { kind: 'datetime' },
      risk: 'careful',
      effect: 'immediate',
      nullLabel: 'until turned off',
    },
    'controllers.danger_mode': {
      label: 'Danger mode',
      description:
        'Danger switch: the global controller acts as you on a host — owner-equivalent rights, its session on the ' +
        'host runtime with full machine access. Only turned on with your password (vibem danger on), for at most ' +
        '24 hours; it implies "Controllers may do everything" for the global controller.',
      control: sw,
      risk: 'dangerous',
      effect: 'immediate',
    },
    'controllers.danger_mode_until': {
      label: 'Danger mode until',
      description: 'When danger mode turns itself off again (always set: at most 24 hours after it was turned on).',
      control: { kind: 'datetime' },
      risk: 'careful',
      effect: 'immediate',
      nullLabel: 'off',
    },
    'controllers.danger_mode_node': {
      label: 'Danger mode host node',
      description: "The node whose host the danger-mode session runs on. Empty = the master's own host.",
      control: { kind: 'text' },
      risk: 'careful',
      effect: 'immediate',
      nullLabel: "the master's host",
    },
    'controllers.danger_repos': {
      label: 'Danger mode repos',
      description:
        'Projects whose repos the danger-mode session gets as read-write checkouts (under danger/<project>/ in its ' +
        'workspace). Their run branch is pushed like any run branch, never merged by itself.',
      control: { kind: 'project', multiple: true },
      risk: 'careful',
      effect: 'next_run',
    },
    'controllers.danger_companion_remote': {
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
      label: 'Companion repo branch',
      description: 'The companion repo branch the session starts from and its run branch is based on.',
      control: text,
      effect: 'next_run',
    },
    'controllers.danger_host_rules': {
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
      label: 'Danger mode change log',
      description:
        'The file on the host the danger-mode session appends every system change to (what, why, how to undo it).',
      control: text,
      effect: 'next_run',
    },
    ...guardEntries(),
    'guards.run.*.self_raise_max': {
      label: 'Own task-limit raise ({1} runs)',
      description:
        'A {1} run that knows it has more findings than its task limit may raise its own limit once, up to this ' +
        'number, and then file exactly that many tasks (it says why; you get an info item). Empty = it cannot.',
      control: num(1),
      nullLabel: 'off',
      related: ['guards.run.{1}.tasks_created'],
    },
    'guards.stop_after_refusals': {
      label: 'Stop a run after refused calls',
      description:
        'A run whose creating calls (tasks, inbox items, prompt edits, memory entries) are refused by its guards this ' +
        'many times in a row is stopped as a runaway loop (you get a health item). Empty = never: a refused call ' +
        'is only refused and the run goes on.',
      control: num(1, 1000),
      nullLabel: 'never',
      related: ['guards.run.dev.tasks_created', 'guards.run.research.tasks_created'],
    },
    'guards.rate.*.per_minute': {
      label: 'Request rate ({1})',
      description:
        'Requests per minute a {1} credential may make to the API (token bucket). Protects the master against ' +
        'floods; raise it only if legitimate work gets throttled.',
      control: num(1),
      unit: 'req/min',
    },
    'guards.rate.*.burst': {
      label: 'Request burst ({1})',
      description:
        'How many requests a {1} credential may make at once above the steady rate before throttling starts.',
      control: num(1),
      unit: 'requests',
    },
  }),

  ...group('resources', {
    'registry.kind': {
      label: 'Registry kind',
      description:
        'Where images projects build live (run images, images pipeline steps build; VibeMachine itself comes from ' +
        'GHCR). builtin = ' +
        "the master's own registry on its port, TLS with the internal CA (default); none = each node keeps the images " +
        'it builds; gitea = the Packages registry of a Gitea git provider; ' +
        'external = any OCI registry (GHCR, Docker Hub, Harbor, …). Settings › Registry has a Test.',
      control: sel(['builtin', 'none', 'gitea', 'external']),
      effect: 'next_run',
      risk: 'careful',
      related: ['registry.*'],
    },
    'registry.provider': {
      label: 'Registry: Gitea provider',
      description:
        'The git provider (a Gitea) whose Packages registry is used with kind gitea. Empty = the default provider.',
      control: { kind: 'git_provider', gitea: true },
      effect: 'next_run',
      nullLabel: 'default provider',
    },
    'registry.url': {
      label: 'Registry URL',
      description:
        'Address of the OCI registry with kind external, e.g. https://ghcr.io. With builtin: the address nodes reach ' +
        "the master's registry by (https://<host>:<port>, a name in the master's certificate); empty = the master URL " +
        'nodes use.',
      control: text,
      effect: 'next_run',
      example: 'https://ghcr.io',
      nullLabel: 'not set',
    },
    'registry.namespace': {
      label: 'Registry namespace',
      description:
        "User or organisation the images go under. Empty with gitea = each project's repo owner, with builtin = " +
        'vibemachine; required with external.',
      control: text,
      effect: 'next_run',
      nullLabel: 'default of the kind',
    },
    'registry.username': {
      label: 'Registry username',
      description: 'User for the registry login. Empty with gitea = the user the token belongs to.',
      control: text,
      effect: 'next_run',
      nullLabel: 'from the token',
    },
    'registry.secret': {
      label: 'Registry token',
      description:
        'Vault secret with the registry token or password (packages read/write). Nodes get it only for a login, never ' +
        'inside a run.',
      control: { kind: 'secret' },
      effect: 'next_run',
      risk: 'careful',
      nullLabel: 'not set',
    },
    'registry.pull_secret': {
      label: 'Registry pull token',
      description:
        'Vault secret with a read-only token for pulls from the registry. Empty = anonymous pulls (public packages); ' +
        'the write token never leaves the master for a pull.',
      control: { kind: 'secret' },
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'anonymous pull',
    },
    'resources.limits.cpus': {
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
      label: 'Process limit per run',
      description:
        'Most processes and threads one run may have at once; stops fork bombs and runaway test workers. Threads ' +
        'count: at the limit Node and browsers abort (exit 134), and the run’s end reason says so. A full test gate ' +
        'with 8 workers needs about 1000.',
      control: num(1),
      unit: 'processes',
    },
    'resources.limits.disk_gb': {
      label: 'Disk limit per run',
      description: 'Most disk space one run’s workspace may use (checkout, dependencies, build output).',
      control: num(1),
      unit: 'GB',
    },
    'resources.limits.gpu': {
      label: 'GPUs per run',
      description:
        'GPUs each run gets, e.g. {"count": 1, "vendor": "nvidia", "min_vram_mb": 8192}. Runs go only to nodes with ' +
        'that many exposed GPUs allowed for the project and free (an exclusive GPU takes one run, a shared one up to ' +
        'its max). A task’s own GPU requirement wins. Empty (the default) = no GPU.',
      control: json,
      nullLabel: 'no GPU',
    },
    'resources.requests.cpus': {
      label: 'CPU reserved per run',
      description:
        'CPU cores placement reserves on a node for each run, which decides how many runs fit on it. Empty = the ' +
        'limit (1 core under an automatic limit); a request above the limit is capped at it.',
      control: { kind: 'slider', min: 0.5, max: 32, step: 0.5 },
      unit: 'cores',
      nullLabel: 'same as the limit',
    },
    'resources.requests.memory_mb': {
      label: 'Memory reserved per run',
      description:
        'Memory placement reserves on a node for each run, which decides how many runs fit on it. Empty = the limit ' +
        '(2048 MB under an automatic limit).',
      control: { kind: 'slider', min: 64, max: 65_536, step: 64 },
      unit: 'MB',
      nullLabel: 'same as the limit',
    },
    'resources.requests.pids': {
      label: 'Processes reserved per run',
      description:
        'Processes placement reserves on a node for each run, which decides how many runs fit on it. Empty = the limit.',
      control: num(1),
      unit: 'processes',
      nullLabel: 'same as the limit',
    },
    'resources.requests.disk_gb': {
      label: 'Disk reserved per run',
      description: 'Disk space placement reserves on a node for each run. Empty = the limit.',
      control: num(1),
      unit: 'GB',
      nullLabel: 'same as the limit',
    },
    'resources.oom_retry': {
      label: 'Retry runs killed for memory',
      description:
        'A dev, test or merge run killed for its memory limit starts again once with 1.5× the limit (at most the ' +
        'node’s per-run max) when a node has room; the task keeps its attempts. The project setting is not changed: ' +
        'raise the memory limit when it keeps happening.',
      control: sel(['on', 'off']),
    },
    'gpu.enforce_vram': {
      label: 'Runs above their VRAM limit',
      description:
        'Most GPUs cannot cap the VRAM a run uses, so the node measures it (nvidia-smi / rocm-smi, per process). A run ' +
        'using more than its GPU request’s vram_mb gets a warning in its log and the inbox (warn) or is stopped ' +
        '(stop). Runs without a vram_mb are never checked.',
      control: sel(['warn', 'stop']),
      related: ['resources.limits.gpu'],
    },
    'placement.*.require': {
      label: 'Required node labels ({1} runs)',
      description:
        'Node labels a node must have to take {1} runs, e.g. {"arch": "amd64"} or {"gpu": "nvidia"}. Empty = any ' +
        'node.',
      control: json,
      related: ['placement.{1}.prefer'],
    },
    'placement.memory_mode': {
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
      label: 'Headroom on used memory',
      description: 'In used mode a run counts its peak use over the window plus this share.',
      control: num(0, 500),
      unit: '%',
    },
    'placement.memory_floor_mb': {
      label: 'Least memory counted per run',
      description: 'In used mode a measured run counts at least this much, however little it uses.',
      control: num(64, 65536),
      unit: 'MB',
    },
    'placement.memory_window_min': {
      label: 'Peak window',
      description:
        'In used mode a run counts its highest use over this many minutes, not its last sample, so a run between two ' +
        'builds is not counted as small.',
      control: num(1, 120),
      unit: 'minutes',
    },
    'placement.memory_oom_fallback_min': {
      label: 'Reserved after an OOM kill',
      description:
        'After a run on a node was killed for memory (or lost a process to the OOM killer), the node counts reserved ' +
        'memory for this many minutes even in used mode. 0 = no fallback.',
      control: num(0, 1440),
      unit: 'minutes',
    },
    'placement.memory_swap_max_pct': {
      label: 'Swap pressure limit',
      description:
        'In used mode a node whose swap is more than this share used takes no new run (it is under memory pressure).',
      control: num(1, 100),
      unit: '%',
    },
    'placement.memory_psi_max': {
      label: 'Memory PSI limit',
      description:
        'In used mode a node whose kernel reports memory pressure above this share takes no new run: the time all ' +
        'its busy processes stalled waiting for memory over the last 10 s (PSI full avg10). Nodes without PSI are ' +
        'not checked.',
      control: num(1, 100),
      unit: '%',
    },
    'placement.*.prefer': {
      label: 'Preferred node labels ({1} runs)',
      description:
        'Node labels that make a node preferred for {1} runs when several fit; other nodes are still used when ' +
        'preferred ones are busy.',
      control: json,
    },
    'cluster.max_parallel_runs': {
      label: 'Parallel runs',
      description:
        'Most runs going at once across all projects and nodes. Each run uses an account’s limits and node ' +
        'resources, so more runs finish work faster but spend limits faster.',
      control: { kind: 'slider', min: 1, max: 16, step: 1 },
      basic: true,
      effect: 'immediate',
      unit: 'runs',
    },
    'pipelines.max_parallel': {
      label: 'Parallel pipeline runs',
      description:
        'Most pipeline runs going at once on the master, across all pipelines (one run per pipeline at a time). ' +
        'They have a queue of their own, so they never wait behind other master jobs.',
      control: { kind: 'slider', min: 1, max: 8, step: 1 },
      effect: 'immediate',
      unit: 'runs',
    },
    'pipelines.agent.max_token_cap': {
      label: 'Agent step token cap limit',
      description:
        'The highest token cap a pipeline agent step may set. A step without a cap, above this, or whose account ' +
        'has less headroom than the cap costs is skipped with a note; a run that passes its cap is stopped.',
      control: { kind: 'number', min: 1000, max: 10_000_000, step: 1000 },
      effect: 'immediate',
      unit: 'tokens',
    },
    'cluster.slice_hours': {
      label: 'Fair share slice',
      description:
        'A project that has run back to back for this long while other projects wait yields after its current ' +
        'run, so one busy project cannot starve the rest.',
      control: hours,
      effect: 'immediate',
      unit: 'h',
    },
    'cluster.scheduler': {
      label: 'Start runs automatically',
      description:
        'on = the scheduler starts runs by itself whenever there is work, accounts and node capacity; off = runs ' +
        'start only when you start them.',
      control: sel(['on', 'off']),
      basic: true,
      effect: 'immediate',
    },
    'cluster.placement_wait_minutes': {
      label: 'Stuck placement alert',
      description:
        'Ready work that no node takes for this long (allowed modes, resources reserved, cordoned nodes, accounts) ' +
        "raises a health item per mode or lane that names each node's reason and offers fixes.",
      control: minutes,
      effect: 'immediate',
      unit: 'min',
    },
    'parallel.max_lanes': {
      label: 'Parallel lanes',
      description:
        'How many dev runs of one project may work at once on separate lanes (branches merged back). 1 = one ' +
        'stream of work; more lanes go faster but cause more merge work.',
      control: { kind: 'slider', min: 1, max: 8, step: 1 },
      risk: 'careful',
      effect: 'immediate',
    },
    'parallel.concurrent_test': {
      label: 'Test sessions beside dev',
      description:
        'off = a test session runs alone: dev runs wait until it ends. on = dev runs keep starting while a test ' +
        'session runs and a test session starts while dev runs are active (one test session per project at a ' +
        'time); it verifies only the tasks merged before it started.',
      control: sw,
      risk: 'careful',
      effect: 'immediate',
    },
    'parallel.max_test_sessions': {
      label: 'Parallel test sessions',
      description:
        'How many test sessions of one project may verify its review queue at once. 1 = one session takes the ' +
        'whole queue; more split it (each review task goes to one session) and start only when at least 2 ' +
        'unclaimed review tasks wait per session. Each session takes a run slot, node resources and an account.',
      control: { kind: 'slider', min: 1, max: 8, step: 1 },
      risk: 'careful',
      effect: 'immediate',
    },
  }),

  ...group('safety', {
    'permissions.*': {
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
    'permissions_until.*': {
      label: 'Permission expiry of {1}',
      description:
        'When keys of this role’s permissions in the same layer expire: the key stops counting at that time and is ' +
        'removed, audited. Set it with vibem permissions set … --for 2h or --until <time>. Only you can change it.',
      control: json,
      effect: 'immediate',
      risk: 'dangerous',
      example: '{"nodes.host_exec": "2026-12-07T10:00:00Z"}',
    },
  }),

  ...group('tools', {
    'tools.policy': {
      label: 'Tool update policy',
      description:
        'Per tool (claude, codex, …) how new versions reach nodes: auto = installed automatically; notify = an ' +
        'inbox item asks you; manual = only when you run vibem tool update.',
      control: json,
      effect: 'immediate',
      example: '{"claude": "auto", "codex": "notify"}',
    },
    'tools.check_interval_hours': {
      label: 'Check for tool updates every',
      description: 'How often nodes check for new versions of provider CLIs and other tools.',
      control: hours,
      effect: 'immediate',
      unit: 'h',
    },
    'tools.pins': {
      label: 'Pinned tool versions',
      description:
        'Exact tool versions the project’s runs use instead of the node’s current one, e.g. {"claude": "2.1.325"}; ' +
        'installed when missing and kept while pinned. Use it when a new version breaks something.',
      control: json,
    },
    'tools.require': {
      label: 'Required tools',
      description:
        'Tools every run of the project needs besides its provider CLI, e.g. playwright for its own browser tests; ' +
        'a node installs a missing one before the run starts. Alias of Project tools: vibem tool migrate moves it there.',
      control: chips(),
      example: 'playwright',
    },
    'tools.preinstall': {
      label: 'Preinstalled tools',
      description:
        'Tools every node installs when it joins and whenever this list changes, so runs do not wait for installs.',
      control: chips(),
      effect: 'immediate',
    },
    'tools.project': {
      label: 'Project tools',
      description:
        'Tools this project’s runs have besides the global list: catalog names or nix:<attribute> for any nixpkgs ' +
        'package; Nix packages go into the project’s profile on every node, npm tools and MCP servers are ' +
        'installed on the node before a run starts.',
      control: chips(),
      example: 'ffmpeg',
    },
    'tools.agent_policy': {
      label: 'Agents adding tools',
      description:
        'Which tools agents may add during runs without asking: catalog = only catalog tools; ask = every addition ' +
        'needs your approval; allow = any package. Empty = the older “Agents adding packages” setting.',
      control: sel(PACKAGE_AGENT_POLICIES),
      risk: 'dangerous',
      effect: 'immediate',
      related: ['packages.agent_policy', 'packages.catalog'],
    },
    'tools.conformance': {
      label: 'Format check after updates',
      description:
        'on = after a claude/codex update a node makes one cheap real call to check the CLI output format still ' +
        'matches; drift opens an inbox item. off = never spends that call.',
      control: sel(['on', 'off']),
      effect: 'immediate',
    },
    'tools.custom': {
      label: 'Custom catalog tools',
      description:
        'Your own catalog entries: a nixpkgs package under a tool name with category and description, selectable ' +
        'for preinstall like the built-in entries.',
      control: json,
      effect: 'immediate',
    },
    'tools.skip': {
      label: 'Skipped tool versions',
      description:
        'Held updates you skipped, per tool: {"codex": "0.142.1"} stops offering codex up to that version; a newer ' +
        'one is offered again. Set by Skip on the Tools tab.',
      control: json,
      effect: 'immediate',
    },
    'tools.exclude': {
      label: 'Per-node tool exclusions',
      description:
        'Tools a given node skips from the preinstall list, by node name, e.g. {"pi": ["playwright"]} for a small ' +
        'board.',
      control: json,
      effect: 'immediate',
    },
    'packages.nixpkgs': {
      label: 'nixpkgs revision',
      description:
        'The nixpkgs commit all Nix packages come from, so every node installs the same versions. Change it with ' +
        'vibem pkg update-nixpkgs rather than by hand.',
      control: text,
      risk: 'careful',
      effect: 'immediate',
    },
    'packages.channel': {
      label: 'nixpkgs channel',
      description: 'The channel the nixpkgs revision follows for updates and package search, e.g. nixos-26.05.',
      control: text,
      effect: 'immediate',
      example: 'nixos-26.05',
    },
    'packages.shared': {
      label: 'Packages on every node',
      description:
        'Nix packages installed into every node’s shared profile and available to all runs, e.g. ripgrep or jq.',
      control: chips(),
      effect: 'immediate',
    },
    'packages.project': {
      label: 'Project packages',
      description: 'Nix packages installed into this project’s profile and available to its runs only.',
      control: chips(),
    },
    'packages.pins': {
      label: 'Pinned packages',
      description:
        'Packages kept at another nixpkgs commit than the global revision, e.g. an older postgresql: package → ' +
        '40-hex commit.',
      control: json,
    },
    'packages.catalog': {
      label: 'Package catalog',
      description: 'Packages agents may add during runs without approval while “Agents adding packages” is catalog.',
      control: chips(),
      risk: 'careful',
      effect: 'immediate',
    },
    'mcp.*': {
      label: 'MCP servers ({1})',
      description:
        'MCP servers from the catalog that {1} sessions get, e.g. context7, gitea or playwright; vibem is the ' +
        'built-in VibeMachine server. Fewer servers keep prompts smaller.',
      control: chips(),
    },
    'skills.*': {
      label: 'Skills ({1})',
      description:
        'Built-in or custom skills {1} sessions get; a custom skill with a built-in’s name replaces it. Unknown ' +
        'names are skipped.',
      control: chips(),
    },
    'vibem_mcp.tools.*': {
      label: 'VibeMachine tools ({1})',
      description:
        'Tool groups (tasks, inbox, memory, …) or single tool names the built-in vibem MCP server offers in {1} ' +
        'sessions. Empty = every tool the session is allowed to call.',
      control: chips(),
    },
  }),

  ...group('schedule', {
    'schedule.timezone': {
      label: 'Your timezone',
      description:
        'Timezone for work windows, quiet hours and the digest, e.g. Europe/Lisbon. Empty = the master host’s zone.',
      control: { kind: 'timezone' },
      basic: true,
      effect: 'immediate',
      nullLabel: 'master host’s zone',
    },
    'schedule.work_windows': {
      label: 'Work windows',
      description:
        'Times of day runs may start, e.g. 09:00-18:00 (several allowed). Empty = any time. Running runs are not ' +
        'cut off at the end of a window.',
      control: { kind: 'time_range', multiple: true },
      basic: true,
      effect: 'immediate',
      example: '22:00-07:00',
      related: ['schedule.mode_windows.*'],
    },
    'schedule.mode_windows.*': {
      label: 'Work windows ({1} runs)',
      description:
        'Times of day {1} runs may start, inside the work windows above, e.g. 22:00-06:00. Outside them the ' +
        'scheduler skips {1} and starts the next mode with work. Empty = any time; a start with a chosen mode is ' +
        'not held.',
      control: { kind: 'time_range', multiple: true },
      effect: 'immediate',
      example: '22:00-06:00',
      related: ['schedule.work_windows'],
    },
    'schedule.quiet_hours': {
      label: 'Quiet hours',
      description: 'No notifications in this time range (urgent ones may still come through). Empty = no quiet hours.',
      control: { kind: 'time_range' },
      basic: true,
      effect: 'immediate',
      nullLabel: 'off',
      related: ['notifications.urgent_bypass_quiet', 'inbox.pause_in_quiet_hours'],
    },
    'inbox.auto_resolve_minutes.*.*': {
      label: 'Auto-resolve {1} ({2})',
      description:
        'How long an unanswered {1} item of {2} urgency waits before its default option applies, so agents are not ' +
        'blocked forever. Empty = never; approvals never auto-resolve.',
      control: minutes,
      effect: 'immediate',
      unit: 'min',
      nullLabel: 'never',
    },
    'inbox.auto_resolve_minutes.assumption': {
      label: 'Auto-confirm agent decisions',
      description:
        "How long an agent's own decision (vibem assume) waits in the inbox before it counts as confirmed; you can " +
        'still change it afterwards from the archive. Empty = never.',
      control: minutes,
      effect: 'immediate',
      unit: 'min',
      nullLabel: 'never',
    },
    'inbox.assumption_cards': {
      label: 'Agent decisions as inbox cards',
      description:
        "Which of an agent's own decisions (vibem assume) get an inbox card. Only risky = those the run marks risky " +
        'or hard to undo; the others are recorded as confirmed: on the task, in the daily digest and in the Archive, ' +
        'where you can still change them. All = a card for each one; Off = none.',
      control: sel(['risky_only', 'all', 'off'], { risky_only: 'Only risky', all: 'All', off: 'Off' }),
      effect: 'immediate',
      related: ['inbox.auto_resolve_minutes.assumption'],
    },
    'inbox.pause_in_quiet_hours': {
      label: 'Pause auto-resolve during quiet hours',
      description: 'On = auto-resolve countdowns stop during quiet hours, so nothing resolves itself while you sleep.',
      control: sw,
      effect: 'immediate',
    },
    'inbox.stale': {
      label: 'Stale items',
      description:
        'Items nobody needs any more — their tasks are done or cancelled, the run that asked ended, or the same ' +
        'question was answered elsewhere. Resolve them = they close themselves with a note after the delay below; ' +
        'Only mark = they stay, marked stale, until you clear them.',
      control: sel(['auto', 'mark'], { auto: 'Resolve them', mark: 'Only mark' }),
      effect: 'immediate',
      related: ['inbox.stale_resolve_minutes'],
    },
    'inbox.stale_resolve_minutes': {
      label: 'Resolve stale items after',
      description: 'How long a stale item stays in the inbox, marked, before it resolves itself. 0 = right away.',
      control: minutes,
      effect: 'immediate',
      unit: 'min',
      related: ['inbox.stale'],
    },
  }),

  ...group('notifications', {
    'notifications.channels': {
      label: 'Notification channels',
      description:
        'Channels VibeMachine notifies you through: webpush (browser or phone), telegram (a bot), ntfy, discord ' +
        '(a channel webhook or bot; no answer buttons), slack (a webhook or bot; answer buttons with an app token), ' +
        'matrix (a room), smtp (email) or webhook (a signed POST to your own receiver); the last three have no ' +
        'answer buttons. Each channel needs its own setup below. A notify integration added on Integrations (e.g. a ' +
        'second ntfy server) is named here and in the routes by its name.',
      control: chips(NOTIFICATION_CHANNELS, CHANNEL_LABELS),
      basic: true,
      effect: 'immediate',
      risk: 'careful',
      related: ['notifications.routes.*'],
    },
    'notifications.urgent_bypass_quiet': {
      label: 'Urgent items bypass quiet hours',
      description:
        'On = urgent inbox items, urgent system health items, invalid logins and offline nodes notify you even during ' +
        'quiet hours.',
      control: sw,
      effect: 'immediate',
      risk: 'careful',
    },
    'notifications.allow_approvals': {
      label: 'Approve from notifications',
      description:
        'Approval items get Approve/Reject buttons in notifications. Convenient, but anyone who can read a channel ' +
        '(a hijacked Telegram account, a guessable ntfy topic) could approve deploys or package installs.',
      control: sw,
      effect: 'immediate',
      risk: 'dangerous',
    },
    'notifications.allow_approvals_channels.*': {
      label: 'Approve from {1}',
      description:
        'Overrides “Approve from notifications” for the {1} channel: on or off for this channel only. Empty = ' +
        'follow the general setting.',
      control: sw,
      effect: 'immediate',
      risk: 'dangerous',
      nullLabel: 'follow the general setting',
      inherits: 'notifications.allow_approvals',
    },
    'notifications.digest': {
      label: 'Morning digest',
      description:
        'Time of the daily summary of what happened since the previous one: an inbox item, and one notification ' +
        'with everything held during quiet hours. Empty = when the quiet hours end.',
      control: { kind: 'time' },
      basic: true,
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'when quiet hours end',
    },
    'notifications.digest_inbox': {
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
    'notifications.telegram.bot_token_secret': {
      label: 'Telegram bot token',
      description: 'Name of the vault secret holding the Telegram bot token. The token itself never goes in config.',
      control: { kind: 'secret' },
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'not set',
    },
    'notifications.telegram.chat_id': {
      label: 'Telegram chat id',
      description: 'Numeric id of your chat with the bot, where notifications are sent.',
      control: text,
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'not set',
    },
    'notifications.telegram.controller_chat': {
      label: 'Chat with the global controller',
      description:
        'Messages you write to the bot that answer no item go to the global controller, and its replies come back ' +
        'to the chat. Approvals and confirmations it asks for are answered in VibeMachine only, never from Telegram.',
      control: sw,
      effect: 'immediate',
      risk: 'careful',
    },
    'notifications.discord.secret': {
      label: 'Discord webhook or bot token',
      description:
        'Name of the vault secret holding a Discord channel webhook URL (Channel settings › Integrations › Webhooks › ' +
        'Copy Webhook URL) or a bot token. The value itself never goes in config.',
      control: { kind: 'secret' },
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'not set',
    },
    'notifications.discord.channel_id': {
      label: 'Discord channel id (bot)',
      description:
        'Only with a bot token: the numeric id of the channel the bot posts to. Empty = the secret is a webhook URL.',
      control: text,
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'webhook',
    },
    'notifications.slack.secret': {
      label: 'Slack webhook or bot token',
      description:
        'Name of the vault secret holding a Slack incoming webhook URL (https://hooks.slack.com/services/…) or a bot ' +
        'token (xoxb-…, scope chat:write). The value itself never goes in config.',
      control: { kind: 'secret' },
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'not set',
    },
    'notifications.slack.channel_id': {
      label: 'Slack channel id (bot)',
      description:
        'Only with a bot token: the id of the channel the bot posts to (C…; channel details › About, at the bottom). ' +
        'Invite the bot to it. Empty = the secret is a webhook URL.',
      control: text,
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'webhook',
    },
    'notifications.slack.app_token_secret': {
      label: 'Slack app token (answer buttons)',
      description:
        'Name of the vault secret holding an app-level token (xapp-…, scope connections:write) of the same Slack app ' +
        'with Socket Mode and Interactivity on. With it messages get answer buttons and presses reach VibeMachine ' +
        'over Slack’s WebSocket, without a public address. Empty = no buttons, answer in VibeMachine.',
      control: { kind: 'secret' },
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'no buttons',
    },
    'notifications.matrix.homeserver': {
      label: 'Matrix homeserver',
      description: 'Client-server API address of the homeserver, e.g. https://matrix.example.com.',
      control: text,
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'not set',
    },
    'notifications.matrix.token_secret': {
      label: 'Matrix access token',
      description:
        'Name of the vault secret holding the access token of the account that posts (best a dedicated bot ' +
        'account). The token itself never goes in config.',
      control: { kind: 'secret' },
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'not set',
    },
    'notifications.matrix.room': {
      label: 'Matrix room',
      description:
        'The room the account has joined, as a room id (!abc:example.com) or an alias (#vibemachine:example.com).',
      control: text,
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'not set',
    },
    'notifications.smtp.server': {
      label: 'Email server',
      description:
        'SMTP server as smtp://host[:port] (STARTTLS, port 587 by default) or smtps://host[:port] (TLS from the ' +
        'start, port 465).',
      control: text,
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'not set',
    },
    'notifications.smtp.security': {
      label: 'Email connection security',
      description:
        'Overrides what the server address implies: starttls, tls, or none (only for a relay on the same machine or ' +
        'network; the login and messages travel unencrypted).',
      control: { kind: 'select', options: ['starttls', 'tls', 'none'] },
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'from the address',
    },
    'notifications.smtp.username': {
      label: 'Email login',
      description: 'User name for the SMTP login. Empty = no login (a relay that accepts the sender as is).',
      control: text,
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'no login',
    },
    'notifications.smtp.password_secret': {
      label: 'Email password',
      description:
        'Name of the vault secret holding the SMTP password (often an app password). It never goes in config.',
      control: { kind: 'secret' },
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'not set',
    },
    'notifications.smtp.from': {
      label: 'Email sender',
      description: 'Sender address; the server must accept it for the login.',
      control: text,
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'not set',
    },
    'notifications.smtp.to': {
      label: 'Email recipients',
      description: 'Addresses every notification is sent to (at most 20).',
      control: chips(),
      effect: 'immediate',
      risk: 'careful',
    },
    'notifications.smtp.allow_self_signed': {
      label: 'Accept a self-signed server certificate',
      description:
        'On = the server certificate is not verified (your own relay with a self-signed certificate). Anyone between ' +
        'VibeMachine and the server could then read the login.',
      control: sw,
      effect: 'immediate',
      risk: 'careful',
    },
    'notifications.webhook.url': {
      label: 'Webhook receiver',
      description: 'URL every routed notification is POSTed to as signed JSON.',
      control: text,
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'not set',
    },
    'notifications.webhook.secret': {
      label: 'Webhook signing secret',
      description:
        'Name of the vault secret (at least 16 characters) that signs each delivery: X-VibeMachine-Signature: ' +
        'sha256=HMAC-SHA256(secret, "<X-VibeMachine-Timestamp>.<body>").',
      control: { kind: 'secret' },
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'not set',
    },
    'notifications.ntfy.server': {
      label: 'ntfy server',
      description: 'ntfy server URL: the public https://ntfy.sh or your own self-hosted server.',
      control: text,
      effect: 'immediate',
      risk: 'careful',
    },
    'notifications.ntfy.topic': {
      label: 'ntfy topic',
      description:
        'The ntfy topic to publish to. On a public server anyone who knows the topic can read it, so pick a long ' +
        'random name.',
      control: text,
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'not set',
    },
    'notifications.ntfy.token_secret': {
      label: 'ntfy access token',
      description: 'Name of the vault secret with an ntfy access token, for protected topics. Empty = no token.',
      control: { kind: 'secret' },
      effect: 'immediate',
      risk: 'careful',
      nullLabel: 'none',
    },
    'notifications.ui_url': {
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
      label: 'Master down alert after',
      description: 'How long a node must fail to reach the master before it alerts you.',
      control: num(1),
      effect: 'immediate',
      risk: 'careful',
      unit: 'min',
    },
    'notifications.routes.*': {
      label: 'Channels for {1}',
      description:
        'Which channels (or added notify integrations, by name) notify you of {1} events. A channel must also be ' +
        'enabled in Notification channels; empty = this event only shows in the UI.',
      control: chips(NOTIFICATION_CHANNELS, CHANNEL_LABELS),
      effect: 'immediate',
      risk: 'careful',
    },
  }),

  ...group('interface', {
    'ui.send_with': {
      label: 'Send messages with',
      description:
        'In every chat, controller and inbox answer: enter = Enter sends and Ctrl/Shift+Enter adds a line; ' +
        'ctrl_enter = Ctrl+Enter sends and Enter adds a line.',
      control: sel(['enter', 'ctrl_enter'], { enter: 'Enter', ctrl_enter: 'Ctrl+Enter' }),
      basic: true,
      effect: 'immediate',
    },
    'attachments.max_files': {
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
      label: 'Image types sent as images',
      description:
        'Pasted or attached images of these types go to the agent as image input (Claude image blocks, Codex ' +
        '--image); other images are saved into the workspace like any file.',
      control: chips(ATTACHMENT_IMAGE_TYPES),
      effect: 'immediate',
    },
    'attachments.image_max_px': {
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
      label: 'Largest image',
      description:
        'Largest image after downscaling; the browser re-encodes images until they fit, the master refuses bigger ' +
        'ones (413).',
      control: { kind: 'number', min: 0.1, max: ATTACHMENT_TOTAL_MAX_MB },
      unit: 'MB',
      effect: 'immediate',
    },
    'attachments.file_max_mb': {
      label: 'Largest file',
      description:
        'Largest non-image attachment (logs, PDFs, archives). Files are saved into the session workspace under ' +
        'attachments/<date>/ and named in the message.',
      control: { kind: 'number', min: 0.1, max: ATTACHMENT_TOTAL_MAX_MB },
      unit: 'MB',
      effect: 'immediate',
    },
    'attachments.total_max_mb': {
      label: 'All attachments of a message',
      description:
        'Upper limit for the attachments of one message together; a message above it is refused before anything is ' +
        'stored.',
      control: { kind: 'number', min: 0.1, max: ATTACHMENT_TOTAL_MAX_MB },
      unit: 'MB',
      effect: 'immediate',
    },
    'attachments.file_types': {
      label: 'Accepted file types',
      description:
        'Mime patterns of files you may attach, e.g. text/*, application/pdf, application/zip; */* accepts any ' +
        'file. Text files are redacted with the log redaction rules before they are saved or sent.',
      control: chips(),
      effect: 'immediate',
    },
  }),

  ...group('retention', {
    'history.retention_days.*': {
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
      label: 'Keep activity log',
      description:
        'Days to keep activity log entries (the events behind Activity, run and task timelines and the audit log); ' +
        'the cleanup job deletes older ones. Empty = keep the whole log.',
      control: days,
      effect: 'immediate',
      unit: 'days',
      nullLabel: 'keep all',
      risk: 'careful',
    },
    'trash.retention_days': {
      label: 'Keep deleted projects',
      description: 'Days a deleted project stays restorable before it is purged for good.',
      control: days,
      effect: 'immediate',
      unit: 'days',
      risk: 'careful',
    },
    'transcripts.keep_per_mode': {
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
      label: 'Backups kept',
      description: 'The newest backups that are kept; older ones are deleted after each successful backup.',
      control: num(1, 365),
      effect: 'immediate',
      risk: 'careful',
    },
    'backups.path': {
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
      label: 'Back up transcripts',
      description: 'Include run transcripts in backups (they can be large on busy masters).',
      control: sw,
      effect: 'immediate',
    },
    'backups.registry': {
      label: 'Back up registry images',
      description:
        "Include the built-in container registry's images. They are large and can be rebuilt, so this is off.",
      control: sw,
      effect: 'immediate',
    },
    'backups.parts': {
      label: 'Parts of scheduled backups',
      description:
        'What scheduled backups (and Back up now without a choice) hold. Empty = everything, transcripts and the ' +
        'registry by their switches. A backup with the vault key opens every secret in it.',
      control: chips(BACKUP_PARTS, {
        database: 'Database',
        vault_key: 'Vault key',
        tls: 'Internal TLS',
        git: 'Built-in git repos',
        artifacts: 'Artifacts',
        transcripts: 'Transcripts',
        registry: 'Registry images',
        node: 'Node settings',
      }),
      effect: 'immediate',
      nullLabel: 'everything',
    },
    'whats_new.smoke_check': {
      label: 'Smoke check after an update',
      description:
        'After each master update, load the key pages (/, Inbox, Projects, Settings and their scripts) and the API ' +
        "health and version once. The result shows under What's new and in the update's inbox item; a failure " +
        'opens a health item. Master-wide: only the global value counts.',
      control: sw,
      effect: 'immediate',
    },
    'updates.check': {
      label: 'Check for VibeMachine updates',
      description:
        'Look for a newer VibeMachine release on GHCR (ghcr.io/vibemachine-hq/vibemachine) and read its release notes ' +
        'from GitHub, without a token. A new one shows here and in the Updates inbox item; nothing is installed by ' +
        'itself. Master-wide: only the global value counts.',
      control: sw,
      effect: 'immediate',
    },
    'updates.channel': {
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
      label: 'Check every',
      description: 'Hours between update checks (1–168). "Check now" in Settings › Updates & backups checks at once.',
      control: hours,
      effect: 'immediate',
      unit: 'h',
    },
    'updates.command': {
      label: 'Update command',
      description:
        'The command the update notice shows to install a new release (Settings › Updates & backups, the Updates ' +
        'inbox item); {tag} stands for its image tag, e.g. deploy.sh --tag {tag}. Empty: the install.sh --update ' +
        'line on an install.sh install. The master never installs a release by itself.',
      control: text,
      effect: 'immediate',
      nullLabel: 'install.sh line',
    },
    'workshop.sleep_after_days': {
      label: 'Workshop sleeps after',
      description: 'Days without a run or message before a workshop goes dormant and its sessions end. Empty = never.',
      control: days,
      effect: 'immediate',
      unit: 'days',
      nullLabel: 'never',
    },
    'workshop.archive_after_days': {
      label: 'Archive dormant workshops after',
      description: 'Days a workshop stays dormant before it is archived. Empty = never archive.',
      control: days,
      effect: 'immediate',
      unit: 'days',
      nullLabel: 'never',
    },
  }),

  ...group('advanced', {
    'doctor.interval_hours': {
      label: 'Self-test every',
      description:
        'Hours between scheduled self-tests of the master and every node (Settings → Diagnostics); it also runs ' +
        'once after each upgrade. Failing checks create an inbox item.',
      control: hours,
      effect: 'immediate',
      unit: 'h',
    },
    'db_health.growth_mb_per_day': {
      label: 'Database growth alert (MiB per day)',
      description:
        "An inbox item opens when the master's database file grows faster than this over the last 24 hours (Settings " +
        '→ About → Database shows what grows). Master-wide. Empty = off.',
      control: num(1),
      effect: 'immediate',
      unit: 'MiB/day',
      nullLabel: 'off',
    },
    'db_health.wal_mb': {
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
      label: 'Database lock failures alert (per minute)',
      description:
        'An inbox item opens when more writes than this fail on a busy (locked) database in a minute; 0 = any ' +
        'failure. Master-wide. Empty = off.',
      control: num(0),
      effect: 'immediate',
      nullLabel: 'off',
    },
    'db_health.samples': {
      label: 'Database alerts after samples in a row',
      description:
        'How many one-minute samples in a row must be over a database threshold before its item opens, and under ' +
        'it before the item resolves — higher ignores short spikes.',
      control: num(1, 120),
      effect: 'immediate',
    },
    'doctor.watch.tick_minutes': {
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
      label: 'Health item after bad checks in a row',
      description:
        'How many quick checks in a row must fail or warn before an inbox item opens — higher ignores short blips.',
      control: num(1),
      effect: 'immediate',
    },
    'doctor.watch.recover_after': {
      label: 'Resolve after good checks in a row',
      description:
        'How many quick checks in a row must pass before an open health item resolves itself — higher avoids ' +
        'items that flap open and closed.',
      control: num(1),
      effect: 'immediate',
    },
    'context.dynamic_budget_tokens': {
      label: 'Dynamic context budget',
      description:
        'Tokens of project context (tasks, memory, handoffs) added to each run’s prompt. More context helps the ' +
        'agent orient but costs on every run.',
      control: { kind: 'slider', min: 1000, max: 50_000, step: 500 },
      unit: 'tokens',
    },
    'context.repo_map_tokens': {
      label: 'Repo map budget',
      description:
        'Tokens of repository map (file tree and top-level symbols) the node adds to the prompt after checkout. ' +
        '0 = off.',
      control: { kind: 'slider', min: 0, max: 50_000, step: 500 },
      unit: 'tokens',
    },
    'context.code_search_tokens': {
      label: 'Code search budget',
      description: 'Tokens of git grep hits for the task’s terms the node adds to the prompt after checkout. 0 = off.',
      control: { kind: 'slider', min: 0, max: 50_000, step: 500 },
      unit: 'tokens',
    },
    'preview.ports': {
      label: 'Preview ports',
      description:
        'Ports inside a run you may open through the preview tunnel, e.g. a dev server on 5173. Other ports stay ' +
        'closed.',
      control: chips(),
      example: '5173',
    },
    'preview.host': {
      label: 'Preview host',
      description:
        'Domain for per-run preview origins (<run>-<port>.<host>) pointing at the master via a wildcard DNS record; ' +
        'off = path-based previews only. Empty = VIBEM_PREVIEW_HOST or <master ip>.sslip.io.',
      control: text,
      effect: 'immediate',
      nullLabel: 'automatic',
    },
    'git.poll_minutes': {
      label: 'Poll remotes every',
      description:
        'Minutes between checks of generic git remotes for pushes made outside VibeMachine, and between syncs of pull ' +
        'requests, issues and CI checks of merge branches with the git provider (repos with pull-request integration ' +
        'or issue sync; CI checks on GitHub, VM-1356). 0 = never poll.',
      control: minutes,
      effect: 'immediate',
      unit: 'min',
    },
    'integrations.health_minutes': {
      label: 'Check integrations every',
      description:
        'Minutes between health checks of enabled integrations (the cheapest authenticated call of each). One failure ' +
        'marks it degraded, two in a row failing with an inbox item; the next success clears it. 0 = never check.',
      control: minutes,
      effect: 'immediate',
      unit: 'min',
    },
    'integrations.poll_seconds': {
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
      label: 'Cache external secrets for',
      description:
        'Seconds a secret read from a secrets integration (HashiCorp Vault) is kept in memory. A value rotated in ' +
        'Vault is picked up within this time; when Vault is down, uses fail with a clear error after it. 0 = read on every use.',
      control: num(0, 3600),
      effect: 'immediate',
      unit: 's',
    },
    'integrations.smoke_spend_cap_usd.gemini': {
      label: 'Gemini smoke spend cap',
      description:
        'USD the Gemini test account of the live smoke tests may have spent this month (counted by the master); at the ' +
        'cap the smoke run skips Gemini as capped. 0 = never call it. Use a capped test key, never your main one.',
      control: { kind: 'number', min: 0, max: 1000, step: 0.5 },
      effect: 'immediate',
      unit: 'USD',
    },
    'integrations.smoke_spend_cap_usd.openrouter': {
      label: 'OpenRouter smoke spend cap',
      description:
        "USD the OpenRouter test key may have used (OpenRouter's own usage of the key); at the cap the smoke run skips " +
        'OpenRouter as capped. 0 = never call it. Give the key a credit limit on OpenRouter too.',
      control: { kind: 'number', min: 0, max: 1000, step: 0.5 },
      effect: 'immediate',
      unit: 'USD',
    },
    'integrations.roles.repo_host': {
      label: 'Repo host',
      description:
        'The git integration that hosts new repos of the project (kind git). An existing project moves with vibem project move-git once its repos are on the new host. Only enabled integrations of that kind allowed for the project. Only you can change it.',
      control: text,
      effect: 'immediate',
      nullLabel: 'not set',
    },
    'integrations.roles.registry': {
      label: 'Container registry',
      description:
        'The registry integration for run and deploy images (kind registry). Empty = none. Only enabled integrations of that kind allowed for the project. Only you can change it.',
      control: text,
      effect: 'immediate',
      nullLabel: 'not set',
    },
    'integrations.roles.issue_sources': {
      label: 'Issue sources',
      description:
        'Tracker integrations whose issues become tasks (kind tracker); each repo still opts in. Only enabled integrations of that kind allowed for the project. Only you can change it.',
      control: chips(),
      effect: 'immediate',
    },
    'integrations.roles.notify': {
      label: 'Notification channels (integrations)',
      description:
        'Notification integrations the owner is notified through (kind notify): setting it sets Notification channels to them (an added integration also joins every event already routed somewhere); per-event routing stays in Notifications. Only enabled integrations of that kind allowed for the project. Only you can change it.',
      control: chips(),
      effect: 'immediate',
    },
    'integrations.roles.ai': {
      label: 'AI accounts',
      description:
        'AI integrations runs may use, in order (kind ai). Empty = every allowed account. Only enabled integrations of that kind allowed for the project. Only you can change it.',
      control: chips(),
      effect: 'immediate',
    },
    'integrations.roles.deploy': {
      label: 'Deploy target',
      description:
        'Default deploy integration (kind deploy) offered to new pipeline steps. Empty = none. Only enabled integrations of that kind allowed for the project. Only you can change it.',
      control: text,
      effect: 'immediate',
      nullLabel: 'not set',
    },
    'integrations.issue_intake.rules': {
      label: 'Issue intake rules',
      description:
        'Which new issues of synced repos become tasks, tried in order (the first match decides, no match = ignored): ' +
        '{trust: owner|collaborator|contributor|anyone, min_merged_prs?, labels?, repos?, mode: auto|confirm|ignore, ' +
        'status?: backlog|ready}. auto = a task at once, confirm = an inbox card to create, merge into a task or ' +
        'decline. Default: you and collaborators get a backlog task, everyone else a card. Only you can change it.',
      control: json,
      effect: 'immediate',
    },
    'integrations.issue_intake.rate_limit_per_day': {
      label: 'Issues per author a day',
      description:
        'Issues one author may file a day before intake gets stricter: an auto rule asks first, a confirm rule ' +
        'ignores the issue. 0 = no limit. Only you can change it.',
      control: num(0, 1000),
      effect: 'immediate',
    },
    'integrations.issue_intake.comment_task_key': {
      label: 'Comment the task key on issues',
      description: 'When an issue becomes a task, comment its key on the issue. Only you can change it.',
      control: sw,
      effect: 'immediate',
    },
    'integrations.issue_intake.close_on_done': {
      label: 'Close issues when their task is done',
      description:
        'Close a synced issue with a comment when its task is done or cancelled. Off = only the comment. Only you can change it.',
      control: sw,
      effect: 'immediate',
    },
    'git.push_max_blob_mb': {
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
      label: 'Git proxy: operations waiting',
      description:
        'Git operations that may wait for a free slot. Beyond that the proxy refuses at once and git shows "VibeMachine ' +
        'git proxy is busy". Master-wide.',
      control: num(0, 10000),
      effect: 'immediate',
      risk: 'careful',
    },
    'git.proxy_queue_wait_s': {
      label: 'Git proxy: longest wait',
      description:
        'Seconds a git operation may wait for a free slot before it is refused with the busy message. Master-wide.',
      control: num(1, 86400),
      unit: 's',
      effect: 'immediate',
      risk: 'careful',
    },
    'git.proxy_op_timeout_min': {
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
      label: 'Commit author e-mail',
      description:
        'E-mail address VibeMachine commits with, next to the author name. Use an address your git host links to an ' +
        'account to show the commits under it; the .invalid default links to none.',
      control: text,
      example: 'agent@example.com',
      related: ['git.identity.name'],
    },
    'mirrors.max_blob_mb': {
      label: 'Mirror push blob limit',
      description:
        'Largest file (MiB) a commit pushed to a public mirror may add. Every mirror push first scans the commits the ' +
        'mirror does not have yet (gitleaks, this limit, the denied paths); a finding blocks the push and opens an ' +
        'inbox item.',
      control: num(1, 10240),
      unit: 'MiB',
      effect: 'immediate',
      risk: 'careful',
    },
    'mirrors.denied_paths': {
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
      label: 'Accepted mirror scan findings',
      description:
        'Findings of the mirror push scan you marked as false positives (the inbox item\'s "Mark false positive" ' +
        'adds them): <commit>:<file>:<rule>[:<line>], the commit may be * for any commit. A .gitleaksignore in the ' +
        'repo works too.',
      control: chips(),
      effect: 'immediate',
      risk: 'dangerous',
    },
    'security.secret_scan': {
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
      label: 'Dependency vulnerability scan',
      description:
        "How often trivy scans the lockfiles of every repo's merge branch for known vulnerabilities: off, weekly or " +
        'daily. Its vulnerability database takes about 1.8 GB in the data dir after the first scan.',
      control: sel(['off', 'weekly', 'daily']),
      effect: 'immediate',
      risk: 'careful',
    },
    'security.vuln_severity': {
      label: 'Lowest reported severity',
      description: 'Vulnerabilities of this severity and above are reported; lower ones are left out.',
      control: sel(['low', 'medium', 'high', 'critical']),
      effect: 'immediate',
    },
    'security.vuln_report': {
      label: 'Vulnerability report',
      description:
        'inbox = one notice per scan listing the vulnerable packages; tasks = one bug task per vulnerable package ' +
        '(critical = priority 0, high = 1), not filed again while one is open.',
      control: sel(['inbox', 'tasks']),
      effect: 'immediate',
    },
    'config_sync.enabled': {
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
      label: 'Sync milestones too',
      description: 'Also keep the project’s milestones (key, title, acceptance, order) in .vibemachine/project.yaml.',
      control: sw,
      effect: 'immediate',
    },
    'terminal.merge': {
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

/** Provider ids as people read them (`{p1}`, VM-734: 'switching to Claude', not 'claude'). */
const PROVIDER_NAMES: Readonly<Record<string, string>> = { claude: 'Claude', codex: 'Codex' };
const fill = (s: string, captured: string[]) =>
  s
    .replace(/\{p(\d+)\}/g, (m, n) => {
      const v = captured[Number(n) - 1];
      return v === undefined ? m : (PROVIDER_NAMES[v] ?? v);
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

/** Metadata of a concrete config path with `{n}` placeholders filled in; undefined when no pattern matches. */
export function settingMeta(path: string): SettingMeta | undefined {
  const key = settingPattern(path);
  if (!key) return undefined;
  const meta = SETTINGS_META[key] as SettingMeta;
  const captured = matchSettingPattern(key, path) ?? [];
  const control =
    meta.control.kind === 'model' && meta.control.providerPath
      ? { ...meta.control, providerPath: fill(meta.control.providerPath, captured) }
      : meta.control;
  return {
    ...meta,
    label: fill(meta.label, captured),
    description: fill(meta.description, captured),
    control,
    ...(meta.related ? { related: meta.related.map((r) => fill(r, captured)) } : {}),
  };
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
