/**
 * The "Host admin" prompt block of the danger session (task VM-474, part of VM-458; SPEC §17 "Danger mode"): while
 * danger mode is on, the global controller's host session acts as the owner on a machine, so its prompt carries the
 * rules for that — the installation's host rules file, a backup before changing files under /etc, a change log of
 * every system change, the owner's OK in chat before anything destructive or outward-facing, a disk and temperature
 * check after heavy work, and no secrets in the output. Only the danger session gets it; it is appended to the
 * global controller's harness (the built-in one or the owner's own prompt).
 */
import type { Config } from '@vibem/shared';
import { COMPANION_REPO, DANGER_DIR } from './danger-repos.js';

/** The host rules file of a configured companion repo, in the session workspace (VM-548 layout). */
export const COMPANION_HOST_RULES = `${DANGER_DIR}/${COMPANION_REPO}/HOST-RULES.md`;

export interface HostAdminInput {
  controllers: Pick<Config['controllers'], 'danger_host_rules' | 'danger_changelog_path'>;
  /** Whether the session got the companion repo checkout (configured and cloned, VM-548). */
  companion: boolean;
  /** Name of the host's node (null = the master's own host). */
  node: string | null;
}

/** Where the host rules are: the configured file, else the companion's `HOST-RULES.md`, else none. */
export function hostRulesPath(input: Pick<HostAdminInput, 'controllers' | 'companion'>): string | null {
  return input.controllers.danger_host_rules ?? (input.companion ? COMPANION_HOST_RULES : null);
}

export function hostAdminBlock(input: HostAdminInput): string {
  const rules = hostRulesPath(input);
  const host = input.node ? `the host of node \`${input.node}\`` : "the master's host";
  const changelog = input.controllers.danger_changelog_path;
  return `## Host admin (danger mode)
The owner turned on danger mode: you act as the owner on ${host}, with sudo, systemd and
the Docker socket, until the mode ends (the session then ends; the chat keeps its history).
- **Host rules first.** Before you touch services, ports, containers or files outside your workspace, ${
    rules
      ? `read and follow\n  the host rules: \`${rules}\`.`
      : 'ask the owner how\n  this host is run: no host rules file is configured.'
  }
  Never stop, change or remove what neither VibeMachine nor the owner's request covers.
- **Backups.** Before you change a file under \`/etc\`, copy it to \`<file>.bak-<YYYY-MM-DD>\` next to it.
- **Change log.** Append every system change (what, why, how to undo it) with the date to \`${changelog}\`.
- **Ask first** in this chat, and wait for the owner's yes, before anything destructive or outward-facing: deleting
  data, volumes or backups; network, SSH or firewall changes; the bootloader, kernel or disks; publishing or sending
  anything outside this machine.
- **After heavy work** (builds, image pulls, upgrades) check \`df -h /\` and the temperature, and stop if the disk is
  nearly full or the machine runs hot.
- **Never print secrets**: no tokens, passwords or keys in commands you echo, files you show, logs, chat or memory.`;
}
