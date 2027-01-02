import { z } from 'zod';
import { SESSION_MODES, WORK_MODES } from '../schemas/common.js';
import { GIT_IDENTITY_EMAIL, GIT_IDENTITY_NAME, PROVIDERS, type Provider } from '../schemas/common.js';
import { GPU_VENDORS } from '../schemas/device.js';
import { SKILL_NAME } from '../schemas/skill.js';
import {
  ATTACHMENT_FILE_MAX_MB,
  ATTACHMENT_IMAGE_TYPES,
  ATTACHMENT_INLINE_MAX_MB,
  ATTACHMENT_MAX_FILES,
  ATTACHMENT_TOTAL_MAX_MB,
} from '../schemas/attachment.js';
import { isValidTimeZone } from './schedule.js';
import { BACKUP_PARTS, EFFORTS } from './enums.js';
import { PermissionRoleDoc, PermissionUntilDoc } from '../permissions.js';
import { PERMISSION_ROLES } from '../permissions-catalog.js';

export { EFFORTS, REGISTRY_KINDS, type Effort, type RegistryKind } from './enums.js';

/** What happens when a run hits a usage limit (SPEC §6.4). */
export const ON_LIMIT_POLICIES = ['wait', 'fallback', 'ask'] as const;
/** `prompt_builder.dev.verification` (tasks VM-1031, VM-1602): weakest first. */
export const DEV_VERIFICATION = ['minimal', 'targeted', 'full'] as const;
/** `prompt_builder.test.verification` (task VM-1602). */
export const TEST_VERIFICATION = ['queue', 'full'] as const;
/** One rule of `verification.paths` (task VM-1745): touched paths → the checks they need. */
export const PathCheckRuleSchema = z
  .object({
    paths: z.array(z.string().trim().min(1).max(300)).min(1).max(50),
    commands: z.array(z.string().trim().min(1).max(1000)).max(20).default([]),
    e2e: z.array(z.string().trim().min(1).max(300)).max(20).default([]),
  })
  .strict();
export type PathCheckRule = z.output<typeof PathCheckRuleSchema>;
/** Where a run may start an allowlisted CI workflow (`run_rights.ci_workflows`, VM-3161). */
export const RUN_CI_TARGETS = ['own_branch', 'integration'] as const;
export type RunCiTarget = (typeof RUN_CI_TARGETS)[number];
/** One CI workflow runs may start themselves (VM-3161). */
export const RunCiWorkflowSchema = z
  .object({
    /** The workflow's file name in `.github/workflows/`. */
    workflow: z
      .string()
      .max(200)
      .regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*\.ya?ml$/, 'a workflow file name like nightly.yml'),
    on: z.array(z.enum(RUN_CI_TARGETS)).min(1).max(2),
    /** The project's repo it belongs to; absent = every repo of the project. */
    repo: z.string().trim().min(1).max(200).optional(),
    /** The inputs a run may set and the values it may give; any other input or value is refused. */
    inputs: z.record(z.string().min(1).max(100), z.array(z.string().max(300)).min(1).max(20)).default({}),
    /** Files the workflow runs: one that differs from the merge branch refuses a start on the run's own branch. */
    unchanged: z.array(z.string().trim().min(1).max(300)).max(20).default([]),
  })
  .strict();
export type RunCiWorkflow = z.output<typeof RunCiWorkflowSchema>;
/** `verification.level` (task VM-1756): how strictly work is checked, weakest first. */
export const VERIFICATION_LEVELS = ['quick', 'standard', 'thorough'] as const;
export type VerificationLevel = (typeof VERIFICATION_LEVELS)[number];
/**
 * `workflow.mode` (VM-1723): `direct` = dev, merge and test take turns (phases never overlap); `parallel` = everything
 * at once up to the limits.
 */
export const WORKFLOW_MODES = ['direct', 'parallel'] as const;
export type WorkflowMode = (typeof WORKFLOW_MODES)[number];
/** `failures.auto_diagnose` (task VM-1022). */
export const AUTO_DIAGNOSE_MODES = ['off', 'notify', 'act'] as const;
export const NOTIFICATION_CHANNELS = [
  'webpush',
  'telegram',
  'ntfy',
  'discord',
  'slack',
  'matrix',
  'smtp',
  'webhook',
] as const;
/**
 * Channels with answer buttons (approvals may be answered there; Discord and Matrix have none, tasks VM-839/840;
 * Slack only with its Socket Mode app token).
 */
export const ANSWERING_CHANNELS = ['webpush', 'telegram', 'ntfy', 'slack'] as const;
/**
 * What can notify (task 86, SPEC §11 routing): inbox items by kind — `inbox.blocking` (blocking questions and
 * `blocked` items, plus every urgent item), `inbox.approval` (gated actions), `inbox.question` (non-blocking),
 * `inbox.assumption` (agents' own decisions, task VM-97; no channel by default = digest/inbox only) — failed
 * runs, finished milestones, account limits / invalid logins, nodes going offline, and system health items (`health`,
 * task VM-145: type `health` items unless low urgency; urgent ones bypass quiet hours with `urgent_bypass_quiet`) and
 * the morning digest item (`digest`, task VM-200; it also carries the notifications held during quiet hours).
 */
export const NOTIFY_EVENTS = [
  'inbox_blocking',
  'inbox_approval',
  'inbox_question',
  'inbox_assumption',
  'run_failed',
  'milestone_done',
  'account_limit',
  'node_offline',
  'health',
  'digest',
] as const;
export type NotifyEvent = (typeof NOTIFY_EVENTS)[number];
/** Run network policy (SPEC §17.26): `full` internet, `allowlist` (+ required endpoints), `none` (required only). */
export const NETWORK_POLICIES = ['full', 'allowlist', 'none'] as const;
/** Tool update policies (SPEC §17.30, task 279): install new versions, ask the owner, or leave it to them. */
export const TOOL_POLICIES = ['auto', 'notify', 'manual'] as const;
/** Secret scan before every platform merge (task VM-1133): off, warn (merge and tell), block (no merge). */
export const SECRET_SCAN_MODES = ['off', 'warn', 'block'] as const;
/** Periodic dependency vulnerability scan (task VM-1134). */
export const VULN_SCAN_MODES = ['off', 'weekly', 'daily'] as const;
/** Days of the week as config values (`notifications.weekly_report.day`, task VM-1778), Monday first. */
export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Weekday = (typeof WEEKDAYS)[number];
/** Who adds a short summary to the weekly report (task VM-1939): nobody, or the project controller. */
export const WEEKLY_REPORT_SUMMARY = ['off', 'controller'] as const;
/** Severities, lowest first; the threshold reports itself and everything above. */
export const VULN_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
export type VulnSeverity = (typeof VULN_SEVERITIES)[number];
export const VULN_REPORTS = ['inbox', 'tasks'] as const;
/** Who may add Nix packages without the owner (SPEC §17.32): catalog packages only, nobody, everybody. */
export const PACKAGE_AGENT_POLICIES = ['catalog', 'ask', 'allow'] as const;
/** nixpkgs attribute path (`ripgrep`, `python3Packages.requests`). */
export const NIX_ATTR = /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}$/;
/** Prefix of a tool-list entry that names a nixpkgs attribute outside the catalog (SPEC §17.32.1, task VM-872). */
export const NIX_ENTRY_PREFIX = 'nix:';
/** A tool-list entry: a catalog name, or `nix:<attr>` for a nixpkgs package outside the catalog (task VM-872). */
export const TOOL_ENTRY = /^(?:[a-z0-9][a-z0-9_-]{0,63}|nix:[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127})$/;
/** `sessions.auto_sleep_minutes.<mode>` (task VM-957): 0 = never, else 5 min to a week. */
const AutoSleepMinutes = z
  .number()
  .int()
  .min(0)
  .max(7 * 24 * 60)
  .refine((n) => n === 0 || n >= 5, 'expected 0 (never) or at least 5 minutes');
/** Chats with the global controller open at once, the main one included (`sessions.global_controller_chats`, VM-3181). */
export const GLOBAL_CONTROLLER_CHATS = { default: 10, min: 1, max: 30 } as const;
const CHATS_RANGE = `expected a whole number from ${GLOBAL_CONTROLLER_CHATS.min} to ${GLOBAL_CONTROLLER_CHATS.max}`;
const ToolEntry = z.string().regex(TOOL_ENTRY, 'expected a catalog tool name or nix:<nixpkgs attribute>');
/** A nixpkgs git commit. */
export const NIXPKGS_REVISION = /^[0-9a-f]{40}$/;
/** An exact tool version (`2.1.325`, `1.0.0-beta.2`). */
export const TOOL_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?$/;
/** A `tools.pins` value (VM-1732): an exact tool version or a 40-hex nixpkgs commit. */
export const PIN_VALUE = /^(?:\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?|[0-9a-f]{40})$/;

/** What a `tools.pins` value pins (VM-1732): a tool `version` or a package's nixpkgs `commit`. */
export function pinKind(value: string): 'version' | 'commit' | null {
  if (NIXPKGS_REVISION.test(value)) return 'commit';
  return TOOL_VERSION.test(value) ? 'version' : null;
}

/** The entries of a pin list of one kind (`version`: tool versions, `commit`: nixpkgs commits). */
export function pinsOfKind(
  pins: Readonly<Record<string, string>> | undefined,
  kind: 'version' | 'commit',
): Record<string, string> {
  return Object.fromEntries(Object.entries(pins ?? {}).filter(([, v]) => pinKind(v) === kind));
}
/** nixos-26.05 on 2026-11-26 (channels.nixos.org/nixos-26.05/git-revision); `vibem pkg update-nixpkgs` moves it. */
export const DEFAULT_NIXPKGS_REVISION = '0dc498bfe49baeb18b0f9891e800b53bb2603193';
/** `run_as` values (task 139). */
export const RUN_AS = ['user', 'root'] as const;
/** Guard levels (VM-1684, VM-1729): the built-in run guards, the strict table, or the loose one (trusted projects). */
export const GUARD_LEVELS = ['normal', 'strict', 'loose'] as const;
/** Run runtimes (SPEC §3.4, task 467): a container per run, or a systemd unit on the node itself. */
export const RUN_RUNTIMES = ['docker', 'host'] as const;
/** What happens to a run above its GPU request's `vram_mb` (SPEC §4.8, task VM-191). */
export const GPU_ENFORCE_VRAM = ['warn', 'stop'] as const;
/**
 * Who does a new owner check (tasks VM-1761, VM-3124): `inbox.owner_checks`. `controller_first` (default) = a test run
 * does the steps a run can do and the owner gets those that need a person; steps no run can do are classified from
 * their text and go to the controller when they need nothing only the owner has (it answers with evidence, the owner
 * gets a notice). `owner` = every step is the owner's, and the controller takes none. `off` = no split and no routing
 * (every step is the owner's; "Take this check" in danger mode still hands one over).
 */
export const OWNER_CHECK_ROUTES = ['controller_first', 'owner', 'off'] as const;
export type OwnerCheckRoute = (typeof OWNER_CHECK_ROUTES)[number];

/** Who approves a finished design (VM-218): `task_types.design.approval`. */
export const DESIGN_APPROVALS = ['owner', 'controller', 'none'] as const;
export type DesignApproval = (typeof DESIGN_APPROVALS)[number];
export type GpuEnforceVram = (typeof GPU_ENFORCE_VRAM)[number];
export type RunRuntime = (typeof RUN_RUNTIMES)[number];
export type NetworkPolicy = (typeof NETWORK_POLICIES)[number];
/** An allow rule: `example.com`, `*.example.com`, an IPv4 address or an IPv4 CIDR. */
export const EGRESS_RULE =
  /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$|^(?:\d{1,3}\.){3}\d{1,3}(?:\/(?:[0-9]|[12][0-9]|3[0-2]))?$/;

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const TIME_RANGE = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;

/** Longest auto-resolve period: 90 days. */
export const AUTO_RESOLVE_MAX_MINUTES = 90 * 24 * 60;

const obj = <S extends z.ZodRawShape>(shape: S) => z.strictObject(shape);
/** An integration named in config (SPEC §17.44.5): its name, 1-64 characters without `/`. */
const IntegrationRef = z
  .string()
  .min(1)
  .max(64)
  .refine((s) => !s.includes('/'), { message: 'an integration name has no "/"' });

/**
 * Issue intake (task VM-843): how far the author of an issue is trusted, highest first. `owner` = the repo's owner,
 * `collaborator` = a repo collaborator or organisation member, `contributor` = an author with merged pull requests,
 * `anyone` = everybody.
 */
