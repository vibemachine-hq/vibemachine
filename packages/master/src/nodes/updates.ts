/**
 * Node re-check (task VM-37, SPEC §17.36 "re-check & update"; owner decision 2026-11-30: check and report only, no
 * standing root on nodes). From each heartbeat's `system.updates` (the node's read-only package check, every 6 h) and
 * its agent version, code — never an LLM — keeps one `health` inbox item per node open while something is due: pending
 * OS updates (security first), a reboot the host asks for, an agent older than the master. The owner applies them by
 * hand or has the global controller apply an approved plan (`POST /nodes/:id/update`, task VM-196; the item says how
 * and names the node's recipe runbook); when nothing is due the item resolves itself. The
 * open item's text follows the latest check without a new notification. Node setting `maintenance.update_check: false`
 * turns the report off for a node.
 */
import { nodeSetting, VERSION, type Node, type NodeOsUpdates } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { HealthItems } from '../inbox/health.js';

export const nodeUpdatesKey = (nodeId: string) => `node-updates:${nodeId}`;

export interface NodeUpdateReport {
  title: string;
  context: string;
  urgency: 'low' | 'normal';
}

const APPLY: Record<NonNullable<NodeOsUpdates['manager']>, string> = {
  apt: 'sudo apt-get update && sudo apt-get upgrade',
  dnf: 'sudo dnf upgrade',
  apk: 'sudo apk upgrade',
};

/** What is due on a node, or null when nothing is (pure). */
export function nodeUpdateReport(
  node: Pick<Node, 'name' | 'vibem_version' | 'last_heartbeat'>,
  masterVersion: string = VERSION,
): NodeUpdateReport | null {
  const u = node.last_heartbeat?.system?.updates;
  const parts: string[] = [];
  const lines: string[] = [];
  if (u && u.count > 0) {
    parts.push(`${u.count} OS update${u.count === 1 ? '' : 's'}${u.security ? ` (${u.security} security)` : ''}`);
    const shown = u.packages.slice(0, 30).map((p) => `- ${p.name} ${p.from ? `${p.from} → ` : ''}${p.to}`);
    lines.push(
      `Pending ${u.manager} updates (checked ${u.checked_at}${u.source === 'container' ? ', read from a container' : ''}):`,
      ...shown,
      ...(u.count > shown.length ? [`- … and ${u.count - shown.length} more`] : []),
      '',
      `Apply them on the machine: \`${u.manager ? APPLY[u.manager] : 'your package manager'}\`.`,
    );
  }
  if (u?.reboot_required) {
    parts.push('reboot required');
    lines.push(
      '',
      'The host asks for a reboot (/var/run/reboot-required). Drain the node first: `vibem node drain ' +
        node.name +
        '`.',
    );
  }
  const agentOld = node.vibem_version && node.vibem_version !== masterVersion;
  if (agentOld) {
    parts.push(`node agent ${node.vibem_version} (master ${masterVersion})`);
    lines.push(
      '',
      `The node agent runs ${node.vibem_version}, the master ${masterVersion}: update the node's image and restart it.`,
    );
  }
  if (parts.length === 0) return null;
  lines.push(
    '',
    `VibeMachine only checks (read-only) and reports; it changes the machine only on your approval: ask the global ` +
      `controller to update it — it proposes the exact commands (\`vibem node update ${node.name}\`), you approve the ` +
      `card, and they run as root through a probe you start with the bootstrap line (Nodes → Add machine), removed ` +
      `afterwards. Its setup is the runbook \`node-recipe-${node.name}\` when it was provisioned by VibeMachine. Turn ` +
      `this report off with \`vibem node set ${node.name} --set maintenance.update_check=false\`.`,
    '',
    'This item resolves itself when nothing is due any more.',
  );
  return {
    title: `Node ${node.name}: ${parts.join(', ')}`,
    context: lines.join('\n').trim(),
    urgency: (u?.security ?? 0) > 0 || u?.reboot_required ? 'normal' : 'low',
  };
}

export interface NodeUpdateMonitorOptions {
  repos: Pick<Repositories, 'inbox'>;
  events?: EventBus;
  now?: () => number;
  masterVersion?: string;
}

export class NodeUpdateMonitor {
  private readonly health: HealthItems;
  /** The last check judged per node (`checked_at` + agent version), so unchanged heartbeats cost nothing. */
  private readonly seen = new Map<string, string>();

  constructor(private readonly opts: NodeUpdateMonitorOptions) {
    this.health = new HealthItems({ repos: opts.repos, events: opts.events, now: opts.now });
  }

  /** Called with every heartbeat (the node as stored after it). */
  onHeartbeat(node: Node): void {
    const u = node.last_heartbeat?.system?.updates;
    const enabled = nodeSetting(node.settings, 'maintenance.update_check');
    const stamp = `${enabled}|${u?.checked_at ?? ''}|${node.vibem_version}`;
    if (this.seen.get(node.id) === stamp) return;
    this.seen.set(node.id, stamp);
    const key = nodeUpdatesKey(node.id);
    const report = enabled ? nodeUpdateReport(node, this.opts.masterVersion) : null;
    if (!report) {
      this.health.resolve(key, enabled ? `nothing due on ${node.name} any more` : 'update check turned off');
      return;
    }
    const open = this.health.open(key);
    if (open) {
      // Same episode: the text follows the latest check, without a new notification.
      if (open.title !== report.title || open.context !== report.context) {
        this.opts.repos.inbox.update(open.id, { title: report.title.slice(0, 200), context: report.context });
      }
      return;
    }
    this.health.raise({ key, node_id: node.id, title: report.title, context: report.context, urgency: report.urgency });
  }
}
