/**
 * The generated "Your permissions" section of a run's prompt (task VM-902, part of VM-864): what the run's role may do,
 * must ask the owner for and may not do, from its effective permissions at start (a run's stamp, VM-900; controllers
 * live), so agents stop filing controller requests for rights they already have. Grouped by capability group and
 * compact: a whole group with one value is named once (`tokens (all)`).
 */
import { CAPABILITY_GROUPS, ROLE_LABELS, type PermissionEntry, type PermissionRole } from '@vibem/shared';

type Value = PermissionEntry['value'];

/** `tasks (read, create, edit)` per group with that value; `secrets (all)` when every action of the group has it. */
function groupsWith(entries: readonly PermissionEntry[], value: Value): string {
  const out: string[] = [];
  for (const group of CAPABILITY_GROUPS) {
    const all = entries.filter((e) => e.capability.startsWith(`${group}.`));
    const hit = all.filter((e) => e.value === value);
    if (hit.length === 0) continue;
    const actions = hit.map((e) => e.capability.slice(group.length + 1));
    out.push(hit.length === all.length && all.length > 1 ? `${group} (all)` : `${group} (${actions.join(', ')})`);
  }
  return out.join('; ');
}

export function permissionsSummary(
  role: PermissionRole,
  entries: readonly PermissionEntry[],
  opts: { runId?: string; live?: boolean } = {},
): string {
  const allow = groupsWith(entries, 'allow');
  const ask = groupsWith(entries, 'ask');
  const deny = groupsWith(entries, 'deny');
  const changed = entries.filter((e) => e.value !== e.default);
  // Controllers receive controller requests themselves (VM-924): they bring a missing right to the owner.
  const controller = role === 'project_controller' || role === 'global_controller';
  const show = opts.runId ? `vibem permissions show --run ${opts.runId}` : `vibem permissions show --role ${role}`;
  const lines = [
    `## Your permissions (${ROLE_LABELS[role]})`,
    `${opts.live ? 'As configured now' : 'Fixed at this run’s start'}; the master enforces them (a denied call answers 403 ` +
      `\`permission_denied\`). \`${show}\` lists them with labels. Use what you may do directly — ` +
      `${controller ? 'no' : 'no controller request or'} owner question for it.`,
    `- May: ${allow || 'nothing'}.`,
  ];
  if (ask) {
    lines.push(
      `- Must ask: ${ask}. The call answers 409 \`confirmation_required\` with an owner approval card; once approved, ` +
        `the master runs exactly that call once as you (do not repeat it): \`--approval-wait <s>\` waits for it and ` +
        `prints the result, else \`vibem inbox show <id>\`.`,
    );
  }
  const escalate = controller
    ? `tell the owner what and why (in the chat, or \`vibem ask\` with options) — only the owner changes permissions ` +
      `(Settings › Permissions)`
    : `say so in the handoff and file \`vibem controller request\``;
  lines.push(
    `- May not: ${deny || 'nothing'}. When the work needs one of them, ${escalate}; never work around a denied call.`,
  );
  if (changed.length) {
    const list = changed.map((e) => `${e.capability} ${e.default} → ${e.value} (${e.source})`).join(', ');
    lines.push(`- Changed by the owner from the defaults: ${list}.`);
  }
  return lines.join('\n');
}