export const ISSUE_TRUST_LEVELS = ['owner', 'collaborator', 'contributor', 'anyone'] as const;
export type IssueTrustLevel = (typeof ISSUE_TRUST_LEVELS)[number];
/** What a matching rule does with a new issue: a task at once, an inbox card first, or nothing. */
export const ISSUE_INTAKE_MODES = ['auto', 'confirm', 'ignore'] as const;
export type IssueIntakeMode = (typeof ISSUE_INTAKE_MODES)[number];
/**
 * One issue intake rule (task VM-843): it matches an issue whose author is trusted at least `trust` (a contributor
 * needs `min_merged_prs` merged pull requests, default 1), that carries one of `labels` (case-insensitive; empty or
 * absent = any) and lives in one of `repos` (repo names; empty or absent = any). `status` is where `auto` puts the
 * task (default backlog).
 */
export const IssueIntakeRuleSchema = z.strictObject({
  trust: z.enum(ISSUE_TRUST_LEVELS),
  min_merged_prs: z.number().int().min(1).max(10_000).optional(),
  labels: z.array(z.string().min(1).max(100)).max(50).optional(),
  repos: z.array(z.string().min(1).max(200)).max(100).optional(),
  mode: z.enum(ISSUE_INTAKE_MODES),
  status: z.enum(['backlog', 'ready']).optional(),
});
export type IssueIntakeRule = z.infer<typeof IssueIntakeRuleSchema>;

/**
 * A notification target (VM-1352): one of {@link NOTIFICATION_CHANNELS} (the built-in channels, aliases of their
 * migrated integration rows) or the name of a notify integration the owner added (e.g. a second ntfy server). The master
 * refuses names nothing answers to (config refs, kind `notify`).
 */
export const NotificationTarget = z
  .string()
  .min(1)
  .max(64)
  .refine(
    (s) => s.trim() === s && !s.includes('/') && [...s].every((c) => c.charCodeAt(0) >= 32 && c !== '\u007f'),
    'a channel or notify integration name',
  );
const channelList = z.array(NotificationTarget);
/** Free-text prompt block ("additional instructions"), null = none. */
/** Actions the prompt builder can forbid (SPEC §6.3.1 "allowed actions"). */
export const PROMPT_FORBIDDABLE = [
  'system_packages',
  'sudo',
  'add_dependencies',
  'ci_config',
  'docs_spec',
  'db_migrations',
  'network',
  'docker',
  'hardware',
  'real_provider_calls',
] as const;
/**
 * Forbid values that also change the run's runtime (task 309): `network` narrows full egress to the allowlist,
 * `sudo`/`system_packages` keep the run non-root. Only the owner may remove them (task 312).
 */
export const RUNTIME_MAPPED_FORBID = [
  'network',
  'sudo',
  'system_packages',
] as const satisfies readonly (typeof PROMPT_FORBIDDABLE)[number][];
/** The session kinds with context thresholds (task VM-1679): every session mode plus the global controller. */
export const CONTEXT_KINDS = [...SESSION_MODES, 'global_controller'] as const;
/** One kind's context thresholds (task VM-1679): tokens, or a share of the context window when ≤ 1. */
/**
 * A context threshold (VM-1730: the unit is explicit): a number = tokens of the session's context, a string `"40%"` =
 * that share of the model's context window.
 */
export const CONTEXT_SHARE = /^(?:100|[1-9]?\d)(?:\.\d+)?%$/;
const contextValue = z.union([
  z.number().int().min(1000).max(100_000_000),
  z
    .string()
    .regex(CONTEXT_SHARE, 'tokens (a number) or a share of the context window like "40%"')
    .refine((v) => parseFloat(v) > 0, 'a share above 0%'),
]);
const contextThreshold = z.strictObject({ warn: contextValue, critical: contextValue.nullable() });
/**
 * Object keyed by work mode (dev, test, merge), every mode required in the effective config. Research and design are
 * task types of dev runs (VM-1840): their rules are `task_types.<type>`.
 */
const byMode = <T extends z.ZodType>(value: T) =>
  z.strictObject({ dev: value, test: value, merge: value } satisfies Record<(typeof WORK_MODES)[number], T>);
/** Every session mode, the work modes plus `controller` and `chat` (keys that also apply to interactive sessions). */
/**
 * The default vibem MCP tools of controllers and chats (task VM-854): sessions with a shell use the CLI and keep MCP
 * for long structured writes — task, memory and inbox bodies — and file attachments.
 */
export const CONTROLLER_MCP_TOOLS = [
  'create_task',
  'update_task',
  'bulk_tasks',
  'add_task_attachments',
  // Files for the owner in the chat (VM-1414), local files as `{path}`.
  'send_chat_files',
  'create_memory',
  'update_memory',
  'create_inbox_item',
  'answer_inbox_item',
  'add_inbox_message',
] as const;

/**
 * Chats hold a run token (VM-813): the structured-write tools a run token may call (no bulk_tasks, update_memory or
 * answer_inbox_item, which are owner/controller only).
 */
export const CHAT_MCP_TOOLS = [
  'create_task',
  'update_task',
  'add_task_attachments',
  'send_chat_files',
  'create_memory',
  'create_inbox_item',
  'add_inbox_message',
] as const;

const VIBEM_MCP_TOOL_LIST = z
  .array(z.string().regex(/^[a-z][a-z0-9_]*$/, 'expected a tool group or tool name'))
  .max(200);

const byRunMode = <T extends z.ZodType>(value: T) =>
  z.strictObject({
    dev: value,
    test: value,
    merge: value,
    controller: value,
    chat: value,
  } satisfies Record<(typeof SESSION_MODES)[number], T>);

/**
 * Builds the effective config schema (SPEC §5). Objects are strict, so typos in keys are validation errors with a
 * path instead of being silently ignored.
 */
