/**
 * Packages UI (task 299, SPEC §17.32): pure helpers — node state tones, the per-node status of one package, and the
 * package approvals among inbox items.
 */
import type { InboxItem, PackagesOverview } from '@vibem/shared';
import type { Tone } from '../../ui/kit.js';

export const PACKAGE_GATE = 'package_install';
export const packagesKey = (projectId: string | null) => ['packages', 'overview', projectId ?? 'shared'] as const;
export const packageSearchKey = (q: string) => ['packages', 'search', q] as const;

export const NODE_STATE_TONE: Record<string, Tone> = {
  ok: 'green',
  pending: 'yellow',
  // `offline` reads `unreachable`: red like the node pill everywhere else (task 401).
  offline: 'red',
  outdated: 'tx3',
  error: 'red',
};

/** Display name of a node's package state: `offline` reads `unreachable`, the Nodes page's term (task 347). */
export const nodeStateLabel = (state: string) => (state === 'offline' ? 'unreachable' : state);

export interface PackageStatus {
  /** Nodes that have it, with the version. */
  installed: { node: string; version: string | null }[];
  /** Nodes that still miss it (pending install or failed). */
  missing: string[];
  /** Nodes that cannot tell (unreachable, outdated, error). */
  unknown: string[];
}

export function packageStatus(attr: string, nodes: PackagesOverview['nodes']): PackageStatus {
  const out: PackageStatus = { installed: [], missing: [], unknown: [] };
  for (const n of nodes) {
    const hit = n.installed.find((i) => i.attr === attr);
    if (hit) out.installed.push({ node: n.node_name, version: hit.version });
    else if (n.missing.includes(attr)) out.missing.push(n.node_name);
    else if (n.state === 'offline' || n.state === 'outdated' || n.state === 'error') out.unknown.push(n.node_name);
    else out.missing.push(n.node_name);
  }
  return out;
}

/** The attributes a package approval asks for (from its `<!-- vibem:packages a b -->` marker, else the title). */
export function approvalAttrs(item: Pick<InboxItem, 'context' | 'title'>): string[] {
  const m = /<!-- vibem:packages ([^>]*?) -->/.exec(item.context ?? '');
  if (m) return m[1]!.trim().split(/\s+/).filter(Boolean);
  const t = /^Install (.+) for \S+$/.exec(item.title);
  return t ? t[1]!.split(', ') : [];
}

/** Open package approvals, of one project or all. */
export function packageApprovals(items: readonly InboxItem[], projectId: string | null): InboxItem[] {
  return items.filter(
    (i) =>
      i.type === 'approval' &&
      i.gate === PACKAGE_GATE &&
      i.status === 'open' &&
      (projectId === null || i.project_id === projectId),
  );
}

/** The approval's request text without the machine marker. */
export function approvalText(context: string | null | undefined): string {
  return (context ?? '').replace(/<!-- vibem:packages [^>]*-->/, '').trim();
}

export const shortRev = (rev: string) => (/^[0-9a-f]{40}$/.test(rev) ? rev.slice(0, 10) : rev);
