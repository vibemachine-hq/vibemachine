/**
 * Integrations as git hosts (VM-3179): the integration row is the only record of a git host. Projects
 * (`projects.git_provider`) and repos (`repos.host`) call a host by its integration's name; `builtin` is the master's
 * own git server and `none` no host at all (generic remotes).
 */
import type { IntegrationRow } from '../db/repositories/integrations.js';

/** No git host: a new project brings its own remotes. A stored global `repo_host` role may say so. */
export const NO_HOST = 'none';
export const BUILTIN_HOST = 'builtin';

/** What `repos.host` and `projects.git_provider` call this integration (VM-3117); null when it hosts no repos. */
export function gitHostName(row: Pick<IntegrationRow, 'name' | 'kinds' | 'source' | 'provider'>): string | null {
  if (!row.kinds.includes('git')) return null;
  return row.source === 'builtin' && row.provider === 'vibemachine' ? BUILTIN_HOST : row.name;
}