function build() {
  const provider = z.enum(PROVIDERS);
  /** One cell of the model table (VM-1675): the model and effort a provider's runs of a mode use. */
  const modelCell = obj({ model: z.string().min(1), effort: z.enum(EFFORTS) });
  const runProfile = obj({
    /**
     * The run's limit. Derived from it (VM-1601, `runTimings`): no new task in the last `min(30, ⌊limit / 4⌋)` minutes
     * (409 `too_late_in_run`, VM-84) and the time-left warning `min(15, ⌊limit / 4⌋)` minutes before it (VM-169).
     */
    max_run_minutes: z.number().int().positive(),
    /**
     * "Finish and stop" (VM-1713): how long a run asked to finish its current task may take before it gets a soft stop
     * (2 minutes to commit and hand off). Absent = 30.
     */
    finish_timeout_minutes: z.number().int().min(1).max(480).optional(),
  });
  const labels = z.record(z.string(), z.string());
  const count = z.number().int().positive();
  /** Runaway guards per run (SPEC §17.19): most of each action a single run may take. */
  const guardLimits = obj({
    api_calls: count,
    tasks_created: count,
    inbox_items: count,
    prompt_edits: count,
    memory_entries: count,
  });
  /**
   * Work runs (VM-445): `self_raise_max` = how high a run of the mode may raise its own `tasks_created` limit, once
   * (`POST /runs/:id/guards/raise`); null = it cannot.
   */
  const runGuardLimits = guardLimits.extend({ self_raise_max: z.number().int().positive().max(1000).nullable() });
  const rate = obj({ per_minute: count, burst: count });
  const minutesOrNever = z.number().int().positive().max(AUTO_RESOLVE_MAX_MINUTES).nullable();
  const autoResolve = obj({ low: minutesOrNever, normal: minutesOrNever, urgent: minutesOrNever });

  /**
   * Rules of a task type that dev runs follow while they hold such a task (VM-1840; the research and design modes
   * before, VM-112/VM-521, SPEC §6.2.1). `write_paths`: globs the run may change; a run that changed anything else is
   * refused at its end (no merge). `max_tasks`: tasks of the type one dev run takes. `guards`: the run guards of a dev
   * run working on the type (in place of `guards.run.dev`).
   */
  const typeRules = obj({
    write_paths: z.array(z.string().min(1).max(200)).min(1).max(50),
    max_tasks: z.number().int().min(1).max(50),
    guards: runGuardLimits,
  });

  return obj({
    modes: byMode(runProfile),
    /**
     * The model table (VM-1675, owner 2026-12-13): per session mode and provider the model and effort its runs use.
     * The run's provider picks the column: the provider of the account the run gets, by account priority (VM-1906,
     * VM-1728; a chat names its own); a model rule or a task's
     * `model_override` adjusts one run; the limit fallback uses the other provider's cell.
     */
    models: (() => {
      const row = z.strictObject({ claude: modelCell, codex: modelCell } satisfies Record<Provider, typeof modelCell>);
      /**
       * Rows of the dev task types (VM-1957): a dev run of a research or design task takes the `research`/`design`
       * row instead of `dev` (they replace the built-in "research/design task: stronger model" rules).
       */
      return byRunMode(row).extend({ research: row, design: row });
    })(),
    /** Rules by task type (VM-1840): research and design tasks are dev work with their own paths and guards. */
    task_types: obj({
      /**
       * `test_verification` (VM-2736): false = a research task whose runs changed only `write_paths` closes at review
       * without a test run; true = it gets one like any other task.
       */
      research: typeRules.extend({ test_verification: z.boolean() }),
      /**
       * Measurements and checks (type `test`, VM-3175): plain dev work without paths or guards of its own.
       * `test_verification` false = a task whose runs changed only `research.write_paths` closes at review without a
       * test run that would measure again; true = it gets one like any other task.
       */
      test: obj({ test_verification: z.boolean() }),
      /**
       * Design review (VM-218, SPEC §6.2.1): who approves a finished design before its implementation starts —
       * `owner` (default; an approval item in the inbox), `controller` (the project controller reviews it against
       * DESIGN.md and may leave it to the owner) or `none` (done at once; the item is only a record).
       */
      design: typeRules.extend({
        approval: z.enum(DESIGN_APPROVALS),
        /** Design variant runs (VM-504) of a project at once. */
        concurrency: z.number().int().min(1).max(8),
        /**
         * Design variants (VM-504): with two or more profiles each design task is drawn once per profile (a design
         * subtask per variant, each run with that provider/model/effort and, when listed, only those accounts) and the
         * reviewer picks one. Empty or one profile = one design run. A task's label `variants:<n>` takes the first n
         * profiles (`variants:1` = no variants).
         */
        variants: z
          .array(
            obj({
              /** Variant name (folder `docs/design/proposals/<KEY>/<name>/`); default the provider, numbered when taken. */
              name: z
                .string()
                .regex(/^[a-z0-9][a-z0-9-]{0,30}$/)
                .optional(),
              provider,
              /** Default: the `models.design.<provider>` cell (the design task's own model when it is that provider's). */
              model: z.string().min(1).optional(),
              effort: z.enum(EFFORTS).optional(),
              /** Account names this variant's runs may use (in order); empty = the dev accounts. */
              accounts: z.array(z.string().min(1)).max(20).optional(),
            }),
          )
          .max(4),
      }),
    }),
    /**
     * Context thresholds per session kind (task VM-1679): `warn` and `critical` are tokens of the session's current
     * context (a number), or a share of its context window written `"40%"` (VM-1730; a bare fraction ≤ 1 migrates). A work run past `warn` is told to finish its step, hand
     * over and end (no new task; it ends succeeded "context limit"); past `critical` it gets a soft stop. A
     * controller is refreshed past `warn` once idle and right after the turn past `critical`. An absolute threshold
     * never exceeds 80 % (`warn`) / 95 % (`critical`) of a known window; `critical` null = none. See
     * {@link contextThresholds}.
     */
    context_limits: z.strictObject({
      dev: contextThreshold,
      test: contextThreshold,
      merge: contextThreshold,
      controller: contextThreshold,
      chat: contextThreshold,
      global_controller: contextThreshold,
    } satisfies Record<ContextKind, typeof contextThreshold>),
    /**
     * Work cycles (task VM-1606; `size` retired by VM-1786): `max_hours` is the longest dev phase of `workflow.mode`
     * direct — after it dev runs get 409 `cycle_full` for new tasks and the merge and test phases follow. A cycle (the
     * batch one test pass verifies) closes when a test pass starts.
     */
    cycle: obj({
      max_hours: z.number().positive(),
    }),
    /**
     * Verification level (task VM-1756): one baseline for how strictly work is checked. Its preset
     * ({@link VERIFICATION_PRESETS}) sets the verification keys ({@link VERIFICATION_KEYS}) no layer at or below the
     * level's layer sets; a key a layer sets there is an exception and wins. The path map (VM-1745) and a task's
     * `verification` field (VM-1746) add checks on top.
     */
    verification: obj({
      level: z.enum(VERIFICATION_LEVELS),
      /**
       * Checks by touched path (task VM-1745): a change touching one of `paths` (globs as in `merge.pre_gate`) needs
       * `commands` run by the dev run before review and `e2e` specs run by the test run. Dev runs see the map,
       * `vibem task review` answers the commands of the merged paths the run's log does not show, and test runs get
       * the commands and specs of their review queue. See `requiredChecks` (`path-checks.ts`).
       */
      paths: z.array(PathCheckRuleSchema).max(50),
    }),
    /**
     * Small own actions of runs (VM-3161): the CI workflows they may start and how often one run may use each right.
     * Who has the rights is `permissions.<role>`.
     */
    run_rights: obj({
      ci_workflows: z.array(RunCiWorkflowSchema).max(50),
      limits: obj({
        memory_edits: z.int().min(0).max(1000),
        inbox_withdrawals: z.int().min(0).max(1000),
        ci_starts: z.int().min(0).max(100),
        unblocks: z.int().min(0).max(100),
        raises: z.int().min(0).max(100),
        owner_tasks: z.int().min(0).max(100),
      }),
    }),
    require_test_verification: z.boolean(),
    /**
     * Pre-merge gate (task VM-1696): a branch whose changed paths touch a shared area (`shared_paths`: a file, a
     * directory ending in `/`, or a glob with `*` within a path segment and `**` across them), more than
     * `max_packages` packages (`packages/<name>`, `apps/<name>`, `libs/<name>`, `services/<name>`) or carries more than
     * `max_tasks` tasks gets `commands` run on it, merged with the current `merge_to`, before it merges. No commands =
     * off (the default). See `preGateDecision` (`merge-gate.ts`).
     */
    merge: obj({
      pre_gate: obj({
        shared_paths: z.array(z.string().trim().min(1).max(300)).max(200),
        max_packages: z.number().int().min(1).max(100).nullable(),
        max_tasks: z.number().int().min(1).max(100).nullable(),
        commands: z.array(z.string().trim().min(1).max(1000)).max(20),
      }),
    }),
    /**
     * Retrospectives (task VM-15): after this many tasks reached `done` since the previous retrospective, the master
     * files a research task that analyses the period's failures and files proposals. null = off (the default).
     */
    retrospective: obj({
      every_tasks: z.number().int().min(5).max(1000).nullable(),
    }),
    /**
     * Stuck-in-review watchdog (task VM-138): a task in review longer than this many hours (or touched by two test runs
     * without verify/reject) raises one low-urgency inbox item with its last handoff. null = off.
     */
    review: obj({
      stale_after_hours: z.number().positive().max(8760).nullable(),
      /**
       * Parent tasks (task VM-108): the status every subtask must reach before the parent completes on its own —
       * `done` (default) or `review` (the parent then goes to review with them, for one test run).
       */
      complete_parent_on: z.enum(['done', 'review']),
    }),
    /**
     * Duplicate tasks (task VM-1021): a create through the API is compared with the project's open tasks — a normalised
     * exact title, or a lexical similarity (title trigrams, description words; no LLM) from `threshold` on (null = exact
     * titles only). Runs are refused (`duplicate_task`), the owner and controllers warned (`possible_duplicate`,
     * `allow_duplicate` proceeds); a run repeating a create of the same title within `DUPLICATES_WINDOW_MINUTES` (10)
     * gets its first task back.
     */
    duplicates: obj({
      enabled: z.boolean(),
      threshold: z.number().min(0.5).max(1).nullable(),
    }),
    stall: obj({ limit: z.number().int().positive(), cooldown_minutes: z.number().int().nonnegative() }),
    /**
     * Automatic failure diagnosis (task VM-1022): a failed run or merge problem goes to the controller (`act`), only
     * to the owner as a notice (`notify`), or nowhere (`off`); at most `DIAGNOSES_PER_HOUR` (6) new causes per project
     * reach the controller, the rest go to the owner.
     */
    failures: obj({
      auto_diagnose: z.enum(AUTO_DIAGNOSE_MODES),
    }),
    limits: obj({
      /** `fallback`: a run whose provider has no usable account uses the other provider's `models` cell (VM-1675). */
      on_limit: z.enum(ON_LIMIT_POLICIES),
      wait: obj({ max_hours: z.number().positive(), then: z.enum(['ask', 'fallback']) }),
      /**
       * Limit pacing (VM-1809, SPEC §17.8): while every account a project's dev runs may use is forecast to run out
       * before its window resets, one dev run at a time, L tasks wait for the reset and S tasks, merge and test runs
       * take the cheapest cell of the provider's model table.
       */
      pacing: z.boolean(),
      // Which account a run gets is the account's priority, then headroom (VM-1728): no setting here.
    }),
    budget: obj({
      daily_usd: z.number().positive().nullable(),
      per_run_usd: z.number().positive().nullable(),
      /**
       * Task cost outliers (VM-1748): a task whose cost passes this many times the project's median cost of finished
       * tasks of its size gets one owner notice and a marked card; null = no outlier check.
       */
      task_cost_outlier: z.number().min(1).max(100).nullable(),
    }),
    /**
     * Model policy (SPEC §17.23, task 175): the first matching rule adjusts the `models` cell's provider/model/effort
     * for one run (a rule's `provider` without `model` takes that provider's cell); a task's `model_override` wins; a
     * provider without a usable account switches to the other provider's cell when `limits.on_limit` is `fallback`.
     */
    model_policy: obj({
      rules: z
        .array(
          obj({
            /** All given conditions must hold (lists: any of). */
            when: obj({
              modes: z.array(z.enum(WORK_MODES)).optional(),
              providers: z.array(provider).optional(),
              types: z.array(z.string().min(1)).optional(),
              labels: z.array(z.string().min(1)).optional(),
              /** Task sizes (VM-1659): S/M/L. */
              sizes: z.array(z.enum(['S', 'M', 'L'])).optional(),
              min_attempts: z.number().int().nonnegative().optional(),
              /** Share of `budget.daily_usd` spent today, 0–100. */
              min_budget_pct: z.number().min(0).max(100).optional(),
            }),
            set: obj({
              provider: provider.optional(),
              model: z.string().min(1).optional(),
              effort: z.enum(EFFORTS).optional(),
            }),
            reason: z.string().min(1).max(200),
          }),
        )
        .max(50),
    }),
    /**
     * Node labels per mode, and how placement counts the memory of a node's active runs (VM-1311): `reserved` (their
     * requests) or `used` (their peak live use over the last `memory_window_min` minutes × (1 + `memory_headroom_pct`
     * %), at least `memory_floor_mb`; unmeasured runs count their request). A node with an OOM kill in the last
     * `memory_oom_fallback_min` minutes counts reserved; in `used` mode a node whose swap is more than
     * `memory_swap_max_pct` % used, or whose memory PSI (`full` avg10, VM-1317) is above `memory_psi_max` %, takes no
     * new run. The node setting `placement.memory_mode` overrides the mode.
     */
    placement: byMode(obj({ require: labels, prefer: labels })).extend({
      memory_mode: z.enum(['reserved', 'used']),
      memory_headroom_pct: z.number().int().min(0).max(500),
      memory_floor_mb: z.number().int().min(64).max(65536),
      memory_window_min: z.number().int().min(1).max(120),
      memory_oom_fallback_min: z.number().int().min(0).max(1440),
      memory_swap_max_pct: z.number().int().min(1).max(100),
      memory_psi_max: z.number().min(1).max(100),
    }),
    /**
     * Per-run resources (SPEC §4.7.1, task 212): `limits` are enforced by Docker, `requests` are what placement
     * reserves on a node (null = the limit, or {@link RUN_REQUEST_FALLBACK} under an automatic limit; a request above
     * the limit is capped at it). CPU and memory limits are null by default = the node's per-run max (task VM-130).
     * The pre-212 keys `resources.mem_limit_mb|cpus|pids` are still accepted in every layer and read as `resources.limits.memory_mb|cpus|pids` ({@link normalizeConfigLayer}).
     */
    resources: obj({
      limits: obj({
        /** null (default) = the node's per-run max (task VM-130); a number caps the run. */
        cpus: z.number().positive().max(512).nullable(),
        /** null (default) = the node's per-run max, shared with the other active runs (task VM-130). */
        memory_mb: z.number().int().min(256).nullable(),
        pids: z.number().int().positive(),
        disk_gb: z.number().positive(),
        /**
         * GPUs every run asks for (SPEC §4.8, task VM-271): `{count, vendor?, min_vram_mb?, vram_mb?}`; null (default) =
         * none. A task's `requirements.gpu` wins. Placement takes only nodes that can give them.
         */
        gpu: obj({
          count: z.number().int().min(1).max(16),
          vendor: z.enum(GPU_VENDORS).optional(),
          min_vram_mb: z.number().int().min(1).optional(),
          vram_mb: z.number().int().min(1).optional(),
        }).nullable(),
      }),
      requests: obj({
        cpus: z.number().positive().max(512).nullable(),
        memory_mb: z.number().int().min(64).nullable(),
        pids: z.number().int().positive().nullable(),
        disk_gb: z.number().positive().nullable(),
      }),
      /**
       * A work run killed for its memory limit is started again once with 1.5× the limit (capped at the node's per-run
       * max) when a node has room (task VM-322); `off` leaves it to the owner.
       */
      oom_retry: z.enum(['on', 'off']),
    }),
    /**
     * GPU VRAM monitoring (SPEC §4.8, task VM-191): VRAM cannot be hard-limited on most GPUs, so the node reports what
     * each run's processes use and a run above its GPU request's `vram_mb` gets a warning (`warn`, default: run event +
     * inbox item) or is stopped with reason `vram_quota` (`stop`).
     */
    gpu: obj({ enforce_vram: z.enum(GPU_ENFORCE_VRAM) }),
    /**
     * User of the run container per mode (task 139): `user` = the node user's uid (never root, even when the node
     * runs as root), `root` = container root with the few capabilities package managers need.
     */
    run_as: byMode(z.enum(RUN_AS)),
    /**
     * Runtime per mode (SPEC §3.4, task 467): `docker` (default) or `host` (a systemd unit on the node, weaker isolation,
     * no egress allowlists). Placement only picks nodes that offer it; chats and controllers use the dev value.
     */
    runtime: byMode(z.enum(RUN_RUNTIMES)),
    /**
     * Setup script of host runs (task VM-33, SPEC §3.4): shell text the node runs once per node and script hash before
     * the project's first host run, as the run user (root only for root runs). Owner-only config text, never a repo
     * file (repo content is agent-writable). null = none.
     */
    host_setup: z.string().max(20_000).nullable(),
    /**
     * Root setup of host runs (task VM-35, decision 66): system steps (apt, …) the node runs as root once per node and
     * script hash before a host run, whatever the run user. Owner-only — no controller or run may change it, not
     * even with the danger switch — and never a repo file. null = none.
     */
    host_root_setup: z.string().max(20_000).nullable(),
    /**
     * Full machine access (decision 67, task VM-36): every run of the project gets the whole machine — host runs as the
     * run user with passwordless sudo (a sudoers drop-in the node manages) or as root with `run_as: root`; Docker runs
     * as container root with Docker's default capabilities. Network policy full and every prompt-builder action
     * allowed. Runs only go to nodes whose owner set `runtime.allow_full_access`. Owner-only, like `host_root_setup`:
     * no controller or run may change it, not even with a danger switch.
     */
    full_access: z.boolean(),
    /**
     * Test machines (task VM-534, SPEC §17.43): runs of the project may ask nodes whose owner set
     * `runtime.allow_test_machines` for a throwaway privileged test machine (systemd + dockerd). Owner-only, like
     * `full_access`: no controller or run may change it, not even with a danger switch.
     */
    test_machines: obj({ enabled: z.boolean() }),
    docker_in_run: obj({ enabled: z.boolean(), mem_limit_mb: z.number().int().min(256) }),
    network: byMode(
      obj({
        policy: z.enum(NETWORK_POLICIES),
        allow: z.array(
          z
            .string()
            .max(253)
            .regex(EGRESS_RULE, 'expected a host name, *.domain, IPv4 address or IPv4 CIDR (lower case)'),
        ),
      }),
    ),
    /**
     * Tool updates on nodes (SPEC §17.30, task 279): policy per tool (`auto` installs new versions, `notify` asks the
     * owner in the inbox, `manual` only through `vibem tool update`) and how often nodes are checked.
     */
    tools: obj({
      policy: z.record(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'expected a tool name'), z.enum(TOOL_POLICIES)),
      check_interval_hours: z.number().positive().max(720),
      /**
       * The one pin list (VM-1732; `packages.pins` merged into it): a tool name → an exact version a project's runs use
       * instead of the node's `current` (task 280), e.g. `{claude: "2.1.325"}`, installed when missing and kept by
       * updates while pinned; a nixpkgs attribute → the 40-hex nixpkgs commit its package is kept at instead of
       * `packages.nixpkgs` (task 298), e.g. `{postgresql: "<commit>"}`. The value tells which (`pinKind`).
       */
      pins: z.record(
        z.string().regex(NIX_ATTR, 'expected a tool name or a nixpkgs attribute'),
        z.string().regex(PIN_VALUE, 'expected an exact version such as 2.1.325 or a 40-hex nixpkgs commit'),
      ),
      /**
       * Tools every run of the project needs besides its provider CLI (task 288), e.g. `[playwright]` for a project's
       * own browser tests; a node installs a missing one (latest) before the run starts. Browser MCP servers add theirs.
       */
      require: z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'expected a tool name')).max(50),
      /**
       * Master-level preinstall list (global, task 266): every node installs these tools (latest) on join and when
       * the list changes, as `tool_preinstall` jobs; chosen at owner setup (`recommended` | `none` | a list).
       */
      preinstall: z.array(ToolEntry).max(500),
      /**
       * The project's own tool list (SPEC §17.32.1, task VM-872; effective per project): its `nix` entries (catalog
       * names with a nixpkgs source or `nix:<attr>`) go into the project's Nix profile on every node, besides the
       * legacy `packages.project` until the migration (VM-873).
       */
      project: z.array(ToolEntry).max(500),
      /**
       * Which tools and packages agents may add during runs without asking (SPEC §17.32.1); the one agent policy
       * (VM-1732: `packages.agent_policy` migrated into it). Owner-only.
       */
      agent_policy: z.enum(PACKAGE_AGENT_POLICIES),
      /**
       * Format-drift conformance (task 217, SPEC §17.31): after an update of claude/codex the node makes one cheap real
       * call with a node login of the provider (none → skipped) and compares its output with the mock's schema;
       * drift opens an inbox item. `off` never spends a call.
       */
      conformance: z.enum(['on', 'off']),
      /**
       * Owner-added catalog entries (task 296): nixpkgs packages under a catalog name, selectable for `preinstall`
       * like the seed entries: `{rg2: {attr: ripgrep, category: search, description: …}}`.
       */
      custom: z.record(
        z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'expected a tool name'),
        z.strictObject({
          attr: z.string().regex(NIX_ATTR, 'expected a nixpkgs attribute'),
          category: z.string().regex(/^[a-z]{1,20}$/),
          description: z.string().min(1).max(300),
          smoke: z.string().max(300).optional(),
          size_mb: z.number().nonnegative().max(100_000).optional(),
          licence: z.string().max(100).optional(),
        }),
      ),
      /**
       * Skipped tool versions (task VM-1266): `{codex: "0.142.1"}` hides held updates (policy `notify`) of that tool up
       * to and including that version from the updates digest and the Tools tab; a newer version is offered again.
       */
      skip: z.record(
        z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'expected a tool name'),
        z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?$/, 'expected an exact version such as 0.142.1'),
      ),
      /** Per-node exclusions from `preinstall`, by node name: `{pi: [playwright]}`. */
      exclude: z.record(
        z.string().min(1).max(64),
        z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'expected a tool name')).max(50),
      ),
    }),
    /**
     * Nix packages (SPEC §17.32, task 298): declarative lists every node converges to. `shared` (global layer) goes
     * into every node's shared profile, `project` (effective per project) into the project's profile; pins live in
     * `tools.pins` (a 40-hex commit keeps a package at another nixpkgs commit than `nixpkgs`, VM-1732).
     */
    packages: obj({
      nixpkgs: z.string().regex(NIXPKGS_REVISION, 'expected a 40-hex nixpkgs commit'),
      /** Channel `nixpkgs` follows for updates and search (channels.nixos.org). */
      channel: z.string().regex(/^(nixos|nixpkgs)-[a-z0-9.-]{1,40}$/, 'expected a channel such as nixos-26.05'),
      shared: z.array(z.string().regex(NIX_ATTR, 'expected a nixpkgs attribute such as ripgrep')).max(500),
      project: z.array(z.string().regex(NIX_ATTR, 'expected a nixpkgs attribute such as ripgrep')).max(500),
      /** Packages agents may add during runs without approval under `tools.agent_policy: catalog`. */
      catalog: z.array(z.string().regex(NIX_ATTR, 'expected a nixpkgs attribute')).max(1000),
    }),
    /** MCP catalog names enabled per session mode (controller/chat sessions too, task 350). */
    mcp: byRunMode(z.array(z.string().min(1))),
    /**
     * Skills enabled per session mode (SPEC §13.2, task 145): names of built-in or custom skills; a custom skill named
     * like a built-in replaces it (project > global > built-in). Unknown names are skipped.
     */
    skills: byRunMode(z.array(z.string().regex(SKILL_NAME, 'expected a skill name such as ui-testing')).max(100)),
    /**
     * The built-in `vibem` MCP server (SPEC §13.1, task 350): per session mode the tool groups (`tasks`, `inbox`, …)
     * and/or tool names it offers (`VIBEM_MCP_TOOLS`); `[]` = every tool the session's token may call. Whether a mode
     * gets the server at all is `mcp.<mode>` (default: controller and chat).
     */
    vibem_mcp: obj({
      tools: byRunMode(VIBEM_MCP_TOOL_LIST).extend({
        /** The global controller's allowlist (default the controllers' small write set, task VM-854). */
        global_controller: VIBEM_MCP_TOOL_LIST,
      }),
    }),
    /** Ports inside a run the owner may open through the tunnel (`/preview/<run>/<port>/`, SPEC §17.10, task 158). */
    preview: obj({
      ports: z.array(z.number().int().min(1).max(65_535)).max(64),
      /**
       * Host suffix of per-run preview origins `<run>-<port>.<host>` (global; decision 47, task 271): an own wildcard
       * domain (`*.<host>` → the master), `off` (sandboxed path mode only) or null = `VIBEM_PREVIEW_HOST`, else
       * `<master ip>.sslip.io`.
       */
      host: z
        .string()
        .max(200)
        .regex(
          /^(off|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)$/,
          'expected a lower-case DNS name such as preview.vibem.lan, or off',
        )
        .nullable(),
    }),
    /** Gated actions that need owner approval. */
    gates: z.array(z.string().min(1)),
    /**
     * What the master does when the owner approves a gated action (task 53): a webhook POSTed by a master job with
     * the approval (HMAC-SHA256 signature from vault secret `secret` in `X-VibeMachine-Signature`). Gates without a
     * hook only unblock the waiting agent. Owner-only config.
     */
    gate_hooks: z.record(
      z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'expected a gate name'),
      obj({
        webhook: z.url({ protocol: /^https?$/ }),
        secret: z
          .string()
          .regex(/^[A-Z][A-Z0-9_]{0,63}$/, 'expected a vault secret name')
          .nullable()
          .optional(),
        /** Default 30. */
        timeout_seconds: z.number().int().min(1).max(600).optional(),
      }),
    ),
    context: obj({
      dynamic_budget_tokens: z.number().int().positive(),
      /** Repo map (file tree + top-level symbols) the node adds after checkout; 0 = off (SPEC §17.17, task 164). */
      repo_map_tokens: z.number().int().min(0).max(50_000),
      /** `git grep` hits for the task's terms the node adds after checkout; 0 = off (task 164). */
      code_search_tokens: z.number().int().min(0).max(50_000),
    }),
    /**
     * Prompt builder (SPEC §6.3.1, task 142): structured options that pick the harness blocks of each run mode.
     * Defaults render the built-in harness unchanged. The free-text additional instructions (`extra`) left the config
     * for the Rules page (VM-1735: the versioned prompts `rules` and `rules.<mode>`).
     */
    prompt_builder: obj({
      dev: obj({
        /**
         * What a dev run verifies before each task goes to review (tasks VM-1031, VM-1602, proposal VM-1592 §4.6):
         * `minimal` = typecheck/build of the touched packages, lint of the changed files and only the tests the task
         * added or changed; `targeted` = also the tests covering the touched files and packages; `full` = also the
         * project's full quality gate including e2e (skipped for docs-only changes). Below `full` the run container
         * refuses e2e (the e2e guard); test runs run it.
         */
        verification: z.enum(DEV_VERIFICATION),
        /** Real-browser checks of changed pages. */
        ui_checks: z.enum(['changed_pages', 'off']),
        /** Parallel subagents the agent may use (null = not mentioned, 0 = none). */
        subagents: z.number().int().min(0).max(8).nullable(),
        /** Actions the agent must not take. */
        forbid: z.array(z.enum(PROMPT_FORBIDDABLE)),
      }),
      test: obj({
        /**
         * What one test pass runs (task VM-1602): `queue` = per task its acceptance, the tests covering its changes, the
         * e2e specs its handoff names plus the affected tier and browser checks of the pages it changed; `full` = also
         * the full suites and quality gate once per pass, browser checks of the app and exploration of `focus`.
         * Projects without a web UI skip the browser checks.
         */
        verification: z.enum(TEST_VERIFICATION),
        /** Test runs may add or fix tests (never product code). */
        may_write_tests: z.boolean(),
        /** Areas for exploratory testing. */
        focus: z.array(z.string().min(1).max(200)).max(20),
        forbid: z.array(z.enum(PROMPT_FORBIDDABLE)),
      }),
      merge: obj({
        /** Most merge tasks one merge run claims and merges in one pass (VM-327). */
        max_tasks: z.number().int().min(1).max(100),
        /** When a conflict goes to the owner: product decisions only, every non-trivial conflict, or never. */
        ask_owner: z.enum(['product_decisions', 'always', 'never']),
        forbid: z.array(z.enum(PROMPT_FORBIDDABLE)),
      }),
    }),
    /** Owner UI preferences (task 529). */
    ui: obj({
      /** Message composers: `enter` = Enter sends, Ctrl/Shift+Enter new line; `ctrl_enter` = Ctrl+Enter sends. */
      send_with: z.enum(['enter', 'ctrl_enter']),
    }),
    /**
     * Images and files attached to chat messages (task 537). Images larger than `image_max_px` on their long side or
     * `image_max_mb` are downscaled/re-encoded in the browser; the master refuses what is still too large (413).
     */
    attachments: obj({
      max_files: z.number().int().min(1).max(ATTACHMENT_MAX_FILES),
      /** Image types sent to the provider as image input; other images count as files. */
      image_types: z.array(z.enum(ATTACHMENT_IMAGE_TYPES)),
      image_max_px: z.number().int().min(256).max(8000),
      /** Images travel inline (base64) to the provider: at most the inline ceiling. */
      image_max_mb: z.number().positive().max(ATTACHMENT_INLINE_MAX_MB),
      /** Files above the inline ceiling are uploaded first (task VM-2106). */
      file_max_mb: z.number().positive().max(ATTACHMENT_FILE_MAX_MB),
      total_max_mb: z.number().positive().max(ATTACHMENT_TOTAL_MAX_MB),
      /** Mime patterns of accepted files (`text/*`, `application/pdf`; `*\/*` = any). */
      file_types: z.array(z.string().min(1).max(200)),
    }),
    /** Project files (SPEC §17.46, task VM-3075): large files outside git that every run of the project sees. */
    project_files: obj({
      /** Most one project may store on the master (equal files count once). */
      max_gb: z.number().positive().max(100_000),
      /** Free space a transfer leaves on the disk of the master and of a node. */
      min_free_gb: z.number().min(0).max(10_000),
    }),
    schedule: obj({
      /** Owner timezone (IANA, e.g. `Europe/Lisbon`); null = UTC (SPEC §17.24, VM-1736). */
      timezone: z.string().refine(isValidTimeZone, 'expected an IANA timezone such as Europe/Lisbon').nullable(),
      /** Allowed work windows (`HH:MM-HH:MM`); empty = always. */
      work_windows: z.array(z.string().regex(TIME_RANGE, 'expected HH:MM-HH:MM')),
      quiet_hours: z.string().regex(TIME_RANGE, 'expected HH:MM-HH:MM').nullable(),
    }),
    /**
     * Inbox auto-resolve (SPEC §17.24): minutes until the default option applies, per type and urgency; null = never.
     * Only items with a default; approvals never (gated actions need the owner).
     */
    inbox: obj({
      auto_resolve_minutes: obj({
        question: autoResolve,
        decision: autoResolve,
        proposal: autoResolve,
        blocked: autoResolve,
        /**
         * Agent decisions (`vibem assume`, task VM-97; always low urgency): minutes until they count as confirmed by
         * the owner; default 48 h, null = never.
         */
        assumption: minutesOrNever,
      }),
      /**
       * Which agent decisions (`vibem assume`) become an inbox card (task VM-1621): `risky_only` = only those the run
       * marks `--risky <kind>` (`ASSUMPTION_RISKS`, task VM-3122), `all` = every one, `off` = none. The others are recorded confirmed
       * (Archive, reviewable), on the task and in the daily digest.
       */
      assumption_cards: z.enum(['off', 'risky_only', 'all']),
      /**
       * Who does a new owner check (task VM-1761, {@link OWNER_CHECK_ROUTES}): `controller_first` (default) sends the
       * checks that need no owner device, login, credential or hardware to the controller, `owner` keeps every one
       * with the owner (the controller takes none), `off` routes nothing.
       */
      owner_checks: z.enum(OWNER_CHECK_ROUTES),
      /**
       * Minutes a call of a controller or chat session waits for the owner's confirmation before it expires unexecuted
       * (task VM-3111; its card stands in the session's chat). Other callers' requests wait 30 minutes. Owner-only.
       */
      confirmation_minutes: z.number().int().min(5).max(1440),
      /** Quiet hours pause the countdown. */
      pause_in_quiet_hours: z.boolean(),
      /**
       * Stale items (task VM-934): an open item whose linked tasks are all done or cancelled, whose asking run ended
       * with nothing left that waits for it, or that repeats an answered item is marked stale. `auto` resolves it with a
       * note after `stale_resolve_minutes`; `mark` only marks it (the owner clears it from the inbox header).
       */
      stale: z.enum(['auto', 'mark']),
      /** Minutes a stale item stays visible (marked) before `stale: auto` resolves it; 0 = at the next sweep. */
      stale_resolve_minutes: z.int().min(0).max(AUTO_RESOLVE_MAX_MINUTES),
    }),
    notifications: obj({
      urgent_bypass_quiet: z.boolean(),
      /**
       * Approvals answered from notifications (decision 66, task 488; one flag per channel column since VM-1734, which
       * replaced `allow_approvals` and `allow_approvals_channels`): approval items get their Approve/Reject buttons in
       * a channel whose flag is on (one-time signed answers, like other inbox items). A notify integration the owner
       * added follows the flag of its provider (an added ntfy server: `ntfy`). Owner-only: a compromised channel (a
       * hijacked Telegram account, a readable ntfy topic) could approve deploys or package installs.
       */
      approvals: obj({
        webpush: z.boolean(),
        ntfy: z.boolean(),
        telegram: z.boolean(),
        slack: z.boolean(),
      } satisfies Record<(typeof ANSWERING_CHANNELS)[number], z.ZodType>),
      /**
       * Time of the morning digest (owner timezone): notifications held during quiet hours go out as one push, and the
       * digest inbox item is created. Null = when the quiet hours end (no quiet hours: no digest item).
       */
      digest: z.string().regex(HHMM, 'expected HH:MM').nullable(),
      /** The morning digest as an inbox item (task VM-200): an overnight summary built by code; off = push only. */
      digest_inbox: z.boolean(),
      /**
       * The weekly report per project (task VM-1778): once a week at `day` and `time` (owner timezone; held until the
       * quiet hours end) each active project gets one `report` inbox item — done by milestone (with the UI
       * screenshots), next, stuck and why, spend vs the week before, decisions — built by code, and a push on the
       * `digest` route. A project layer turns it off for one project (`enabled: false`). `summary: controller` (task
       * VM-1939) also posts the report into the project controller's chat and asks it for a short plain summary on the
       * item (one controller turn; off = no provider usage).
       */
      weekly_report: obj({
        enabled: z.boolean(),
        day: z.enum(WEEKDAYS),
        time: z.string().regex(HHMM, 'expected HH:MM'),
        summary: z.enum(WEEKLY_REPORT_SUMMARY),
      }),
      // The channels' own settings (telegram, ntfy, discord, slack, matrix, smtp, webhook) live on their integration
      // rows since Settings v2 (VM-1693); the stored keys are dropped with a notice (`migrateConfigLayer`).
      /**
       * Where the owner opens VibeMachine (e.g. http://192.0.2.10:3100): "Open" links in Telegram and ntfy and the
       * address ntfy answer buttons call; null = no links or buttons.
       */
      ui_url: z
        .url()
        .refine((u) => /^https?:\/\//.test(u), 'an http(s) URL')
        .nullable(),
      /**
       * Master-down watchdog (task VM-144): nodes get the enabled channels' credentials (over TLS or loopback only)
       * and alert on their own when the master stays unreachable for `after_minutes`; the outage becomes a health
       * item once the master is back.
       */
      watchdog: obj({
        enabled: z.boolean(),
        after_minutes: z.number().int().min(1).max(1440),
      }),
      /**
       * The notification table (VM-1734): the channels each event kind goes to (task 86) — built-in channels and notify
       * integrations the owner added, by name. A channel is on where the table names it; one no event names sends
       * nothing (`notifications.channels` was retired into this table, VM-1734).
       */
      routes: obj({
        inbox_blocking: channelList,
        inbox_approval: channelList,
        inbox_question: channelList,
        inbox_assumption: channelList,
        run_failed: channelList,
        milestone_done: channelList,
        account_limit: channelList,
        node_offline: channelList,
        health: channelList,
        digest: channelList,
      } satisfies Record<NotifyEvent, typeof channelList>),
    }),
    /**
     * Danger mode and its workspace (decision 51, task VM-471, VM-1929): owner-only. The danger switches
     * `allow_approvals` / `allow_security_changes` / `allow_all` are permission presets now (`permissions_presets`,
     * VM-1928/VM-1929); only what is really separate stays here.
     */
    controllers: obj({
      /**
       * Danger mode (task VM-471, owner 2026-12-02): the global controller acts as the owner on a host — global layer
       * only, always timed (≤ 24 h), writes the `allow_all` preset for the global controller for its window (VM-1929). `danger_mode_node` = the node id
       * whose host the session runs on (null = the master's).
       */
      danger_mode: z.boolean(),
      danger_mode_until: z.iso.datetime({ offset: true }).nullable(),
      danger_mode_node: z.string().min(1).max(200).nullable(),
      /**
       * The danger session's workspace (task VM-548): read-write checkouts of these projects' repos (slugs) under
       * `danger/<slug>/` of the session, and the private companion repo (`danger_companion_remote`, an http(s) remote
       * without credentials; `danger_companion_credential` = the vault secret with `user:password` or a token) under
       * `danger/companion/` on `danger_companion_branch`. Owner-only like every `controllers.*` key.
       */
      danger_repos: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'a project slug')).max(20),
      danger_companion_remote: z
        .string()
        .max(4096)
        .regex(/^https?:\/\/[^\s@/]+\/\S+$/i, 'an http(s) remote without credentials')
        .nullable(),
      danger_companion_credential: z
        .string()
        .regex(/^[A-Z][A-Z0-9_]{0,99}$/, 'a vault secret name')
        .nullable(),
      danger_companion_branch: z.string().min(1).max(255),
      /**
       * The "Host admin" prompt block of the danger session (task VM-474): the host rules file it reads first — a path
       * on the host or relative to the session workspace; null = `danger/companion/HOST-RULES.md` when the companion
       * repo is configured, else none — and the change log every system change is appended to.
       */
      danger_host_rules: z.string().min(1).max(1024).nullable(),
      danger_changelog_path: z.string().min(1).max(1024),
    }),
    /** Git remotes (SPEC §17.33). */
    git: obj({
      /** Minutes between polls of generic remotes for external pushes (task 334); 0 = off. */
      poll_minutes: z.number().int().min(0).max(1440),
      /** Largest blob (MiB) an agent's push of its run branch through the proxy may add (task VM-806). Owner-only. */
      push_max_blob_mb: z.number().int().min(1).max(10_240),
      /** Largest push (MiB, the whole request) the proxy takes from an agent (task VM-806). Owner-only. */
      push_max_mb: z.number().int().min(1).max(10_240),
      /**
       * Git proxy load limits (task VM-857), master-wide (read from the global layer only): pack transfers running at
       * once, more waiting in order, how long one may wait, how long one may run. Owner-only.
       */
      proxy_max_active: z.number().int().min(1).max(256),
      proxy_max_queued: z.number().int().min(0).max(10_000),
      proxy_queue_wait_s: z.number().int().min(1).max(86_400),
      proxy_op_timeout_min: z.number().int().min(1).max(1440),
      /**
       * Author and committer of everything VibeMachine commits for a project (task VM-1337): run sessions, the workshop
       * autocommit, platform merges (built-in, SSH, node), config sync, memory export, seeding and folder import.
       * Project layers override it; the next run or merge picks a change up. Owner-only.
       */
      identity: obj({
        name: z
          .string()
          .trim()
          .min(1, 'the name must not be empty')
          .max(100)
          .regex(GIT_IDENTITY_NAME, 'no line breaks, quotes, backslashes or < >'),
        email: z.string().trim().max(254).regex(GIT_IDENTITY_EMAIL, 'an e-mail address such as agent@example.com'),
      }),
    }),
    /** Integrations (SPEC §17.44, task VM-817). */
    integrations: obj({
      /** Minutes between health checks of enabled integrations (§17.44.3); 0 = off. Owner-only. */
      health_minutes: z.number().int().min(0).max(1440),
      /**
       * Seconds between polls of git integrations that get no webhooks (task VM-859: cloud providers that cannot reach
       * a LAN master); an integration's `settings.poll_seconds` overrides it. 0 = never poll. Owner-only.
       */
      poll_seconds: z
        .number()
        .int()
        .min(0)
        .max(86_400)
        .refine((v) => v === 0 || v >= 30, 'at least 30 s (0 = never poll)'),
      /**
       * Seconds an external secret (a ref into a `secrets` integration such as HashiCorp Vault, task VM-852) is cached
       * after it was read; a rotated value is picked up within this time. 0 = read on every use. Owner-only.
       */
      secret_cache_seconds: z.number().int().min(0).max(3600),
      /**
       * Project roles (SPEC §17.44.5, task VM-818): the integration (by name) a project uses per role; global default →
       * project override. Owner-only. Null/empty = not set (the platform's behaviour without integrations).
       */
      roles: obj({
        repo_host: IntegrationRef.nullable(),
        registry: IntegrationRef.nullable(),
        issue_sources: z.array(IntegrationRef).max(50),
        notify: z.array(IntegrationRef).max(50),
        deploy: IntegrationRef.nullable(),
      }),
      /**
       * Issue intake (task VM-843): which new issues of synced repos become tasks. `rules` are tried in order, the first
       * match decides (no match = ignore); `rate_limit_per_day` caps the issues one author files a day (over it `auto`
       * asks first and `confirm` ignores; 0 = no cap); `comment_task_key` comments the task key on the issue;
       * `close_on_done` closes the issue when its task is done or cancelled. Owner-only.
       */
      issue_intake: obj({
        rules: z.array(IssueIntakeRuleSchema).max(50),
        rate_limit_per_day: z.number().int().min(0).max(1000),
        comment_task_key: z.boolean(),
        close_on_done: z.boolean(),
      }),
    }),
    /**
     * Pre-push scan of public mirror pushes (task VM-869): every `mirror_push` first scans the commits the mirror lacks
     * with gitleaks, this blob-size limit and the denied path patterns; findings block the push. Owner-only.
     */
    mirrors: obj({
      /** Largest blob (MiB) a pushed commit may add. */
      max_blob_mb: z.number().int().min(1).max(10_240),
      /** Glob patterns of paths a pushed commit may not add (no `/` = matched against the file name). */
      denied_paths: z.array(z.string().min(1).max(200)).max(100),
      /** Findings accepted as false positives: `<commit|*>:<file>:<rule>[:<line>]` (gitleaks fingerprints). */
      scan_allow: z.array(z.string().min(1).max(1200)).max(2000),
    }),
    /**
     * Security checks of merged code (task VM-1026). `secret_scan` (VM-1133): before the master merges a run branch
     * into its merge branch, gitleaks scans the branch's new commits; `warn` merges and opens an inbox item, `block`
     * leaves the branch unmerged until the owner decides. Owner-only.
     */
    security: obj({
      secret_scan: z.enum(SECRET_SCAN_MODES),
      /** Findings accepted as false positives: `<commit|*>:<file>:<rule>[:<line>]` (gitleaks fingerprints). */
      secret_scan_allow: z.array(z.string().min(1).max(1200)).max(2000),
      /** Periodic dependency vulnerability scan of every repo's merge branch with trivy (task VM-1134). */
      vuln_scan: z.enum(VULN_SCAN_MODES),
      /** Lowest severity reported. */
      vuln_severity: z.enum(VULN_SEVERITIES),
      /** One notice per scan (`inbox`) or one bug task per vulnerable package (`tasks`). */
      vuln_report: z.enum(VULN_REPORTS),
    }),
    /**
     * Config as code (SPEC §17.25, task VM-24): two-way sync of the project's config, automations
     * (and milestones with `milestones`) with `.vibemachine/project.yaml` in the workspace repo. Never synced itself.
     */
    config_sync: obj({ enabled: z.boolean(), milestones: z.boolean() }),
    /** Workshop projects (SPEC §17.34, task 441). */
    workshop: obj({
      /** Days without a run or message before a workshop goes dormant (its sessions end); null = never. */
      sleep_after_days: z.number().int().positive().nullable(),
      /** Days a workshop stays dormant before it is archived; null = never. */
      archive_after_days: z.number().int().positive().nullable(),
    }),
    /** Controller and chat sessions (task VM-957). */
    sessions: obj({
      /**
       * Minutes after the last answered message before a session sleeps (its container goes, the session is kept and
       * the next message resumes it); 0 = never. Not below 5, the provider's shortest prompt-cache time.
       */
      auto_sleep_minutes: obj({ controller: AutoSleepMinutes, chat: AutoSleepMinutes }),
      /**
       * Most chats with the global controller open at once, the main one included (VM-3181); global layer only. Lowering
       * it closes none. It counts chats, not running sessions: the nodes' room decides how many of those run.
       */
      global_controller_chats: z
        .number(CHATS_RANGE)
        .int(CHATS_RANGE)
        .min(GLOBAL_CONTROLLER_CHATS.min, CHATS_RANGE)
        .max(GLOBAL_CONTROLLER_CHATS.max, CHATS_RANGE),
    }),
    /**
     * Activity log retention (VM-1505): the daily `gc` job deletes `events` older than `retention_days`, in batches;
     * null = keep all.
     */
    activity: obj({
      retention_days: z.number().int().positive().nullable(),
    }),
    /**
     * Fact review (VM-1764): a fact without `keep` or an expiry goes stale this many days after it was written or last
     * confirmed (`vibem memory confirm`); the project's weekly review notice lists the facts due within 7 days. null =
     * facts never age. Retention (VM-1926): only the newest `controller_summaries` controller session summaries of a
     * project stay current (older ones go stale); superseded and stale entries are deleted `retired_delete_days` after
     * they were retired (the daily `gc` job, a `memory.pruned` event per project); null = keep them.
     */
    memory: obj({
      fact_review_days: z.number().int().min(7).max(3650).nullable(),
      controller_summaries: z.number().int().min(1).max(1000),
      retired_delete_days: z.number().int().min(7).max(3650).nullable(),
    }),
    /** Deleted projects (decision 65, task 452). */
    trash: obj({
      /** Days a deleted project stays restorable before it is purged. */
      retention_days: z.number().int().min(1).max(365),
    }),
    /**
     * Transcript retention (SPEC §17.25, task VM-7): the `gc` job keeps the newest `keep_per_mode` finished runs'
     * transcripts per mode per project, every live run's and every run's linked to an open task; it deletes the rest
     * (and the provider session files the platform created for them). null = keep all.
     */
    transcripts: obj({
      keep_per_mode: z.number().int().min(1).max(10000).nullable(),
    }),
    /**
     * Backups of the master's state (SPEC §15, task VM-6): the database (online backup), the vault key when it lives in
     * the data dir, internal TLS, built-in git repos, artifacts, transcripts and the in-process node's settings.
     */
    backups: obj({
      /** Hours between scheduled backups; null = none (`POST /backup` still works). */
      interval_hours: z.number().int().min(1).max(720).nullable(),
      /** Newest backups kept, those of chosen parts counted apart; older ones go after each successful backup. */
      keep: z.number().int().min(1).max(365),
      /** Absolute directory (as the master sees it) for backups; null = `<data dir>/backups`. */
      path: z
        .string()
        .max(500)
        .refine((p) => p.startsWith('/'), 'must be an absolute path')
        .nullable(),
      /** Include run transcripts. */
      transcripts: z.boolean(),
      /** Include the built-in container registry's images (large; they can be rebuilt). */
      registry: z.boolean(),
      /** Include the projects' files (large; SPEC §17.46). */
      project_files: z.boolean(),
      /**
       * Parts of scheduled backups and of `POST /backup` without `parts` (VM-1530); null = every part, transcripts,
       * the registry and project files by the switches above.
       */
      parts: z
        .array(z.enum(BACKUP_PARTS))
        .min(1)
        .refine((a) => new Set(a).size === a.length, 'parts must be unique')
        .nullable(),
    }),
    /**
     * "What's new" after a master update (task VM-1132): `smoke_check` = after each update, GET the key pages (`/`,
     * `/inbox`, `/projects`, `/settings`, their scripts) and the API health/version and record the result on the update
     * entry; a failure opens a `health` inbox item. Master-wide: only the global value counts.
     */
    whats_new: obj({
      smoke_check: z.boolean(),
    }),
    /**
     * Updates of the master itself (task VM-1334): every `interval_hours` the master looks for a newer release on GHCR
     * (`check`; channel `stable` = the newest `vX.Y.Z` tag, `prerelease` = the newest of those, release candidates
     * `vX.Y.Z-rc.N` and nightlies `X.Y.Z-nightly.YYYYMMDD` of develop, VM-1360; `main`, its old name, is read as
     * `prerelease` by {@link normalizeConfigLayer})
     * and the GitHub release notes, shows it in Settings › Updates & backups and in the Updates
     * inbox item with `command` (`{tag}` = the release's image tag; empty: the `install.sh --update` line of an
     * install.sh install). Nothing installs by itself (VM-1582). Master-wide: only the global value counts.
     */
    updates: obj({
      check: z.boolean(),
      channel: z.enum(['stable', 'prerelease']),
      interval_hours: z.number().int().min(1).max(168),
      command: z.string().max(500).nullable(),
      /**
       * A master release the owner skipped (task VM-2125): while the newest release is this version (or older) the
       * update notice and the Updates inbox item stay away; a newer one brings them back. Updating to it or past it
       * clears it.
       */
      skipped_version: z
        .string()
        .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?$/, 'expected a version such as 0.5.3')
        .nullable(),
    }),
    /** The self-test (SPEC §17.37, task VM-126): hours between scheduled runs (it also runs after each upgrade). */
    /**
     * Database health items (task VM-1138, part 4 of VM-1065): checked on every database statistics sample (each
     * minute). A check over its threshold for `samples` samples in a row opens one `health` inbox item
     * (`db-health:<check>`); `samples` good ones in a row resolve it. null = that check is off. Master-wide: only the
     * global value counts.
     */
    db_health: obj({
      /** Growth of the database file per day (MiB), over the last 24 h (needs an hour of history). */
      growth_mb_per_day: z.number().min(1).max(1_000_000).nullable(),
      /** Size of the WAL file (MiB). */
      wal_mb: z.number().min(1).max(1_000_000).nullable(),
      /** 95th percentile of write transactions in the minute (ms). */
      write_p95_ms: z.number().min(1).max(600_000).nullable(),
      /** Writes that failed on a busy database (SQLITE_BUSY) in the minute; over this count. */
      lock_failures: z.number().int().min(0).max(100_000).nullable(),
      /** Samples in a row over a threshold before an item opens, and under it before the item resolves. */
      samples: z.number().int().min(1).max(120),
    }),
    doctor: obj({
      interval_hours: z.number().int().min(1).max(168),
      /**
       * Health watch (task VM-142): the cheap checks every `tick_minutes` (0 = off); an item opens after `fail_after`
       * bad ticks in a row and resolves after `recover_after` good ones.
       */
      watch: obj({
        tick_minutes: z.number().int().min(0).max(60),
        fail_after: z.number().int().min(1).max(30),
        recover_after: z.number().int().min(1).max(30),
      }),
    }),
    /**
     * Workspace terminals (SPEC §14.1, task 495): `auto` merges the terminal branch into `merge_to` when the terminal
     * ends (like a chat; conflicts become merge tasks), `manual` leaves the pushed branch for the owner.
     */
    terminal: obj({
      merge: z.enum(['auto', 'manual']),
      /**
       * Egress of the owner's workspace terminals (task 513, owner 2026-11-28): `full` (default) regardless of the
       * project's network policy, `project` = the project's dev policy like its runs. Owner-only.
       */
      network: z.enum(['full', 'project']),
    }),
    /** Parallel lanes within a project (SPEC §17.35): 1 = one stream; owner-only (decision 57). */
    /**
     * What each run type and controller may do (task VM-864/VM-897): per role an override document of allow / deny / ask
     * per capability (`{"tasks": {"note": "allow"}}`, `{"git": {"*": "deny"}}`, `{"*": "allow"}`) over the shipped
     * defaults (`packages/shared/src/permissions.ts`). Strict owner-only key: no controller or run changes it.
     */
    permissions: obj(
      Object.fromEntries(PERMISSION_ROLES.map((r) => [r, PermissionRoleDoc])) as Record<
        (typeof PERMISSION_ROLES)[number],
        typeof PermissionRoleDoc
      >,
    ),
    /**
     * When keys of `permissions.<role>` in the same layer expire (task VM-900): `{"dev": {"nodes.host_exec":
     * "2026-12-07T10:00:00Z"}}`; the key stops counting at that time and the sweep removes it. Strict owner-only key.
     */
    permissions_until: obj(
      Object.fromEntries(PERMISSION_ROLES.map((r) => [r, PermissionUntilDoc])) as Record<
        (typeof PERMISSION_ROLES)[number],
        typeof PermissionUntilDoc
      >,
    ),
    /**
     * Danger presets that are on in this layer (VM-1928/VM-1929, SPEC §10): switch → when it reverts (ISO, always
     * timed). Each one's `allow` keys sit in `permissions.<controller role>` of the same layer with that expiry in
     * `permissions_until`; this key names them (banner, `vibem config danger`, the rights table's source). Only `POST
     * /config/danger` (owner password) sets one; a patch may only clear it. Strict owner-only key.
     */
    permissions_presets: obj({
      allow_approvals: z.iso.datetime({ offset: true }).nullable(),
      allow_security_changes: z.iso.datetime({ offset: true }).nullable(),
      allow_all: z.iso.datetime({ offset: true }).nullable(),
    }),
    /**
     * The work cycle (VM-1723, replaces `parallel.dev_runs|tests|test_sessions`): `mode` direct (default) = one dev
     * run, or one per open lane, then merge, then test, then dev again; parallel = dev runs up to `max_dev_runs` with
     * merge and test runs beside them. `max_merge_test_runs` = merge runs and test runs at once (each).
     * `max_review_tasks` (VM-2126, the review-queue gate of VM-88 back for both modes): at this many tasks waiting in
     * review dev runs take no new task (409 `review_queue_full`), no dev run starts and test runs start at once; 0 =
     * off. Owner-only.
     */
    workflow: obj({
      mode: z.enum(WORKFLOW_MODES),
      max_dev_runs: z.number().int().min(1).max(8),
      max_merge_test_runs: z.number().int().min(1).max(8),
      max_review_tasks: z.number().int().min(0).max(500),
    }),
    cluster: obj({
      max_parallel_runs: z.number().int().positive(),
      slice_hours: z.number().positive(),
      /** The scheduler starts runs on its own (SPEC §7, task 48); `off` = manual starts only. */
      scheduler: z.enum(['on', 'off']),
      /**
       * Ready work no node takes for this long raises a health item per mode/lane with each node's reason (VM-948).
       */
      placement_wait_minutes: z.number().int().min(1).max(1440),
    }),
    /** Pipeline runs (SPEC §17.45.5, task VM-988): at most this many at once on the master, a queue of their own. */
    pipelines: obj({
      max_parallel: z.number().int().min(1).max(8),
      /**
       * Agent steps (VM-1191): the highest `token_cap` a step may set; a step without a cap or above this is skipped.
       */
      agent: obj({ max_token_cap: z.number().int().min(1000).max(10_000_000) }),
    }),
    guards: obj({
      /**
       * Guard level (VM-1684, Settings v2): `strict` takes {@link STRICT_RUN_GUARDS} for every run guard no layer sets
       * (about half the creations and calls, no own raise), `loose` {@link LOOSE_RUN_GUARDS} (twice the built-in
       * numbers, VM-1729: trusted projects); `normal` the built-in numbers. A value a layer sets wins.
       */
      level: z.enum(GUARD_LEVELS),
      /** Work runs by mode. */
      run: byMode(runGuardLimits),
      /** Controller and chat runs (higher limits). */
      controller: guardLimits,
      /** Requests per minute (token bucket) per credential class; the owner only against floods. */
      rate: obj({ run: rate, controller: rate, owner: rate }),
      /**
       * VM-1309: a run whose creating calls are refused by its guards this many times in a row is stopped as a runaway
       * loop; null (default) = never (a refused creating call is only refused). `api_calls` always stops the run.
       */
      stop_after_refusals: z.number().int().min(1).max(1000).nullable(),
    }),
    /** Entity history retention (SPEC §17.18): days to keep versions per entity type; null = keep all. */
    history: obj({
      retention_days: obj({
        task: z.number().int().positive().nullable(),
        project: z.number().int().positive().nullable(),
        milestone: z.number().int().positive().nullable(),
        config: z.number().int().positive().nullable(),
      }),
    }),
  });
}

