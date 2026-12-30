/**
 * Settings search (task 549): ranks the setting metadata index (label, key, description, group, current or default
 * value) and the settings sections that are not plain keys (MCP, Skills, Tools, Packages, Secrets, …) for a query, and
 * builds the links that jump to a key on the platform or a project page (`?setting=<key>`, which opens Advanced and
 * flashes the row). Used by the search box on both Settings pages and by the Ctrl K palette. On a project's Settings
 * page (VM-1020) it searches only what the project can set: the keys of its config and the sections it has.
 */
import { SETTING_GROUPS, settingScope, settingsIndex, type SettingMeta, type UiMode } from '@vibem/shared';
import { displayValue } from './config.js';
import { settingHome } from './settingHomes.js';
import { plainSetting } from './simple.js';

export interface SettingHit {
  kind: 'setting' | 'section';
  /** Config key (settings) or section key (sections). */
  id: string;
  label: string;
  /** Intent group title, or "Settings section". */
  where: string;
  description: string;
  /** Which field matched best: smaller is better. */
  score: number;
  /** The key is shown only under Advanced. */
  advanced: boolean;
  /** Platform-only section (no project counterpart). */
  platformOnly?: boolean;
}

interface SectionEntry {
  key: string;
  label: string;
  keywords: string;
  /** The project settings section with the same content, if any. */
  project?: string;
  /** A section only a project's settings have: found there alone. */
  projectOnly?: boolean;
}

/** The settings sections: every one of both navigations, found by its name (VM-2595). */
export const SETTINGS_SECTIONS: readonly SectionEntry[] = [
  { key: 'general', label: 'General', keywords: 'basic advanced all keys recent changes', project: 'general' },
  {
    key: 'security',
    label: 'Security',
    keywords: 'password sessions devices sign out danger zone controllers approvals',
  },
  {
    key: 'permissions',
    label: 'Permissions',
    keywords: 'permissions roles capabilities allow ask deny presets danger',
    project: 'permissions',
  },
  { key: 'git', label: 'Git', keywords: 'provider gitea remote ssh known hosts deploy keys' },
  {
    key: 'tools',
    label: 'Tools',
    keywords:
      'provider cli versions update preinstall claude codex catalog packages nix nixpkgs system packages apt advanced store garbage pins allowlist',
    project: 'tools',
  },
  { key: 'mcp', label: 'MCP', keywords: 'mcp servers tools context per mode', project: 'mcp' },
  { key: 'automations', label: 'Automations', keywords: 'schedules cron recurring automations' },
  { key: 'skills', label: 'Skills', keywords: 'skills per mode', project: 'skills' },
  { key: 'prompts', label: 'Prompt builder', keywords: 'prompts prompt options blocks preview', project: 'prompts' },
  {
    key: 'rules',
    label: 'Rules',
    keywords: 'rules additional instructions conventions per mode dev test merge versions',
    project: 'rules',
  },
  { key: 'templates', label: 'Templates', keywords: 'project templates new project workspace files' },
  { key: 'notifications', label: 'Notifications', keywords: 'telegram ntfy web push digest routes channels' },
  { key: 'preview', label: 'Preview DNS', keywords: 'preview domain wildcard dns ports' },
  { key: 'secrets', label: 'Secrets', keywords: 'vault secrets tokens keys env', project: 'secrets' },
  { key: 'tokens', label: 'API tokens', keywords: 'api tokens controller token cli' },
  {
    key: 'updates',
    label: 'Updates & backups',
    keywords: 'update version upgrade whats new release backup restore schedule',
  },
  {
    key: 'diagnostics',
    label: 'Diagnostics',
    keywords:
      'diagnostics log database health samples maintenance memory heap statistics wal slow statements sql query',
  },
  { key: 'about', label: 'About', keywords: 'version commit build image uptime' },
  {
    key: 'project-integrations',
    label: 'Integrations',
    keywords: 'integrations roles issue intake trackers deploy',
    project: 'integrations',
    projectOnly: true,
  },
  {
    key: 'project-registry',
    label: 'Registry',
    keywords: 'registry container images',
    project: 'registry',
    projectOnly: true,
  },
  {
    key: 'project-repos',
    label: 'Repos & Git',
    keywords: 'repos repositories git branch remote commit identity author',
    project: 'repos',
    projectOnly: true,
  },
  {
    key: 'project-files',
    label: 'Files',
    keywords: 'files large data dataset archive upload share nodes media builds',
    project: 'files',
    projectOnly: true,
  },
  {
    key: 'project-danger',
    label: 'Danger zone',
    keywords: 'danger switches delete finish archive project',
    project: 'danger',
    projectOnly: true,
  },
];

/** Keys edited in a dedicated section rather than General (`mcp.*` → MCP, …). */
const DEDICATED_SECTION: readonly [prefix: string, section: string][] = [
  ['mcp', 'mcp'],
  ['skills', 'skills'],
  ['prompt_builder', 'prompts'],
];

/** Keys of a dedicated section that a settings group shows too (VM-1646: the Work cycle subgroups). */
let inGroups: Set<string> | null = null;

function sectionOf(path: string): string | null {
  inGroups ??= new Set(settingsIndex().flatMap((e) => (e.meta.subgroup ? [e.path] : [])));
  if (inGroups.has(path)) return null;
  const hit = DEDICATED_SECTION.find(([p]) => path === p || path.startsWith(`${p}.`));
  return hit ? hit[1] : null;
}

