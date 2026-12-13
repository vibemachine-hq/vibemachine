/**
 * The updates digest (task VM-486): what can be updated is not a problem, so it is one calm inbox item of type
 * `update` (key {@link UPDATES_KEY}) instead of a red `health` item per tool × node and per node.
 *
 * - Lines: tool versions the scheduled check found (`tool_update` jobs, policy `notify`: newest succeeded job per node,
 *   minus what a manual update installed since) and per node pending OS updates, a reboot the host asks for and a node
 *   agent older than the master (`nodeUpdateReport`, heartbeats; not for a node cordoned for a protocol mismatch — that
 *   stays a problem); first a newer release of the master itself (the update check, task VM-1334). Everything is
 *   derived from stored state, so a restart loses nothing.
 * - One open item: created (and announced once, low urgency) when something becomes due; its text follows the later
 *   checks silently; it resolves itself when nothing is due. "Update all" (`POST /updates/apply`) queues the tool
 *   update jobs with `apply` (install, smoke test, switch).
 * - Successful automatic updates (tool policy `auto`, node auto-update) go into one already-resolved `update` item per
 *   day ("Updated claude 2.1.333 → 2.1.334 on pi, steamdeck"): no push, nothing to answer.
 * Failures (a failed tool update, a failed auto-update, format drift, preinstall) stay `health` items.
 * - A node whose last `node.update` to this master's build failed (task VM-1620) has no "node agent X (master Y)" line
 *   for {@link NODE_UPDATE_FAILED_HOLD_MS}: the failed-update item already says so, and an item the owner closed does
 *   not come back for an update known to fail. A newer master build, a new (manual) update job or the end of the hold
 *   brings the line back.
 */