/** Full effective configuration: every key present (SPEC §5). */
export const ConfigSchema = build();
export type Config = z.infer<typeof ConfigSchema>;

/** Makes every object level optional, keeping strictness; leaves (arrays, label maps, scalars) are unchanged. */
function deepPartial(schema: z.ZodType): z.ZodType {
  if (schema instanceof z.ZodObject) {
    const shape = Object.fromEntries(
      Object.entries(schema.shape as Record<string, z.ZodType>).map(([k, v]) => [k, deepPartial(v).optional()]),
    );
    return z.strictObject(shape);
  }
  // A record keyed by an enum merges key by key: a layer may set any subset of the keys
  // and part of a value (task VM-100: one provider's model alone was refused).
  if (schema instanceof z.ZodRecord && schema.keyType instanceof z.ZodEnum) {
    return z.partialRecord(schema.keyType, deepPartial(schema.valueType as z.ZodType));
  }
  return schema;
}

/** One override layer (global, project, mode or task): any subset of the config, strict keys. */
export const ConfigOverridesSchema = deepPartial(ConfigSchema) as z.ZodType<ConfigOverrides>;

/** Deep-partial config document as stored per layer. */
export type ConfigOverrides = DeepPartial<Config>;

export type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

/** Defaults from SPEC §5. Every layer is merged on top of these. */
/** Package registries and code hosts a typical `allowlist` run needs (the owner edits the list per mode). */
export const DEFAULT_EGRESS_ALLOW: string[] = [
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'pypi.org',
  'files.pythonhosted.org',
  'github.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'raw.githubusercontent.com',
  'deb.debian.org',
];

