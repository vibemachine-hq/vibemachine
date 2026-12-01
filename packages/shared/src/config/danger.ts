/**
 * Danger switches (decision 51, task 319): owner-only toggles that let controllers answer approvals of gated actions
 * (`controllers.allow_approvals`), change the security keys (`controllers.allow_security_changes`) or every owner-only
 * key — `parallel.*` included, the switches and `host_root_setup` never (`controllers.allow_all`, task VM-264). Default off;
 * a switch counts only while on and before its `*_until` auto-revert time.
 */
import type { Config } from './schema.js';

export const DANGER_SWITCHES = ['allow_approvals', 'allow_security_changes', 'allow_all'] as const;
export type DangerSwitch = (typeof DANGER_SWITCHES)[number];

/** Config keys that only `allow_security_changes` opens to controllers (task 306). */
export const SECURITY_CONFIG_PATHS = [
  'gates',
  'gate_hooks',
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
] as const;

/**
 * Whether approval items get answer buttons in a notification channel (decision 66, task 488):
 * `notifications.allow_approvals`, overridden per channel by `notifications.allow_approvals_channels.<channel>`.
 */
export function approvalsAllowed(
  notifications: Pick<Config['notifications'], 'allow_approvals' | 'allow_approvals_channels'>,
  channel: keyof Config['notifications']['allow_approvals_channels'],
): boolean {
  return notifications.allow_approvals_channels[channel] ?? notifications.allow_approvals;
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
};

/** Default auto-revert of a switch turned on (minutes). */
export const DANGER_DEFAULT_MINUTES = 60;

/** Whether a switch is on in an effective config at `nowMs` (an expired `*_until` counts as off). */
export function dangerActive(config: Pick<Config, 'controllers'>, sw: DangerSwitch, nowMs: number): boolean {
  const c = config.controllers;
  if (!c[sw]) return false;
  const until = c[`${sw}_until`];
  return until === null || Date.parse(until) > nowMs;
}
