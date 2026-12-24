/**
 * Node settings, mounts and env vars without the research and design modes (VM-2471).
 *
 * Since VM-1839 research and design tasks run as dev runs, so a node's `max_runs_per_mode.research|design`, these two in
 * `runtime.allowed_modes` and in the scope of a mount or env var had no effect. This data migration drops them (a list
 * of only these becomes `dev`, {@link currentNodeRunModes}) and tells the owner in one notice what changed. No node
 * takes other runs than before, except one whose list named only them. Idempotent: without such values it changes
 * nothing. A settings archive from before it goes through {@link currentNodeModeFields} too.
 */
import { currentNodeRunModes, NOTICE_TTL_DAYS, SIDE_MODES, type Node, type NodeMountScope } from '@vibem/shared';
import type { MasterDatabase } from '../db/index.js';
import { NOTICE_OK } from '../inbox/notice.js';

/** Id of the data migration (`vibem-master migrate status`). */
export const NODE_RUN_MODES_MIGRATION_ID = 'VM-2471-node-run-modes';

const ACTOR = 'system:config-migration';

type ModeFields = Partial<Pick<Node, 'settings' | 'mounts' | 'env'>>;

const stale = (modes: unknown): modes is string[] =>
  Array.isArray(modes) && modes.some((m) => (SIDE_MODES as readonly unknown[]).includes(m));

/** The fields of a node with current modes only, and what changed; `patch` has just the changed fields. */
export function currentNodeModeFields(node: ModeFields): { patch: ModeFields; changes: string[] } {
  const patch: ModeFields = {};
  const changes: string[] = [];
  const settings = { ...node.settings };
  for (const mode of SIDE_MODES) {
    const key = `max_runs_per_mode.${mode}`;
    if (!(key in settings)) continue;
    changes.push(`\`${key}\` (${String(settings[key] ?? 'no limit')}) removed`);
    delete settings[key];
    patch.settings = settings;
  }
  const allowed = settings['runtime.allowed_modes'];
  if (stale(allowed)) {
    const now = currentNodeRunModes(allowed);
    changes.push(`\`runtime.allowed_modes\`: ${allowed.join(', ')} → ${now.join(', ')}`);
    settings['runtime.allowed_modes'] = now;
    patch.settings = settings;
  }
  const scoped = <T extends { scope: NodeMountScope }>(list: readonly T[], label: (item: T) => string): T[] | null => {
    let changed = false;
    const out = list.map((item) => {
      const modes: unknown = item.scope?.modes;
      if (!stale(modes)) return item;
      changed = true;
      const now = currentNodeRunModes(modes);
      changes.push(`${label(item)}: modes ${modes.join(', ')} → ${now.join(', ')}`);
      return { ...item, scope: { ...item.scope, modes: now } };
    });
    return changed ? out : null;
  };
  const mounts = scoped(node.mounts ?? [], (m) => `mount \`${m.target}\``);
  if (mounts) patch.mounts = mounts;
  const env = scoped(node.env ?? [], (e) => `env var \`${e.name}\``);
  if (env) patch.env = env;
  return { patch, changes };
}

/** Whether a node still names research or design as a mode. */
export function nodeRunModesNeeded(db: MasterDatabase): boolean {
  return db.repos.nodes.list().some((n) => currentNodeModeFields(n).changes.length > 0);
}

export interface NodeRunModesReport {
  /** Names of the changed nodes. */
  nodes: string[];
  /** The owner's notice; null when nothing changed. */
  notice_id: string | null;
}

/** Rewrites the nodes and leaves the owner a notice. Synchronous; the data migration wraps it in a transaction. */
export function migrateNodeRunModes(db: MasterDatabase, now: () => number = Date.now): NodeRunModesReport {
  const { repos } = db;
  const names: string[] = [];
  const lines: string[] = [];
  for (const node of repos.nodes.list()) {
    const { patch, changes } = currentNodeModeFields(node);
    if (!changes.length) continue;
    repos.nodes.update(node.id, patch);
    names.push(node.name);
    lines.push(...changes.map((c) => `- \`${node.name}\`: ${c}`));
  }
  if (!names.length) return { nodes: [], notice_id: null };
  const item = repos.inbox.create({
    project_id: null,
    type: 'notice',
    urgency: 'low',
    blocking: false,
    title: `Node settings: the research and design modes are gone from ${names.length} node${names.length === 1 ? '' : 's'}`,
    context: [
      'Research and design tasks run as dev runs (VM-1839), so these node settings and scopes had no effect:',
      '',
      ...lines,
      '',
      'To keep such work off a node, use its dev limit (`max_runs_per_mode.dev`) or its allowed modes.',
    ].join('\n'),
    options: [{ key: NOTICE_OK, label: 'OK' }],
    default_option: NOTICE_OK,
    auto_resolve_at: new Date(now() + NOTICE_TTL_DAYS * 86_400_000).toISOString(),
    created_by: ACTOR,
  });
  return { nodes: names, notice_id: item.id };
}