/**
 * What placement reserves for a run whose CPU/memory limit is automatic (null) and whose request is null too
 * (task VM-130): an automatic limit is not known before placement, so it cannot serve as the request.
 */
export const RUN_REQUEST_FALLBACK = { cpus: 1, memory_mb: 2048 } as const;

export const DEFAULT_CONFIG: Config = {
  modes: {
    dev: {
      max_run_minutes: 120,
      finish_timeout_minutes: 30,
    },
    test: {
      max_run_minutes: 60,
      finish_timeout_minutes: 30,
    },
    merge: {
      max_run_minutes: 30,
      finish_timeout_minutes: 30,
    },
  },
  // The model table (VM-1675): the Claude column as the mode profiles had it, the OpenAI column as
  // `model_policy.providers.codex` had it (the profile a run switched to) for every mode.
  // Claude Opus 5.6 / Sonnet 5.6 since VM-2217 (2026-12-22).
  models: {
    dev: {
      claude: { model: 'claude-opus-5-6', effort: 'medium' },
      codex: { model: 'gpt-6-luna', effort: 'medium' },
    },
    test: {
      claude: { model: 'claude-sonnet-5-6', effort: 'low' },
      codex: { model: 'gpt-6-luna', effort: 'medium' },
    },
    merge: {
      claude: { model: 'claude-sonnet-5-6', effort: 'low' },
      codex: { model: 'gpt-6-luna', effort: 'medium' },
    },
    controller: {
      claude: { model: 'claude-opus-5-6', effort: 'medium' },
      codex: { model: 'gpt-6-luna', effort: 'medium' },
    },
    chat: {
      claude: { model: 'claude-opus-5-6', effort: 'medium' },
      codex: { model: 'gpt-6-luna', effort: 'medium' },
    },
    // Dev task types (VM-1957): the built-in "research/design task: stronger model" rules (Claude only) as rows.
    research: {
      claude: { model: 'claude-opus-5-6', effort: 'high' },
      codex: { model: 'gpt-6-luna', effort: 'medium' },
    },
    design: {
      claude: { model: 'claude-opus-5-6', effort: 'high' },
      codex: { model: 'gpt-6-luna', effort: 'medium' },
    },
  },
  task_types: {
    research: {
      write_paths: ['docs/proposals/**', 'docs/research/**'],
      max_tasks: 3,
      // A research task's run may raise its own task limit once, to at most 50 (owner decision 2026-12-02, VM-445).
      guards: {
        api_calls: 2000,
        tasks_created: 10,
        inbox_items: 5,
        prompt_edits: 1,
        memory_entries: 50,
        self_raise_max: 50,
      },
      test_verification: false,
    },
    test: { test_verification: false },
    // Design tasks (VM-521): mockups of pages/screens as standalone HTML plus screenshots, under docs/design/ only.
    design: {
      write_paths: ['docs/design/**'],
      max_tasks: 3,
      guards: {
        api_calls: 2000,
        tasks_created: 10,
        inbox_items: 5,
        prompt_edits: 1,
        memory_entries: 50,
        self_raise_max: null,
      },
      approval: 'owner',
      concurrency: 1,
      variants: [],
    },
  },
  context_limits: {
    dev: { warn: 300_000, critical: 600_000 },
    test: { warn: 300_000, critical: 600_000 },
    merge: { warn: 300_000, critical: 600_000 },
    controller: { warn: 400_000, critical: 700_000 },
    chat: { warn: 400_000, critical: 700_000 },
    global_controller: { warn: 400_000, critical: 700_000 },
  },
  cycle: { max_hours: 4 },
  verification: { level: 'standard', paths: [] },
  run_rights: {
    ci_workflows: [],
    limits: { memory_edits: 20, inbox_withdrawals: 10, ci_starts: 3, unblocks: 3, raises: 2, owner_tasks: 3 },
  },
  require_test_verification: true,
  merge: { pre_gate: { shared_paths: [], max_packages: null, max_tasks: null, commands: [] } },
  retrospective: { every_tasks: null },
  review: { stale_after_hours: 6, complete_parent_on: 'done' },
  duplicates: { enabled: true, threshold: 0.85 },
  stall: { limit: 3, cooldown_minutes: 60 },
  failures: { auto_diagnose: 'act' },
  limits: {
    on_limit: 'wait',
    wait: { max_hours: 6, then: 'ask' },
    pacing: true,
  },
  budget: { daily_usd: null, per_run_usd: null, task_cost_outlier: 3 },
  model_policy: {
    rules: [
      {
        when: { modes: ['dev'], min_attempts: 2 },
        set: { effort: 'high' },
        reason: 'attempt 3 or later: more effort',
      },
      {
        when: { modes: ['dev'], labels: ['architecture'] },
        set: { effort: 'high' },
        reason: 'architecture task: more effort',
      },
      {
        // Size S (VM-1659; replaces the `small` label rule, whose tasks the migration made size S).
        when: { modes: ['dev'], sizes: ['S'], providers: ['claude'] },
        set: { model: 'claude-sonnet-5-6' },
        reason: 'size S: cheaper model',
      },
      {
        when: { modes: ['dev'], sizes: ['L'] },
        set: { effort: 'high' },
        reason: 'size L: more effort',
      },
    ],
  },
  placement: {
    dev: { require: {}, prefer: {} },
    test: { require: {}, prefer: {} },
    merge: { require: {}, prefer: {} },
    memory_mode: 'reserved',
    memory_headroom_pct: 30,
    memory_floor_mb: 512,
    memory_window_min: 10,
    memory_oom_fallback_min: 30,
    memory_swap_max_pct: 50,
    memory_psi_max: 10,
  },
  resources: {
    // Pids (VM-758): threads count too; a full gate with 8 test workers peaked at 940, so the limit leaves 4× headroom
    // while the request keeps placement at 8 runs per default node (allocatable 8192).
    limits: { cpus: null, memory_mb: null, pids: 4096, disk_gb: 20, gpu: null },
    requests: { cpus: 1, memory_mb: 2048, pids: 1024, disk_gb: null },
    oom_retry: 'on',
  },
  gpu: { enforce_vram: 'warn' },
  host_setup: null,
  host_root_setup: null,
  full_access: false,
  test_machines: { enabled: false },
  run_as: { dev: 'user', test: 'user', merge: 'user' },
  runtime: { dev: 'docker', test: 'docker', merge: 'docker' },
  docker_in_run: { enabled: false, mem_limit_mb: 2048 },
  network: {
    dev: { policy: 'full', allow: [...DEFAULT_EGRESS_ALLOW] },
    test: { policy: 'full', allow: [...DEFAULT_EGRESS_ALLOW] },
    merge: { policy: 'full', allow: [...DEFAULT_EGRESS_ALLOW] },
  },
  tools: {
    policy: { claude: 'auto', codex: 'auto' },
    check_interval_hours: 24,
    pins: {},
    require: [],
    preinstall: [],
    project: [],
    agent_policy: 'catalog',
    conformance: 'on',
    custom: {},
    skip: {},
    exclude: {},
  },
  packages: {
    nixpkgs: DEFAULT_NIXPKGS_REVISION,
    channel: 'nixos-26.05',
    shared: [],
    project: [],
    catalog: [
      'ripgrep',
      'fd',
      'jq',
      'yq-go',
      'tree',
      'ffmpeg',
      'imagemagick',
      'sqlite',
      'postgresql',
      'redis',
      'graphviz',
      'pandoc',
      'shellcheck',
      'gh',
      'tea',
      'go',
      'rustup',
      'cmake',
      'gnumake',
      'protobuf',
    ],
  },
  mcp: {
    dev: ['context7', 'gitea'],
    test: ['playwright', 'gitea'],
    merge: [],
    controller: ['vibem'],
    chat: ['vibem'],
  },
  // Built-in skills per mode (tasks 145, 146); a global controller session also gets project-setup,
  // node-and-accounts, owner-checks, pipeline-planning and chat-files (GLOBAL_CONTROLLER_SKILLS in packages/master/src/skills/builtin.ts).
  skills: {
    dev: ['vibem-protocol', 'ui-testing'],
    test: ['vibem-protocol', 'ui-testing', 'test-session'],
    merge: ['vibem-protocol', 'merge-resolution'],
    controller: [
      'roadmap-planning',
      'project-config',
      'inbox-triage',
      'troubleshoot-runs',
      'pipeline-planning',
      'chat-files',
    ],
    chat: ['chat-files'],
  },
  // Lean defaults instead of all ~160 tools (task 350). Runs also get push on demand (`push_run`, task VM-154).
  // Controllers and chats have a shell: the vibem CLI is their primary interface (decision VM-801, task VM-854), so
  // their vibem MCP is the small set for long structured writes (task, memory and inbox bodies, attachments).
  vibem_mcp: {
    tools: {
      dev: ['tasks', 'memory', 'inbox', 'push_run'],
      test: ['tasks', 'memory', 'inbox', 'push_run'],
      merge: ['tasks', 'memory', 'inbox', 'push_run'],
      controller: [...CONTROLLER_MCP_TOOLS],
      chat: [...CHAT_MCP_TOOLS],
      global_controller: [...CONTROLLER_MCP_TOOLS],
    },
  },
  preview: { ports: [3000, 4173, 5173, 8000, 8080], host: null },
  gates: ['publish', 'push_public', 'delete_data', 'hardware_write'],
  gate_hooks: {},
  context: { dynamic_budget_tokens: 6000, repo_map_tokens: 1500, code_search_tokens: 1000 },
  prompt_builder: {
    dev: {
      verification: 'targeted',
      ui_checks: 'changed_pages',
      subagents: null,
      forbid: [],
    },
    test: {
      verification: 'full',
      may_write_tests: true,
      focus: [],
      forbid: [],
    },
    merge: { max_tasks: 20, ask_owner: 'product_decisions', forbid: [] },
  },

  ui: { send_with: 'enter' },
  attachments: {
    max_files: 10,
    image_types: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
    image_max_px: 2000,
    image_max_mb: 5,
    file_max_mb: 10,
    total_max_mb: 20,
    file_types: ['*/*'],
  },
  project_files: { max_gb: 20, min_free_gb: 5 },
  schedule: {
    timezone: null,
    work_windows: [],
    quiet_hours: '23:00-08:00',
  },
  inbox: {
    auto_resolve_minutes: {
      question: { low: 1440, normal: 2880, urgent: null },
      decision: { low: 1440, normal: 2880, urgent: null },
      proposal: { low: null, normal: null, urgent: null },
      blocked: { low: null, normal: null, urgent: null },
      assumption: 2880,
    },
    assumption_cards: 'risky_only',
    owner_checks: 'controller_first',
    confirmation_minutes: 120,
    pause_in_quiet_hours: false,
    stale: 'auto',
    stale_resolve_minutes: 60,
  },
  notifications: {
    urgent_bypass_quiet: true,
    approvals: { webpush: true, ntfy: true, telegram: true, slack: true },
    digest: '08:30',
    digest_inbox: true,
    weekly_report: { enabled: true, day: 'mon', time: '09:00', summary: 'off' },
    ui_url: null,
    watchdog: { enabled: true, after_minutes: 3 },
    routes: {
      inbox_blocking: ['webpush'],
      inbox_approval: ['webpush'],
      inbox_question: [],
      inbox_assumption: [],
      run_failed: ['webpush'],
      milestone_done: [],
      account_limit: ['webpush'],
      node_offline: ['webpush'],
      health: ['webpush'],
      digest: ['webpush'],
    },
  },
  controllers: {
    danger_mode: false,
    danger_mode_until: null,
    danger_mode_node: null,
    danger_repos: [],
    danger_companion_remote: null,
    danger_companion_credential: null,
    danger_companion_branch: 'main',
    danger_host_rules: null,
    danger_changelog_path: '~/CHANGELOG.md',
  },
  git: {
    poll_minutes: 5,
    push_max_blob_mb: 50,
    push_max_mb: 200,
    proxy_max_active: 4,
    proxy_max_queued: 50,
    proxy_queue_wait_s: 600,
    proxy_op_timeout_min: 30,
    identity: { name: 'VibeMachine agent', email: 'agent@vibemachine.invalid' },
  },
  integrations: {
    health_minutes: 15,
    poll_seconds: 300,
    secret_cache_seconds: 60,
    roles: { repo_host: null, registry: 'builtin', issue_sources: [], notify: [], deploy: null },
    issue_intake: {
      // Owner decision in VM-843: the owner and collaborators get a backlog task, everyone else an inbox card first.
      rules: [
        { trust: 'collaborator', mode: 'auto', status: 'backlog' },
        { trust: 'anyone', mode: 'confirm' },
      ],
      rate_limit_per_day: 5,
      comment_task_key: true,
      close_on_done: true,
    },
  },
  mirrors: {
    max_blob_mb: 50,
    denied_paths: ['core', 'core.[0-9]*', '*.pem', '*.p12', '*.pfx', 'id_rsa', 'id_ecdsa', 'id_ed25519', '.env'],
    scan_allow: [],
  },
  security: {
    secret_scan: 'warn',
    secret_scan_allow: [],
    vuln_scan: 'off',
    vuln_severity: 'high',
    vuln_report: 'inbox',
  },
  config_sync: { enabled: false, milestones: false },
  workshop: { sleep_after_days: 14, archive_after_days: null },
  sessions: {
    auto_sleep_minutes: { controller: 30, chat: 30 },
    global_controller_chats: GLOBAL_CONTROLLER_CHATS.default,
  },
  activity: { retention_days: 180 },
  memory: { fact_review_days: 30, controller_summaries: 10, retired_delete_days: 90 },
  trash: { retention_days: 7 },
  transcripts: { keep_per_mode: 100 },
  backups: {
    interval_hours: 24,
    keep: 7,
    path: null,
    transcripts: true,
    registry: false,
    project_files: false,
    parts: null,
  },
  whats_new: { smoke_check: false },
  updates: { check: true, channel: 'stable', interval_hours: 6, command: null, skipped_version: null },
  db_health: { growth_mb_per_day: 200, wal_mb: 512, write_p95_ms: 100, lock_failures: 0, samples: 5 },
  doctor: { interval_hours: 24, watch: { tick_minutes: 2, fail_after: 2, recover_after: 3 } },
  terminal: { merge: 'auto', network: 'full' },
  permissions: {
    dev: {},
    test: {},
    parallel_test: {},
    merge: {},
    chat: {},
    workshop_chat: {},
    project_controller: {},
    global_controller: {},
  },
  permissions_presets: { allow_approvals: null, allow_security_changes: null, allow_all: null },
  permissions_until: {
    dev: {},
    test: {},
    parallel_test: {},
    merge: {},
    chat: {},
    workshop_chat: {},
    project_controller: {},
    global_controller: {},
  },
  workflow: { mode: 'direct', max_dev_runs: 8, max_merge_test_runs: 2, max_review_tasks: 15 },
  cluster: { max_parallel_runs: 2, slice_hours: 4, scheduler: 'on', placement_wait_minutes: 15 },
  pipelines: { max_parallel: 2, agent: { max_token_cap: 2_000_000 } },
  guards: {
    level: 'normal',
    run: {
      dev: {
        api_calls: 3000,
        tasks_created: 50,
        inbox_items: 10,
        prompt_edits: 10,
        memory_entries: 100,
        self_raise_max: null,
      },
      test: {
        api_calls: 3000,
        tasks_created: 50,
        inbox_items: 10,
        prompt_edits: 5,
        memory_entries: 100,
        self_raise_max: null,
      },
      merge: {
        api_calls: 1000,
        tasks_created: 10,
        inbox_items: 5,
        prompt_edits: 10,
        memory_entries: 30,
        self_raise_max: null,
      },
    },
    controller: { api_calls: 20000, tasks_created: 500, inbox_items: 50, prompt_edits: 50, memory_entries: 500 },
    rate: {
      run: { per_minute: 300, burst: 60 },
      controller: { per_minute: 1200, burst: 200 },
      owner: { per_minute: 6000, burst: 1000 },
    },
    stop_after_refusals: null,
  },
  history: { retention_days: { task: 90, project: null, milestone: null, config: null } },
};

