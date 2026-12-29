/**
 * Danger switches (decision 51, task 319): owner-only toggles that let controllers answer approvals of gated actions
 * (`allow_approvals`), change the security keys (`allow_security_changes`) or every owner-only key — `workflow.*`
 * included, the switches and `host_root_setup` never (`allow_all`, task VM-264). Since VM-1928/VM-1929 these three are
 * time-boxed permission presets (`permissions_presets.<switch>` = their expiry); danger mode (`controllers.danger_mode`)
 * is the fourth switch. A switch counts only before its auto-revert time.
 */
import type { Config } from './schema.js';

export const DANGER_SWITCHES = ['allow_approvals', 'allow_security_changes', 'allow_all', 'danger_mode'] as const;
export type DangerSwitch = (typeof DANGER_SWITCHES)[number];

/** Config keys that only `allow_security_changes` opens to controllers (task 306). */
export const SECURITY_CONFIG_PATHS = [
  'gates',
  'gate_hooks',
  /** The one agent policy (SPEC §17.32.1, VM-872/VM-1732). */
  'tools.agent_policy',
  /** Retired into `tools.agent_policy` (VM-1732); kept so older history entries and raw patches stay owner-only. */
  'packages.agent_policy',
  'network',
  'run_as',
  /** `host` runs have weaker isolation than containers (task 467). */
  'runtime',
  /** Host setup scripts run code on the node, as root for root runs (task VM-33). */
  'host_setup',
  'docker_in_run',
  /**
   * Approvals are answerable from notifications (decision 66, task 488): whoever picks the channels, the ntfy topic or
   * the Telegram chat receives one-time approve buttons, so a controller must not redirect them.
   */
  'notifications',
  /** Owner terminals' egress (task 513): `full` would give a controller's terminal-opening owner shells an open net. */
  'terminal.network',
  /** How long a controller's call waits for the owner's approval (VM-3111): not the controller's to stretch. */
  'inbox.confirmation_minutes',
] as const;

/**
 * Whether approval items get answer buttons in a notification channel (decision 66, task 488): the channel's column
 * flag `notifications.approvals.<channel>` (VM-1734).
 */
export function approvalsAllowed(
  notifications: Pick<Config['notifications'], 'approvals'>,
  channel: keyof Config['notifications']['approvals'],
): boolean {
  return notifications.approvals[channel];
}

/**
 * The notification channels that are on (VM-1734): every channel or added notify integration some event of the
 * notification table (`notifications.routes`) names, in event order, each once.
 */
export function notifyChannelsOn(notifications: Pick<Config['notifications'], 'routes'>): string[] {
  const out: string[] = [];
  for (const list of Object.values(notifications.routes)) {
    for (const name of list ?? []) if (!out.includes(name)) out.push(name);
  }
  return out;
}

/** Warning shown wherever a switch is turned on (UI Danger zone, CLI). */
export const DANGER_WARNING =
  'Dangerous: a prompt-injected or misbehaving agent could approve deploys, open the network or run as root ' +
  'without you. Turn on only for a short, supervised session.';

/** Banner text while a switch is on. */
export const DANGER_BANNER: Record<DangerSwitch, string> = {
  allow_approvals: 'Controllers can approve gated actions',
  allow_security_changes: 'Controllers can change security settings',
  allow_all: 'Controllers can change every owner-only setting',
  danger_mode: 'Danger mode: the Controller acts as you on the host',
};

/**
 * Danger mode (task VM-471, part of VM-458): global layer only, always timed — default 2 h, at most 24 h — and it
 * writes the `allow_all` preset for the global controller for its window (VM-1929). `controllers.danger_mode_node` names the node whose host the
 * session runs on (null = the master's).
 */
export const DANGER_MODE_DEFAULT_MINUTES = 120;
export const DANGER_MODE_MAX_MINUTES = 24 * 60;
/** Switches only the global layer may hold. */
export const GLOBAL_ONLY_SWITCHES: readonly DangerSwitch[] = ['danger_mode'];

/** Default auto-revert of a switch turned on (minutes). */
export const DANGER_DEFAULT_MINUTES = 60;

/**
 * Whether a switch is on in an effective config at `nowMs` (an expired `*_until` counts as off): danger mode from
 * `controllers.danger_mode`, the presets from `permissions_presets.<switch>` (VM-1929; always timed).
 */
export function dangerActive(
  config: Pick<Config, 'controllers'> & Partial<Pick<Config, 'permissions_presets'>>,
  sw: DangerSwitch,
  nowMs: number,
): boolean {
  if (sw === 'danger_mode') {
    const c = config.controllers;
    if (!c.danger_mode) return false;
    return c.danger_mode_until === null || Date.parse(c.danger_mode_until) > nowMs;
  }
  const until = config.permissions_presets?.[sw];
  return typeof until === 'string' && Date.parse(until) > nowMs;
}

