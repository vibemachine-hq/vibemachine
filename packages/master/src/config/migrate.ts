/**
 * Config migration sweep (VM-1601, proposal VM-1592 §6): at master start every stored layer (global config, project
 * overrides) that still holds retired settings is rewritten in their current form as a new version (history and revert
 * work as for any change), `config.migrated` is published and the owner gets one low-urgency notice per changed layer
 * listing every change — nothing is silently reinterpreted. Idempotent: a rewritten layer holds no retired key, so a
 * second start changes nothing. What is retired and how lives in `migrateConfigLayer` (`@vibem/shared`); later
 * workflow v2 tasks add rows there. Settings v2 (VM-1683): a per-mode group a layer sets the same for every mode is
 * stored as its `default` (`compactModeCopies`; the effective config is unchanged). VM-1738: the `network` group keeps
 * one policy and one allow list in `network.default`, per-mode values only where they differ; allow lists that do
 * nothing (policy full or none wherever they reach) become one list (`foldNetworkLayer`), so every run keeps its network.
 * VM-1929: the old danger switches `controllers.allow_*` become permission presets (`danger-migration.ts`).
 */
import {
  allowListActive,
  compactModeCopies,
  expandModeDefaults,
  foldNetworkLayer,
  migrateConfigLayer,
  resolveConfig,
  type WorkMode,
  type ConfigOverrides,
  NOTICE_TTL_DAYS,
  type ConfigLayerChange,
  type JsonObject,
  type Project,
} from '@vibem/shared';
import { isDeepStrictEqual } from 'node:util';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { NOTICE_OK } from '../inbox/notice.js';
import { migrateDangerSwitches } from './danger-migration.js';

export interface ConfigSweepDeps {
  repos: Pick<Repositories, 'config' | 'projects' | 'inbox' | 'skills'> & Partial<Pick<Repositories, 'accounts'>>;
  events?: Pick<EventBus, 'publish'> | undefined;
  transaction: <T>(fn: () => T) => T;
  now: () => number;
}

export interface SweptLayer {
  layer: 'global' | 'project';
  project_id: string | null;
  changes: ConfigLayerChange[];
  notice_id: string;
}

const ACTOR = 'system:config-migration';

/** The notice of one layer: a title and one line per change. */
export function migrationNotice(
  where: string,
  changes: readonly ConfigLayerChange[],
): { title: string; context: string } {
  return {
    title: `Settings of ${where} were migrated (${changes.length} change${changes.length === 1 ? '' : 's'})`,
    context: [
      `VibeMachine retired, renamed or compacted settings ${where} had set (workflow v2, Settings v2). The layer was ` +
        'saved as a new version ' +
        '(Settings › History can revert it):',
      '',
      ...changes.map((c) => `- ${c.note}`),
    ].join('\n'),
  };
}

/**
 * The change of a group compacted to its default (VM-1683): `defaultPath` is the default written (`run_as.default`, or
 * one key of a keyed group, `modes.default.finish_timeout_minutes`, VM-1739).
 */
function compactionChange(defaultPath: string, before: unknown): ConfigLayerChange {
  const [path, key] = defaultPath.split('.default') as [string, string];
  let group: unknown = before;
  for (const seg of path.split('.')) group = (group as Record<string, unknown> | undefined)?.[seg];
  const first = Object.values((group ?? {}) as Record<string, unknown>)[0];
  if (key) {
    const leaf = key.slice(1);
    const value = (first as Record<string, unknown> | undefined)?.[leaf];
    return {
      key: `${path}.*.${leaf}`,
      value,
      use: defaultPath,
      note:
        `\`${path}.*.${leaf}\` set ${JSON.stringify(value)} for every mode → \`${defaultPath}\` (one value; modes listed ` +
        'later are exceptions, VM-1739)',
    };
  }
  const shown = typeof first === 'string' ? first : JSON.stringify(first);
  return {
    key: path,
    value: group,
    use: defaultPath,
    note:
      `\`${path}\` set ${shown} for every mode → \`${defaultPath}\` (one value; modes listed later are ` +
      'exceptions, VM-1683)',
  };
}

/** The default `skills.controller` before VM-1733 removed the built-in `file-bug` skill. */
export const OLD_CONTROLLER_SKILLS: readonly string[] = [
  'roadmap-planning',
  'project-config',
  'inbox-triage',
  'troubleshoot-runs',
  'file-bug',
  'pipeline-planning',
  'chat-files',
];