/** A share threshold without a known context window: the window assumed (task VM-78/VM-1679). */
export const CONTEXT_FALLBACK_WINDOW = 200_000;
/** An absolute threshold never goes past this share of a known window (task VM-1679). */
export const CONTEXT_CAP = { warn: 0.8, critical: 0.95 } as const;

/** A session kind with context thresholds (task VM-1679). */
export type ContextKind = (typeof CONTEXT_KINDS)[number];

/** The thresholds of a session kind: the project controller of the internal project is the global controller. */
export function contextKind(mode: string, internal = false): ContextKind {
  if (mode === 'controller' && internal) return 'global_controller';
  return (CONTEXT_KINDS as readonly string[]).includes(mode) ? (mode as ContextKind) : 'chat';
}

/** A context threshold: tokens (a number) or a share of the window (`"40%"`, VM-1730). */
export type ContextLimit = number | string;

/** The share of the window a threshold names (`"40%"` → 0.4; a bare fraction ≤ 1 as stored before VM-1730), else null. */
export function contextShare(v: ContextLimit): number | null {
  if (typeof v === 'string') return CONTEXT_SHARE.test(v.trim()) ? parseFloat(v) / 100 : null;
  return v > 0 && v <= 1 ? v : null;
}

/** A share as written in the config: 0.4 → `"40%"`. */
export function shareText(share: number): string {
  return `${Math.round(share * 1000) / 10}%`;
}

