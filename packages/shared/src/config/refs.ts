/**
 * Config settings that name other entities (tasks VM-120, VM-124): the registry of every config path (`*` = any key
 * at that level) that holds a name — or a list of names — of an account, a vault secret, an MCP server, a skill or
 * (VM-561) a project slug, or (VM-1352) a notification target: a built-in channel or a notify integration's name.
 * The master refuses a patch that adds a name nothing answers to (`reject`) or saves it with a warning (`warn`: a
 * secret may be stored after the setting that names it), lists dangling names (`GET /config/check`) and cleans them
 * up when entities go away. Providers and models are not entities here: the schema limits providers to an enum, and a
 * model id is the provider's to accept (VM-124 decision).
 */
export const CONFIG_REF_KINDS = ['account', 'secret', 'mcp', 'skill', 'project', 'notify'] as const;
export type ConfigRefKind = (typeof CONFIG_REF_KINDS)[number];

export interface ConfigRefSpec {
  /** Dotted path; `*` matches any key at its level (`mcp.*` = every mode's list). */
  path: string;
  kind: ConfigRefKind;
  /** What a patch adding an unknown name gets: refused (400) or saved with a warning. */
  onUnknown: 'reject' | 'warn';
}

export const CONFIG_REFS: readonly ConfigRefSpec[] = [
  { path: 'limits.account_order', kind: 'account', onUnknown: 'reject' },
  { path: 'limits.accounts.*', kind: 'account', onUnknown: 'reject' },
  { path: 'limits.reserved_accounts', kind: 'account', onUnknown: 'reject' },
  { path: 'notifications.telegram.bot_token_secret', kind: 'secret', onUnknown: 'warn' },
  { path: 'notifications.ntfy.token_secret', kind: 'secret', onUnknown: 'warn' },
  { path: 'notifications.discord.secret', kind: 'secret', onUnknown: 'warn' },
  { path: 'notifications.slack.secret', kind: 'secret', onUnknown: 'warn' },
  { path: 'notifications.slack.app_token_secret', kind: 'secret', onUnknown: 'warn' },
  { path: 'notifications.matrix.token_secret', kind: 'secret', onUnknown: 'warn' },
  { path: 'notifications.smtp.password_secret', kind: 'secret', onUnknown: 'warn' },
  { path: 'notifications.webhook.secret', kind: 'secret', onUnknown: 'warn' },
  { path: 'gate_hooks.*.secret', kind: 'secret', onUnknown: 'warn' },
  { path: 'registry.secret', kind: 'secret', onUnknown: 'warn' },
  { path: 'registry.pull_secret', kind: 'secret', onUnknown: 'warn' },
  { path: 'controllers.danger_companion_credential', kind: 'secret', onUnknown: 'warn' },
  // Project slugs (VM-561): a deleted project's slug stays harmless (no checkout), so a warning, not a refusal.
  { path: 'controllers.danger_repos', kind: 'project', onUnknown: 'warn' },
  { path: 'mcp.*', kind: 'mcp', onUnknown: 'reject' },
  { path: 'skills.*', kind: 'skill', onUnknown: 'reject' },
  // Notification targets (VM-1352): a built-in channel or an added notify integration's name.
  { path: 'notifications.channels', kind: 'notify', onUnknown: 'reject' },
  { path: 'notifications.routes.*', kind: 'notify', onUnknown: 'reject' },
];

/** Setting control kinds that name entities: each such setting needs a registry entry (checked by a test). */
export const ENTITY_CONTROL_KINDS: readonly string[] = ['account', 'secret', 'node', 'project'];

/** Whether a concrete dotted path matches a registry pattern. */
export function refPathMatches(pattern: string, path: string): boolean {
  const p = pattern.split('.');
  const c = path.split('.');
  return p.length === c.length && p.every((seg, i) => seg === '*' || seg === c[i]);
}

/** The concrete paths of `doc` matching `pattern` that hold a value (in document order). */
export function refPathsIn(doc: unknown, pattern: string): string[] {
  const out: string[] = [];
  const walk = (node: unknown, segments: string[], at: string[]): void => {
    if (typeof node !== 'object' || node === null || Array.isArray(node)) return;
    const [head, ...rest] = segments;
    const obj = node as Record<string, unknown>;
    for (const key of head === '*' ? Object.keys(obj) : [head!]) {
      if (!Object.hasOwn(obj, key) || obj[key] === undefined || obj[key] === null) continue;
      if (rest.length) walk(obj[key], rest, [...at, key]);
      else out.push([...at, key].join('.'));
    }
  };
  walk(doc, pattern.split('.'), []);
  return out;
}

/** The names at a concrete path: a string, or the strings of a list. */
export function refNamesAt(doc: unknown, path: string): string[] {
  let node: unknown = doc;
  for (const key of path.split('.')) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return [];
    node = (node as Record<string, unknown>)[key];
  }
  if (typeof node === 'string') return node ? [node] : [];
  return Array.isArray(node) ? node.filter((x): x is string => typeof x === 'string') : [];
}
