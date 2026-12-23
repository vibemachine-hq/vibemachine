// Zod-free constants of the project and settings archives, shared with the CLI bundle (`@vibem/shared/light`).
export const SETTINGS_ARCHIVE_FORMAT = 'vibem-settings-archive';
export const SETTINGS_ARCHIVE_VERSION = 1;
export const SETTINGS_ARCHIVE_MAX_BYTES = 16 * 1024 * 1024;
/** Starts the note of an import whose config the master refused (the rest is imported, `config` is then empty). */
export const SETTINGS_CONFIG_REFUSED = 'the config was not imported';

/**
 * Parts an export can pick (task VM-1487; default all). Repos always travel (a new project needs them). `settings` =
 * the project's config and definition of done with its runbooks, schedules and pause points; `tasks` = tasks with their
 * notes, follow-ups and pull request / issue links (and the milestones they use, even without `milestones`).
 */
export const PROJECT_ARCHIVE_PARTS = [
  'settings',
  'prompts',
  'skills',
  'mcp',
  'automations',
  'pipelines',
  'lanes',
  'milestones',
  'tasks',
  'memory',
  'history',
] as const;
export type ProjectArchivePart = (typeof PROJECT_ARCHIVE_PARTS)[number];

/** `settings,prompts` → the parts; throws on an unknown one. */
export function parseArchiveParts(list: string): ProjectArchivePart[] {
  const out: ProjectArchivePart[] = [];
  for (const raw of list.split(',')) {
    const p = raw.trim();
    if (!p) continue;
    const part = (PROJECT_ARCHIVE_PARTS as readonly string[]).includes(p) ? (p as ProjectArchivePart) : undefined;
    if (!part) throw new Error(`unknown part ${p} (parts: ${PROJECT_ARCHIVE_PARTS.join(', ')})`);
    if (!out.includes(part)) out.push(part);
  }
  return out;
}