/**
 * A session's context thresholds in tokens (task VM-1679): a share (`"40%"`) is of `window` (of
 * {@link CONTEXT_FALLBACK_WINDOW} when unknown), above 1 absolute tokens capped at {@link CONTEXT_CAP} of a known
 * window, so a 400k threshold still applies to a 200k session. `critical` is never below `warn`; null = none.
 */
export function contextThresholds(
  t: { warn: ContextLimit; critical: ContextLimit | null },
  window: number | null | undefined,
): { warn: number; critical: number | null } {
  const known = window && window > 0 ? window : null;
  const at = (v: ContextLimit, cap: number): number => {
    const share = contextShare(v);
    if (share !== null) return Math.round((known ?? CONTEXT_FALLBACK_WINDOW) * share);
    const n = Number(v);
    return Math.round(known ? Math.min(n, known * cap) : n);
  };
  const warn = at(t.warn, CONTEXT_CAP.warn);
  const critical = t.critical === null ? null : Math.max(warn, at(t.critical, CONTEXT_CAP.critical));
  return { warn, critical };
}

type RunGuards = Config['guards']['run']['dev'];
type GuardLevel = (typeof GUARD_LEVELS)[number];

/**
 * One mode's (or task type's) guards under a level: `strict` (VM-1684) halves each limit (at least 1) and takes the
 * own task-limit raise away; `loose` (VM-1729, trusted projects) doubles them and keeps the raise (at least the
 * doubled task limit where there is one). Keys the input lacks stay absent.
 */