/** Keys that work only for the whole master (VM-2840, e.g. `controllers.danger_mode*`): never in a project's search. */
export function platformOnlyKey(path: string): boolean {
  return settingScope(path) === 'master';
}

/** Where a search looks (VM-1020): the platform's Settings (default) or a project's. */
export interface SearchScope {
  project?: boolean;
  /** Whether the project's config lists a key (its effective config); absent = every key a project may set. */
  listed?: (path: string) => boolean;
  /** The interface mode whose words the results use (VM-3035); absent = expert. */
  mode?: UiMode;
}

/** Every setting's metadata in simple mode's words, by key. */
let plainMetas: Map<string, SettingMeta> | null = null;

function plainMeta(path: string): SettingMeta | undefined {
  plainMetas ??= new Map(settingsIndex().map((e) => [e.path, plainSetting(e.path, e.meta, 'simple')]));
  return plainMetas.get(path);
}

function rank(needle: string, fields: readonly string[]): number {
  // fields: [label, key, description/keywords, where, value]
  const [label = '', ...rest] = fields.map((f) => f.toLowerCase());
  if (label.startsWith(needle)) return 0;
  if (label.split(/[\s(),·/_.-]+/).some((w) => w.startsWith(needle))) return 1;
  if (label.includes(needle)) return 2;
  const i = rest.findIndex((f) => f.includes(needle));
  if (i >= 0) return 3 + i;
  // Every word of the query somewhere.
  const words = needle.split(/\s+/).filter(Boolean);
  const all = fields.join(' ').toLowerCase();
  if (words.length > 1 && words.every((w) => all.includes(w))) return 3 + rest.length;
  return -1;
}

/**
 * Settings and sections matching `q` (case-insensitive), best first: label prefix, a label word, label substring,
 * then key, description, group and value. `valueOf` gives the current value of a key (else its default). At most `max`:
 * a list that may be cut asks for all of them and says how many it leaves out. In simple mode the results say what the
 * page says, and the catalog's words (dev, node) still find them, last.
 */
export function searchSettings(
  q: string,
  valueOf?: (path: string) => unknown,
  max = 20,
  scope: SearchScope = {},
): SettingHit[] {
  const needle = q.trim().toLowerCase().replace(/\s+/g, ' ');
  if (needle.length < 2) return [];
  const groups = new Map(SETTING_GROUPS.map((g) => [g.id, g.title]));
  const out: SettingHit[] = [];
  for (const [i, e] of settingsIndex().entries()) {
    if (scope.project && (platformOnlyKey(e.path) || (scope.listed && !scope.listed(e.path)))) continue;
    const value = valueOf ? valueOf(e.path) : e.default;
    const where = groups.get(e.meta.group) ?? '';
    const plain = scope.mode === 'simple' ? plainMeta(e.path) : undefined;
    const { label, description } = plain ?? e.meta;
    const score = rank(needle, [
      label,
      e.path,
      description,
      where,
      displayValue(e.path, value),
      ...(plain ? [e.meta.label, e.meta.description] : []),
    ]);
    if (score < 0) continue;
    out.push({
      kind: 'setting',
      id: e.path,
      label,
      where,
      description,
      score: score * 1000 + i,
      advanced: !e.meta.basic,
    });
  }
  for (const [i, s] of SETTINGS_SECTIONS.entries()) {
    if (scope.project ? !s.project : s.projectOnly) continue;
    const score = rank(needle, [s.label, s.key, s.keywords]);
    if (score < 0) continue;
    out.push({
      kind: 'section',
      id: s.key,
      label: s.label,
      where: 'Settings section',
      description: s.keywords,
      // A section whose name matches comes before keys that only mention the word.
      score: score * 1000 - 500 + i,
      advanced: false,
      platformOnly: !s.project,
    });
  }
  return out.sort((a, b) => a.score - b.score).slice(0, max);
}

/** Link to a hit on the platform Settings page. */
export function platformHref(hit: Pick<SettingHit, 'kind' | 'id'>): string {
  if (hit.kind === 'section') return MOVED_SECTIONS[hit.id] ?? `/settings/${hit.id}`;
  const home = settingHome(hit.id);
  if (home) return home.global;
  const section = sectionOf(hit.id);
  if (section) return MOVED_SECTIONS[section] ?? `/settings/${section}`;
  return `/settings?setting=${encodeURIComponent(hit.id)}`;
}

/** Sections at another address than their key: General, and those on an Integrations tab (task VM-1038). */
const MOVED_SECTIONS: Readonly<Record<string, string>> = {
  general: '/settings',
  git: '/integrations/git',
  mcp: '/integrations/mcp',
};

/** Link to a hit on a project's Settings page; null for platform-only sections and keys. */
export function projectHref(hit: Pick<SettingHit, 'kind' | 'id'>, slug: string): string | null {
  const base = `/projects/${encodeURIComponent(slug)}/settings`;
  if (hit.kind === 'section') {
    const s = SETTINGS_SECTIONS.find((x) => x.key === hit.id)?.project;
    return s ? `${base}?section=${s}` : null;
  }
  if (platformOnlyKey(hit.id)) return null;
  const home = settingHome(hit.id);
  if (home) return `${base}?section=${home.project}${home.query ? `&${home.query}` : ''}`;
  const section = sectionOf(hit.id);
  return section ? `${base}?section=${section}` : `${base}?setting=${encodeURIComponent(hit.id)}`;
}

/** The platform Settings page with the search box filled in (VM-1020: "Search in platform settings"). */
export function platformSearchHref(q: string): string {
  return `/settings?q=${encodeURIComponent(q.trim())}`;
}
