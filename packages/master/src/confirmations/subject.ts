/**
 * What a confirmation's title names as the call's target (task VM-3114): the owner reads a project's slug, a node's
 * name or a task's key there, never the id the caller happened to use.
 */
import type { Repositories } from '../db/index.js';

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/** Of each name, not of the whole: a long project slug never cuts the repo's name after it (VM-3115). */
const NAME_MAX = 80;

/** The repositories of path segments whose ids have a readable name (`/projects/:id` → `projects`). */
const NAMED = {
  projects: 'projects',
  nodes: 'nodes',
  repos: 'repos',
  tasks: 'tasks',
  accounts: 'accounts',
  milestones: 'milestones',
  lanes: 'lanes',
  pipelines: 'pipelines',
  automations: 'automations',
  schedules: 'schedules',
  runbooks: 'runbooks',
  integrations: 'integrations',
  skills: 'skills',
  memory: 'memory',
  inbox: 'inbox',
} as const satisfies Record<string, keyof Repositories>;

export type SubjectRepos = Partial<Pick<Repositories, (typeof NAMED)[keyof typeof NAMED]>>;

function readableName(repos: SubjectRepos, segment: string, id: string, projectId: string | null): string | null {
  if (!Object.hasOwn(NAMED, segment) || !ULID.test(id)) return null;
  const found = repos[NAMED[segment as keyof typeof NAMED]]?.get(id) as Record<string, unknown> | undefined;
  if (!found) return null;
  // The caller reads the title too: nothing of another project than the call's.
  const owner = segment === 'projects' ? id : found.project_id;
  if (projectId && typeof owner === 'string' && owner !== projectId) return null;
  const name = [found.slug, found.key, found.name, found.title].find((v) => typeof v === 'string' && v.trim());
  return (name as string | undefined) ?? null;
}

/** ` (shop / lib)`: the path params by name, else the body's `name` (a new MCP server's); empty without either. */
export function confirmationSubject(
  repos: SubjectRepos,
  path: string,
  raw: { params: unknown; body: unknown },
  projectId: string | null,
): string {
  const segments = new Map([...path.matchAll(/([a-z-]+)\/:(\w+)/g)].map((m) => [m[2]!, m[1]!]));
  const params = raw.params && typeof raw.params === 'object' ? Object.entries(raw.params) : [];
  const name = (raw.body as { name?: unknown } | null | undefined)?.name;
  const vals = (params.length ? params : [['', name] as const])
    .filter((e): e is [string, string] => typeof e[1] === 'string')
    .map(([param, v]) => readableName(repos, segments.get(param) ?? '', v, projectId) ?? v)
    .map((v) => v.slice(0, NAME_MAX));
  return vals.length ? ` (${vals.join(' / ')})` : '';
}