function levelGuards<G extends Partial<RunGuards>>(g: G, level: 'strict' | 'loose'): G {
  const out: Partial<RunGuards> = {};
  for (const key of ['api_calls', 'tasks_created', 'inbox_items', 'prompt_edits', 'memory_entries'] as const) {
    const v = g[key];
    if (v !== undefined) out[key] = level === 'strict' ? Math.max(1, Math.floor(v / 2)) : v * 2;
  }
  if (level === 'strict') out.self_raise_max = null;
  else if (g.self_raise_max !== undefined)
    out.self_raise_max =
      g.self_raise_max === null ? null : Math.min(1000, Math.max(g.self_raise_max, (g.tasks_created ?? 0) * 2));
  return out as G;
}

/** The run guards of `guards.level: strict` (VM-1684): half the built-in limits of each mode, no own raise. */
export const STRICT_RUN_GUARDS: Config['guards']['run'] = Object.fromEntries(
  Object.entries(DEFAULT_CONFIG.guards.run).map(([mode, g]) => [mode, levelGuards(g, 'strict')]),
) as Config['guards']['run'];

/** The run guards of `guards.level: loose` (VM-1729): twice the built-in limits of each mode. */
export const LOOSE_RUN_GUARDS: Config['guards']['run'] = Object.fromEntries(
  Object.entries(DEFAULT_CONFIG.guards.run).map(([mode, g]) => [mode, levelGuards(g, 'loose')]),
) as Config['guards']['run'];

/** The run guards a guard level puts in place of the built-in ones; `normal`: none. */
export function guardLevelTable(level: GuardLevel): Config['guards']['run'] | null {
  return level === 'strict' ? STRICT_RUN_GUARDS : level === 'loose' ? LOOSE_RUN_GUARDS : null;
}

/**
 * The task-type guards (`task_types.<type>.guards`, VM-1840) a guard level puts in place of the built-in ones, scaled
 * like the run guards; `normal`: none.
 */
export function guardLevelTypes(level: GuardLevel): Record<'research' | 'design', RunGuards> | null {
  if (level === 'normal') return null;
  return {
    research: levelGuards(DEFAULT_CONFIG.task_types.research.guards, level),
    design: levelGuards(DEFAULT_CONFIG.task_types.design.guards, level),
  };
}

/**
 * The keys a verification level stands for (task VM-1756), in display order: the ones its preset sets, then the ones
 * that are only ever exceptions (project-specific: focus areas, the pre-merge gate, the test-run requirement). Settings
 * shows the level and, of these, only what a layer sets.
 */
export const VERIFICATION_KEYS = [
  'prompt_builder.dev.verification',
  'prompt_builder.dev.ui_checks',
  'prompt_builder.test.verification',
  'prompt_builder.test.may_write_tests',
  'prompt_builder.dev.subagents',
  'prompt_builder.test.focus',
  'require_test_verification',
  'merge.pre_gate.commands',
  'merge.pre_gate.shared_paths',
  'merge.pre_gate.max_packages',
  'merge.pre_gate.max_tasks',
] as const;
export type VerificationKey = (typeof VERIFICATION_KEYS)[number];

/** The keys a level's preset sets (the rest of {@link VERIFICATION_KEYS} keep their built-in default at every level). */
export type VerificationPreset = {
  'prompt_builder.dev.verification': (typeof DEV_VERIFICATION)[number];
  'prompt_builder.dev.ui_checks': Config['prompt_builder']['dev']['ui_checks'];
  'prompt_builder.test.verification': (typeof TEST_VERIFICATION)[number];
  'prompt_builder.test.may_write_tests': boolean;
};

/**
 * The verification levels' presets (task VM-1756). `standard` is the built-in default (what every project had before
 * the level). quick = dev runs check only what the task touched (typecheck, lint, the tests it added), no browser
 * checks in dev runs, a test pass verifies its queue only and does not write tests; thorough = dev runs also run the
 * full quality gate including e2e before review.
 */
export const VERIFICATION_PRESETS: Readonly<Record<VerificationLevel, Readonly<VerificationPreset>>> = {
  quick: {
    'prompt_builder.dev.verification': 'minimal',
    'prompt_builder.dev.ui_checks': 'off',
    'prompt_builder.test.verification': 'queue',
    'prompt_builder.test.may_write_tests': false,
  },
  standard: {
    'prompt_builder.dev.verification': 'targeted',
    'prompt_builder.dev.ui_checks': 'changed_pages',
    'prompt_builder.test.verification': 'full',
    'prompt_builder.test.may_write_tests': true,
  },
  thorough: {
    'prompt_builder.dev.verification': 'full',
    'prompt_builder.dev.ui_checks': 'changed_pages',
    'prompt_builder.test.verification': 'full',
    'prompt_builder.test.may_write_tests': true,
  },
};