/**
 * VM-1733: a layer whose `skills.controller` is exactly the old default loses `file-bug` (the built-in is gone),
 * unless a custom skill of that name answers for the layer (global, or the project's own): then the list is the
 * owner's pin for it and stays. Other lists stay as they are (an unknown name shows in `GET /config/check`). Only the
 * startup sweep does this — it needs the skills table, and a patch the owner sends is taken as written.
 */
function migrateControllerSkills(
  deps: ConfigSweepDeps,
  project: Project | null,
  doc: unknown,
): { doc: unknown; changes: ConfigLayerChange[] } {
  const skills = (doc as { skills?: { controller?: unknown } } | null | undefined)?.skills;
  if (!skills || !isDeepStrictEqual(skills.controller, OLD_CONTROLLER_SKILLS)) return { doc, changes: [] };
  const custom = [
    ...deps.repos.skills.list({ project_id: null }),
    ...(project ? deps.repos.skills.list({ project_id: project.id }) : []),
  ].some((s) => s.name === 'file-bug');
  if (custom) return { doc, changes: [] };
  const controller = OLD_CONTROLLER_SKILLS.filter((n) => n !== 'file-bug');
  return {
    doc: { ...(doc as JsonObject), skills: { ...skills, controller } },
    changes: [
      {
        key: 'skills.controller',
        value: skills.controller,
        use: 'skills.controller',
        note:
          '`skills.controller`: the built-in skill `file-bug` was removed from VibeMachine (VM-1733); the list ' +
          'is the new default without it (a custom skill named `file-bug` would be kept)',
      },
    ],
  };
}

/**
 * VM-1728: the global `limits.account_order` becomes account priorities before the layer sweep drops it — the
 * accounts it names first, in its order, then the others by their priority and name; each account whose priority
 * changes gets its position (0, 1, …). Names of accounts that no longer exist are skipped. A project's order cannot
 * become global priorities: the layer sweep drops it with its note. Only the startup sweep does this (it needs the
 * accounts table).
 */
function migrateAccountOrder(
  deps: ConfigSweepDeps,
  doc: unknown,
): { doc: unknown; changes: ConfigLayerChange[]; apply?: () => void } {
  const limits = (doc as { limits?: unknown } | null | undefined)?.limits;
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) return { doc, changes: [] };
  const order = (limits as { account_order?: unknown }).account_order;
  if (!Array.isArray(order) || order.length === 0 || !deps.repos.accounts) return { doc, changes: [] };
  const accounts = deps.repos.accounts;
  const pool = accounts.list();
  const listed = order.flatMap((n) => pool.filter((a) => a.name === n));
  const ordered = [...new Set([...listed, ...pool])];
  const moved = ordered.flatMap((a, i) => (a.priority === i ? [] : [{ a, i }]));
  const set = moved.map(({ a, i }) => `${a.name} ${i}`);
  const { account_order: _gone, ...rest } = limits as Record<string, unknown>;
  return {
    doc: { ...(doc as JsonObject), limits: rest },
    apply: () => moved.forEach(({ a, i }) => accounts.update(a.id, { priority: i })),
    changes: [
      {
        key: 'limits.account_order',
        value: order,
        use: null,
        note:
          `\`limits.account_order\` ${JSON.stringify(order)} → account priorities` +
          `${set.length ? ` (${set.join(', ')})` : ' (already in that order)'}: an account's priority picks among ` +
          'the accounts of a provider (VM-1728)',
      },
    ],
  };
}

/** Whether `mode`'s allow list decides anything in this effective config (VM-1738). */
function listActive(layers: { global: unknown; project?: unknown }, mode: WorkMode): boolean {
  try {
    const c = resolveConfig({
      global: layers.global as ConfigOverrides,
      ...(layers.project !== undefined ? { project: layers.project as ConfigOverrides } : {}),
    }).config;
    return allowListActive(c.network[mode].policy, c.prompt_builder[mode].forbid);
  } catch {
    return true; // A layer that does not resolve: keep its lists as they are.
  }
}

/** The mode's allow list a layer names itself (its `network.default.allow` counts for every mode). */
function namesAllow(doc: unknown, mode: WorkMode): boolean {
  const net = (expandModeDefaults(doc) as { network?: Record<string, { allow?: unknown } | undefined> } | null)
    ?.network;
  return Array.isArray(net?.[mode]?.allow);
}

