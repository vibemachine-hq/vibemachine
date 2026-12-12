/**
 * Config migration sweep (VM-1601, proposal VM-1592 §6): at master start every stored layer (global config, project
 * overrides) that still holds retired settings is rewritten in their current form as a new version (history and revert
 * work as for any change), `config.migrated` is published and the owner gets one low-urgency notice per changed layer
 * listing every change — nothing is silently reinterpreted. Idempotent: a rewritten layer holds no retired key, so a
 * second start changes nothing. What is retired and how lives in `migrateConfigLayer` (`@vibem/shared`); later
 * workflow v2 tasks add rows there.
 */
import {
  migrateConfigLayer,
  NOTICE_TTL_DAYS,
  type ConfigLayerChange,
  type JsonObject,
  type Project,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { NOTICE_OK } from '../inbox/notice.js';

export interface ConfigSweepDeps {
  repos: Pick<Repositories, 'config' | 'projects' | 'inbox'>;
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
      `VibeMachine retired or renamed settings ${where} had set (workflow v2). The layer was saved as a new version ` +
        '(Settings › History can revert it):',
      '',
      ...changes.map((c) => `- ${c.note}`),
    ].join('\n'),
  };
}

function sweepLayer(
  deps: ConfigSweepDeps,
  layer: 'global' | 'project',
  project: Project | null,
  stored: unknown,
): SweptLayer | null {
  const { doc, changes } = migrateConfigLayer(stored);
  if (changes.length === 0) return null;
  return deps.transaction(() => {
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