/** The switches that are permission presets (VM-1928): every danger switch but danger mode. */
export const PRESET_SWITCH_NAMES = ['allow_approvals', 'allow_security_changes', 'allow_all'] as const;

/** The danger switch keys before VM-1929 (`controllers.<switch>` + `_until`): the startup sweep turns them into presets. */
export const OLD_SWITCH_KEYS: readonly string[] = PRESET_SWITCH_NAMES.flatMap((sw) => [sw, `${sw}_until`]);

/*
 * The never-list of the `allow_all` preset for API routes (task VM-290, SPEC §10 "Danger switches"): owner-only routes
 * a controller never gets, even with the switch on. Everything else owner-only is opened (project controllers only
 * for their own project); the master's route guard and the vibem MCP tool list both use it.
 */

/** Route tags never opened by `allow_all`. */
export const ALLOW_ALL_NEVER_TAGS: ReadonlySet<string> = new Set([
  // Owner sign-in, sessions and password; API tokens; secret values.
  'auth',
  'tokens',
  'secrets',
  // Provider accounts: credentials and logins.
  'accounts',
  // Owner shells and browser sessions run as the owner.
  'terminals',
  'browsers',
  // The owner's devices and notification channels (approvals are answerable from them, decision 66).
  'push',
  'preferences',
  // Database maintenance (task VM-461): the owner's, and the global controller's in danger mode only.
  'database',
]);

/** Single operations never opened by `allow_all` (tags of their own are opened otherwise). */
export const ALLOW_ALL_NEVER_OPS: ReadonlySet<string> = new Set([
  // No self-extension: the switches stay the owner's.
  'setDangerSwitch',
  // Credentials on nodes.
  'wipeNodeAccounts',
  // Commands on nodes (task VM-347): owner and global controller only, never a project controller.
  'execNode',
  // Provisioning: root on new machines and join tokens (VM-290 handoff: never, not partly opened). The global
  // controller creates join and provisioning tokens by its standing scope (task VM-437), but never sees the value:
  // it goes to an owner-only inbox item, which only the owner reads.
  'createNodeJoinToken',
  'createProvisionToken',
  'listProbes',
  'deleteProbe',
  'createProvision',
  'listProvisions',
  'getProvision',
  'deleteProvision',
  'clearProvisions',
  'proposeProvisionPlan',
  'approveProvision',
  'rejectProvision',
  'retryProvisionStep',
  'updateProvisionStep',
  'execProvision',
  'finishProvision',
  'startProvisionAgent',
  'createProvisionJoinToken',
  'joinProvision',
  'cancelProvision',
  'getInboxSecret',
  // The owner's conversation with sessions: a controller must not speak as the owner.
  'takeoverRun',
  'releaseRun',
  'inputRun',
  'getProjectController',
  'sayProjectController',
  'getGlobalController',
  'sayGlobalController',
  'refreshProjectController',
  'refreshGlobalController',
  'compactRun',
  'compactGlobalController',
  'startChat',
  // The global controller's chats (VM-2120): the owner opens and closes them.
  'createControllerChat',
  'closeControllerChat',
  'patchControllerChat',
]);

/** Whether `allow_all` can open this owner-only route at all (not on the never-list). */
export function allowAllOpens(route: { operationId: string; tags: readonly string[] }): boolean {
  return !ALLOW_ALL_NEVER_OPS.has(route.operationId) && !route.tags.some((t) => ALLOW_ALL_NEVER_TAGS.has(t));
}

/*
 * Danger mode (task VM-472, SPEC §10 "Danger switches"): the global controller's grant passes owner-only routes like
 * the owner. Only what stays the owner's is never opened: sign-in, sessions and password (`auth`), API tokens
 * (`tokens`), secret values (the vault stays write-only; `getInboxSecret` is the one route that shows a value) and the
 * danger switches themselves.
 */

/** Route tags never opened by danger mode. */
export const DANGER_MODE_NEVER_TAGS: ReadonlySet<string> = new Set(['auth', 'tokens']);

/** Single operations never opened by danger mode. */
export const DANGER_MODE_NEVER_OPS: ReadonlySet<string> = new Set([
  'setDangerSwitch',
  'getInboxSecret',
  // The whole vault leaves or enters the master (VM-1481): the owner's alone.
  'exportSecrets',
  'importSecrets',
]);

/** Whether danger mode opens this owner-only route for the global controller. */
export function dangerModeOpens(route: { operationId: string; tags: readonly string[] }): boolean {
  return !DANGER_MODE_NEVER_OPS.has(route.operationId) && !route.tags.some((t) => DANGER_MODE_NEVER_TAGS.has(t));
}