import { compareVersions } from '@vibem/node';
import {
  isTestNode,
  type MasterRelease,
  nodeSetting,
  resolveConfig,
  VERSION,
  type ConfigOverrides,
  type HeldToolUpdates,
  type InboxItem,
  type Job,
  type JsonObject,
  type Node,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { nodeUpdateReport } from '../nodes/updates.js';

export const UPDATES_KEY = 'updates';
/** Key of the day's summary of automatic updates: `updates-applied:<YYYY-MM-DD>`. */
export const appliedKey = (day: string) => `updates-applied:${day}`;
/** Health keys of the per-tool and per-node notices before VM-486, folded into the digest. */
export const LEGACY_PREFIXES = ['tool-update:', 'node-updates:'] as const;

const TOOL_UPDATE_JOB = 'tool_update';
/** `NODE_UPDATE_JOB` of nodes/node-update.ts (not imported: that module imports this one's types). */
const NODE_UPDATE_JOB = 'node.update';
/** How long a failed node update to the master's build keeps the node's agent line out of the digest (VM-1620). */
export const NODE_UPDATE_FAILED_HOLD_MS = 24 * 3_600_000;

export interface ToolOffer {
  tool: string;
  current: string;
  latest: string;
  node_id: string;
  node_name: string;
  /** When the check that found it ended. */
  checked_at: string;
}

export interface NodeDue {
  node_id: string;
  node_name: string;
  /** e.g. `12 OS updates (3 security)`, `reboot required`, `node agent 0.3.0 (master 0.4.0)`. */
  parts: string[];
  /** How to apply the OS updates on that machine. */
  command: string | null;
  agent_old: boolean;
}

/** A newer release of the master itself (task VM-1334): `current` is the running version. */
export interface MasterDue {
  current: string;
  release: MasterRelease;
  /** The command that installs it (config `updates.command` or the install.sh line, VM-1582), null when unknown. */
  command?: string | null;
}

export interface Digest {
  title: string;
  context: string;
  offers: ToolOffer[];
  nodes: NodeDue[];
  master: MasterDue | null;
}

type Repos = Pick<Repositories, 'inbox' | 'nodes' | 'jobs' | 'config'>;

export interface UpdateDigestDeps {
  repos: Repos;
  events?: Pick<EventBus, 'publish'> | undefined;
  now?: () => number;
  masterVersion?: string;
  /** The master's build commit (VM-1620: a failed update to it holds the node's agent line); null/omitted = unknown. */
  masterCommit?: string | null;
  /** A newer master release the update check found (task VM-1334); none when omitted. */
  master?: () => MasterDue | null;
  /**
   * When the owner set the master up (VM-1869): no new digest item in the first {@link SETUP_QUIET_MS} after it; null
   * or omitted = no hold (not set up yet, older data).
   */
  setupAt?: () => string | null;
  /** A one-shot timer (tests: a fake); returns its cancel. Default `setTimeout`, unref'd. */
  timer?: (fn: () => void, ms: number) => () => void;
}

/** A new install's first day (VM-1869): its updates item waits, so day one's "Needs you" is about the owner's own work. */
export const SETUP_QUIET_MS = 24 * 3_600_000;

const realTimer = (fn: () => void, ms: number): (() => void) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

interface ToolJobResult {
  tools?: Record<string, { outcome?: string; current?: string | null; latest?: string | null }>;
}

/**
 * `GET /updates/tools` (VM-1266): the offers grouped by tool and offered version, nodes by name, newest check time;
 * ordered by tool, then the newer version first.
 */
export function heldToolUpdates(offers: readonly ToolOffer[]): HeldToolUpdates['items'] {
  const groups = new Map<string, HeldToolUpdates['items'][number]>();
  for (const o of offers) {
    const key = `${o.tool}@${o.latest}`;
    const g = groups.get(key) ?? { tool: o.tool, latest: o.latest, nodes: [], checked_at: o.checked_at };
    g.nodes.push({ node_id: o.node_id, node_name: o.node_name, current: o.current });
    if (o.checked_at > g.checked_at) g.checked_at = o.checked_at;
    groups.set(key, g);
  }
  return [...groups.values()]
    .map((g) => ({ ...g, nodes: g.nodes.sort((a, b) => a.node_name.localeCompare(b.node_name)) }))
    .sort((a, b) => a.tool.localeCompare(b.tool) || compareVersions(b.latest, a.latest));
}

/** `claude 2.1.334, codex 0.180.0 on pi, steamdeck` — offers grouped by tool and version. */
function offerGroups(offers: readonly ToolOffer[]): { label: string; nodes: string[] }[] {
  const groups = new Map<string, string[]>();
  for (const o of offers) {
    const label = `${o.tool} ${o.latest}`;
    groups.set(label, [...(groups.get(label) ?? []), o.node_name]);
  }
  return [...groups].map(([label, nodes]) => ({ label, nodes: [...new Set(nodes)].sort() }));
}

/** How a master release reads (VM-1360): `v0.6.0`, `v0.6.0-rc.1`, `nightly 0.6.1-nightly.20261209`. */
export function releaseLabel(r: Pick<MasterRelease, 'kind' | 'tag' | 'version'>): string {
  return r.kind === 'nightly' ? `nightly ${r.version}` : r.tag;
}

const EXCERPT_LINES = 12;

/**
 * The start of a release's notes for the Updates item (VM-1477): no install instructions, no blank lines, at most
 * EXCERPT_LINES lines; the rest is in Settings › Updates & backups.
 */
export function notesExcerpt(notes: string | null | undefined, max = EXCERPT_LINES): string[] {
  if (!notes) return [];
  const body = notes.split(/^## Install or update\b/m)[0]!;
  const lines = body.split('\n').filter((l) => l.trim() !== '');
  if (lines.length <= max) return lines;
  return [...lines.slice(0, max), `… ${lines.length - max} more lines in Settings › Updates & backups.`];
}

/** The digest's title and body from its lines (pure), null when nothing is due. */
export function renderDigest(
  offers: readonly ToolOffer[],
  nodes: readonly NodeDue[],
  master: MasterDue | null = null,
): Digest | null {
  if (offers.length === 0 && nodes.length === 0 && !master) return null;
  const head: string[] = [];
  const lines: string[] = [];
  if (master) {
    const r = master.release;
    head.push(`VibeMachine ${releaseLabel(r)}`);
    lines.push(
      `VibeMachine ${/^\d/.test(master.current) ? `v${master.current}` : master.current} → ${releaseLabel(r)} ` +
        `(channel ${r.channel}` +
        `${r.nightly ? `, nightly of ${r.nightly}` : r.published_at ? `, published ${r.published_at.slice(0, 10)}` : ''}).`,
      master.command
        ? `Install it on the host with: \`${master.command}\``
        : 'Install it the way this master was deployed (OPERATIONS.md, Upgrade); config `updates.command` puts the ' +
            'command here.',
      'The master never updates itself (VM-1582). Settings › Updates & backups shows the release notes.',
    );
    if (r.url) lines.push(`Release: ${r.url}`);
    const excerpt = notesExcerpt(r.notes);
    if (excerpt.length) lines.push('', `What changed in ${releaseLabel(r)}:`, '', ...excerpt);
  }
  const groups = offerGroups(offers);
  if (groups.length) {
    // Tools that share their node list read as one phrase: "claude 2.1.334, codex 0.180.0 on pi, steamdeck".
    const byNodes = new Map<string, string[]>();
    for (const g of groups) byNodes.set(g.nodes.join(', '), [...(byNodes.get(g.nodes.join(', ')) ?? []), g.label]);
    head.push([...byNodes].map(([where, tools]) => `${tools.join(', ')} on ${where}`).join('; '));
  }
  for (const n of nodes) head.push(`${n.parts.join(', ')} on ${n.node_name}`);
  if (offers.length) {
    if (lines.length) lines.push('');
    lines.push('Tools (policy `notify`; "Update all" installs them, smoke-tested; running sessions keep theirs):');
    for (const o of offers) {
      lines.push(
        `- ${o.tool} ${o.current} → ${o.latest} on ${o.node_name}: \`vibem tool update ${o.tool} --node ${o.node_name} --version ${o.latest}\``,
      );
    }
    lines.push(
      '',
      'Set `tools.policy.<tool>: auto` (`vibem config set --global`) to install new versions by themselves.',
    );
  }
  if (nodes.length) {
    if (lines.length) lines.push('');
    lines.push('Nodes:');
    for (const n of nodes) {
      const how = [
        n.command ? `apply on the machine: \`${n.command}\`` : null,
        n.agent_old ? `update the node agent: node page → Update (\`/nodes/${n.node_id}\`)` : null,
      ].filter(Boolean);
      lines.push(`- ${n.node_name}: ${n.parts.join(', ')}${how.length ? ` — ${how.join('; ')}` : ''}`);
    }
    lines.push(
      '',
      'OS updates and reboots change the machine only on your approval: ask the Controller (`vibem node ' +
        'update <node>` proposes the commands). `maintenance.update_check: false` on a node stops its report.',
    );
  }
  lines.push('', 'This item follows the latest checks and resolves itself when nothing is due.');
  return {
    title: `Updates available: ${head.join(' · ')}`.slice(0, 200),
    context: lines.join('\n'),
    offers: [...offers],
    nodes: [...nodes],
    master,
  };
}

/** `2026-12-02` in UTC. */
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

const APPLIED_LINE = /^- (.+) on (.+)$/;

export class UpdateDigest {
  /**
   * Versions installed after a node's newest check (node id + tool → version, that check's job id): they count until
   * the next check, which sees them itself.
   */
  private readonly installed = new Map<string, { version: string; job: string | null }>();

  /** The re-check armed when the first-day hold ends (VM-1869). */
  private holdCancel: (() => void) | null = null;

  constructor(private readonly deps: UpdateDigestDeps) {}

  /** Until when a new digest item waits after the owner setup (ms), null when it does not wait (VM-1869). */
  quietUntil(): number | null {
    const at = this.deps.setupAt?.();
    const setup = at ? Date.parse(at) : NaN;
    if (!Number.isFinite(setup)) return null;
    const until = setup + SETUP_QUIET_MS;
    return this.now() < until ? until : null;
  }

  /** Stops the armed re-check (master shutdown). */
  stop(): void {
    this.holdCancel?.();
    this.holdCancel = null;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Global `tools.policy` and `tools.skip` (VM-1266). */
  private toolsConfig(): { policy: Record<string, string>; skip: Record<string, string> } {
    try {
      const global = this.deps.repos.config.get()?.data as ConfigOverrides | undefined;
      const tools = resolveConfig(global ? { global } : {}).config.tools;
      return { policy: tools.policy as Record<string, string>, skip: tools.skip };
    } catch {
      return { policy: {}, skip: {} };
    }
  }

  /**
   * Tool versions the newest check of each node offers (policy `notify` now; not what was installed since, nor a
   * version up to the skipped one of `tools.skip`).
   */
  offers(): ToolOffer[] {
    const { policy, skip } = this.toolsConfig();
    const seen = new Set<string>();
    const out: ToolOffer[] = [];
    for (const job of this.deps.repos.jobs.list({ kind: TOOL_UPDATE_JOB })) {
      if (job.status !== 'succeeded' || !job.node_id || seen.has(job.node_id)) continue;
      seen.add(job.node_id);
      const node = this.deps.repos.nodes.get(job.node_id);
      if (!node) continue;
      for (const [tool, r] of Object.entries((job.result as ToolJobResult | null)?.tools ?? {})) {
        if ((policy[tool] ?? 'notify') !== 'notify' || !r.latest || !r.current) continue;
        if (r.outcome !== 'notified' && r.outcome !== 'already_notified') continue;
        const manual = this.installed.get(`${node.id}|${tool}`);
        const current = manual && manual.job === job.id ? manual.version : r.current;
        if (compareVersions(r.latest, current) <= 0) continue;
        if (skip[tool] && compareVersions(r.latest, skip[tool]) <= 0) continue;
        out.push({
          tool,
          current,
          latest: r.latest,
          node_id: node.id,
          node_name: node.name,
          checked_at: job.ended_at ?? job.updated_at,
        });
      }
    }
    return out.sort((a, b) => a.tool.localeCompare(b.tool) || a.node_name.localeCompare(b.node_name));
  }

  /** OS updates, reboots and old agents per node (heartbeats; nodes with `maintenance.update_check` on). */
  nodesDue(): NodeDue[] {
    const out: NodeDue[] = [];
    for (const node of this.deps.repos.nodes.list()) {
      if (!nodeSetting(node.settings, 'maintenance.update_check')) continue;
      // A run's test machine joined as a node (VM-667): no OS update or old-agent offers.
      if (isTestNode(node)) continue;
      // An agent the master cannot talk to (cordoned for a protocol mismatch) is a problem, not an update offer.
      const mismatch = node.status === 'cordoned' && node.cordon_reason === 'protocol_mismatch';
      const report = nodeUpdateReport(
        mismatch ? { ...node, vibem_version: this.deps.masterVersion ?? VERSION } : node,
        this.deps.masterVersion,
      );
      if (!report) continue;
      // An update to this build that just failed (VM-1620): the failure item covers the agent, no repeat offer.
      const held = report.agent_old && this.failedUpdate(node.id) !== null;
      const parts = held ? report.parts.filter((p) => !p.startsWith('node agent ')) : report.parts;
      if (parts.length === 0) continue;
      out.push({
        node_id: node.id,
        node_name: node.name,
        parts,
        command: report.command,
        agent_old: report.agent_old && !held,
      });
    }
    return out.sort((a, b) => a.node_name.localeCompare(b.node_name));
  }

  /**
   * The node's latest `node.update` job when it failed less than {@link NODE_UPDATE_FAILED_HOLD_MS} ago and aimed at
   * this master's build (its recorded `target_commit`, else `target_version`, matches; one it did not record counts).
   */
  failedUpdate(nodeId: string): Job | null {
    const job = this.deps.repos.jobs.list({ kind: NODE_UPDATE_JOB }).find((j) => j.node_id === nodeId);
    if (!job || job.status !== 'failed') return null;
    if (this.now() - Date.parse(job.ended_at ?? job.updated_at) >= NODE_UPDATE_FAILED_HOLD_MS) return null;
    const p = (job.params ?? {}) as { target_version?: unknown; target_commit?: unknown };
    // The commit says which build when both sides know it; else the version (auto updates record both).
    const commit = this.deps.masterCommit ?? null;
    if (typeof p.target_commit === 'string' && commit) return p.target_commit === commit ? job : null;
    const version = this.deps.masterVersion ?? VERSION;
    if (typeof p.target_version === 'string' && p.target_version !== version) return null;
    return job;
  }

  open(): InboxItem | undefined {
    return this.deps.repos.inbox.list({ status: 'open', type: 'update' }).find((i) => i.dedup_key === UPDATES_KEY);
  }

  /**
   * Brings the digest item in line with what is due: creates it (one announcement), updates its text silently, or
   * resolves it. Returns the item (null when nothing is due and none was open).
   */
  refresh(): InboxItem | null {
    const digest = renderDigest(this.offers(), this.nodesDue(), this.deps.master?.() ?? null);
    const open = this.open();
    if (!digest) {
      if (!open) return null;
      const resolved = this.deps.repos.inbox.update(open.id, {
        status: 'resolved',
        context: `${open.context}\n\nNothing is due any more.`.slice(0, 65_536),
      });
      this.deps.events?.publish({
        type: 'inbox.resolved',
        actor: 'system',
        summary: `${open.title} (nothing due any more)`.slice(0, 500),
        data: (resolved ?? open) as unknown as JsonObject,
      });
      return resolved ?? open;
    }
    if (open) {
      if (open.title === digest.title && open.context === digest.context) return open;
      return this.deps.repos.inbox.update(open.id, { title: digest.title, context: digest.context }) ?? open;
    }
    // The first day after setup holds a new item (VM-1869); refresh() otherwise runs only on events, so one re-check
    // waits for the hold's end.
    const quiet = this.quietUntil();
    if (quiet !== null) {
      if (!this.holdCancel) {
        this.holdCancel = (this.deps.timer ?? realTimer)(
          () => {
            this.holdCancel = null;
            this.refresh();
          },
          quiet - this.now() + 1000,
        );
      }
      return null;
    }
    const item = this.deps.repos.inbox.create({
      project_id: null,
      type: 'update',
      title: digest.title,
      context: digest.context,
      urgency: 'low',
      dedup_key: UPDATES_KEY,
      created_by: 'system',
    });
    this.deps.events?.publish({ type: 'inbox.created', actor: 'system', summary: item.title, data: item as never });
    return item;
  }

  /** A tool installed by hand (`vibem tool update/rollback`): its offer follows without waiting for the next check. */
  toolChanged(nodeId: string, tool: string, current: string | null): InboxItem | null {
    const newest = this.deps.repos.jobs
      .list({ kind: TOOL_UPDATE_JOB })
      .find((j) => j.node_id === nodeId && j.status === 'succeeded');
    if (current) this.installed.set(`${nodeId}|${tool}`, { version: current, job: newest?.id ?? null });
    else this.installed.delete(`${nodeId}|${tool}`);
    return this.refresh();
  }

  /**
   * Successful automatic updates (`what` e.g. `claude 2.1.333 → 2.1.334`) on a node: one resolved `update` item per day
   * collects them — "Updated claude 2.1.333 → 2.1.334 on pi, steamdeck". No push, nothing to answer.
   */
  applied(node: Pick<Node, 'name'>, what: readonly string[]): InboxItem | null {
    if (what.length === 0) return null;
    const key = appliedKey(dayOf(this.now()));
    const existing = this.deps.repos.inbox.list({ type: 'update' }).find((i) => i.dedup_key === key);
    const rows = new Map<string, string[]>();
    for (const line of (existing?.context ?? '').split('\n')) {
      const m = APPLIED_LINE.exec(line);
      if (m) rows.set(m[1]!, m[2]!.split(', '));
    }
    for (const w of what) rows.set(w, [...new Set([...(rows.get(w) ?? []), node.name])].sort());
    const list = [...rows].map(([w, nodes]) => `${w} on ${nodes.join(', ')}`);
    const title = `Updated ${list.join('; ')}`.slice(0, 200);
    const context = [
      'Automatic updates today (tool policy `auto`, node `maintenance.auto_update`), each smoke-tested:',
      ...list.map((l) => `- ${l}`),
      '',
      'Nothing to do. Failed updates show up as system health items.',
    ].join('\n');
    const item = existing
      ? (this.deps.repos.inbox.update(existing.id, { title, context }) ?? existing)
      : this.deps.repos.inbox.create({
          project_id: null,
          type: 'update',
          title,
          context,
          urgency: 'low',
          dedup_key: key,
          created_by: 'system',
        });
    if (item.status === 'open') this.deps.repos.inbox.update(item.id, { status: 'resolved' });
    this.deps.events?.publish({
      type: 'updates.applied',
      actor: 'system',
      summary: `Updated ${what.join(', ')} on ${node.name}`.slice(0, 500),
      data: { node: node.name, updated: [...what] } as unknown as JsonObject,
    });
    return this.deps.repos.inbox.get(item.id) ?? item;
  }

  /** Open per-tool and per-node update notices from before VM-486 move into the digest (once, at start). */
  foldLegacy(): number {
    let folded = 0;
    for (const item of this.deps.repos.inbox.list({ status: 'open', type: 'health' })) {
      if (!LEGACY_PREFIXES.some((p) => item.dedup_key?.startsWith(p))) continue;
      this.deps.repos.inbox.update(item.id, {
        status: 'resolved',
        context: `${item.context}\n\nMoved into the Updates digest (one item for every available update).`,
      });
      folded++;
    }
    if (folded) this.refresh();
    return folded;
  }

  /**
   * Bus events: a finished `tool_update` or `node.update` job (VM-1620), a tool changed on a node (by hand or by a job) or a global `tools.*`
   * change → the digest follows.
   */
  onEvent(raw: { type: string; data?: unknown }): void {
    // Types the live stream does not carry arrive as `activity` with the original event in `data`.
    const event =
      raw.type === 'activity' && raw.data && typeof (raw.data as { type?: unknown }).type === 'string'
        ? (raw.data as { type: string; data?: unknown })
        : raw;
    if (event.type === 'node.tool_changed') {
      const c = event.data as { node_id?: string; name?: string; current?: string | null } | undefined;
      if (c?.node_id && c.name) this.toolChanged(c.node_id, c.name, c.current ?? null);
      return;
    }
    // A skipped version (`tools.skip`, VM-1266), another policy or update channel changes what is offered.
    if (event.type === 'config.changed') {
      const c = event.data as { layer?: string; paths?: string[] } | undefined;
      // The master update channel (`updates.*`, VM-1334) decides whether its release counts.
      const watched = (p: string) => ['tools', 'updates'].some((k) => p === k || p.startsWith(`${k}.`));
      if (c?.layer === 'global' && c.paths?.some(watched)) this.refresh();
      return;
    }
    if (event.type !== 'job.finished') return;
    const job = (event.data as { job?: Pick<Job, 'kind'> } | undefined)?.job;
    if (job?.kind === TOOL_UPDATE_JOB || job?.kind === NODE_UPDATE_JOB) this.refresh();
  }
}