/**
 * VM-1738: which modes' allow lists of this layer do nothing. A project layer: its runs' effective policy. The global
 * layer: every project that inherits the list (names none itself) and runs without a project.
 */
function networkInactive(deps: ConfigSweepDeps, project: Project | null, doc: unknown): (mode: string) => boolean {
  const global = project ? (deps.repos.config.get()?.data ?? {}) : doc;
  const projects = project ? [doc] : deps.repos.projects.list().map((p) => migrateConfigLayer(p.config_overrides).doc);
  const cache = new Map<string, boolean>();
  return (m) => {
    const mode = m as WorkMode;
    if (!cache.has(mode)) {
      const inactive =
        (project !== null || !listActive({ global }, mode)) &&
        projects.every((p) => (!project && namesAllow(p, mode)) || !listActive({ global, project: p }, mode));
      cache.set(mode, inactive);
    }
    return cache.get(mode)!;
  };
}

function sweepLayer(
  deps: ConfigSweepDeps,
  layer: 'global' | 'project',
  project: Project | null,
  stored: unknown,
): SweptLayer | null {
  // The global order becomes account priorities first (VM-1728): the layer migration below would only drop it.
  const ordered = project ? { doc: stored, changes: [] } : migrateAccountOrder(deps, stored);
  // The danger switches become presets first (VM-1929): the layer migration below would only drop the old keys.
  const presets = migrateDangerSwitches(ordered.doc, layer, deps.now());
  const migrated = migrateConfigLayer(presets.doc);
  const skills = migrateControllerSkills(deps, project, migrated.doc);
  // Settings v2 (VM-1683): a group the layer sets the same for every mode keeps one default — only differences.
  const compact = compactModeCopies(skills.doc);
  // One network policy and one allow list (VM-1738): per-mode values only where they differ.
  const network = foldNetworkLayer(compact.doc, { inactive: networkInactive(deps, project, compact.doc) });
  const doc = network.doc;
  const changes = [
    ...ordered.changes,
    ...presets.changes,
    ...migrated.changes,
    ...skills.changes,
    ...compact.compacted.map((path) => compactionChange(path, skills.doc)),
    ...network.changes,
  ];
  if (changes.length === 0) return null;
  return deps.transaction(() => {
    ordered.apply?.();
    if (project) deps.repos.projects.update(project.id, { config_overrides: doc as JsonObject });
    else deps.repos.config.put(doc as JsonObject);
    const where = project ? `project ${project.name}` : 'the global config';
    const { title, context } = migrationNotice(where, changes);
    const item = deps.repos.inbox.create({
      project_id: project?.id ?? null,
      type: 'notice',
      urgency: 'low',
      blocking: false,
      title,
      context,
      options: [{ key: NOTICE_OK, label: 'OK' }],
      default_option: NOTICE_OK,
      auto_resolve_at: new Date(deps.now() + NOTICE_TTL_DAYS * 86_400_000).toISOString(),
      created_by: ACTOR,
    });
    const paths = changes.map((c) => c.key);
    deps.events?.publish({
      type: 'config.migrated',
      ...(project ? { project_id: project.id } : {}),
      actor: ACTOR,
      summary: `${where} migrated: ${paths.slice(0, 10).join(', ')}${paths.length > 10 ? ', …' : ''}`,
      data: {
        layer,
        paths,
        changes: changes.map((c) => ({ key: c.key, use: c.use, note: c.note })),
        notice_id: item.id,
      } as unknown as JsonObject,
    });
    deps.events?.publish({
      type: 'inbox.created',
      ...(project ? { project_id: project.id } : {}),
      actor: ACTOR,
      summary: item.title,
      data: item as unknown as JsonObject,
    });
    return { layer, project_id: project?.id ?? null, changes, notice_id: item.id };
  });
}

/** Rewrites every stored layer that holds retired settings; returns the layers it changed. */
export function sweepConfigLayers(deps: ConfigSweepDeps): SweptLayer[] {
  const out: SweptLayer[] = [];
  const global = sweepLayer(deps, 'global', null, deps.repos.config.get()?.data);
  if (global) out.push(global);
  for (const project of deps.repos.projects.list()) {
    const swept = sweepLayer(deps, 'project', project, project.config_overrides);
    if (swept) out.push(swept);
  }
  return out;
}
